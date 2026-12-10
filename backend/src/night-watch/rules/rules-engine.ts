import type { FactContext, RuleEvaluation, RulesEngine } from '../contracts.js';
import {
  DECISION_SEVERITY,
  REASON_NONE,
  type CompiledRuleset,
  type Decision,
  type NwEvent,
} from '../domain/models.js';
import { evaluateCondition } from './ast.js';
import { emptyCompiledRuleset, RuleCompiler } from './compiler.js';
import { FactResolver } from './facts.js';
import { configuredProviders, type RuleTextProvider } from './llm.js';

export class RulesEngineImpl implements RulesEngine {
  private readonly compiler: RuleCompiler;

  constructor(providers: readonly RuleTextProvider[] = configuredProviders()) {
    this.compiler = new RuleCompiler(providers);
  }

  compileRuleset(
    ruleset: unknown,
    timeoutMs: number,
  ): Promise<CompiledRuleset> {
    return this.compiler.compileRuleset(ruleset, timeoutMs);
  }

  emptyRuleset(ruleset: unknown): CompiledRuleset {
    return emptyCompiledRuleset(ruleset);
  }

  evaluate(
    ruleset: CompiledRuleset,
    event: NwEvent,
    ctx: FactContext,
  ): RuleEvaluation {
    const resolver = new FactResolver(event, ctx);
    const facts = resolver.factsObject(ruleset.reportedFacts);
    const matchedRules: string[] = [];
    const reasons = new Set<string>();
    let strongest: Decision | undefined;
    let matchedFreeze = false;

    for (const rule of ruleset.ordered) {
      if (!evaluateCondition(rule.when, (keyword) => resolver.lookup(keyword)))
        continue;
      matchedRules.push(rule.id);
      const { decision, reason, freeze } = rule.then;
      if (
        strongest === undefined ||
        DECISION_SEVERITY[decision] > DECISION_SEVERITY[strongest]
      ) {
        strongest = decision;
      }
      if (reason !== REASON_NONE) reasons.add(reason);
      if (decision === 'DECLINE' && freeze) matchedFreeze = true;
      if (rule.stop) break;
    }

    if (strongest === undefined) {
      return {
        decision: ruleset.defaultDecision,
        reasonCodes: [ruleset.defaultReason],
        matchedRules,
        freeze: false,
        facts,
      };
    }
    return {
      decision: strongest,
      reasonCodes: reasons.size ? [...reasons] : [REASON_NONE],
      matchedRules,
      freeze: strongest === 'DECLINE' && matchedFreeze,
      facts,
    };
  }
}
