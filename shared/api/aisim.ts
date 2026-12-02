/**
 * AISim API
 */

import type { RequestFn } from './client';
import type {
  AISimInput,
  AISimResult,
  AISimStatus,
} from '../types';

export interface NormalizeGpuResponse {
  gpuProduct: string;
  normalized: string;
}

export interface AISimApi {
  /** Check if AISim is available */
  getStatus: () => Promise<AISimStatus>;

  /** Analyze model + GPU and get optimal configuration */
  analyze: (input: AISimInput) => Promise<AISimResult>;

  /** Normalize GPU product string to AISim format */
  normalizeGpu: (gpuProduct: string) => Promise<NormalizeGpuResponse>;
}

export function createAISimApi(request: RequestFn): AISimApi {
  return {
    getStatus: () => request<AISimStatus>('/aisim/status'),

    analyze: (input: AISimInput) =>
      request<AISimResult>('/aisim/analyze', {
        method: 'POST',
        body: JSON.stringify(input),
      }),

    normalizeGpu: (gpuProduct: string) =>
      request<NormalizeGpuResponse>('/aisim/normalize-gpu', {
        method: 'POST',
        body: JSON.stringify({ gpuProduct }),
      }),
  };
}
