import { setTimeout as delay } from 'node:timers/promises';

export interface RuleTextProvider {
  readonly name: string;
  readonly credentialPool?: 'gemini';
  generate(
    system: string,
    ruleText: string,
    signal: AbortSignal,
  ): Promise<string>;
}

class ProviderHttpError extends Error {
  constructor(readonly status: number) {
    super('Provider returned HTTP ' + status);
  }
}

async function postJson(
  url: string | URL,
  body: object,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
    redirect: 'error',
  });
  if (!response.ok) throw new ProviderHttpError(response.status);
  return response.json();
}

function anthropic(apiKey: string, model: string): RuleTextProvider {
  return {
    name: 'Anthropic',
    async generate(system, ruleText, signal) {
      const response = (await postJson(
        'https://api.anthropic.com/v1/messages',
        {
          model,
          system,
          messages: [{ role: 'user', content: ruleText }],
          temperature: 0,
          max_tokens: 4096,
        },
        { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        signal,
      )) as { content?: { type: string; text?: string }[] };
      return (response.content ?? [])
        .filter((part) => part.type === 'text')
        .map((part) => part.text ?? '')
        .join('');
    },
  };
}

const GEMINI_FLASH_LITE = 'gemini-3.5-flash-lite';

function gemini(name: string, apiKey: string, model: string): RuleTextProvider {
  return {
    name,
    credentialPool: 'gemini',
    async generate(system, ruleText, signal) {
      const url = new URL(
        'https://generativelanguage.googleapis.com/v1beta/models/' +
          encodeURIComponent(model) +
          ':generateContent',
      );
      url.searchParams.set('key', apiKey);
      const response = (await postJson(
        url,
        {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: ruleText }] }],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
            maxOutputTokens: 4096,
          },
        },
        {},
        signal,
      )) as {
        candidates?: {
          content?: { parts?: { text?: string; thought?: boolean }[] };
        }[];
      };
      return (response.candidates?.[0]?.content?.parts ?? [])
        .filter((part) => !part.thought)
        .map((part) => part.text ?? '')
        .join('');
    },
  };
}

export function configuredProviders(
  env: NodeJS.ProcessEnv = process.env,
): RuleTextProvider[] {
  const providers: RuleTextProvider[] = [];
  const configuredModel = env.LLM_MODEL?.trim();
  const anthropicKey = env.ANTHROPIC_API_KEY?.trim();
  if (anthropicKey) {
    const model =
      env.ANTHROPIC_MODEL?.trim() ||
      (configuredModel?.startsWith('claude-')
        ? configuredModel
        : 'claude-haiku-4-5');
    providers.push(anthropic(anthropicKey, model));
  }
  const geminiKey = env.GEMINI_API_KEY?.trim() || env.GEMINI_API_KEY_1?.trim();
  if (geminiKey) {
    const model =
      env.GEMINI_MODEL?.trim() ||
      (configuredModel?.startsWith('gemini-')
        ? configuredModel
        : GEMINI_FLASH_LITE);
    providers.push(gemini('Gemini', geminiKey, model));
  }
  const fallbackKey = env.GEMINI_API_KEY_2?.trim();
  if (fallbackKey && fallbackKey !== geminiKey) {
    providers.push(gemini('Gemini fallback', fallbackKey, GEMINI_FLASH_LITE));
  }
  return providers;
}

/** Spread concurrent texts over the available Gemini credentials after Anthropic. */
export function providerOrder(
  providers: readonly RuleTextProvider[],
  ordinal: number,
): readonly RuleTextProvider[] {
  const gemini = providers.filter(
    (provider) => provider.credentialPool === 'gemini',
  );
  if (gemini.length < 2) return providers;
  let next = ordinal % gemini.length;
  return providers.map((provider) =>
    provider.credentialPool === 'gemini'
      ? gemini[next++ % gemini.length]
      : provider,
  );
}

/** Honor the deadline even when an adapter is slow to react to cancellation. */
function requestText(
  provider: RuleTextProvider,
  system: string,
  ruleText: string,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => reject(new Error('Provider request expired'));
    signal.addEventListener('abort', onAbort, { once: true });

    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return provider.generate(system, ruleText, signal);
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort))
      .catch(reject);
  });
}

/** Reserve time for fallback providers within the same monotonic deadline. */
export async function generateValidated<T>(
  providers: readonly RuleTextProvider[],
  system: string,
  ruleText: string,
  deadline: number,
  rulesetSignal: AbortSignal,
  validate: (text: string) => T,
): Promise<T> {
  let canRetryValidation = true;
  let feedback = '';
  const failures: string[] = [];
  let transientProvider: RuleTextProvider | undefined;
  const weights = providers.map((provider, index) =>
    provider.credentialPool === 'gemini' &&
    providers[index + 1]?.credentialPool === 'gemini'
      ? 2
      : 1,
  );
  let remainingWeight = weights.reduce((total, weight) => total + weight, 0);
  for (let index = 0; index <= providers.length; index++) {
    const retrying = index === providers.length;
    const provider = retrying ? transientProvider : providers[index];
    if (!provider) break;
    if (retrying) {
      if (deadline - performance.now() < 300 || rulesetSignal.aborted) break;
      await delay(150, undefined, { signal: rulesetSignal });
    }
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0 || rulesetSignal.aborted) break;
    const weight = retrying ? 1 : weights[index];
    const share = Math.max(
      1,
      retrying ? remaining : Math.floor((remaining * weight) / remainingWeight),
    );
    remainingWeight -= weight;
    const signal = AbortSignal.any([rulesetSignal, AbortSignal.timeout(share)]);
    try {
      const response = await requestText(
        provider,
        system + feedback,
        ruleText,
        signal,
      );
      try {
        return validate(response);
      } catch (error) {
        const issue =
          error instanceof Error ? error.message : 'Invalid rule JSON';
        feedback =
          '\nPrevious output was rejected. Correct this validation error: ' +
          issue;
        if (!canRetryValidation || signal.aborted) throw error;
        canRetryValidation = false;
      }
      const corrected = await requestText(
        provider,
        system + feedback,
        ruleText,
        signal,
      );
      return validate(corrected);
    } catch (error) {
      if (
        error instanceof ProviderHttpError &&
        [502, 503, 504].includes(error.status)
      ) {
        transientProvider ??= provider;
      }
      // Transport exceptions can contain URLs with API keys. Only report controlled details.
      const detail =
        error instanceof ProviderHttpError
          ? 'HTTP ' + error.status
          : signal.aborted
            ? 'timed out'
            : 'request or AST failed';
      failures.push(provider.name + ': ' + detail);
    }
  }
  const details = failures.length
    ? failures.join(', ')
    : 'no provider or time available';
  throw new Error('Rule compilation failed (' + details + ')');
}
