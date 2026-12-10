/**
 * Production implementation of `RulesEngine` from `../contracts.ts`.
 *
 * `evaluate()` is strictly pure and synchronous: no I/O, no clock reads, no mutation of `ctx`.
 */

import { Injectable } from '@nestjs/common';

import type { FactContext, RuleEvaluation, RulesEngine } from '../contracts.js';
import {
  DECISION_SEVERITY,
  REASON_NONE,
  type CompiledRule,
  type CompiledRuleset,
  type Decision,
  type NwEvent,
} from '../domain/models.js';
import { evalCondition } from './ast.js';
import { RuleCompiler } from './compiler.js';
import { FactResolver } from './facts.js';
import { FallbackLlmClient, type LlmClient } from './llm.js';

@Injectable()
export class RulesEngineImpl implements RulesEngine {
  private readonly compiler: RuleCompiler;

  constructor(llm?: LlmClient) {
    this.compiler = new RuleCompiler(llm ?? new FallbackLlmClient());
  }

  compileRuleset(ruleset: unknown, timeoutMs: number): Promise<CompiledRuleset> {
    return this.compiler.compileRuleset(ruleset, timeoutMs);
  }

  emptyRuleset(ruleset: unknown): CompiledRuleset {
    return this.compiler.emptyRuleset(ruleset);
  }

  evaluate(ruleset: CompiledRuleset, event: NwEvent, ctx: FactContext): RuleEvaluation {
    const resolver = new FactResolver(event, ctx);
    const lookup = (keyword: string) => resolver.lookup(keyword);

    const matched: CompiledRule[] = [];
    for (const rule of ruleset.ordered) {
      if (!rule.enabled) continue;
      if (evalCondition(rule.when, lookup)) {
        matched.push(rule);
        if (rule.stop) break;
      }
    }

    let decision: Decision;
    let reasonCodes: string[];
    let freeze = false;

    if (matched.length === 0) {
      decision = ruleset.defaultDecision;
      reasonCodes = [ruleset.defaultReason];
    } else {
      decision = matched[0].then.decision;
      for (const rule of matched) {
        if (DECISION_SEVERITY[rule.then.decision] > DECISION_SEVERITY[decision]) {
          decision = rule.then.decision;
        }
      }

      const seen = new Set<string>();
      const collected: string[] = [];
      for (const rule of matched) {
        const r = rule.then.reason;
        if (r !== REASON_NONE && !seen.has(r)) {
          seen.add(r);
          collected.push(r);
        }
      }
      reasonCodes = collected.length > 0 ? collected : [REASON_NONE];

      freeze =
        decision === 'DECLINE' &&
        matched.some((r) => r.then.decision === 'DECLINE' && r.then.freeze);
    }

    // Report facts for EVERY enabled rule in the live ruleset, even rules not reached
    // because an earlier stop rule matched.
    const facts = resolver.factsObject(ruleset.reportedFacts);

    return {
      decision,
      reasonCodes,
      matchedRules: matched.map((r) => r.id),
      freeze,
      facts,
    };
  }
}
