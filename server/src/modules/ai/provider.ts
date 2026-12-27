import { env } from '../../config/env';

/**
 * Small provider-agnostic AI client.
 *
 * - Plain fetch (no SDK) against Groq's OpenAI-compatible API or Gemini's generateContent API.
 * - Every request is bounded by AI_TIMEOUT_MS (or a smaller per-request timeout) via AbortController.
 * - `AI_PROVIDER=auto` builds a fallback chain: Groq first (when configured), then Gemini.
 *   Each provider has its own circuit breaker, so one provider's outage/quota does not disable
 *   the other; a failed Groq request immediately tries Gemini.
 * - A per-provider circuit breaker stops hammering a failing provider: after N consecutive
 *   failures the circuit opens for a cooldown, then lets a single half-open probe through
 *   before closing again (or re-opening on failure).
 * - `available === false` (provider none / missing keys) lets callers skip AI entirely and use
 *   deterministic templates without throwing.
 */

export type AiProviderKind = 'groq' | 'gemini' | 'none';
type ConfiguredProvider = Exclude<AiProviderKind, 'none'>;

export interface AiCompletionRequest {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
  /** Ask the provider for a JSON object response. */
  json?: boolean;
  /** Optional per-call timeout cap (never exceeds the client's configured timeout). */
  timeoutMs?: number;
}

export interface AiClient {
  readonly kind: AiProviderKind;
  readonly available: boolean;
  complete(request: AiCompletionRequest): Promise<string>;
}

export class AiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiUnavailableError';
  }
}

export class AiCircuitOpenError extends AiUnavailableError {
  constructor(message = 'AI circuit breaker is open') {
    super(message);
    this.name = 'AiCircuitOpenError';
  }
}

export class AiRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiRequestError';
  }
}

export interface CircuitBreakerOptions {
  failureThreshold: number;
  cooldownMs: number;
  now?: () => number;
  onOpen?: () => void;
  onClose?: () => void;
}

/**
 * Closed -> open after `failureThreshold` consecutive failures.
 * Open -> half-open after `cooldownMs`, allowing exactly one probe in flight.
 * Probe success closes the circuit; probe failure re-opens it for another cooldown.
 */
export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;
  private probing = false;
  private readonly now: () => number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly onOpen?: () => void;
  private readonly onClose?: () => void;

  constructor(options: CircuitBreakerOptions) {
    this.failureThreshold = options.failureThreshold;
    this.cooldownMs = options.cooldownMs;
    this.now = options.now ?? (() => Date.now());
    this.onOpen = options.onOpen;
    this.onClose = options.onClose;
  }

  get isOpen(): boolean {
    return this.openUntil !== 0 && this.now() < this.openUntil;
  }

  /** True when the breaker is closed or its cooldown elapsed and no probe is in flight. */
  canAttempt(): boolean {
    if (this.openUntil === 0) return true;
    if (this.now() < this.openUntil) return false;
    if (this.probing) return false;
    this.probing = true; // half-open: allow a single probe
    return true;
  }

  onSuccess(): void {
    if (this.openUntil !== 0 || this.failures > 0) this.onClose?.();
    this.failures = 0;
    this.openUntil = 0;
    this.probing = false;
  }

  onFailure(): void {
    this.failures += 1;
    if (this.probing) {
      // Half-open probe failed: re-open for another full cooldown.
      this.probing = false;
      this.openUntil = this.now() + this.cooldownMs;
      return;
    }
    if (this.openUntil === 0 && this.failures >= this.failureThreshold) {
      this.openUntil = this.now() + this.cooldownMs;
      this.onOpen?.();
    }
  }
}

export interface AiClientOptions {
  provider: 'auto' | 'groq' | 'gemini' | 'none';
  groqApiKey?: string;
  groqModel?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  timeoutMs?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: (message: string) => void;
}

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-20b';
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

function resolveProviders(options: AiClientOptions): ConfiguredProvider[] {
  const groq = Boolean(options.groqApiKey?.trim());
  const gemini = Boolean(options.geminiApiKey?.trim());
  switch (options.provider) {
    case 'none':
      return [];
    case 'groq':
      return groq ? ['groq'] : [];
    case 'gemini':
      return gemini ? ['gemini'] : [];
    case 'auto': {
      const chain: ConfiguredProvider[] = [];
      if (groq) chain.push('groq');
      if (gemini) chain.push('gemini');
      return chain;
    }
  }
}

interface TimeoutHandle {
  signal: AbortSignal;
  timedOut: () => boolean;
  clear: () => void;
}

function withTimeout(ms: number, external?: AbortSignal): TimeoutHandle {
  const controller = new AbortController();
  let didTimeOut = false;
  const timer = setTimeout(() => {
    didTimeOut = true;
    controller.abort();
  }, ms);
  timer.unref?.();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => didTimeOut,
    clear: () => clearTimeout(timer),
  };
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AiRequestError(`Provider returned non-JSON response: ${text.slice(0, 120)}`);
  }
}

function errorSnippet(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 160);
}

async function callGroq(
  fetchImpl: typeof fetch,
  apiKey: string,
  model: string,
  request: AiCompletionRequest,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetchImpl(GROQ_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      temperature: request.temperature ?? 0.4,
      max_tokens: request.maxTokens ?? 160,
      ...(request.json ? { response_format: { type: 'json_object' } } : {}),
    }),
    signal,
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new AiRequestError(`Groq API returned ${response.status}: ${errorSnippet(body)}`);
  }
  const data = (await readJson(response)) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new AiRequestError('Groq returned an empty response');
  }
  return content.trim();
}

async function callGemini(
  fetchImpl: typeof fetch,
  apiKey: string,
  model: string,
  request: AiCompletionRequest,
  signal: AbortSignal,
): Promise<string> {
  const url = `${GEMINI_URL}/${encodeURIComponent(model)}:generateContent`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: request.system }] },
      contents: [{ role: 'user', parts: [{ text: request.user }] }],
      generationConfig: {
        temperature: request.temperature ?? 0.4,
        maxOutputTokens: request.maxTokens ?? 160,
        ...(request.json ? { responseMimeType: 'application/json' } : {}),
      },
    }),
    signal,
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new AiRequestError(`Gemini API returned ${response.status}: ${errorSnippet(body)}`);
  }
  const data = (await readJson(response)) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>;
  };
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const content = parts
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('')
    .trim();
  if (!content) throw new AiRequestError('Gemini returned an empty response');
  return content;
}

interface ProviderAttempt {
  kind: ConfiguredProvider;
  breaker: CircuitBreaker;
  call: (request: AiCompletionRequest, signal: AbortSignal) => Promise<string>;
}

/** Create an AI client from explicit options (used by the app singleton and by tests). */
export function createAiClient(options: AiClientOptions): AiClient {
  const providerKinds = resolveProviders(options);
  if (providerKinds.length === 0) {
    return {
      kind: 'none',
      available: false,
      complete: async () => {
        throw new AiUnavailableError('AI provider is not configured');
      },
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const clientTimeoutMs = options.timeoutMs ?? 6000;
  const logger = options.logger ?? (() => undefined);
  const failureThreshold = options.failureThreshold ?? 3;
  const cooldownMs = options.cooldownMs ?? 30_000;

  const attempts: ProviderAttempt[] = providerKinds.map((kind) => {
    const breaker = new CircuitBreaker({
      failureThreshold,
      cooldownMs,
      now: options.now,
      onOpen: () => logger(`[ai] ${kind} circuit opened after repeated failures; using fallback/template`),
      onClose: () => logger(`[ai] ${kind} circuit closed; provider recovered`),
    });
    const call: ProviderAttempt['call'] =
      kind === 'groq'
        ? (request, signal) =>
            callGroq(
              fetchImpl,
              options.groqApiKey!.trim(),
              options.groqModel || DEFAULT_GROQ_MODEL,
              request,
              signal,
            )
        : (request, signal) =>
            callGemini(
              fetchImpl,
              options.geminiApiKey!.trim(),
              options.geminiModel || DEFAULT_GEMINI_MODEL,
              request,
              signal,
            );
    return { kind, breaker, call };
  });

  return {
    kind: providerKinds[0]!,
    available: true,
    async complete(request: AiCompletionRequest): Promise<string> {
      const effectiveTimeoutMs = Math.max(1, Math.min(clientTimeoutMs, request.timeoutMs ?? clientTimeoutMs));
      const deadline = Date.now() + effectiveTimeoutMs;
      const errors: unknown[] = [];
      let anyAttempted = false;

      for (const attempt of attempts) {
        if (!attempt.breaker.canAttempt()) {
          errors.push(new AiCircuitOpenError(`${attempt.kind} circuit breaker is open`));
          continue;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          errors.push(new AiRequestError(`AI request timed out after ${effectiveTimeoutMs} ms`));
          break;
        }
        anyAttempted = true;
        const timeout = withTimeout(remainingMs);
        try {
          const text = await attempt.call(request, timeout.signal);
          attempt.breaker.onSuccess();
          return text;
        } catch (error) {
          attempt.breaker.onFailure();
          if (timeout.timedOut()) {
            errors.push(new AiRequestError(`AI request timed out after ${effectiveTimeoutMs} ms`));
          } else if (error instanceof AiRequestError) {
            errors.push(error);
          } else {
            const message = error instanceof Error ? error.message : String(error);
            errors.push(new AiRequestError(`AI request failed: ${message}`));
          }
        } finally {
          timeout.clear();
        }
      }

      const last = errors[errors.length - 1];
      if (!anyAttempted) {
        throw new AiCircuitOpenError('AI circuit breaker is open for all configured providers');
      }
      if (last instanceof Error) throw last;
      throw new AiRequestError('AI request failed');
    },
  };
}

let defaultClient: AiClient | null = null;

/** Process-wide client configured from env. Created lazily so tests can set env first. */
export function getDefaultAiClient(): AiClient {
  if (!defaultClient) {
    defaultClient = createAiClient({
      provider: env.AI_PROVIDER,
      groqApiKey: env.GROQ_API_KEY,
      groqModel: env.GROQ_MODEL,
      geminiApiKey: env.GEMINI_API_KEY,
      geminiModel: env.GEMINI_MODEL,
      timeoutMs: env.AI_TIMEOUT_MS,
      failureThreshold: env.AI_FAILURE_THRESHOLD,
      cooldownMs: env.AI_COOLDOWN_MS,
      logger: (message) => console.warn(message),
    });
  }
  return defaultClient;
}
