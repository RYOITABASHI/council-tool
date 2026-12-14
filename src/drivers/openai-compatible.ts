import { CliExecutionError, DEFAULT_EXECUTION_BOUNDS, readAnswer } from './index.js';
import type { SeatPrompt, ToolCaller } from './index.js';

/**
 * Automatic seat driver for OpenAI-compatible chat-completions endpoints.
 *
 * One driver covers both remaining connection methods: cloud APIs
 * (connection "api", e.g. OpenAI) and local model servers (connection
 * "local", e.g. Ollama / LM Studio / vLLM), because all of them expose the
 * same POST {baseUrl}/chat/completions shape. Configuration comes only from
 * the environment (COUNCIL_API_* / COUNCIL_LOCAL_*); the API key is sent as a
 * Bearer header and is never written to logs, error messages, or files.
 */

export type HttpSeatKind = 'api' | 'local';

export interface HttpSeatConfig {
  kind: HttpSeatKind;
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  outputLimitBytes?: number;
}

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

const httpSeatEnvNames = {
  api: { baseUrl: 'COUNCIL_API_BASE_URL', apiKey: 'COUNCIL_API_KEY', model: 'COUNCIL_API_MODEL' },
  local: { baseUrl: 'COUNCIL_LOCAL_BASE_URL', apiKey: 'COUNCIL_LOCAL_API_KEY', model: 'COUNCIL_LOCAL_MODEL' },
} as const;

/**
 * Resolve the HTTP seat configs from the environment, following the
 * resolveRemoteExecutor pattern: a kind is configured only when its base URL
 * and model are both set (the API key is optional, e.g. local servers).
 * A half-configured kind is a startup error naming the missing variable.
 * Error messages name variables only, never values.
 */
export function resolveHttpSeatConfigs(
  env: NodeJS.ProcessEnv,
  bounds: { timeoutMs: number; outputLimitBytes: number } = DEFAULT_EXECUTION_BOUNDS,
): Partial<Record<HttpSeatKind, HttpSeatConfig>> {
  const configs: Partial<Record<HttpSeatKind, HttpSeatConfig>> = {};
  for (const kind of ['api', 'local'] as const) {
    const names = httpSeatEnvNames[kind];
    const baseUrl = env[names.baseUrl]?.trim();
    const model = env[names.model]?.trim();
    if (!baseUrl && !model) continue;
    if (!baseUrl) throw new Error(`${names.baseUrl} must be set when ${names.model} is set`);
    if (!model) throw new Error(`${names.model} must be set when ${names.baseUrl} is set`);
    const apiKey = env[names.apiKey]?.trim();
    configs[kind] = {
      kind,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      model,
      ...(apiKey ? { apiKey } : {}),
      timeoutMs: bounds.timeoutMs,
      outputLimitBytes: bounds.outputLimitBytes,
    };
  }
  return configs;
}

function redact(text: string, apiKey: string | undefined): string {
  return apiKey ? text.split(apiKey).join('[redacted]') : text;
}

async function readBodyCapped(response: Response, limitBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > limitBytes) {
      throw new CliExecutionError('output_overflow', 'OpenAI-compatible response exceeded its receive limit');
    }
    return text;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limitBytes) {
      throw new CliExecutionError('output_overflow', 'OpenAI-compatible response exceeded its receive limit');
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

function extractContent(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const { choices } = parsed as { choices?: unknown };
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const first: unknown = choices[0];
  if (!first || typeof first !== 'object') return undefined;
  const { message } = first as { message?: unknown };
  if (!message || typeof message !== 'object') return undefined;
  const { content } = message as { content?: unknown };
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content as unknown[]) {
      if (!part || typeof part !== 'object') continue;
      const { type, text } = part as { type?: unknown; text?: unknown };
      if (type === 'text' && typeof text === 'string') parts.push(text);
    }
    return parts.length > 0 ? parts.join('') : undefined;
  }
  return undefined;
}

/**
 * Run one seat prompt against the configured OpenAI-compatible endpoint and
 * return the message content, mirroring runCli's contract: resolves with the
 * raw answer text, rejects with CliExecutionError carrying the same
 * dispositions (execution_timeout / output_overflow / execution_error /
 * unparseable_output) so the host runner's waiver path applies unchanged.
 */
export async function runOpenAiCompatible(
  config: HttpSeatConfig,
  prompt: string,
  fetchImpl: FetchImpl = fetch,
): Promise<string> {
  const {
    timeoutMs = DEFAULT_EXECUTION_BOUNDS.timeoutMs,
    outputLimitBytes = DEFAULT_EXECUTION_BOUNDS.outputLimitBytes,
  } = config;
  const abort = new AbortController();
  let timedOut = false;
  const deadline = performance.now() + timeoutMs;
  let timer: NodeJS.Timeout | undefined;
  function checkDeadline() {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      timedOut = true;
      abort.abort();
    } else {
      timer = setTimeout(checkDeadline, Math.min(Math.ceil(remaining), 2147483647));
    }
  }
  checkDeadline();

  try {
    let response: Response;
    try {
      response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: config.model, messages: [{ role: 'user', content: prompt }] }),
        redirect: 'error',
        signal: abort.signal,
      });
    } catch (cause) {
      if (timedOut) {
        throw new CliExecutionError('execution_timeout',
          `OpenAI-compatible endpoint exceeded its ${timeoutMs} ms execution timeout`);
      }
      throw new CliExecutionError('execution_error', 'Could not reach the OpenAI-compatible endpoint', { cause });
    }

    let text: string;
    try {
      // A single content byte can take up to six bytes when escaped in JSON.
      text = await readBodyCapped(response, 6 * outputLimitBytes + 512);
    } catch (cause) {
      if (cause instanceof CliExecutionError) throw cause;
      if (timedOut) {
        throw new CliExecutionError('execution_timeout',
          `OpenAI-compatible endpoint exceeded its ${timeoutMs} ms execution timeout`);
      }
      throw new CliExecutionError('execution_error', 'Could not read the OpenAI-compatible response', { cause });
    }

    if (!response.ok) {
      // Status plus a short body summary only; the summary is redacted so an
      // endpoint echoing the credential back still cannot leak it.
      const summary = redact(text, config.apiKey).replace(/\s+/g, ' ').trim().slice(0, 200);
      throw new CliExecutionError('execution_error',
        `OpenAI-compatible endpoint returned HTTP ${response.status}${summary ? `: ${summary}` : ''}`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new CliExecutionError('unparseable_output', 'OpenAI-compatible endpoint returned invalid JSON', { cause });
    }
    const content = extractContent(parsed);
    if (content === undefined) {
      throw new CliExecutionError('unparseable_output', 'OpenAI-compatible response has no message content');
    }
    if (Buffer.byteLength(content) > outputLimitBytes) {
      throw new CliExecutionError('output_overflow',
        `OpenAI-compatible answer exceeded its ${outputLimitBytes}-byte output limit`);
    }
    return content;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

/** runCliSeat's counterpart for HTTP seats: execute, parse, submit. */
export async function runHttpSeat(
  { prompt, meeting_id, round, seat_id, supersedes }: SeatPrompt,
  config: HttpSeatConfig,
  call: ToolCaller,
  execute: (config: HttpSeatConfig, prompt: string) => Promise<string> = runOpenAiCompatible,
) {
  const answer = readAnswer(await execute(config, prompt));
  return call('council.submit_answer', {
    meeting_id, round, seat_id, ...answer, ...(supersedes === undefined ? {} : { supersedes }),
  });
}
