// HTTP API. Every route is a thin wrapper around DashboardService.

import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { CheckRequest } from '../../shared/types.js';
import { DashboardService, UserError } from './service.js';

export function createApp(service: DashboardService): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  app.get('/healthz', (_req, res) => {
    res.send('ok');
  });

  // Writes must be JSON requests. A browser cannot send those from another site
  // without a CORS preflight, which this server never answers, so a page elsewhere
  // cannot tick boxes or start runs through a signed-in user's browser.
  app.use('/api', (req, _res, next) => {
    const json = /^application\/json\b/i.test(req.headers['content-type'] ?? '');
    if (req.method !== 'GET' && req.method !== 'HEAD' && !json) throw new UserError('Send application/json', 415);
    next();
  });

  app.get('/api/snapshot', async (req, res) => {
    res.json(await service.snapshot(req.query.refresh === '1'));
  });

  app.post('/api/check', async (req, res) => {
    const body = req.body as Partial<CheckRequest> | undefined;
    if (!body || !Array.isArray(body.ids) || !body.ids.every((id) => typeof id === 'string')) {
      throw new UserError('Expected { ids: string[], checked?: boolean }');
    }
    res.json(await service.check(body.ids, body.checked !== false));
  });

  app.get('/api/runners/:id', async (req, res) => {
    res.json(await service.runnerStatus(req.params.id));
  });

  app.post('/api/runners/:id/run', async (req, res) => {
    res.json(await service.runRunner(req.params.id));
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = error instanceof UserError ? error.status : 502;
    const message = error instanceof Error ? error.message : String(error);
    if (!(error instanceof UserError)) console.error(message);
    res.status(status).json({ error: message });
  });

  return app;
}
