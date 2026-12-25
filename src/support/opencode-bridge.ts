/**
 * Minimal loopback Ollama-to-OpenCode-Go bridge for the starter demos.
 *
 * Lets existing `OllamaClient` demos (`chat`, `chatWithSchema`, `chatStream`,
 * `runAgent`, `session`) run directly against OpenCode Go's zero-cost
 * contributor models without changing each demo's code.
 *
 * Only listens on `127.0.0.1` (ephemeral port). Never forwards credentials to
 * third-party hosts; uses `OpenCodeGoClient` with `allowanceGuard: false` so
 * free contributor models stay usable when the monthly Go window is at 100%.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenCodeGoClient } from '@nemesis-oss/ollama-sdk';
import {
  discoverFreeModels,
  formatPrivacySummary,
  type DiscoveredFreeModel,
} from './opencode-models.js';

interface OllamaMessage {
  readonly role: string;
  readonly content?: string;
  readonly tool_calls?: readonly OllamaToolCall[];
  readonly tool_name?: string;
}

interface OllamaToolCall {
  readonly id?: string;
  readonly function?: {
    readonly name?: string;
    readonly arguments?: Record<string, unknown> | string;
  };
}

interface OllamaChatBody {
  readonly model?: string;
  readonly messages?: readonly OllamaMessage[];
  readonly stream?: boolean;
  readonly tools?: readonly Record<string, unknown>[];
  readonly format?: unknown;
  readonly options?: { readonly num_predict?: number };
}

interface OpenAIMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | null;
  readonly tool_calls?: readonly {
    readonly id: string;
    readonly type: 'function';
    readonly function: { readonly name: string; readonly arguments: string };
  }[];
  readonly tool_call_id?: string;
}

export interface OpenCodeBridge {
  readonly baseUrl: string;
  readonly model: string;
  readonly freeModels: readonly DiscoveredFreeModel[];
  readonly privacySummary: string;
  readonly stop: () => Promise<void>;
}

const MIN_REASONING_TOKENS = 4096;

function resolveModel(
  requested: string | undefined,
  defaultModel: string,
  pool: readonly DiscoveredFreeModel[],
): string {
  if (requested && pool.some((m) => m.id === requested)) return requested;
  // Spread router/analyst demo names across a second discovered free model when available.
  if (requested && /router|analyst/i.test(requested) && pool.length > 1) {
    return pool[1]!.id;
  }
  return defaultModel;
}

function toOpenAIMessages(
  messages: readonly OllamaMessage[],
  format: unknown,
): readonly OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  const callIdsByName = new Map<string, string[]>();
  let seq = 0;

  if (typeof format === 'object' && format !== null) {
    out.push({
      role: 'system',
      content:
        'Respond with ONLY a valid JSON object matching this schema (no markdown fences, no prose):\n' +
        JSON.stringify(format),
    });
  } else if (format === 'json') {
    out.push({
      role: 'system',
      content: 'Respond with ONLY a valid JSON object (no markdown fences, no prose).',
    });
  }

  for (const m of messages) {
    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      const mapped = m.tool_calls.map((tc) => {
        seq += 1;
        const name = tc.function?.name ?? 'tool';
        const id = tc.id ?? `call_${seq}`;
        const list = callIdsByName.get(name) ?? [];
        list.push(id);
        callIdsByName.set(name, list);
        const rawArgs = tc.function?.arguments;
        const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
        return { id, type: 'function' as const, function: { name, arguments: args } };
      });
      out.push({ role: 'assistant', content: m.content ?? null, tool_calls: mapped });
      continue;
    }
    if (m.role === 'tool') {
      const id = m.tool_name ? callIdsByName.get(m.tool_name)?.shift() : undefined;
      out.push({
        role: 'tool',
        content: m.content ?? '',
        tool_call_id: id ?? `call_${++seq}`,
      });
      continue;
    }
    const role = m.role === 'system' || m.role === 'assistant' ? m.role : 'user';
    out.push({ role, content: m.content ?? '' });
  }
  return out;
}

function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toOllamaToolCalls(
  toolCalls: readonly { id?: string; function?: { name?: string; arguments?: string } }[] | undefined,
): OllamaToolCall[] | undefined {
  if (!toolCalls || toolCalls.length === 0) return undefined;
  return toolCalls.map((tc) => ({
    ...(tc.id ? { id: tc.id } : {}),
    function: {
      name: tc.function?.name ?? 'tool',
      arguments: parseToolArgs(tc.function?.arguments ?? '{}'),
    },
  }));
}

function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match?.[1] ?? trimmed;
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return (text ? JSON.parse(text) : {}) as T;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function handleChat(
  body: OllamaChatBody,
  res: http.ServerResponse,
  client: OpenCodeGoClient,
  defaultModel: string,
  pool: readonly DiscoveredFreeModel[],
): Promise<void> {
  const model = resolveModel(body.model, defaultModel, pool);
  const session = client.session({ id: `ses_starter_${model.replace(/[^a-z0-9]/gi, '_')}` });
  const messages = toOpenAIMessages(body.messages ?? [], body.format);
  const requestedMax = body.options?.num_predict ?? MIN_REASONING_TOKENS;
  const maxTokens = Math.max(requestedMax, MIN_REASONING_TOKENS);
  const startedAtNs = process.hrtime.bigint();
  let firstTokenNs: bigint | undefined;
  const payload = {
    model,
    messages: messages as never,
    max_tokens: maxTokens,
    ...(body.tools && body.tools.length > 0 ? { tools: body.tools as never } : {}),
  };

  if (body.stream) {
    const stream = await session.chatStream(payload);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta as
        | { content?: string; reasoning_content?: string }
        | undefined;
      if (delta?.reasoning_content) {
        if (firstTokenNs === undefined) firstTokenNs = process.hrtime.bigint();
        res.write(
          JSON.stringify({
            model,
            created_at: new Date().toISOString(),
            message: { role: 'assistant', content: '', thinking: delta.reasoning_content },
            done: false,
          }) + '\n',
        );
      }
      if (delta?.content) {
        if (firstTokenNs === undefined) firstTokenNs = process.hrtime.bigint();
        res.write(
          JSON.stringify({
            model,
            created_at: new Date().toISOString(),
            message: { role: 'assistant', content: delta.content },
            done: false,
          }) + '\n',
        );
      }
    }
    const final = await stream.finalResult;
    const endedAtNs = process.hrtime.bigint();
    const totalNs = Number(endedAtNs - startedAtNs);
    const promptEvalNs = firstTokenNs ? Number(firstTokenNs - startedAtNs) : 0;
    const evalNs = firstTokenNs ? Math.max(1, Number(endedAtNs - firstTokenNs)) : totalNs;
    const cachedTokens = final.usage?.opencode?.tokens?.cache_read ?? 0;
    const finalChoice = final.choices[0];
    const toolCalls = toOllamaToolCalls(finalChoice?.message?.tool_calls);
    res.write(
      JSON.stringify({
        model,
        created_at: new Date().toISOString(),
        message: { role: 'assistant', content: '', ...(toolCalls ? { tool_calls: toolCalls } : {}) },
        done: true,
        done_reason: finalChoice?.finish_reason ?? 'stop',
        total_duration: totalNs,
        load_duration: 0,
        prompt_eval_count: final.usage?.prompt_tokens ?? 0,
        prompt_eval_cached_count: cachedTokens,
        prompt_eval_duration: promptEvalNs,
        eval_count: final.usage?.completion_tokens ?? 0,
        eval_duration: evalNs,
      }) + '\n',
    );
    res.end();
    return;
  }

  const result = await session.chat(payload);
  const totalNs = Number(process.hrtime.bigint() - startedAtNs);
  const cachedTokens = result.usage?.opencode?.tokens?.cache_read ?? 0;
  const content = body.format ? stripJsonFences(result.content) : result.content;
  const toolCalls = toOllamaToolCalls(result.toolCalls);
  sendJson(res, 200, {
    model,
    created_at: new Date().toISOString(),
    message: {
      role: 'assistant',
      content,
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
    },
    done: true,
    done_reason: result.finishReason ?? 'stop',
    total_duration: totalNs,
    load_duration: 0,
    prompt_eval_count: result.usage?.prompt_tokens ?? 0,
    prompt_eval_cached_count: cachedTokens,
    prompt_eval_duration: 0,
    eval_count: result.usage?.completion_tokens ?? 0,
    eval_duration: totalNs,
  });
}

async function handleEmbedProxy(
  reqBody: unknown,
  res: http.ServerResponse,
  fallbackBaseUrl: string | undefined,
): Promise<void> {
  if (!fallbackBaseUrl) {
    sendJson(res, 400, {
      error:
        'OpenCode Go has no free embedding model. Set OLLAMA_BASE_URL for /api/embed fallback.',
    });
    return;
  }
  const upstream = await fetch(`${fallbackBaseUrl.replace(/\/+$/, '')}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reqBody),
  });
  const text = await upstream.text();
  res.writeHead(upstream.status, {
    'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
  });
  res.end(text);
}

export async function startOpenCodeBridge(options: {
  readonly apiKey: string;
  readonly defaultModel?: string | undefined;
  readonly embedFallbackBaseUrl?: string | undefined;
}): Promise<OpenCodeBridge> {
  const client = new OpenCodeGoClient({
    apiKey: options.apiKey,
    userAgent: 'ollama-sdk-starter/1.0.0',
    allowanceGuard: false,
    timeoutMs: 90_000,
  });

  const freeModels = await discoverFreeModels(client);
  const defaultModel = options.defaultModel ?? freeModels[0]!.id;
  const maxContext = Math.max(...freeModels.map((m) => m.contextLimit ?? 128_000));
  const privacySummary = formatPrivacySummary(freeModels);

  const server = http.createServer(async (req, res) => {
    try {
      const path = (req.url ?? '/').split('?')[0];
      if (path === '/api/tags' || path === '/api/version') {
        sendJson(
          res,
          200,
          path === '/api/tags'
            ? { models: freeModels.map((m) => ({ name: m.id, model: m.id })) }
            : { version: 'opencode-bridge' },
        );
        return;
      }
      if (path === '/api/show' && req.method === 'POST') {
        sendJson(res, 200, {
          capabilities: ['completion', 'tools', 'thinking'],
          model_info: { 'general.context_length': maxContext },
        });
        return;
      }
      if (path === '/api/chat' && req.method === 'POST') {
        const body = await readJsonBody<OllamaChatBody>(req);
        await handleChat(body, res, client, defaultModel, freeModels);
        return;
      }
      if (path === '/api/embed' && req.method === 'POST') {
        const body = await readJsonBody<unknown>(req);
        await handleEmbedProxy(body, res, options.embedFallbackBaseUrl);
        return;
      }
      sendJson(res, 404, { error: `Unsupported bridge endpoint: ${req.method} ${path}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 502, { error: message });
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    model: defaultModel,
    freeModels,
    privacySummary,
    stop: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
