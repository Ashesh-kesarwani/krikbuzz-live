import { describe, expect, it, vi } from 'vitest';
import {
  AiCircuitOpenError,
  AiRequestError,
  AiUnavailableError,
  CircuitBreaker,
  createAiClient,
} from '../../src/modules/ai/provider';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const groqOk = (content: string) => jsonResponse({ choices: [{ message: { content } }] });
const geminiOk = (text: string) => jsonResponse({ candidates: [{ content: { parts: [{ text }] } }] });

function recordingFetch(handler: (url: string, init: RequestInit) => Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('AI provider selection', () => {
  it('resolves none/auto/groq/gemini from configured keys', async () => {
    const none = createAiClient({ provider: 'auto' });
    expect(none.kind).toBe('none');
    expect(none.available).toBe(false);
    await expect(none.complete({ system: 's', user: 'u' })).rejects.toBeInstanceOf(AiUnavailableError);

    expect(createAiClient({ provider: 'auto', geminiApiKey: 'g' }).kind).toBe('gemini');
    expect(createAiClient({ provider: 'auto', groqApiKey: 'q', geminiApiKey: 'g' }).kind).toBe('groq');
    expect(createAiClient({ provider: 'groq', geminiApiKey: 'g' }).kind).toBe('none');
    expect(createAiClient({ provider: 'gemini', groqApiKey: 'q' }).kind).toBe('none');
    expect(createAiClient({ provider: 'none', groqApiKey: 'q', geminiApiKey: 'g' }).kind).toBe('none');
  });
});

describe('Groq provider (plain fetch)', () => {
  it('sends the chat completion payload and returns the trimmed text', async () => {
    const { calls, fetchImpl } = recordingFetch(async () => groqOk('  What a shot!  '));
    const client = createAiClient({ provider: 'groq', groqApiKey: 'groq-key', groqModel: 'llama-test', fetchImpl });

    const text = await client.complete({
      system: 'Be brief',
      user: 'Describe the ball',
      temperature: 0.2,
      maxTokens: 50,
      json: true,
    });
    expect(text).toBe('What a shot!');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer groq-key');
    expect(headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toEqual({
      model: 'llama-test',
      messages: [
        { role: 'system', content: 'Be brief' },
        { role: 'user', content: 'Describe the ball' },
      ],
      temperature: 0.2,
      max_tokens: 50,
      response_format: { type: 'json_object' },
    });
  });

  it('throws AiRequestError on HTTP errors, empty content and invalid JSON', async () => {
    const httpError = createAiClient({
      provider: 'groq',
      groqApiKey: 'k',
      fetchImpl: recordingFetch(async () => jsonResponse({ error: { message: 'bad key' } }, 401)).fetchImpl,
    });
    await expect(httpError.complete({ system: 's', user: 'u' })).rejects.toThrow(/Groq API returned 401/);

    const empty = createAiClient({
      provider: 'groq',
      groqApiKey: 'k',
      fetchImpl: recordingFetch(async () => jsonResponse({ choices: [{ message: { content: '   ' } }] })).fetchImpl,
    });
    await expect(empty.complete({ system: 's', user: 'u' })).rejects.toThrow(/empty response/);

    const nonJson = createAiClient({
      provider: 'groq',
      groqApiKey: 'k',
      fetchImpl: recordingFetch(async () => new Response('<html>oops</html>', { status: 200 })).fetchImpl,
    });
    await expect(nonJson.complete({ system: 's', user: 'u' })).rejects.toBeInstanceOf(AiRequestError);
  });
});

describe('Gemini provider (plain fetch)', () => {
  it('sends systemInstruction + contents and joins text parts', async () => {
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent');
      const headers = init?.headers as Record<string, string>;
      expect(headers['x-goog-api-key']).toBe('gem-key');
      expect(url).not.toContain('gem-key'); // keys never go in the URL
      const body = JSON.parse(String(init?.body));
      expect(body.systemInstruction).toEqual({ parts: [{ text: 'System rules' }] });
      expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'User prompt' }] }]);
      expect(body.generationConfig).toMatchObject({
        temperature: 0.3,
        maxOutputTokens: 80,
        responseMimeType: 'application/json',
      });
      return jsonResponse({
        candidates: [{ content: { parts: [{ text: '{"a":' }, { text: '1}' }] } }],
      });
    }) as typeof fetch;

    const client = createAiClient({
      provider: 'gemini',
      geminiApiKey: 'gem-key',
      geminiModel: 'gemini-test',
      fetchImpl,
    });
    expect(client.kind).toBe('gemini');
    const text = await client.complete({ system: 'System rules', user: 'User prompt', temperature: 0.3, maxTokens: 80, json: true });
    expect(text).toBe('{"a":1}');
  });

  it('throws AiRequestError when Gemini returns an error or no candidates', async () => {
    const errorClient = createAiClient({
      provider: 'gemini',
      geminiApiKey: 'k',
      fetchImpl: recordingFetch(async () => jsonResponse({ error: { message: 'quota' } }, 429)).fetchImpl,
    });
    await expect(errorClient.complete({ system: 's', user: 'u' })).rejects.toThrow(/Gemini API returned 429/);

    const emptyClient = createAiClient({
      provider: 'gemini',
      geminiApiKey: 'k',
      fetchImpl: recordingFetch(async () => jsonResponse({ candidates: [] })).fetchImpl,
    });
    await expect(emptyClient.complete({ system: 's', user: 'u' })).rejects.toThrow(/empty response/);
  });
});

describe('auto provider fallback chain (Groq -> Gemini)', () => {
  const isGroq = (url: string) => url.includes('api.groq.com');
  const groqRequest = { system: 's', user: 'u' };

  it('falls back to Gemini when Groq errors, and never calls Gemini when Groq succeeds', async () => {
    const { calls, fetchImpl } = recordingFetch(async (url) => {
      if (isGroq(url)) return jsonResponse({ error: { message: 'rate limited' } }, 429);
      return geminiOk('from gemini');
    });
    const client = createAiClient({
      provider: 'auto',
      groqApiKey: 'gq',
      geminiApiKey: 'gm',
      fetchImpl,
      logger: () => undefined,
    });
    expect(client.kind).toBe('groq');
    expect(await client.complete(groqRequest)).toBe('from gemini');
    expect(calls).toHaveLength(2);
    expect(isGroq(calls[0]!.url)).toBe(true);
    expect(calls[1]!.url).toContain('generativelanguage.googleapis.com');
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer gq');
    expect((calls[1]!.init.headers as Record<string, string>)['x-goog-api-key']).toBe('gm');

    const healthy = recordingFetch(async () => groqOk('from groq'));
    const healthyClient = createAiClient({
      provider: 'auto',
      groqApiKey: 'gq',
      geminiApiKey: 'gm',
      fetchImpl: healthy.fetchImpl,
    });
    expect(await healthyClient.complete(groqRequest)).toBe('from groq');
    expect(healthy.calls).toHaveLength(1);
  });

  it('falls back to Gemini after a thrown network error and surfaces the last error when both fail', async () => {
    const groqDown = recordingFetch(async (url) => {
      if (isGroq(url)) throw new Error('socket hang up');
      return geminiOk('gemini after network error');
    });
    const client = createAiClient({
      provider: 'auto',
      groqApiKey: 'gq',
      geminiApiKey: 'gm',
      fetchImpl: groqDown.fetchImpl,
      logger: () => undefined,
    });
    expect(await client.complete(groqRequest)).toBe('gemini after network error');
    expect(groqDown.calls).toHaveLength(2);

    const bothDown = recordingFetch(async (url) =>
      isGroq(url) ? jsonResponse({}, 500) : jsonResponse({}, 503),
    );
    const failing = createAiClient({
      provider: 'auto',
      groqApiKey: 'gq',
      geminiApiKey: 'gm',
      fetchImpl: bothDown.fetchImpl,
      logger: () => undefined,
    });
    await expect(failing.complete(groqRequest)).rejects.toThrow(/Gemini API returned 503/);
    expect(bothDown.calls).toHaveLength(2);
  });

  it('does not use Gemini when the provider is pinned to Groq', async () => {
    const { calls, fetchImpl } = recordingFetch(async () => jsonResponse({}, 500));
    const client = createAiClient({
      provider: 'groq',
      groqApiKey: 'gq',
      geminiApiKey: 'gm',
      fetchImpl,
      logger: () => undefined,
    });
    await expect(client.complete(groqRequest)).rejects.toThrow(/Groq API returned 500/);
    expect(calls).toHaveLength(1);
    expect(isGroq(calls[0]!.url)).toBe(true);
  });

  it('keeps per-provider circuit breakers independent: an open Groq circuit is skipped while Gemini serves', async () => {
    let now = 0;
    let groqHealthy = false;
    const { calls, fetchImpl } = recordingFetch(async (url) => {
      if (isGroq(url)) return groqHealthy ? groqOk('groq recovered') : jsonResponse({}, 500);
      return geminiOk('gemini ok');
    });
    const client = createAiClient({
      provider: 'auto',
      groqApiKey: 'gq',
      geminiApiKey: 'gm',
      failureThreshold: 2,
      cooldownMs: 1000,
      timeoutMs: 500,
      now: () => now,
      fetchImpl,
      logger: () => undefined,
    });

    for (let i = 0; i < 5; i += 1) {
      expect(await client.complete(groqRequest)).toBe('gemini ok');
    }
    // Groq is tried only until its own breaker opens; Gemini serves every request.
    expect(calls.filter((call) => isGroq(call.url))).toHaveLength(2);
    expect(calls.filter((call) => !isGroq(call.url))).toHaveLength(5);

    // After the cooldown Groq gets a half-open probe; when it recovers Gemini is not called.
    now += 1000;
    groqHealthy = true;
    expect(await client.complete(groqRequest)).toBe('groq recovered');
    expect(calls.filter((call) => isGroq(call.url))).toHaveLength(3);
    expect(calls.filter((call) => !isGroq(call.url))).toHaveLength(5);
    expect(await client.complete(groqRequest)).toBe('groq recovered');
    expect(calls.filter((call) => isGroq(call.url))).toHaveLength(4);
  });

  it('throws AiCircuitOpenError only when every provider circuit is open, then recovers on cooldown', async () => {
    let now = 0;
    let groqHealthy = false;
    const { calls, fetchImpl } = recordingFetch(async (url) => {
      if (isGroq(url)) return groqHealthy ? groqOk('groq back') : jsonResponse({}, 500);
      return jsonResponse({}, 503);
    });
    const client = createAiClient({
      provider: 'auto',
      groqApiKey: 'gq',
      geminiApiKey: 'gm',
      failureThreshold: 2,
      cooldownMs: 1000,
      timeoutMs: 500,
      now: () => now,
      fetchImpl,
      logger: () => undefined,
    });

    await expect(client.complete(groqRequest)).rejects.toThrow(/Gemini API returned 503/);
    await expect(client.complete(groqRequest)).rejects.toThrow(/Gemini API returned 503/);
    expect(calls).toHaveLength(4);

    // Both breakers are open now: fail fast without touching fetch.
    await expect(client.complete(groqRequest)).rejects.toBeInstanceOf(AiCircuitOpenError);
    expect(calls).toHaveLength(4);

    now += 1000;
    groqHealthy = true;
    expect(await client.complete(groqRequest)).toBe('groq back');
    expect(calls).toHaveLength(5); // Groq probe succeeded; Gemini stayed skipped
    expect(await client.complete(groqRequest)).toBe('groq back');
    expect(calls).toHaveLength(6);
  });

  it('caps total time across the fallback chain with the request timeout budget', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (isGroq(url)) return jsonResponse({}, 500);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }) as typeof fetch;
    const client = createAiClient({
      provider: 'auto',
      groqApiKey: 'gq',
      geminiApiKey: 'gm',
      timeoutMs: 500,
      fetchImpl,
      logger: () => undefined,
    });

    await expect(client.complete({ ...groqRequest, timeoutMs: 40 })).rejects.toThrow(/timed out after 40 ms/);
    expect(calls).toHaveLength(2);
    expect(isGroq(calls[0]!)).toBe(true);
    expect(calls[1]).toContain('generativelanguage.googleapis.com');
  });
});

describe('AI timeout and circuit breaker', () => {
  it('aborts a slow request after timeoutMs and reports a timeout error', async () => {
    const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch;

    const client = createAiClient({ provider: 'groq', groqApiKey: 'k', timeoutMs: 25, fetchImpl });
    await expect(client.complete({ system: 's', user: 'u' })).rejects.toThrow(/timed out after 25 ms/);
  });

  it('opens after consecutive failures, short-circuits calls, probes after cooldown and closes on recovery', async () => {
    let now = 10_000;
    let mode: 'fail' | 'ok' | 'fail-with-error' = 'fail';
    const { calls, fetchImpl } = recordingFetch(async () => {
      if (mode === 'ok') return groqOk('recovered');
      if (mode === 'fail-with-error') throw new Error('network down');
      return jsonResponse({}, 500);
    });
    const messages: string[] = [];
    const client = createAiClient({
      provider: 'groq',
      groqApiKey: 'k',
      timeoutMs: 500,
      failureThreshold: 2,
      cooldownMs: 1000,
      fetchImpl,
      now: () => now,
      logger: (message) => messages.push(message),
    });

    // Two different kinds of failure (HTTP error + thrown network error) both count.
    await expect(client.complete({ system: 's', user: 'u' })).rejects.toBeInstanceOf(AiRequestError);
    mode = 'fail-with-error';
    await expect(client.complete({ system: 's', user: 'u' })).rejects.toThrow(/AI request failed: network down/);
    expect(calls).toHaveLength(2);
    expect(messages.some((m) => m.includes('circuit opened'))).toBe(true);

    // Open: calls fail fast without touching fetch.
    await expect(client.complete({ system: 's', user: 'u' })).rejects.toBeInstanceOf(AiCircuitOpenError);
    expect(calls).toHaveLength(2);

    // Cooldown elapsed: one probe is allowed and fails -> circuit re-opens for a full cooldown.
    now += 1000;
    await expect(client.complete({ system: 's', user: 'u' })).rejects.toThrow(/network down/);
    expect(calls).toHaveLength(3);
    await expect(client.complete({ system: 's', user: 'u' })).rejects.toBeInstanceOf(AiCircuitOpenError);
    expect(calls).toHaveLength(3);

    // Next cooldown: probe succeeds -> circuit closes and stays closed.
    now += 1000;
    mode = 'ok';
    expect(await client.complete({ system: 's', user: 'u' })).toBe('recovered');
    expect(messages.some((m) => m.includes('circuit closed'))).toBe(true);
    expect(await client.complete({ system: 's', user: 'u' })).toBe('recovered');
    expect(calls).toHaveLength(5);
  });

  it('tracks half-open single-probe behaviour and failure counting directly', () => {
    let now = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 100, now: () => now });
    expect(breaker.canAttempt()).toBe(true);
    breaker.onSuccess();
    breaker.onFailure();
    expect(breaker.isOpen).toBe(false); // one failure below threshold
    breaker.onSuccess(); // resets consecutive count
    breaker.onFailure();
    expect(breaker.isOpen).toBe(false); // still only one consecutive failure
    breaker.onFailure();
    expect(breaker.isOpen).toBe(true);
    expect(breaker.canAttempt()).toBe(false);

    now = 100;
    expect(breaker.isOpen).toBe(false);
    expect(breaker.canAttempt()).toBe(true); // probe allowed
    expect(breaker.canAttempt()).toBe(false); // second concurrent probe rejected
    breaker.onFailure(); // probe failed -> re-open
    expect(breaker.isOpen).toBe(true);
    expect(breaker.canAttempt()).toBe(false);

    now = 200;
    expect(breaker.canAttempt()).toBe(true);
    breaker.onSuccess();
    expect(breaker.isOpen).toBe(false);
    expect(breaker.canAttempt()).toBe(true);
  });
});
