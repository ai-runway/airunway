import { Hono } from 'hono';
import { z } from 'zod';
import { aisimService } from '../services/aisim';
import type { AISimInput } from '@airunway/shared';
import logger from '../lib/logger';

const aisim = new Hono();

/**
 * GET /api/aisim/status
 * Check if AISim is available on the system
 */
aisim.get('/status', async (c) => {
  logger.debug('Checking AISim status');
  const status = await aisimService.checkStatus();
  return c.json(status);
});

/**
 * POST /api/aisim/analyze
 * Analyze a model + GPU combination and return optimal configuration
 */
const analyzeSchema = z.object({
  modelId: z.string().min(1, 'Model ID is required'),
  gpuType: z.string().min(1, 'GPU type is required'),
  gpuCount: z.number().int().min(1, 'GPU count must be at least 1'),
  optimizeFor: z.enum(['throughput', 'latency']).optional(),
  maxLatencyMs: z.number().positive().optional(),
});

aisim.post('/analyze', async (c) => {
  const body = await c.req.json();

  const validation = analyzeSchema.safeParse(body);
  if (!validation.success) {
    const errors = validation.error.issues.map(e => `${e.path.join('.')}: ${e.message}`);
    logger.warn({ errors }, 'AISim analyze validation failed');
    return c.json(
      { error: { message: 'Invalid request', errors, statusCode: 400 } },
      400
    );
  }

  const input: AISimInput = validation.data;
  logger.info({ input }, 'AISim analyze request');

  const result = await aisimService.analyze(input);

  if (!result.success) {
    logger.warn({ result }, 'AISim analysis failed');
  }

  return c.json(result);
});

/**
 * POST /api/aisim/normalize-gpu
 * Normalize a GPU product string to AISim format
 */
aisim.post('/normalize-gpu', async (c) => {
  const body = await c.req.json();

  if (!body.gpuProduct || typeof body.gpuProduct !== 'string') {
    return c.json(
      { error: { message: 'gpuProduct string is required', statusCode: 400 } },
      400
    );
  }

  const normalized = aisimService.normalizeGpuType(body.gpuProduct);
  return c.json({ gpuProduct: body.gpuProduct, normalized });
});

export default aisim;
