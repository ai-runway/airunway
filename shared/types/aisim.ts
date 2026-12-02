/**
 * NVIDIA AISim types for optimal inference configuration.
 * The recommendation comes from AISim, the successor of AI Configurator.
 */

/**
 * Optimization target for AISim
 */
export type OptimizationTarget = 'throughput' | 'latency';

/**
 * Input parameters for AISim analysis
 */
export interface AISimInput {
  modelId: string;           // HuggingFace model ID
  gpuType: string;           // e.g., "A100-80GB", "H100"
  gpuCount: number;          // Number of GPUs available
  optimizeFor?: OptimizationTarget; // What to optimize for (default: throughput)
  maxLatencyMs?: number;     // Time-to-first-token limit in ms (optional)
}

/**
 * Recommended configuration from AISim
 */
export interface AISimConfig {
  tensorParallelDegree: number;
  pipelineParallelDegree?: number;
  maxBatchSize: number;          // Tokens per engine batch (max-num-batched-tokens)
  maxNumSeqs?: number;           // Sequences in flight per engine (max-num-seqs)
  gpuMemoryUtilization: number;  // 0.0 - 1.0
  maxModelLen: number;           // Context length
  quantization?: 'fp16' | 'fp8' | 'int8' | 'int4' | 'auto';
  // Disaggregated mode config
  prefillTensorParallel?: number;
  decodeTensorParallel?: number;
  prefillReplicas?: number;
  decodeReplicas?: number;
}

/**
 * Estimated performance metrics from AISim
 */
export interface AISimPerformance {
  throughputTokensPerSec: number;
  latencyP50Ms: number;
  latencyP99Ms: number;
  gpuUtilization: number;  // 0.0 - 1.0 (a fixed placeholder: AISim does not report it)
}

/**
 * Supported backend/engine type
 */
export type AISimBackend = 'vllm' | 'sglang' | 'trtllm';

/**
 * Full result from AISim analysis
 */
export interface AISimResult {
  success: boolean;
  config: AISimConfig;
  estimatedPerformance?: AISimPerformance;
  mode: 'aggregated' | 'disaggregated';
  replicas: number;
  warnings?: string[];
  error?: string;
  // Backend information
  backend?: AISimBackend;
  supportedBackends?: AISimBackend[];
}

/**
 * Status of AISim availability
 */
export interface AISimStatus {
  available: boolean;
  version?: string;
  error?: string;
  /** True when AI Runway is running inside a Kubernetes cluster (AISim not applicable) */
  runningInCluster?: boolean;
}
