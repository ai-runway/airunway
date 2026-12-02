import type {
  AIConfiguratorInput,
  AIConfiguratorResult,
  AIConfiguratorStatus,
  AIConfiguratorConfig,
} from '@airunway/shared';
import logger from '../lib/logger';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { dump } from 'js-yaml';

// Kubernetes service account token path (exists only when running in-cluster)
const K8S_SERVICE_ACCOUNT_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';

/**
 * Check if AI Runway is running inside a Kubernetes cluster
 * AI Configurator is only available when running locally, not in-cluster
 */
function isRunningInCluster(): boolean {
  try {
    return fs.existsSync(K8S_SERVICE_ACCOUNT_TOKEN_PATH);
  } catch {
    return false;
  }
}

// Cache the in-cluster check result
let _isInCluster: boolean | null = null;
function checkInCluster(): boolean {
  if (_isInCluster === null) {
    _isInCluster = isRunningInCluster();
  }
  return _isInCluster;
}

// GPU systems that AISim has performance data for (the names of its system files)
type GpuSystem = 'h100_sxm' | 'h200_sxm' | 'a100_sxm' | 'l40s' | 'b200_sxm' | 'gb200';
type Backend = 'vllm' | 'sglang' | 'trtllm';

// Map of GPU types to AISim system names. A key matches when the GPU type
// contains it, so 'gb200' has to come before 'b200'.
const GPU_SYSTEM_MAP: Record<string, GpuSystem> = {
  'h100': 'h100_sxm',
  'h100-80gb': 'h100_sxm',
  'h100-sxm': 'h100_sxm',
  'h200': 'h200_sxm',
  'h200-80gb': 'h200_sxm',
  'a100': 'a100_sxm',
  'a100-80gb': 'a100_sxm',
  'a100-40gb': 'a100_sxm',
  'a100-sxm': 'a100_sxm',
  'gb200': 'gb200',
  'b200': 'b200_sxm',
  'l40s': 'l40s',
  'l40': 'l40s',
};

// Backends AISim simulates. One search covers all of them and picks one.
const SEARCHED_BACKENDS: Backend[] = ['vllm', 'sglang', 'trtllm'];

// The request the recommendation is sized for. `aiconfigurator cli default`
// assumed the same lengths and latency targets when the caller gave none.
const INPUT_TOKENS = 4000;
const OUTPUT_TOKENS = 1000;
const DEFAULT_TTFT_MS = 2000;
const INTER_TOKEN_LATENCY_MS = 30;

// Load levels the search tries (requests in flight), and how many requests
// each simulated run completes.
const CONCURRENCY_CHOICES = [4, 16, 64];
const REQUESTS_PER_RUN = 128;

// Search budget. A fixed seed gives the same recommendation for the same request.
const MAX_TRIALS = 24;
const SEARCH_SEED = 11;

// AISim does not report GPU utilization. The API has always returned this
// constant, so it stays until the field has a real source.
const PLACEHOLDER_GPU_UTILIZATION = 0.8;

/** A metric to two decimals; a missing one reads as 0, as it always has */
function round2(value: number | null | undefined): number {
  return Math.round((value ?? 0) * 100) / 100;
}

/** A worker of a recommended deployment, as AISim writes it. */
interface AisimWorker {
  parallelism?: { replicas?: number; tensor?: number; pipeline?: number };
  scheduler?: { max_batched_tokens?: number; max_sequences?: number };
  kv_cache?: { capacity?: { memory_fraction?: number } };
}

/** One evaluated configuration in AISim's result. */
interface AisimCandidate {
  candidate_id: string;
  /** feasible, infeasible, unsupported, timed_out, failed or resource_limited */
  status: string;
  reason_category?: string | null;
  reason?: string | null;
  metrics?: Record<string, number | null>;
  config?: { backend?: string | null };
  prediction_config?: {
    engine?: {
      mode?: string;
      backend?: string;
      context_length?: number | string;
      workers?: { aggregated?: AisimWorker; prefill?: AisimWorker; decode?: AisimWorker };
    };
  };
}

/** The parts of AISim's `recommendation.json` (schema 1.x) that this service reads. */
export interface AisimRecommendation {
  schema_version?: string;
  candidates?: AisimCandidate[];
  /** Candidate ids, best first */
  views?: { top_n?: string[] };
}

// Default fallback system when GPU type is unknown
const DEFAULT_GPU_SYSTEM: GpuSystem = 'h100_sxm';

// Cache TTL for status check (5 minutes)
const STATUS_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * AI Configurator Service
 *
 * Asks NVIDIA AISim, the successor of AI Configurator, for an inference configuration.
 * The `aisim` CLI must be installed locally and available in PATH (`pip install aisim`).
 *
 * @see https://github.com/ai-dynamo/aisim
 * @see https://github.com/ai-dynamo/aisim/blob/main/docs/aic-backward-compatibility/migration.md
 */
class AIConfiguratorService {
  private readonly CLI_COMMAND = 'aisim';

  // Cached status to avoid repeated CLI calls
  private cachedStatus: AIConfiguratorStatus | null = null;
  private statusCacheTime: number = 0;

  /**
   * Check if AI Configurator is available on the system
   * Results are cached for 5 minutes to avoid repeated CLI calls
   * @param forceRefresh - If true, bypasses the cache and checks again
   */
  async checkStatus(forceRefresh = false): Promise<AIConfiguratorStatus> {
    if (process.env.AIRUNWAY_DISABLE_AICONFIGURATOR === 'true') {
      return {
        available: false,
        error: 'AI Configurator CLI not found (disabled by AIRUNWAY_DISABLE_AICONFIGURATOR)',
      };
    }

    // If running in-cluster, AI Configurator is not applicable
    if (checkInCluster()) {
      return {
        available: false,
        runningInCluster: true,
        error: 'AI Configurator is only available when running AI Runway locally',
      };
    }

    // Return cached status if still valid
    const now = Date.now();
    if (!forceRefresh && this.cachedStatus && (now - this.statusCacheTime) < STATUS_CACHE_TTL_MS) {
      return this.cachedStatus;
    }

    try {
      const proc = Bun.spawn([this.CLI_COMMAND, '--version'], {
        stdout: 'pipe',
        stderr: 'pipe',
        // Bun looks the command up in the PATH it is given here, as analyze() does
        env: {
          ...process.env,
        },
      });

      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);

      if (exitCode === 0) {
        // Parse version from output like "aisim 0.14.0" or "aisim 0.15.0.dev2026..."
        const versionMatch = stdout.match(/aisim\s+(\d[\w.+-]*)/i);
        const version = versionMatch ? versionMatch[1] : stdout.trim();
        logger.info({ version }, 'AI Configurator is available');
        const status: AIConfiguratorStatus = {
          available: true,
          version: version || 'unknown',
        };
        // Cache the result
        this.cachedStatus = status;
        this.statusCacheTime = now;
        return status;
      }

      const status: AIConfiguratorStatus = {
        available: false,
        error: `AI Configurator exited with code ${exitCode}: ${stderr}`,
      };
      // Cache negative result too (but it will be refreshed on next call after TTL)
      this.cachedStatus = status;
      this.statusCacheTime = now;
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.debug({ error: message }, 'AI Configurator not available');
      const status: AIConfiguratorStatus = {
        available: false,
        error: `AI Configurator CLI not found`,
      };
      // Cache negative result with shorter TTL (1 minute) so we retry sooner
      this.cachedStatus = status;
      this.statusCacheTime = now - (STATUS_CACHE_TTL_MS - 60 * 1000);
      return status;
    }
  }

  /**
   * Invalidate the cached status, forcing next check to query CLI
   */
  invalidateStatusCache(): void {
    this.cachedStatus = null;
    this.statusCacheTime = 0;
  }

  /**
   * Run an AISim recommendation for a model + GPU combination
   * Returns the best configuration the search found
   */
  async analyze(input: AIConfiguratorInput): Promise<AIConfiguratorResult> {
    logger.info({ input }, 'Running AI Configurator analysis');

    // Validate modelId to prevent command injection
    // HuggingFace model IDs follow pattern: org/model-name or just model-name
    const modelIdPattern = /^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9._-]+)?$/;
    if (!modelIdPattern.test(input.modelId)) {
      return {
        success: false,
        config: this.getDefaultConfig(input),
        mode: 'aggregated',
        replicas: 1,
        error: 'Invalid model ID format. Expected format: org/model-name or model-name',
        warnings: ['Using default configuration due to invalid model ID'],
      };
    }

    // First check if available
    const status = await this.checkStatus();
    if (!status.available) {
      return {
        success: false,
        config: this.getDefaultConfig(input),
        mode: 'aggregated',
        replicas: 1,
        error: status.error,
        warnings: ['AI Configurator not available, using default configuration'],
      };
    }

    let workDir: string | undefined;

    try {
      workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'airunway-aisim-'));
      const configPath = path.join(workDir, 'recommendation.yaml');
      const outputDir = path.join(workDir, 'out');

      const { config, system } = this.buildRecommendationConfig(input);
      await fs.promises.writeFile(configPath, dump(config));

      const args = ['recommend', '--stack', 'engine', '--config', configPath, '--output-dir', outputDir];
      logger.debug({ command: this.CLI_COMMAND, args, system }, 'Executing AISim');

      const proc = Bun.spawn([this.CLI_COMMAND, ...args], {
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
        },
      });

      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);

      // AISim writes recommendation.json whenever the search ran, also when no
      // candidate qualified (exit code 1). Without the file, the run itself failed.
      const recommendation = await this.readRecommendation(outputDir);
      if (!recommendation) {
        logger.warn({ exitCode, stderr, stdout }, 'AISim failed');
        return {
          success: false,
          config: this.getDefaultConfig(input),
          mode: 'aggregated',
          replicas: 1,
          error: this.extractErrorMessage(stderr, stdout),
          warnings: ['Using default configuration'],
        };
      }

      const result = this.parseRecommendation(recommendation, input);
      logger.info({ result, exitCode }, 'AI Configurator analysis complete');
      return result;

    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.error({ error: message }, 'AI Configurator execution failed');
      return {
        success: false,
        config: this.getDefaultConfig(input),
        mode: 'aggregated',
        replicas: 1,
        error: message,
        warnings: ['Using default configuration due to execution error'],
      };
    } finally {
      // Always clean up temp directory
      if (workDir) {
        try {
          await fs.promises.rm(workDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }

  /**
   * Build the input of `aisim recommend`: one search over both serving modes,
   * every backend and a few load levels, within the GPUs that are available.
   * Follows AISim's migration guide for `aiconfigurator cli default`.
   */
  buildRecommendationConfig(input: AIConfiguratorInput): { config: Record<string, unknown>; system: GpuSystem } {
    const system = this.mapGpuToSystem(input.gpuType);
    const gpuCount = Math.max(1, Math.floor(input.gpuCount));

    // Prefill and decode workers each need a GPU, so one GPU is served aggregated
    const disaggregatedFits = gpuCount >= 2;
    const worker = () => ({ parallelism: { preset: 'default' } });

    const config = {
      traffic: {
        source: { type: 'synthetic', input_tokens: INPUT_TOKENS, output_tokens: OUTPUT_TOKENS },
        load: { type: 'concurrency', concurrency: { choices: CONCURRENCY_CHOICES } },
        stop: { requests: REQUESTS_PER_RUN },
      },
      engine: {
        mode: disaggregatedFits ? { choices: ['aggregated', 'disaggregated'] } : 'aggregated',
        model: input.modelId,
        hardware: system,
        backend: { choices: SEARCHED_BACKENDS },
        workers: disaggregatedFits
          ? { aggregated: worker(), prefill: worker(), decode: worker() }
          : { aggregated: worker() },
      },
      evaluation: {
        sla: { ttft_ms: input.maxLatencyMs ?? DEFAULT_TTFT_MS, itl_ms: INTER_TOKEN_LATENCY_MS },
      },
      optimization: {
        // 'ttft' minimizes mean time to first token; 'throughput' maximizes output tokens per second
        target: input.optimizeFor === 'latency' ? 'ttft' : 'throughput',
        // Drop candidates that miss the latency bounds before ranking
        strict_sla: true,
        constraints: { max_candidate_gpus: gpuCount },
      },
      // AISim's own optimizer finds better candidates when there is a GPU split to choose.
      // With one GPU it spent 40 seconds suggesting candidates it had already run
      // (aisim 0.14.0), and random sampling found the same best one.
      optimizer: {
        ...(disaggregatedFits ? {} : { algorithm: 'random' }),
        max_trials: MAX_TRIALS,
        seed: SEARCH_SEED,
      },
    };

    return { config, system };
  }

  /**
   * Map GPU type string to AISim system name
   */
  private mapGpuToSystem(gpuType: string): GpuSystem {
    const normalized = gpuType.toLowerCase().replace(/[-_\s]+/g, '-');

    // Check direct matches first
    for (const [key, value] of Object.entries(GPU_SYSTEM_MAP)) {
      if (normalized.includes(key)) {
        return value;
      }
    }

    // Default to h100_sxm for unknown GPUs
    logger.warn({ gpuType }, 'Unknown GPU type, defaulting to h100_sxm');
    return DEFAULT_GPU_SYSTEM;
  }

  /**
   * Extract a user-friendly error message from stderr/stdout
   */
  private extractErrorMessage(stderr: string, stdout: string): string {
    const output = `${stderr}\n${stdout}`;

    // AISim reads the model's config.json from HuggingFace. A 404 comes first
    // because its message also mentions gated models.
    if (/HTTP error 404/.test(output)) {
      return 'Model not found on HuggingFace. Check the model ID.';
    }
    if (/HTTP error 40[13]/.test(output) || output.includes('gated model')) {
      return 'This is a gated model. Please authenticate with HuggingFace first (huggingface-cli login) or use a non-gated model.';
    }

    // AISim reports a failed run as "aisim recommend failed: SomeError: message"
    const failedMatch = output.match(/aisim recommend failed:\s*(?:\w+:\s*)?(.+)/);
    if (failedMatch) {
      return failedMatch[1].trim();
    }

    // ... and a rejected input as "aisim: error: recommendation.yaml: message"
    const inputMatch = output.match(/aisim: error:\s*(?:\S+\.yaml:\s*)?(.+)/);
    if (inputMatch) {
      return inputMatch[1].trim();
    }

    const errorMatch = output.match(/(?:ValueError|TypeError|Error):\s*(.+)/);
    if (errorMatch) {
      return errorMatch[1].trim();
    }

    // Return last non-empty line from stderr
    const lines = stderr.split('\n').filter(l => l.trim() && !l.includes('WARNING'));
    if (lines.length > 0) {
      return lines[lines.length - 1];
    }

    return 'AISim failed with unknown error';
  }

  /**
   * Read AISim's result file, or null when the run did not write one
   */
  private async readRecommendation(outputDir: string): Promise<AisimRecommendation | null> {
    const file = Bun.file(path.join(outputDir, 'recommendation.json'));
    if (!(await file.exists())) {
      return null;
    }
    return (await file.json()) as AisimRecommendation;
  }

  /**
   * Convert AISim's result into our config format.
   * The best candidate is the first id of `views.top_n`; its `prediction_config`
   * is the concrete deployment AISim simulated.
   */
  parseRecommendation(recommendation: AisimRecommendation, input: AIConfiguratorInput): AIConfiguratorResult {
    const candidates = recommendation.candidates ?? [];
    const bestId = recommendation.views?.top_n?.[0];
    const best = candidates.find(c => c.candidate_id === bestId);
    const engine = best?.prediction_config?.engine;
    const disaggregated = engine?.mode === 'disaggregated';
    // The worker that serves tokens: its scheduler and memory settings become engine flags
    const worker = disaggregated ? engine?.workers?.decode : engine?.workers?.aggregated;

    if (!best || !engine || !worker?.parallelism) {
      return {
        success: false,
        config: this.getDefaultConfig(input),
        mode: 'aggregated',
        replicas: 1,
        error: this.describeNoCandidate(candidates),
        warnings: ['Using default configuration'],
      };
    }

    const defaults = this.getDefaultConfig(input);
    const config: AIConfiguratorConfig = {
      tensorParallelDegree: worker.parallelism.tensor ?? 1,
      pipelineParallelDegree: worker.parallelism.pipeline ?? 1,
      maxBatchSize: worker.scheduler?.max_batched_tokens ?? defaults.maxBatchSize,
      maxNumSeqs: worker.scheduler?.max_sequences,
      gpuMemoryUtilization: worker.kv_cache?.capacity?.memory_fraction ?? defaults.gpuMemoryUtilization,
      maxModelLen: typeof engine.context_length === 'number' ? engine.context_length : INPUT_TOKENS + OUTPUT_TOKENS,
    };

    if (disaggregated) {
      const prefill = engine.workers?.prefill?.parallelism;
      config.prefillTensorParallel = prefill?.tensor ?? config.tensorParallelDegree;
      config.decodeTensorParallel = config.tensorParallelDegree;
      config.prefillReplicas = prefill?.replicas ?? 1;
      config.decodeReplicas = worker.parallelism.replicas ?? 1;
    }

    const metrics = best.metrics ?? {};
    const backend = SEARCHED_BACKENDS.find(b => b === engine.backend);

    return {
      success: true,
      config,
      mode: disaggregated ? 'disaggregated' : 'aggregated',
      // A disaggregated deployment counts its replicas per role, in the config above
      replicas: disaggregated ? 1 : worker.parallelism.replicas ?? 1,
      warnings: [],
      estimatedPerformance: {
        throughputTokensPerSec: round2(metrics.output_throughput_tok_s),
        latencyP50Ms: round2(metrics.median_ttft_ms),
        latencyP99Ms: round2(metrics.p99_ttft_ms),
        gpuUtilization: PLACEHOLDER_GPU_UTILIZATION,
      },
      ...(backend && { backend }),
      supportedBackends: this.simulatedBackends(candidates),
    };
  }

  /**
   * The backends AISim could simulate for this model and GPU: every searched
   * backend except one whose candidates were all rejected before a simulation ran
   */
  private simulatedBackends(candidates: AisimCandidate[]): Backend[] {
    const simulated = new Set(['feasible', 'infeasible', 'timed_out']);
    return SEARCHED_BACKENDS.filter(backend => {
      const tried = candidates.filter(c => c.config?.backend === backend);
      return tried.length === 0 || tried.some(c => simulated.has(c.status));
    });
  }

  /**
   * Say why a search ended without a recommendation, from the reason most candidates share
   */
  private describeNoCandidate(candidates: AisimCandidate[]): string {
    const counts = new Map<string, number>();
    for (const candidate of candidates) {
      const reason = candidate.reason_category ?? 'unknown';
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
    const [mostCommon] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];

    switch (mostCommon) {
      case 'sla_constraint':
        return 'Latency constraints cannot be met with the available GPUs. Try more GPUs, a smaller model, or a higher latency limit.';
      case 'gpu_budget':
      case 'kv_capacity':
        return 'Model may be too large for available GPUs. Try with more GPUs or a smaller model.';
      case 'backend_topology':
        return 'AISim cannot simulate this model on this GPU type.';
      case undefined:
        return 'AISim did not evaluate any configuration';
      default:
        return candidates.find(c => c.reason_category === mostCommon)?.reason || 'AISim found no configuration that qualifies';
    }
  }

  /**
   * Get default configuration when AI Configurator is unavailable
   * Uses simple heuristics based on GPU count
   */
  private getDefaultConfig(input: AIConfiguratorInput): AIConfiguratorConfig {
    // Simple heuristics for defaults
    const tensorParallel = Math.min(input.gpuCount, 8);

    return {
      tensorParallelDegree: tensorParallel,
      maxBatchSize: 256,
      gpuMemoryUtilization: 0.9,
      maxModelLen: 4096,
    };
  }

  /**
   * Get GPU type string from node labels
   * Normalizes different label formats to the names this service maps to AISim systems
   */
  normalizeGpuType(gpuProduct: string): string {
    // Common GPU product label values and their normalized names
    const normalizations: Record<string, string> = {
      'nvidia-a100-80gb': 'A100-80GB',
      'nvidia-a100-40gb': 'A100-40GB',
      'nvidia-a100-sxm4-80gb': 'A100-80GB',
      'nvidia-a100-sxm4-40gb': 'A100-40GB',
      'nvidia-a100-pcie-80gb': 'A100-80GB',
      'nvidia-a100-pcie-40gb': 'A100-40GB',
      'nvidia-h100-80gb': 'H100-80GB',
      'nvidia-h100-sxm5-80gb': 'H100-80GB',
      'nvidia-h100-pcie-80gb': 'H100-80GB',
      'nvidia-l40s': 'L40S',
      'nvidia-l40': 'L40',
      'nvidia-l4': 'L4',
      'nvidia-t4': 'T4',
      'nvidia-v100': 'V100',
      'nvidia-v100-32gb': 'V100-32GB',
      'nvidia-v100-16gb': 'V100-16GB',
      'tesla-t4': 'T4',
      'tesla-v100': 'V100',
    };

    const lowerProduct = gpuProduct.toLowerCase().replace(/\s+/g, '-');

    // Check exact match first
    if (normalizations[lowerProduct]) {
      return normalizations[lowerProduct];
    }

    // Try partial matches
    for (const [key, value] of Object.entries(normalizations)) {
      if (lowerProduct.includes(key.replace('nvidia-', ''))) {
        return value;
      }
    }

    // If no match, try to clean up the string
    // Remove "nvidia-" prefix and convert to uppercase
    let cleaned = gpuProduct
      .replace(/^nvidia[-\s]*/i, '')
      .replace(/[-\s]+/g, '-')
      .toUpperCase();

    // Common patterns: add memory suffix if detected
    const memoryMatch = cleaned.match(/(\d+)\s*GB/i);
    if (memoryMatch && !cleaned.includes('GB')) {
      cleaned = cleaned.replace(memoryMatch[0], '') + `-${memoryMatch[1]}GB`;
    }

    return cleaned || gpuProduct;
  }
}

// Export singleton instance
export const aiConfiguratorService = new AIConfiguratorService();
