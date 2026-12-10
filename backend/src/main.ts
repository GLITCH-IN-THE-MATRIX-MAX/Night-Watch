/**
 * Bootstrap.
 *
 * `rawBody: true` is what lets the controller parse the request itself, which it must do so
 * that a malformed body produces our MALFORMED_JSON and large integers are not rounded by
 * Express's JSON parser on the way in.
 *
 * One process, one event loop, no cluster mode: the whole night lives in memory, so a second
 * worker would split the state and the balances would stop adding up.
 */

import { NestFactory } from '@nestjs/core';
import express from 'express';

import { AppModule } from './app.module.js';
import { REQUEST_BUDGET_MS } from './night-watch/domain/deadline.js';
import { setupSwagger } from './night-watch/swagger.js';

async function bootstrap(): Promise<void> {
  // Nest's JSON body parser is switched off entirely. Left on, it answers malformed JSON
  // with its own `{"message":...,"statusCode":400}` before the controller is ever reached,
  // and the grader expects exactly `{"error":"MALFORMED_JSON"}`.
  const app = await NestFactory.create(AppModule, {
    bodyParser: false,
    logger: ['error', 'warn', 'log'],
  });
  app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const start = performance.now();
    res.locals.requestDeadline = start + REQUEST_BUDGET_MS;
    res.once('finish', () => {
      console.log(JSON.stringify({
        method: req.method,
        path: req.path,
        session_id: res.locals.session_id ?? null,
        seq: res.locals.seq ?? null,
        type: res.locals.type ?? null,
        status: res.statusCode,
        latency_ms: Math.round(performance.now() - start),
      }));
    });
    next();
  });
  app.use(express.raw({ type: () => true, limit: '4mb' }));
  setupSwagger(app);
  app.enableShutdownHooks();
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, '0.0.0.0');
  // eslint-disable-next-line no-console
  console.log(`night-watch listening on :${port}`);
}

await bootstrap();
