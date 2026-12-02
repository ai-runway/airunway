import { useQuery, useMutation } from '@tanstack/react-query'
import { aisimApi, type AISimInput, type AISimResult, type AISimStatus } from '@/lib/api'

/**
 * Hook to check AISim availability status
 */
export function useAISimStatus() {
  return useQuery<AISimStatus>({
    queryKey: ['aisim-status'],
    queryFn: async () => {
      return await aisimApi.getStatus()
    },
    staleTime: 60 * 1000, // Cache for 1 minute
    retry: 1,
  })
}

/**
 * Hook to analyze a model + GPU combination and get optimal configuration
 */
export function useAISimAnalyze() {
  return useMutation<AISimResult, Error, AISimInput>({
    mutationFn: async (input: AISimInput) => {
      return await aisimApi.analyze(input)
    },
  })
}

/**
 * Hook to normalize GPU product string to AISim format
 */
export function useNormalizeGpu() {
  return useMutation<{ gpuProduct: string; normalized: string }, Error, string>({
    mutationFn: async (gpuProduct: string) => {
      return await aisimApi.normalizeGpu(gpuProduct)
    },
  })
}
