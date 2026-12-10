/**
 * Async LLM provider chain with circuit-breaker fallback and bounded timeout splitting.
 *
 * Supports Gemini (?key= query parameter, structured JSON, temp 0), Anthropic, OpenAI,
 * and optional OpenAI-compatible Puku endpoint (only if PUKU_BASE_URL is explicitly set).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

export interface LlmClient {
  completeJson(systemPrompt: string, userPrompt: string, timeoutMs: number): Promise<string>;
}

/** Load .env into process.env (without overwriting existing vars) if not already loaded. */
let envLoaded = false;
export function ensureEnvLoaded(): void {
  if (envLoaded) return;
  envLoaded = true;

  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(process.cwd(), '..', '.env'),
    join(resolve(process.cwd(), '..', '..'), '.env'),
  ];

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const content = readFileSync(file, 'utf8');
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim();
        let val = line.slice(eq + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (!(key in process.env) || process.env[key] === '') {
          process.env[key] = val;
        }
      }
      return;
    } catch {
      // ignore unreadable .env
    }
  }
}

interface ProviderEntry {
  readonly name: string;
  call(systemPrompt: string, userPrompt: string, timeoutMs: number): Promise<string>;
}

class PermanentProviderError extends Error {}
class RateLimitProviderError extends Error {}

function createGeminiProvider(
  name: string,
  apiKey: string,
  model: string,
  disableThinking = false,
): ProviderEntry {
  return {
    name,
    async call(systemPrompt: string, userPrompt: string, timeoutMs: number): Promise<string> {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const generationConfig: Record<string, unknown> = {
        temperature: 0,
        responseMimeType: 'application/json',
      };
      if (disableThinking) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig,
        }),
        signal: AbortSignal.timeout(Math.max(500, timeoutMs)),
      });

      const text = await res.text();
      if (!res.ok) {
        if (res.status === 429) {
          throw new RateLimitProviderError(`${name} HTTP 429: ${text.slice(0, 200)}`);
        }
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          throw new PermanentProviderError(`${name} HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        throw new Error(`${name} HTTP ${res.status}: ${text.slice(0, 200)}`);
      }

      const data = JSON.parse(text) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const out = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (typeof out !== 'string' || !out.trim()) {
        throw new Error(`${name} returned empty content`);
      }
      return out;
    },
  };
}

function createAnthropicProvider(apiKey: string, model: string): ProviderEntry {
  return {
    name: 'anthropic',
    async call(systemPrompt: string, userPrompt: string, timeoutMs: number): Promise<string> {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1500,
          temperature: 0,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        }),
        signal: AbortSignal.timeout(Math.max(500, timeoutMs)),
      });

      const text = await res.text();
      if (!res.ok) {
        // Billing / auth failures (e.g., no credits) trip circuit breaker immediately.
        if (res.status === 400 || res.status === 401 || res.status === 402 || res.status === 403) {
          throw new PermanentProviderError(`anthropic HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        throw new Error(`anthropic HTTP ${res.status}: ${text.slice(0, 200)}`);
      }

      const data = JSON.parse(text) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      const out = data.content?.find((c) => c.type === 'text')?.text;
      if (typeof out !== 'string' || !out.trim()) {
        throw new Error('anthropic returned empty content');
      }
      return out;
    },
  };
}

function createOpenAiCompatibleProvider(
  name: string,
  baseUrl: string,
  apiKey: string,
  model: string,
): ProviderEntry {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  return {
    name,
    async call(systemPrompt: string, userPrompt: string, timeoutMs: number): Promise<string> {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(Math.max(500, timeoutMs)),
      });

      const text = await res.text();
      if (!res.ok) {
        if (res.status === 401 || res.status === 402 || res.status === 403) {
          throw new PermanentProviderError(`${name} HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        throw new Error(`${name} HTTP ${res.status}: ${text.slice(0, 200)}`);
      }

      const data = JSON.parse(text) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const out = data.choices?.[0]?.message?.content;
      if (typeof out !== 'string' || !out.trim()) {
        throw new Error(`${name} returned empty content`);
      }
      return out;
    },
  };
}

const CIRCUIT_BREAKER_MS = 10 * 60 * 1000; // 10 minutes on billing/auth errors
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000; // 60 seconds cooldown on HTTP 429 quota spikes

export class FallbackLlmClient implements LlmClient {
  private readonly providers: ProviderEntry[];
  private readonly disabledUntil = new Map<string, number>();

  constructor(providers?: ProviderEntry[]) {
    if (providers) {
      this.providers = providers;
    } else {
      ensureEnvLoaded();
      this.providers = buildProvidersFromEnv();
    }
  }

  get providerNames(): readonly string[] {
    return this.providers.map((p) => p.name);
  }

  async completeJson(systemPrompt: string, userPrompt: string, timeoutMs: number): Promise<string> {
    if (this.providers.length === 0) {
      throw new Error('No LLM providers configured');
    }

    const now = performance.now();
    const deadline = now + Math.max(500, timeoutMs);

    // Try active providers first; if all are circuit-broken, still try them as last resort.
    const active = this.providers.filter((p) => (this.disabledUntil.get(p.name) ?? 0) <= now);
    const ordered = active.length > 0 ? active : this.providers;

    const errors: string[] = [];

    const runProvider = async (provider: ProviderEntry, sliceMs: number): Promise<string> => {
      try {
        return await provider.call(systemPrompt, userPrompt, sliceMs);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${provider.name}: ${msg}`);
        if (err instanceof PermanentProviderError) {
          this.disabledUntil.set(provider.name, performance.now() + CIRCUIT_BREAKER_MS);
        } else if (err instanceof RateLimitProviderError) {
          this.disabledUntil.set(provider.name, performance.now() + RATE_LIMIT_COOLDOWN_MS);
        }
        throw err;
      }
    };

    // Wave 1: Race the top two independent providers (different keys & model pools) with most
    // of the budget so neither gets prematurely aborted while still leaving room for Wave 2
    // if both fail fast (e.g. HTTP 503/429).
    if (ordered.length >= 2) {
      const wave1Slice = Math.max(2000, Math.floor((deadline - performance.now()) * 0.85));
      try {
        return await Promise.any([
          runProvider(ordered[0], wave1Slice),
          runProvider(ordered[1], wave1Slice),
        ]);
      } catch {
        // Both wave-1 providers failed; fall through to remaining providers below.
      }
    }

    const startIdx = ordered.length >= 2 ? 2 : 0;
    for (let i = startIdx; i < ordered.length; i += 1) {
      const provider = ordered[i];
      const remaining = deadline - performance.now();
      if (remaining <= 150) break;

      const slotsLeft = ordered.length - i;
      const sliceMs =
        slotsLeft > 1
          ? Math.max(1200, Math.floor(remaining / slotsLeft))
          : Math.floor(remaining);

      try {
        return await runProvider(provider, sliceMs);
      } catch {
        // recorded in errors
      }
    }

    throw new Error(`All LLM providers failed: ${errors.join(' | ')}`);
  }
}

function buildProvidersFromEnv(): ProviderEntry[] {
  const env = process.env;
  const anthropicModel = env.ANTHROPIC_MODEL?.trim() || 'claude-sonnet-4-6';
  const openaiModel = env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';

  const byKey = new Map<string, ProviderEntry[]>();

  const geminiEntries: ProviderEntry[] = [];
  const k1 = env.GEMINI_API_KEY?.trim();
  const k2 = env.GEMINI_API_KEY_2?.trim();
  const k3 = env.GEMINI_API_KEY_3?.trim();

  if (k1) {
    // Wave 1 slot A: key #1 on gemini-2.5-flash (thinkingBudget=0, ~0.8-1.5s)
    geminiEntries.push(createGeminiProvider('gemini-1-25flash', k1, 'gemini-2.5-flash', true));
  }
  if (k2) {
    // Wave 1 slot B: key #2 on gemini-3.5-flash-lite (different key + different model pool!)
    geminiEntries.push(createGeminiProvider('gemini-2-lite', k2, 'gemini-3.5-flash-lite'));
  }
  if (k3) {
    // Backup key #3 on gemini-2.5-flash (thinkingBudget=0, ~0.9s, independent quota)
    geminiEntries.push(createGeminiProvider('gemini-3-25flash', k3, 'gemini-2.5-flash', true));
  }
  if (k3) {
    geminiEntries.push(createGeminiProvider('gemini-3-lite', k3, 'gemini-3.5-flash-lite'));
  }
  if (k1) {
    geminiEntries.push(createGeminiProvider('gemini-1-lite', k1, 'gemini-3.5-flash-lite'));
  }
  if (k2) {
    geminiEntries.push(createGeminiProvider('gemini-2-3flash', k2, 'gemini-3-flash-preview'));
  }
  if (k3) {
    geminiEntries.push(createGeminiProvider('gemini-3-3flash', k3, 'gemini-3-flash-preview'));
  }
  if (geminiEntries.length > 0) byKey.set('gemini', geminiEntries);

  if (env.ANTHROPIC_API_KEY?.trim()) {
    byKey.set('anthropic', [createAnthropicProvider(env.ANTHROPIC_API_KEY.trim(), anthropicModel)]);
  }

  if (env.OPENAI_API_KEY?.trim()) {
    byKey.set('openai', [
      createOpenAiCompatibleProvider(
        'openai',
        'https://api.openai.com/v1',
        env.OPENAI_API_KEY.trim(),
        openaiModel,
      ),
    ]);
  }

  // Only enable Puku if an explicit http(s) base URL is configured; never guess a URL.
  if (
    env.PUKU_API_KEY?.trim() &&
    env.PUKU_BASE_URL?.trim() &&
    /^https?:\/\//i.test(env.PUKU_BASE_URL.trim())
  ) {
    const pukuModel = env.PUKU_MODEL?.trim() || 'default';
    byKey.set('puku', [
      createOpenAiCompatibleProvider(
        'puku',
        env.PUKU_BASE_URL.trim(),
        env.PUKU_API_KEY.trim(),
        pukuModel,
      ),
    ]);
  }

  // Put Gemini first by default so zero-credit Anthropic keys don't burn 1-2s on cold start.
  // Set LLM_RESPECT_ORDER=1 to force LLM_FALLBACK_ORDER verbatim.
  const defaultOrder = ['gemini', 'anthropic', 'openai', 'puku'];
  const requested =
    env.LLM_RESPECT_ORDER === '1' && env.LLM_FALLBACK_ORDER?.trim()
      ? env.LLM_FALLBACK_ORDER.split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      : defaultOrder;

  const list: ProviderEntry[] = [];
  const added = new Set<string>();
  for (const name of [...requested, ...defaultOrder]) {
    if (added.has(name)) continue;
    added.add(name);
    const entries = byKey.get(name);
    if (entries) list.push(...entries);
  }
  return list;
}
