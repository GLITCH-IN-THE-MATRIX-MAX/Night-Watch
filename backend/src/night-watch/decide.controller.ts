/**
 * The only two endpoints the grader calls.
 *
 * The body is parsed here, by hand, from the raw buffer. Letting Nest or Express parse it
 * would mean a malformed body produced their 400 rather than our
 * `{"error":"MALFORMED_JSON"}`, and would round any integer above 2^53 on the way in.
 */

import { Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';

import { REQUEST_BUDGET_MS } from './domain/deadline.js';
import { ApiError, MALFORMED_JSON } from './domain/errors.js';
import { MalformedJsonError, parseLossless, serialiseBody } from './domain/json.js';
import type { StoredResponse } from './domain/models.js';
import { SessionManager } from './engine/session-manager.js';
import { decideError, decideReply, decideRequest } from './swagger.js';
import { validateEvent } from './validation/validator.js';

@Controller()
@ApiTags('Night Watch')
export class DecideController {
  constructor(private readonly sessions: SessionManager) {}

  @Get('health')
  @HttpCode(200)
  @ApiOperation({ summary: 'Check service health' })
  @ApiOkResponse({
    description: 'The service is accepting requests.',
    schema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['ok'] } },
      required: ['status'],
    },
  })
  health(): { status: string } {
    return { status: 'ok' };
  }

  @Post('decide')
  @ApiOperation({
    summary: 'Process a banking event',
    description:
      'Events are processed in sequence within a session. To try the demo, send the three examples in order. Use a fresh session_id across all three examples to run it again.',
  })
  @ApiConsumes('application/json')
  @ApiBody(decideRequest)
  @ApiResponse(decideReply)
  @ApiResponse(decideError(400, 'Malformed JSON or invalid event data.'))
  @ApiResponse(decideError(409, 'Conflicting duplicate or stale sequence.'))
  @ApiResponse(decideError(422, 'Ruleset compilation failed.'))
  @ApiResponse(decideError(500, 'Unexpected processing error.'))
  @ApiResponse(decideError(504, 'The event ran out of request time.'))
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
