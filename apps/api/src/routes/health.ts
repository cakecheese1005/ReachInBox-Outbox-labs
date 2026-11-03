import { Router } from 'express';
import { DEPENDENCIES, type LivenessResponse, type ReadinessResponse } from '@reachinbox/shared';
import { checkAll, checkDependency } from '../lib/health.js';
import { AppError } from '../middleware/errors.js';

export const healthRouter = Router();

/** Liveness: is the process up? Never touches dependencies. */
healthRouter.get('/', (_req, res) => {
  const body: LivenessResponse = {
    status: 'ok',
    service: 'api',
    uptimeSec: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  };
  res.json(body);
});

/** Readiness: can we serve traffic? 503 if any dependency is down. */
healthRouter.get('/ready', async (_req, res) => {
  const dependencies = await checkAll();
  const allUp = dependencies.every((d) => d.status === 'up');
  const body: ReadinessResponse = {
    status: allUp ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    dependencies,
  };
  res.status(allUp ? 200 : 503).json(body);
});

/** Single dependency: /health/postgres, /health/redis, /health/elasticsearch */
healthRouter.get('/:dependency', async (req, res) => {
  const name = DEPENDENCIES.find((d) => d === req.params.dependency);
  if (!name) {
    throw new AppError(
      404,
      'NOT_FOUND',
      `Unknown dependency. Use one of: ${DEPENDENCIES.join(', ')}`,
    );
  }
  const result = await checkDependency(name);
  res.status(result.status === 'up' ? 200 : 503).json(result);
});
