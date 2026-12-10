/**
 * Spoken-English -> AST rule compiler with sha256(text) caching, strict AST post-validation,
 * 1-shot validation-error retry, and parallel per-rule compilation.
 *
 * See docs/SPEC_REFERENCE.md section 12.
 */

import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { beforeDeadline } from '../domain/deadline.js';
import { CompilationFailedError } from '../domain/errors.js';
import { isJsonInteger, JsonFloat, parseLossless, serialiseBody, toBigInt } from '../domain/json.js';
import {
  DECISIONS,
  FRAUD_REASONS,
  NUMERIC_OPS,
  OPERATORS,
  type CompiledRule,
  type CompiledRuleset,
  type Condition,
  type Decision,
  type Operator,
  type RuleSemantics,
} from '../domain/models.js';
import { collectFacts } from './ast.js';
import { isReportable } from './keywords.js';
import type { LlmClient } from './llm.js';
import { buildUserPrompt, getCompilerSystemPrompt } from './prompt.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof JsonFloat)
  );
}

/** Strip optional ```json ... ``` markdown fences around LLM output. */
export function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

/** Validate a compiled condition node recursively; returns an error string or null if valid. */
export function validateCondition(node: unknown, path = 'when'): string | null {
  if (!isPlainObject(node)) return `${path} must be a JSON object`;

  const keys = Object.keys(node);
  const hasFact = 'fact' in node;
  const hasAll = 'all' in node;
  const hasAny = 'any' in node;
  const hasNot = 'not' in node;
  const kinds = [hasFact, hasAll, hasAny, hasNot].filter(Boolean).length;
  if (kinds !== 1) {
    return `${path} must have exactly one of {fact, all, any, not}; got keys [${keys.join(', ')}]`;
  }

  if (hasAll) {
    if (!Array.isArray(node.all)) return `${path}.all must be an array`;
    for (let i = 0; i < node.all.length; i += 1) {
      const err = validateCondition(node.all[i], `${path}.all[${i}]`);
      if (err) return err;
    }
    return null;
  }

  if (hasAny) {
    if (!Array.isArray(node.any)) return `${path}.any must be an array`;
    for (let i = 0; i < node.any.length; i += 1) {
      const err = validateCondition(node.any[i], `${path}.any[${i}]`);
      if (err) return err;
    }
    return null;
  }

  if (hasNot) {
    return validateCondition(node.not, `${path}.not`);
  }

  // Leaf condition: { fact, op, value }
  if (typeof node.fact !== 'string' || node.fact.length === 0) {
    return `${path}.fact must be a non-empty string`;
  }
  if (typeof node.op !== 'string' || !OPERATORS.has(node.op)) {
    return `${path}.op "${String(node.op)}" is not a valid operator`;
  }
  const op = node.op as Operator;
  const val = node.value;

  if (op === 'is_missing') {
    // Value is ignored by evaluator; null or omitted is fine.
    return null;
  }

  if (!('value' in node)) {
    return `${path}.value is required for op "${op}"`;
  }

  if (NUMERIC_OPS.has(op)) {
    if (!isJsonInteger(val)) {
      return `${path}.value must be an integer for numeric op "${op}"`;
    }
    return null;
  }

  if (op === 'in' || op === 'not_in') {
    if (!Array.isArray(val)) {
      return `${path}.value must be an array for op "${op}"`;
    }
    return null;
  }

  if (op === 'contains_any') {
    if (!Array.isArray(val) || !val.every((el) => typeof el === 'string')) {
      return `${path}.value must be an array of strings for op "contains_any"`;
    }
    return null;
  }

  // eq / neq: string, boolean, or integer (not null/array/object/float)
  if (typeof val !== 'string' && typeof val !== 'boolean' && !isJsonInteger(val)) {
    return `${path}.value must be a string, boolean, or integer for op "${op}"`;
  }

  return null;
}

/** Parse and validate raw LLM output into RuleSemantics, or throw Error describing why. */
export function parseAndValidateRuleSemantics(rawText: string): RuleSemantics {
  const cleaned = stripCodeFences(rawText);
  let parsed: unknown;
  try {
    parsed = parseLossless(cleaned);
  } catch (err) {
    throw new Error(`Invalid JSON from compiler: ${String(err)}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error('Compiled rule must be a JSON object');
  }

  const whenErr = validateCondition(parsed.when, 'when');
  if (whenErr) throw new Error(whenErr);

  if (!isPlainObject(parsed.then)) {
    throw new Error('then must be a JSON object');
  }
  const { decision, reason, freeze } = parsed.then;
  if (typeof decision !== 'string' || !DECISIONS.has(decision)) {
    throw new Error(`then.decision "${String(decision)}" must be APPROVE | HOLD | DECLINE`);
  }
  if (typeof reason !== 'string' || !FRAUD_REASONS.has(reason)) {
    throw new Error(`then.reason "${String(reason)}" is not a published fraud reason`);
  }
  if (typeof freeze !== 'boolean') {
    throw new Error('then.freeze must be a boolean');
  }
  if (typeof parsed.stop !== 'boolean') {
    throw new Error('stop must be a boolean');
  }

  return {
    when: parsed.when as Condition,
    then: {
      decision: decision as Decision,
      reason,
      freeze,
    },
    stop: parsed.stop,
  };
}

interface RawRuleInput {
  id: string;
  priority: number | bigint;
  enabled: boolean;
  text: string;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function compareCodePoints(a: string, b: string): number {
  const iterA = a[Symbol.iterator]();
  const iterB = b[Symbol.iterator]();
  for (;;) {
    const nextA = iterA.next();
    const nextB = iterB.next();
    if (nextA.done && nextB.done) return 0;
    if (nextA.done) return -1;
    if (nextB.done) return 1;
    const cpA = nextA.value.codePointAt(0)!;
    const cpB = nextB.value.codePointAt(0)!;
    if (cpA !== cpB) return cpA - cpB;
  }
}

/** Sort enabled rules by priority ascending, ties by id in exact Unicode code-point order. */
export function sortCompiledRules(rules: readonly CompiledRule[]): CompiledRule[] {
  return [...rules].sort((a, b) => {
    const left = toBigInt(a.priority);
    const right = toBigInt(b.priority);
    if (left !== right) return left < right ? -1 : 1;
    return compareCodePoints(a.id, b.id);
  });
}

export class RuleCompiler {
  /** Cache compiled semantics by sha256(rule.text) alone for the process lifetime. */
  private readonly cache = new Map<string, RuleSemantics>();
  private readonly inFlight = new Map<string, Promise<RuleSemantics>>();

  constructor(private readonly llm: LlmClient) {}

  cacheSize(): number {
    return this.cache.size;
  }

  async compileRuleText(text: string, timeoutMs: number): Promise<RuleSemantics> {
    const key = sha256Text(text);
    const hit = this.cache.get(key);
    if (hit) return hit;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new CompilationFailedError('Rule compilation budget exhausted');
    }

    const deadline = performance.now() + timeoutMs;
    const existing = this.inFlight.get(key);
    if (existing) {
      return beforeDeadline(existing, deadline, () => new CompilationFailedError('Rule compilation timed out'));
    }

    const task = this.compileWithRetry(text, deadline)
      .then((semantics) => {
        this.cache.set(key, semantics);
        return semantics;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, task);
    return task;
  }

  private async compileWithRetry(text: string, deadline: number): Promise<RuleSemantics> {
    const systemPrompt = getCompilerSystemPrompt();

    let lastError = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const remaining = deadline - performance.now();
      if (remaining <= 150) break;

      const userPrompt = buildUserPrompt(text, attempt === 0 ? undefined : lastError);
      let raw: string;
      try {
        raw = await beforeDeadline(
          this.llm.completeJson(systemPrompt, userPrompt, remaining),
          deadline,
          () => new CompilationFailedError('Rule compilation timed out'),
        );
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        // Provider-level failure already tried the fallback chain; don't burn retry on it.
        break;
      }

      try {
        const semantics = parseAndValidateRuleSemantics(raw);
        if (performance.now() >= deadline) throw new CompilationFailedError('Rule compilation timed out');
        return semantics;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    throw new CompilationFailedError(`Rule compilation failed: ${lastError}`);
  }

  /** Build a ruleset with no rules while preserving the JSON default. Never throws. */
  emptyRuleset(rawRuleset: unknown): CompiledRuleset {
    const shell = isPlainObject(rawRuleset) ? rawRuleset : {};
    const def = isPlainObject(shell.default) ? shell.default : {};
    const decision =
      typeof def.decision === 'string' && DECISIONS.has(def.decision)
        ? (def.decision as Decision)
        : 'APPROVE';
    const reason =
      typeof def.reason === 'string' && FRAUD_REASONS.has(def.reason) ? def.reason : 'NONE';
    const version = typeof shell.version === 'string' ? shell.version : '';

    return {
      version,
      defaultDecision: decision,
      defaultReason: reason,
      rules: [],
      ordered: [],
      reportedFacts: [],
      referencedFacts: new Set<string>(),
    };
  }

  /** Compile a full ruleset concurrently, skipping disabled rules completely. */
  async compileRuleset(rawRuleset: unknown, timeoutMs: number): Promise<CompiledRuleset> {
    const deadline = performance.now() + timeoutMs;
    if (!isPlainObject(rawRuleset)) {
      throw new CompilationFailedError('ruleset must be a JSON object');
    }

    const base = this.emptyRuleset(rawRuleset);
    const rawRules = Array.isArray(rawRuleset.rules) ? rawRuleset.rules : [];

    const enabledInputs: RawRuleInput[] = [];
    for (const item of rawRules) {
      if (!isPlainObject(item)) {
        throw new CompilationFailedError('rule entry must be a JSON object');
      }
      if (item.enabled !== true) {
        // Disabled rules are skipped completely: not compiled, not evaluated, facts not reported.
        continue;
      }
      if (typeof item.id !== 'string' || typeof item.text !== 'string' || !isJsonInteger(item.priority)) {
        throw new CompilationFailedError(`malformed enabled rule metadata for ${String(item.id)}`);
      }
      enabledInputs.push({
        id: item.id,
        priority: item.priority,
        enabled: true,
        text: item.text,
      });
    }

    let compiledEnabled: CompiledRule[];
    try {
      compiledEnabled = await Promise.all(
        enabledInputs.map(async (input) => {
          const semantics = await this.compileRuleText(input.text, deadline - performance.now());
          const compiled: CompiledRule = {
            id: input.id,
            priority: input.priority,
            enabled: true,
            ...semantics,
          };
          // eslint-disable-next-line no-console
          console.log(`[compiler] ${input.id} (p=${input.priority}): ${serialiseBody(compiled)}`);
          return compiled;
        }),
      );
    } catch (err) {
      if (err instanceof CompilationFailedError) throw err;
      throw new CompilationFailedError(err instanceof Error ? err.message : String(err));
    }

    const ordered = sortCompiledRules(compiledEnabled);
    const reportedFacts: string[] = [];
    const referencedFacts = new Set<string>();

    for (const rule of ordered) {
      for (const kw of collectFacts(rule.when)) {
        referencedFacts.add(kw);
        if (isReportable(kw) && !reportedFacts.includes(kw)) {
          reportedFacts.push(kw);
        }
      }
    }

    return {
      version: base.version,
      defaultDecision: base.defaultDecision,
      defaultReason: base.defaultReason,
      rules: compiledEnabled,
      ordered,
      reportedFacts,
      referencedFacts,
    };
  }
}
