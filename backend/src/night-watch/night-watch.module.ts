import { Module } from '@nestjs/common';

import type { RulesEngine } from './contracts.js';
import { DecideController } from './decide.controller.js';
import { SessionManager } from './engine/session-manager.js';
import { FallbackLlmClient, type LlmClient } from './rules/llm.js';
import { RulesEngineImpl } from './rules/rules-engine.js';

export const RULES_ENGINE = Symbol('RULES_ENGINE');

@Module({
  controllers: [DecideController],
  providers: [
    { provide: FallbackLlmClient, useFactory: () => new FallbackLlmClient() },
    {
      provide: RULES_ENGINE,
      useFactory: (llm: LlmClient) => new RulesEngineImpl(llm),
      inject: [FallbackLlmClient],
    },
    {
      provide: SessionManager,
      useFactory: (rules: RulesEngine) => new SessionManager(rules),
      inject: [RULES_ENGINE],
    },
  ],
  exports: [SessionManager],
})
export class NightWatchModule {}
