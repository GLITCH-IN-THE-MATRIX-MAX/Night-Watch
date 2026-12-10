/**
 * Wiring.
 *
 * The rules engine is injected through the `RulesEngine` token so the engine half can run
 * against the stub until the rules half lands. Swapping to the real implementation is a
 * one-line change here and nowhere else.
 */

import { Module } from '@nestjs/common';

import { StubRulesEngine, type RulesEngine } from './contracts.js';
import { DecideController } from './decide.controller.js';
import { SessionManager } from './engine/session-manager.js';

export const RULES_ENGINE = Symbol('RULES_ENGINE');

@Module({
  controllers: [DecideController],
  providers: [
    { provide: RULES_ENGINE, useClass: StubRulesEngine },
    {
      provide: SessionManager,
      useFactory: (rules: RulesEngine) => new SessionManager(rules),
      inject: [RULES_ENGINE],
    },
  ],
  exports: [SessionManager],
})
export class NightWatchModule {}
