/**
 * Structured observability, JSONL trace logging, and telemetry collector for
 * multi-agent OpenCode Go runs. Zero external dependencies.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  Logger,
  OpenCodeGoUsageResponse,
  RequestLifecycleEvent,
} from '@nemesis-oss/ollama-sdk';

export interface StageTelemetry {
  readonly stage: string;
  readonly spanId: string;
  readonly model: string;
  readonly sessionId: string;
  readonly status: 'ok' | 'truncated' | 'error';
  readonly finishReason: string;
  readonly ttftMs: number | undefined;
  readonly firstContentMs: number | undefined;
  readonly latencyMs: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly thinkingChars: number;
  readonly answerChars: number;
  readonly tokensPerSec: number;
  readonly cost: number;
  readonly listCost: number;
  readonly allowance: number;
  readonly billingSource: string;
  readonly retries: number;
}

export interface LifecycleCounters {
  requests: number;
  successes: number;
  retries: number;
  errors: number;
  lastEvent: string;
}

export interface AgentTelemetry {
  readonly runId: string;
  readonly traceId: string;
  readonly logPath: string | undefined;
  readonly logger: Logger;
  readonly onLifecycleEvent: (event: RequestLifecycleEvent) => void;
  readonly counters: LifecycleCounters;
  readonly stages: StageTelemetry[];
  readonly usageBefore: OpenCodeGoUsageResponse | undefined;
  emit: (event: string, data?: Record<string, unknown>) => void;
  startSpan: (stage: string, meta: Record<string, unknown>) => string;
  recordStage: (stage: StageTelemetry) => void;
  setUsageBefore: (usage: OpenCodeGoUsageResponse | undefined) => void;
  setUsageAfter: (usage: OpenCodeGoUsageResponse | undefined) => void;
  close: () => void;
}

function redact(value: unknown, secret: string): unknown {
  if (!secret) return value;
  if (typeof value === 'string') return value.replaceAll(secret, '[REDACTED]');
  if (Array.isArray(value)) return value.map((item) => redact(item, secret));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v, secret);
    return out;
  }
  return value;
}

function openTraceStream(runId: string, enabled: boolean): {
  stream: fs.WriteStream | undefined;
  logPath: string | undefined;
} {
  if (!enabled) return { stream: undefined, logPath: undefined };
  const dir = path.resolve(process.cwd(), 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, `opencode-multi-agent-${runId}.jsonl`);
  return { stream: fs.createWriteStream(logPath, { flags: 'a' }), logPath };
}

function createLogFn(
  level: 'debug' | 'info' | 'warn' | 'error',
  emit: (event: string, data?: Record<string, unknown>) => void,
) {
  return (message: string, context?: Record<string, unknown>): void => {
    emit(`log.${level}`, { message, ...(context ? { context } : {}) });
  };
}

function summarizeLifecycle(event: RequestLifecycleEvent): string {
  if (event.type === 'start') return `→ ${event.method} ${new URL(event.url).pathname}`;
  if (event.type === 'success') return `← HTTP ${event.status} (${event.durationMs}ms)`;
  if (event.type === 'retry') return `↻ retry #${event.attempt} in ${event.delayMs}ms`;
  return `✗ error (${event.durationMs}ms): ${event.error.message}`;
}

export function createAgentTelemetry(options: {
  readonly runId: string;
  readonly apiKey: string;
  readonly writeLog: boolean;
  readonly onHttpEvent?: (summary: string) => void;
}): AgentTelemetry {
  const traceId = crypto.randomBytes(8).toString('hex');
  const { stream, logPath } = openTraceStream(options.runId, options.writeLog);
  const counters: LifecycleCounters = {
    requests: 0,
    successes: 0,
    retries: 0,
    errors: 0,
    lastEvent: 'idle',
  };
  const stages: StageTelemetry[] = [];
  let usageBefore: OpenCodeGoUsageResponse | undefined;
  let usageAfter: OpenCodeGoUsageResponse | undefined;

  const emit = (event: string, data?: Record<string, unknown>): void => {
    if (!stream) return;
    const record = {
      ts: new Date().toISOString(),
      traceId,
      runId: options.runId,
      event,
      ...(data ? (redact(data, options.apiKey) as Record<string, unknown>) : {}),
    };
    stream.write(JSON.stringify(record) + '\n');
  };

  const onLifecycleEvent = (event: RequestLifecycleEvent): void => {
    if (event.type === 'start') counters.requests += 1;
    if (event.type === 'success') counters.successes += 1;
    if (event.type === 'retry') counters.retries += 1;
    if (event.type === 'error') counters.errors += 1;
    counters.lastEvent = summarizeLifecycle(event);
    options.onHttpEvent?.(counters.lastEvent);
    emit(`http.${event.type}`, {
      requestId: event.requestId,
      ...(event.type === 'start' ? { method: event.method, url: event.url } : {}),
      ...(event.type === 'success' ? { status: event.status, durationMs: event.durationMs } : {}),
      ...(event.type === 'retry'
        ? { attempt: event.attempt, delayMs: event.delayMs, error: event.error.message }
        : {}),
      ...(event.type === 'error'
        ? { durationMs: event.durationMs, error: event.error.message }
        : {}),
    });
  };

  const logger: Logger = {
    debug: createLogFn('debug', emit),
    info: createLogFn('info', emit),
    warn: createLogFn('warn', emit),
    error: createLogFn('error', emit),
  };

  return {
    runId: options.runId,
    traceId,
    logPath,
    logger,
    onLifecycleEvent,
    counters,
    stages,
    get usageBefore() {
      return usageBefore;
    },
    emit,
    startSpan: (stage, meta) => {
      const spanId = crypto.randomBytes(4).toString('hex');
      emit('span.start', { stage, spanId, ...meta });
      return spanId;
    },
    recordStage: (stage) => {
      stages.push(stage);
      emit('span.end', { ...stage });
    },
    setUsageBefore: (usage) => {
      usageBefore = usage;
      emit('usage.before', { usage });
    },
    setUsageAfter: (usage) => {
      usageAfter = usage;
      emit('usage.after', { usage });
    },
    close: () => {
      emit('run.end', {
        stageCount: stages.length,
        counters,
        usageAfter,
      });
      stream?.end();
    },
  };
}
