/* oxlint-disable unicorn/no-thenable -- The verified rule schema uses a non-callable then outcome. */

import { createHash } from 'node:crypto';
import { CompilationFailedError } from '../domain/errors.js';
import { isJsonInteger, parseLossless, toBigInt } from '../domain/json.js';
import {
  DECISIONS,
  FRAUD_REASONS,
  NUMERIC_OPS,
  OPERATORS,
  REASON_NONE,
  type CompiledRule,
  type CompiledRuleset,
  type Condition,
  type Decision,
  type Operator,
  type RuleSemantics,
} from '../domain/models.js';
import { collectConditionFacts } from './ast.js';
import { isReportable } from './keywords.js';
import {
  generateValidated,
  providerOrder,
  type RuleTextProvider,
} from './llm.js';
import { RULE_COMPILER_PROMPT } from './prompt.js';

interface WireRule {
  readonly id: string;
  readonly priority: number | bigint;
  readonly enabled: boolean;
  readonly text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDecision(value: unknown): value is Decision {
  return typeof value === 'string' && DECISIONS.has(value);
}

function isReason(value: unknown): value is string {
  return typeof value === 'string' && FRAUD_REASONS.has(value);
}

export function emptyCompiledRuleset(value: unknown): CompiledRuleset {
  const shell = isRecord(value) ? value : {};
  const fallback = isRecord(shell.default) ? shell.default : {};
  return {
    version: typeof shell.version === 'string' ? shell.version : '',
    defaultDecision: isDecision(fallback.decision)
      ? fallback.decision
      : 'APPROVE',
    defaultReason: isReason(fallback.reason) ? fallback.reason : REASON_NONE,
    rules: [],
    ordered: [],
    reportedFacts: [],
    referencedFacts: new Set(),
  };
}

function readWireRule(value: unknown): WireRule {
  if (!isRecord(value)) throw new Error('Expected a rule object');
  const { id, priority, enabled, text } = value;
  if (
    typeof id !== 'string' ||
    !isJsonInteger(priority) ||
    typeof enabled !== 'boolean' ||
    typeof text !== 'string'
  ) {
    throw new Error(
      'Expected a rule id, integer priority, boolean enabled and text',
    );
  }
  return { id, priority, enabled, text };
}

function validateCondition(value: unknown, depth = 1): Condition {
  if (depth > 5 || !isRecord(value)) {
    throw new Error('Each condition must be an object with at most 5 levels');
  }
  const keys = Object.keys(value);
  if (Object.hasOwn(value, 'fact')) {
    const { fact, op, value: operand } = value;
    if (
      typeof fact !== 'string' ||
      !fact.trim() ||
      typeof op !== 'string' ||
      !OPERATORS.has(op)
    ) {
      throw new Error(
        'A leaf requires a nonempty fact name and a published operator',
      );
    }
    if (
      keys.some((key) => key !== 'fact' && key !== 'op' && key !== 'value') ||
      (op !== 'is_missing' && !Object.hasOwn(value, 'value'))
    ) {
      throw new Error('A leaf has only fact, op and value');
    }
    if (NUMERIC_OPS.has(op) && !isJsonInteger(operand)) {
      throw new Error('Ordering operators require an integer value');
    }
    if ((op === 'in' || op === 'not_in') && !Array.isArray(operand)) {
      throw new Error('Membership operators require an array value');
    }
    if (
      op === 'contains_any' &&
      (!Array.isArray(operand) ||
        !operand.every((element: unknown) => typeof element === 'string'))
    ) {
      throw new Error('contains_any requires an array of strings');
    }
    return {
      fact,
      op: op as Operator,
      value: op === 'is_missing' ? null : operand,
    };
  }

  if (keys.length !== 1)
    throw new Error('A group has exactly one of all, any or not');
  if (Object.hasOwn(value, 'not'))
    return { not: validateCondition(value.not, depth + 1) };
  if (Array.isArray(value.all)) {
    return {
      all: value.all.map((child: unknown) =>
        validateCondition(child, depth + 1),
      ),
    };
  }
  if (Array.isArray(value.any)) {
    return {
      any: value.any.map((child: unknown) =>
        validateCondition(child, depth + 1),
      ),
    };
  }
  throw new Error('Expected a leaf, an all/any array, or a not condition');
}

function freezeJson(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  for (const child of Object.values(value) as unknown[]) freezeJson(child);
  Object.freeze(value);
}

export function parseRuleSemantics(text: string): RuleSemantics {
  const body = text.trim();
  const fenced = /^\x60{3}(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?\x60{3}$/i.exec(
    body,
  );
  let rule: unknown;
  try {
    rule = parseLossless(fenced ? fenced[1] : body);
  } catch {
    throw new Error('Expected exactly one JSON rule object');
  }
  if (
    !isRecord(rule) ||
    Object.keys(rule).length !== 3 ||
    !Object.hasOwn(rule, 'when') ||
    typeof rule.stop !== 'boolean' ||
    !isRecord(rule.then) ||
    Object.keys(rule.then).length !== 3
  ) {
    throw new Error(
      'A rule requires when, then { decision, reason, freeze } and boolean stop',
    );
  }
  const { decision, reason, freeze } = rule.then;
  if (
    !isDecision(decision) ||
    !isReason(reason) ||
    typeof freeze !== 'boolean'
  ) {
    throw new Error(
      'Use a published decision and reason, with a boolean freeze',
    );
  }
  if (freeze && decision !== 'DECLINE') {
    throw new Error('Only a DECLINE may set freeze true');
  }
  const semantics = {
    when: validateCondition(rule.when),
    then: { decision, reason, freeze },
    stop: rule.stop,
  };
  freezeJson(semantics);
  return semantics;
}

function compareIds(a: string, b: string): number {
  const right = b[Symbol.iterator]();
  for (const character of a) {
    const next = right.next();
    if (next.done) return 1;
    const order = character.codePointAt(0)! - next.value.codePointAt(0)!;
    if (order) return order;
  }
  return right.next().done ? 0 : -1;
}

export class RuleCompiler {
  private readonly cache = new Map<string, RuleSemantics>();

  constructor(private readonly providers: readonly RuleTextProvider[]) {}

  async compileRuleset(
    value: unknown,
    timeoutMs: number,
  ): Promise<CompiledRuleset> {
    const budget = Number.isFinite(timeoutMs)
      ? Math.min(8000, Math.max(0, timeoutMs))
      : 0;
    const deadline = performance.now() + budget;
    const ruleset = emptyCompiledRuleset(value);
    const abort = new AbortController();
    const pending = new Map<string, Promise<RuleSemantics>>();
    try {
      if (!isRecord(value) || !Array.isArray(value.rules))
        throw new Error('Expected a ruleset');
      const source = (value.rules as unknown[]).map(readWireRule);
      const rules = await Promise.all(
        source.map(async ({ id, priority, enabled, text }) => {
          const semantics: RuleSemantics = enabled
            ? await this.compileText(text, deadline, abort.signal, pending)
            : {
                when: { any: [] },
                then: {
                  decision: ruleset.defaultDecision,
                  reason: ruleset.defaultReason,
                  freeze: false,
                },
                stop: false,
              };
          return { id, priority: Number(priority), enabled, ...semantics };
        }),
      );

      // Sort on the exact wire priorities before exposing the contract's numeric metadata.
      const ordered = rules
        .map((rule, index) => ({
          rule,
          priority: toBigInt(source[index].priority),
        }))
        .filter(({ rule }) => rule.enabled)
        .sort((a, b) => {
          if (a.priority !== b.priority)
            return a.priority < b.priority ? -1 : 1;
          return compareIds(a.rule.id, b.rule.id);
        })
        .map(({ rule }): CompiledRule => rule);
      const referencedFacts = new Set<string>();
      for (const rule of ordered)
        collectConditionFacts(rule.when, referencedFacts);
      return {
        ...ruleset,
        rules,
        ordered,
        referencedFacts,
        reportedFacts: [...referencedFacts].filter(isReportable),
      };
    } catch (error) {
      abort.abort();
      throw new CompilationFailedError(
        error instanceof Error ? error.message : 'Rule compilation failed',
      );
    }
  }

  private compileText(
    text: string,
    deadline: number,
    signal: AbortSignal,
    pending: Map<string, Promise<RuleSemantics>>,
  ): Promise<RuleSemantics> {
    const key = createHash('sha256').update(text).digest('hex');
    const cached = this.cache.get(key);
    if (cached) return Promise.resolve(cached);
    const alreadyPending = pending.get(key);
    if (alreadyPending) return alreadyPending;

    const compilation = generateValidated(
      providerOrder(this.providers, pending.size),
      RULE_COMPILER_PROMPT,
      text,
      deadline,
      signal,
      parseRuleSemantics,
    ).then((semantics) => {
      this.cache.set(key, semantics);
      return semantics;
    });
    pending.set(key, compilation);
    return compilation;
  }
}
