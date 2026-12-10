/**
 * The only two endpoints the grader calls.
 *
 * The body is parsed here, by hand, from the raw buffer. Letting Nest or Express parse it
 * would mean a malformed body produced their 400 rather than our
 * `{"error":"MALFORMED_JSON"}`, and would round any integer above 2^53 on the way in.
 */

import { Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { REQUEST_BUDGET_MS } from './domain/deadline.js';
import { ApiError, MALFORMED_JSON } from './domain/errors.js';
import { MalformedJsonError, parseLossless, serialiseBody } from './domain/json.js';
import type { StoredResponse } from './domain/models.js';
import { SessionManager } from './engine/session-manager.js';
import { validateEvent } from './validation/validator.js';

@Controller()
export class DecideController {
  constructor(private readonly sessions: SessionManager) {}

  @Get('health')
  @HttpCode(200)
  health(): { status: string } {
    return { status: 'ok' };
  }

  @Post('decide')
  async decide(@Req() request: Request, @Res() response: Response): Promise<void> {
    const deadline = typeof response.locals.requestDeadline === 'number'
      ? response.locals.requestDeadline
      : performance.now() + REQUEST_BUDGET_MS;
    let status = 200;
    let body: unknown;

    try {
      // `express.raw` leaves the untouched bytes on req.body.
      const raw = request.body;
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : '';
      const parsed = parseLossless(text);
      if (parsed !== null && typeof parsed === 'object') {
        const envelope = parsed as Record<string, unknown>;
        if (typeof envelope.session_id === 'string') response.locals.session_id = envelope.session_id;
        if (typeof envelope.seq === 'number') response.locals.seq = envelope.seq;
        if (typeof envelope.type === 'string') response.locals.type = envelope.type;
      }

      const event = validateEvent(parsed);
      const answer: StoredResponse = await this.sessions.handle(event, deadline);
      status = answer.status;
      body = answer.body;
    } catch (error) {
      if (error instanceof MalformedJsonError) {
        status = 400;
        body = { error: MALFORMED_JSON };
      } else if (error instanceof ApiError) {
        status = error.status;
        body = error.body();
      } else {
        // An unexpected failure still has to be JSON: any non-JSON reply fails every check
        // on the event, and at least the night's state stays consistent.
        status = 500;
        body = { error: 'INTERNAL' };
      }
    }

    // Serialised by hand so a bigint balance_after survives as an exact integer.
    response.status(status).type('application/json').send(serialiseBody(body));
  }
}
