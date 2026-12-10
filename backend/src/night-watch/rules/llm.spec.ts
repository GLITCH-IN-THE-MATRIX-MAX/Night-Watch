import { configuredProviders, generateValidated } from './llm.js';

describe('configured providers', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses the provider order in the brief, authenticates to the intended hosts and sends only rule data', async () => {
    const fetchStub = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          content: [{ type: 'text', text: 'anthropic result' }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: 'discarded' },
                  { text: 'gemini result' },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          candidates: [{ content: { parts: [{ text: 'fallback result' }] } }],
        }),
      );
    vi.stubGlobal('fetch', fetchStub);
    const providers = configuredProviders({
      ANTHROPIC_API_KEY: 'fake-anthropic',
      GEMINI_API_KEY: 'fake-gemini',
      GEMINI_API_KEY_2: 'fake-fallback',
      PUKU_API_KEY: 'unused',
      GEMINI_MODEL: 'gemini-test',
    });
    expect(providers.map(({ name }) => name)).toEqual([
      'Anthropic',
      'Gemini',
      'Gemini fallback',
    ]);
    const { signal } = new AbortController();
    for (const provider of providers) {
      await provider.generate('system prompt', 'rule text alone', signal);
    }
    expect(fetchStub).toHaveBeenCalledTimes(3);
    const [
      [anthropicUrl, anthropicInit],
      [geminiUrl, geminiInit],
      [fallbackUrl],
    ] = fetchStub.mock.calls;
    expect(anthropicUrl).toBe('https://api.anthropic.com/v1/messages');
    expect(anthropicInit?.headers).toMatchObject({
      'x-api-key': 'fake-anthropic',
    });
    expect(typeof anthropicInit?.body).toBe('string');
    expect(JSON.parse(anthropicInit?.body as string)).toMatchObject({
      system: 'system prompt',
      messages: [{ role: 'user', content: 'rule text alone' }],
    });
    expect(geminiUrl instanceof URL && geminiUrl.href).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent?key=fake-gemini',
    );
    expect(fallbackUrl instanceof URL && fallbackUrl.href).toContain(
      '/gemini-3.5-flash-lite:generateContent?key=fake-fallback',
    );
    expect(geminiInit?.headers).toEqual({ 'content-type': 'application/json' });
    expect(geminiInit?.redirect).toBe('error');
    expect(typeof geminiInit?.body).toBe('string');
    expect(JSON.parse(geminiInit?.body as string)).toMatchObject({
      systemInstruction: { parts: [{ text: 'system prompt' }] },
      contents: [{ role: 'user', parts: [{ text: 'rule text alone' }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0,
      },
    });
  });

  it('skips unconfigured providers and duplicate Gemini keys', () => {
    expect(configuredProviders({})).toEqual([]);
    expect(configuredProviders({ PUKU_API_KEY: 'unused' })).toEqual([]);
    expect(
      configuredProviders({ GEMINI_API_KEY: 'same', GEMINI_API_KEY_2: 'same' }),
    ).toHaveLength(1);
  });

  it('retries a transient provider error if the deadline still has time', async () => {
    const fetchStub = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        Response.json({
          candidates: [{ content: { parts: [{ text: 'result' }] } }],
        }),
      );
    vi.stubGlobal('fetch', fetchStub);
    await expect(
      generateValidated(
        configuredProviders({ GEMINI_API_KEY: 'fake-key' }),
        'system',
        'rule',
        performance.now() + 1000,
        new AbortController().signal,
        (text) => text,
      ),
    ).resolves.toBe('result');
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });
});
