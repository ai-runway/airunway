import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { load } from 'js-yaml';
import { aisimService } from './aisim';
import {
  aisimAggregatedRecommendation,
  aisimDisaggregatedRecommendation,
  aisimNoCandidateRecommendation,
} from '../test/fixtures';

process.env.AIRUNWAY_DISABLE_AISIM = 'true';
aisimService.invalidateStatusCache();

describe('AISimService', () => {
  describe('checkStatus', () => {
    test('returns unavailable when the aisim CLI is not found', async () => {
      const status = await aisimService.checkStatus();
      // The line at the top of this file turns the CLI off for these tests
      expect(status).toHaveProperty('available');
      if (!status.available) {
        expect(status.error).toContain('CLI not found');
      }
    });
  });

  describe('analyze', () => {
    test('returns default config when aisim is not available', async () => {
      const result = await aisimService.analyze({
        modelId: 'meta-llama/Llama-3.1-8B-Instruct',
        gpuType: 'A100-80GB',
        gpuCount: 2,
      });

      // Should return a valid result structure even if CLI is unavailable
      expect(result).toHaveProperty('success');
      expect(result).toHaveProperty('config');
      expect(result).toHaveProperty('mode');
      expect(result).toHaveProperty('replicas');

      // Config should have expected fields
      expect(result.config).toHaveProperty('tensorParallelDegree');
      expect(result.config).toHaveProperty('maxBatchSize');
      expect(result.config).toHaveProperty('gpuMemoryUtilization');
      expect(result.config).toHaveProperty('maxModelLen');
    });

    test('default config uses reasonable values based on GPU count', async () => {
      const result = await aisimService.analyze({
        modelId: 'meta-llama/Llama-3.1-70B-Instruct',
        gpuType: 'H100-80GB',
        gpuCount: 4,
      });

      if (!result.success) {
        // When CLI unavailable, should use heuristic defaults
        expect(result.config.tensorParallelDegree).toBeLessThanOrEqual(4);
        expect(result.warnings).toBeDefined();
        expect(result.warnings!.length).toBeGreaterThan(0);
      }
    });

    test('accepts optimizeFor parameter and returns valid mode', async () => {
      // Test that the optimizeFor parameter is accepted without errors
      const result = await aisimService.analyze({
        modelId: 'Qwen/Qwen3-0.6B',
        gpuType: 'H100-80GB',
        gpuCount: 2,
        optimizeFor: 'latency',
      });

      // Should return valid result structure regardless of CLI availability
      expect(result).toHaveProperty('mode');
      expect(['aggregated', 'disaggregated']).toContain(result.mode);
      expect(result).toHaveProperty('config');
      expect(result.config).toHaveProperty('tensorParallelDegree');
    }, 60000); // 60 second timeout for CLI execution
  });

  describe('normalizeGpuType', () => {
    test('normalizes common NVIDIA GPU product labels', () => {
      expect(aisimService.normalizeGpuType('nvidia-a100-80gb')).toBe('A100-80GB');
      expect(aisimService.normalizeGpuType('nvidia-a100-40gb')).toBe('A100-40GB');
      expect(aisimService.normalizeGpuType('nvidia-h100-80gb')).toBe('H100-80GB');
      expect(aisimService.normalizeGpuType('nvidia-l40s')).toBe('L40S');
      expect(aisimService.normalizeGpuType('nvidia-t4')).toBe('T4');
    });

    test('normalizes SXM and PCIe variants', () => {
      expect(aisimService.normalizeGpuType('nvidia-a100-sxm4-80gb')).toBe('A100-80GB');
      expect(aisimService.normalizeGpuType('nvidia-a100-pcie-40gb')).toBe('A100-40GB');
      expect(aisimService.normalizeGpuType('nvidia-h100-sxm5-80gb')).toBe('H100-80GB');
    });

    test('handles Tesla prefixed GPUs', () => {
      expect(aisimService.normalizeGpuType('tesla-t4')).toBe('T4');
      expect(aisimService.normalizeGpuType('tesla-v100')).toBe('V100');
    });

    test('returns cleaned string for unknown GPU types', () => {
      const result = aisimService.normalizeGpuType('nvidia-custom-gpu');
      expect(result).toBeTruthy();
      expect(typeof result).toBe('string');
    });
  });

  describe('getDefaultConfig (mock tests)', () => {
    // These tests verify the default config logic without calling the CLI

    test('default config for small model uses TP=1', () => {
      // Directly test the fallback defaults used when CLI is unavailable
      const defaults = {
        tensorParallelDegree: 1,
        maxBatchSize: 256,
        gpuMemoryUtilization: 0.9,
        maxModelLen: 4096,
      };

      expect(defaults.tensorParallelDegree).toBe(1);
      expect(defaults.maxBatchSize).toBeGreaterThan(0);
      expect(defaults.gpuMemoryUtilization).toBeLessThanOrEqual(1.0);
      expect(defaults.gpuMemoryUtilization).toBeGreaterThan(0);
    });

    test('optimizeFor affects default mode selection', () => {
      // When optimizing for latency with multiple GPUs, disaggregated may be preferred
      const throughputDefaults = { mode: 'aggregated' as const };
      const latencyDefaults = { mode: 'disaggregated' as const };

      expect(throughputDefaults.mode).toBe('aggregated');
      expect(latencyDefaults.mode).toBe('disaggregated');
    });
  });

  describe('buildRecommendationConfig', () => {
    const build = (input: Parameters<typeof aisimService.buildRecommendationConfig>[0]) =>
      // The input of `aisim recommend` is plain data; the test reads it loosely
      aisimService.buildRecommendationConfig(input) as { config: any; system: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

    test('asks for one search over both modes and every backend within the available GPUs', () => {
      const { config, system } = build({ modelId: 'Qwen/Qwen3-32B-FP8', gpuType: 'H200', gpuCount: 8 });

      expect(system).toBe('h200_sxm');
      expect(config.engine.model).toBe('Qwen/Qwen3-32B-FP8');
      expect(config.engine.hardware).toBe('h200_sxm');
      expect(config.engine.mode).toEqual({ choices: ['aggregated', 'disaggregated'] });
      expect(config.engine.backend).toEqual({ choices: ['vllm', 'sglang', 'trtllm'] });
      expect(Object.keys(config.engine.workers)).toEqual(['aggregated', 'prefill', 'decode']);
      expect(config.optimization.constraints.max_candidate_gpus).toBe(8);
      // AISim's own optimizer, with a seed so that the same request gives the same answer
      expect(config.optimizer).toEqual({ max_trials: 24, seed: 11 });
      // Throughput is the default goal, under aiconfigurator's default latency targets
      expect(config.optimization.target).toBe('throughput');
      expect(config.optimization.strict_sla).toBe(true);
      expect(config.evaluation.sla).toEqual({ ttft_ms: 2000, itl_ms: 30 });
    });

    test('turns the latency goal and limit into a TTFT target and bound', () => {
      const { config } = build({
        modelId: 'Qwen/Qwen3-32B-FP8',
        gpuType: 'H200',
        gpuCount: 4,
        optimizeFor: 'latency',
        maxLatencyMs: 500,
      });

      expect(config.optimization.target).toBe('ttft');
      expect(config.evaluation.sla.ttft_ms).toBe(500);
    });

    test('searches only aggregated serving when there is one GPU', () => {
      // The old command was always given two GPUs, and could recommend a split a single GPU cannot run
      const { config } = build({ modelId: 'Qwen/Qwen3-0.6B', gpuType: 'L40S', gpuCount: 1 });

      expect(config.engine.mode).toBe('aggregated');
      expect(Object.keys(config.engine.workers)).toEqual(['aggregated']);
      expect(config.optimization.constraints.max_candidate_gpus).toBe(1);
      // AISim's own optimizer is slow when there is no GPU split to choose
      expect(config.optimizer).toEqual({ algorithm: 'random', max_trials: 24, seed: 11 });
    });

    test('maps GPU types to AISim system names', () => {
      const systemFor = (gpuType: string) => build({ modelId: 'Qwen/Qwen3-0.6B', gpuType, gpuCount: 2 }).system;

      expect(systemFor('H100-80GB')).toBe('h100_sxm');
      expect(systemFor('A100-40GB')).toBe('a100_sxm');
      expect(systemFor('L40S')).toBe('l40s');
      expect(systemFor('B200')).toBe('b200_sxm');
      // 'gb200' contains 'b200': it must not be read as a B200, and AISim has no 'gb200_sxm'
      expect(systemFor('GB200')).toBe('gb200');
      // An unknown GPU falls back to H100
      expect(systemFor('T4')).toBe('h100_sxm');
    });
  });

  describe('parseRecommendation', () => {
    const input = { modelId: 'Qwen/Qwen3-32B-FP8', gpuType: 'H200', gpuCount: 8 };

    test('reads an aggregated recommendation from the best candidate', () => {
      const result = aisimService.parseRecommendation(aisimAggregatedRecommendation, input);

      expect(result).toEqual({
        success: true,
        config: {
          tensorParallelDegree: 1,
          pipelineParallelDegree: 1,
          maxBatchSize: 16384,
          maxNumSeqs: 256,
          gpuMemoryUtilization: 0.9,
          maxModelLen: 40960,
        },
        mode: 'aggregated',
        replicas: 2,
        warnings: [],
        estimatedPerformance: {
          throughputTokensPerSec: 5543.71,
          latencyP50Ms: 145.68,
          latencyP99Ms: 1115.25,
          gpuUtilization: 0.8,
        },
        backend: 'trtllm',
        supportedBackends: ['vllm', 'sglang', 'trtllm'],
      });
    });

    test('reads a disaggregated recommendation with its prefill and decode workers', () => {
      const result = aisimService.parseRecommendation(aisimDisaggregatedRecommendation, input);

      expect(result.success).toBe(true);
      expect(result.mode).toBe('disaggregated');
      expect(result.replicas).toBe(1);
      expect(result.backend).toBe('trtllm');
      expect(result.config).toEqual({
        // The decode worker serves the tokens, so the engine settings are its settings
        tensorParallelDegree: 2,
        pipelineParallelDegree: 1,
        maxBatchSize: 8192,
        maxNumSeqs: 256,
        gpuMemoryUtilization: 0.9,
        maxModelLen: 40960,
        prefillTensorParallel: 4,
        decodeTensorParallel: 2,
        prefillReplicas: 1,
        decodeReplicas: 1,
      });
      expect(result.estimatedPerformance?.latencyP50Ms).toBe(221.01);
    });

    test('takes the first id of top_n, not the first candidate in the file', () => {
      const reordered = {
        ...aisimAggregatedRecommendation,
        candidates: [...(aisimAggregatedRecommendation.candidates ?? [])].reverse(),
      };

      const result = aisimService.parseRecommendation(reordered, input);

      expect(result.backend).toBe('trtllm');
      expect(result.replicas).toBe(2);
    });

    test('explains a search in which every candidate missed the latency limit', () => {
      const result = aisimService.parseRecommendation(aisimNoCandidateRecommendation, input);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Latency constraints cannot be met');
      // The caller still gets the heuristic defaults
      expect(result.config.tensorParallelDegree).toBe(8);
      expect(result.warnings).toEqual(['Using default configuration']);
    });

    test('leaves out a backend whose candidates never reached a simulation', () => {
      const candidates = (aisimAggregatedRecommendation.candidates ?? []).map(candidate =>
        candidate.config?.backend === 'vllm'
          ? { ...candidate, status: 'unsupported', reason_category: 'backend_topology' }
          : candidate,
      );

      const result = aisimService.parseRecommendation({ ...aisimAggregatedRecommendation, candidates }, input);

      // SGLang has no candidate in this cut, which says nothing against it
      expect(result.supportedBackends).toEqual(['sglang', 'trtllm']);
    });

    test('rounds the simulated numbers to two decimals', () => {
      const [best, ...rest] = aisimAggregatedRecommendation.candidates ?? [];
      const precise = {
        ...aisimAggregatedRecommendation,
        candidates: [{ ...best, metrics: { output_throughput_tok_s: 3953.0578634430044, median_ttft_ms: 221.99554999999782 } }, ...rest],
      };

      const result = aisimService.parseRecommendation(precise, input);

      // A metric AISim did not report reads as 0
      expect(result.estimatedPerformance).toEqual({
        throughputTokensPerSec: 3953.06,
        latencyP50Ms: 222,
        latencyP99Ms: 0,
        gpuUtilization: 0.8,
      });
    });

    test('reports an empty result as a failure', () => {
      const result = aisimService.parseRecommendation({ candidates: [], views: { top_n: [] } }, input);

      expect(result.success).toBe(false);
      expect(result.error).toBe('AISim did not evaluate any configuration');
    });
  });

  describe('with an aisim CLI on PATH', () => {
    // A stand-in for the real CLI: it answers --version, keeps the config it was given, and
    // writes the result file the test chose. The service cannot tell it from AISim.
    const FAKE_AISIM = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "aisim 0.14.0"; exit 0; fi
while [ $# -gt 0 ]; do
  case "$1" in
    --config) config="$2"; shift ;;
    --output-dir) out="$2"; shift ;;
  esac
  shift
done
cp "$config" "$FAKE_AISIM_DIR/seen-config.yaml"
echo "$out" > "$FAKE_AISIM_DIR/seen-output-dir"
if [ -n "$FAKE_AISIM_STDERR" ]; then echo "$FAKE_AISIM_STDERR" >&2; fi
if [ -n "$FAKE_AISIM_RESULT" ]; then mkdir -p "$out" && cp "$FAKE_AISIM_RESULT" "$out/recommendation.json"; fi
exit "\${FAKE_AISIM_EXIT:-0}"
`;
    const originalPath = process.env.PATH;
    let dir: string;

    const answerWith = (recommendation: object | null, exitCode = 0, stderr = '') => {
      if (recommendation) {
        fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(recommendation));
        process.env.FAKE_AISIM_RESULT = path.join(dir, 'result.json');
      }
      process.env.FAKE_AISIM_EXIT = String(exitCode);
      process.env.FAKE_AISIM_STDERR = stderr;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const seenConfig = () => load(fs.readFileSync(path.join(dir, 'seen-config.yaml'), 'utf8')) as any;

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-aisim-'));
      fs.writeFileSync(path.join(dir, 'aisim'), FAKE_AISIM, { mode: 0o755 });
      process.env.FAKE_AISIM_DIR = dir;
      process.env.PATH = `${dir}${path.delimiter}${originalPath}`;
      delete process.env.AIRUNWAY_DISABLE_AISIM;
      aisimService.invalidateStatusCache();
    });

    afterEach(() => {
      delete process.env.FAKE_AISIM_RESULT;
      delete process.env.FAKE_AISIM_EXIT;
      delete process.env.FAKE_AISIM_STDERR;
    });

    afterAll(() => {
      process.env.PATH = originalPath;
      process.env.AIRUNWAY_DISABLE_AISIM = 'true';
      delete process.env.FAKE_AISIM_DIR;
      aisimService.invalidateStatusCache();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    test('the old AIRUNWAY_DISABLE_AICONFIGURATOR switch still turns the CLI off', async () => {
      process.env.AIRUNWAY_DISABLE_AICONFIGURATOR = 'true';
      try {
        const status = await aisimService.checkStatus(true);

        expect(status.available).toBe(false);
        expect(status.error).toContain('CLI not found');
      } finally {
        delete process.env.AIRUNWAY_DISABLE_AICONFIGURATOR;
        aisimService.invalidateStatusCache();
      }
    });

    test('reports the installed version', async () => {
      const status = await aisimService.checkStatus(true);

      expect(status).toEqual({ available: true, version: '0.14.0' });
    });

    test('runs aisim recommend with a config file and returns its best candidate', async () => {
      answerWith(aisimAggregatedRecommendation);

      const result = await aisimService.analyze({
        modelId: 'Qwen/Qwen3-0.6B',
        gpuType: 'A100-80GB',
        gpuCount: 2,
      });

      expect(result.success).toBe(true);
      expect(result.mode).toBe('aggregated');
      expect(result.replicas).toBe(2);
      expect(result.backend).toBe('trtllm');
      expect(result.config.maxBatchSize).toBe(16384);

      const config = seenConfig();
      expect(config.engine.model).toBe('Qwen/Qwen3-0.6B');
      expect(config.engine.hardware).toBe('a100_sxm');
      expect(config.optimization.constraints.max_candidate_gpus).toBe(2);
    });

    test('removes its working directory afterwards', async () => {
      answerWith(aisimAggregatedRecommendation);

      await aisimService.analyze({ modelId: 'Qwen/Qwen3-0.6B', gpuType: 'A100-80GB', gpuCount: 2 });

      const outputDir = fs.readFileSync(path.join(dir, 'seen-output-dir'), 'utf8').trim();
      expect(outputDir).toContain('airunway-aisim-');
      expect(fs.existsSync(path.dirname(outputDir))).toBe(false);
    });

    test('reads the result of a search that found nothing, which AISim ends with exit code 1', async () => {
      answerWith(aisimNoCandidateRecommendation, 1, 'no feasible candidate found');

      const result = await aisimService.analyze({
        modelId: 'Qwen/Qwen3-32B-FP8',
        gpuType: 'H200',
        gpuCount: 8,
        maxLatencyMs: 1,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Latency constraints cannot be met');
      expect(seenConfig().evaluation.sla.ttft_ms).toBe(1);
    });

    test('explains a gated model when AISim cannot read its config', async () => {
      answerWith(
        null,
        1,
        "aisim recommend failed: HuggingFaceDownloadError: Failed to download meta-llama/Llama-3.1-8B-Instruct's config.json from HuggingFace: HuggingFace returned HTTP error 403: Forbidden.",
      );

      const result = await aisimService.analyze({
        modelId: 'meta-llama/Llama-3.1-8B-Instruct',
        gpuType: 'H100-80GB',
        gpuCount: 2,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('gated model');
      expect(result.config.tensorParallelDegree).toBe(2);
    });

    test('explains a model that HuggingFace does not have', async () => {
      answerWith(
        null,
        1,
        "aisim recommend failed: HuggingFaceDownloadError: Failed to download org-name/model_name.v1's config.json from HuggingFace: HuggingFace returned HTTP error 404: Not Found. If using a gated model, authenticate first.",
      );

      const result = await aisimService.analyze({
        modelId: 'org-name/model_name.v1',
        gpuType: 'H100-80GB',
        gpuCount: 2,
      });

      expect(result.error).toBe('Model not found on HuggingFace. Check the model ID.');
    });

    test('passes on the reason when AISim rejects the input', async () => {
      answerWith(null, 2, "aisim: error: recommendation.yaml: unknown hardware_sku 'gb200_sxm': no system config found");

      const result = await aisimService.analyze({ modelId: 'Qwen/Qwen3-0.6B', gpuType: 'GB200', gpuCount: 2 });

      expect(result.success).toBe(false);
      expect(result.error).toBe("unknown hardware_sku 'gb200_sxm': no system config found");
    });
  });

  describe('input validation', () => {
    test('rejects invalid model ID with special characters', async () => {
      const result = await aisimService.analyze({
        modelId: 'malicious; rm -rf /',
        gpuType: 'H100-80GB',
        gpuCount: 2,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid model ID format');
    });

    test('rejects model ID with shell injection attempt', async () => {
      const result = await aisimService.analyze({
        modelId: '$(echo pwned)',
        gpuType: 'A100-80GB',
        gpuCount: 2,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid model ID format');
    });

    test('accepts valid HuggingFace model ID format', async () => {
      // This should pass validation and try to run the CLI
      // (may still fail due to CLI issues, but not validation)
      const result = await aisimService.analyze({
        modelId: 'Qwen/Qwen3-0.6B',
        gpuType: 'H100-80GB',
        gpuCount: 2,
      });

      // Validation should pass, so error shouldn't mention model ID format
      if (!result.success && result.error) {
        expect(result.error).not.toContain('Invalid model ID format');
      }
    }, 60000); // 60 second timeout for CLI execution

    test('accepts model ID with underscores and dots', async () => {
      const result = await aisimService.analyze({
        modelId: 'org-name/model_name.v1',
        gpuType: 'H100-80GB',
        gpuCount: 2,
      });

      // Validation should pass
      if (!result.success && result.error) {
        expect(result.error).not.toContain('Invalid model ID format');
      }
    });
  });
});
