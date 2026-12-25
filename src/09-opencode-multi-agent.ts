/**
 * Demo 9 — OpenCode Go Multi-Agent Studio (Dynamic Free Models + TUI + Verify).
 *
 * Discovers all zero-cost chat models live from `GET /v1/models` (zero hardcoded
 * model ids) and spreads Planner / Builder / Reviewer across them, each pinned
 * to its own `x-opencode-session` id:
 *
 *   Plan -> Build -> Verify (tsc or ruby -w -c) -> Review -> Revise (when needed)
 *
 * Usage:
 *   npm run demo:opencode-multi-agent
 *   npm run demo:opencode-multi-agent -- --lang ruby --preset oop
 *   npm run demo:opencode-multi-agent -- --lang ts --preset oop --show-thinking
 *   npm run demo:opencode-multi-agent -- --lang ruby --task "Build a RetryPolicy class"
 */
import { OpenCodeGoClient } from '@nemesis-oss/ollama-sdk';
import { createAgentTelemetry, type AgentTelemetry, type StageTelemetry } from './support/agent-telemetry.js';
import { createStageStreamView, renderHeader, renderPipeline, renderSummary, type StageState } from './support/agent-tui.js';
import { assignRoleModels, discoverFreeModels, formatPrivacySummary } from './support/opencode-models.js';
import { verifyCodeSnippet, type TargetLang } from './support/ts-verify.js';

type OpenCodeSession = ReturnType<OpenCodeGoClient['session']>;
type Preset = 'default' | 'oop';

interface CliOptions {
  readonly lang: TargetLang;
  readonly preset: Preset;
  readonly task: string;
  readonly showThinking: boolean;
  readonly maxTokens: number;
  readonly writeLog: boolean;
  readonly verify: boolean;
}

interface AgentSpec {
  readonly role: 'Planner' | 'Builder' | 'Reviewer';
  readonly model: string;
  readonly sessionId: string;
  readonly systemPrompt: string;
}

const DEFAULT_TASKS: Record<TargetLang, Record<Preset, string>> = {
  ts: {
    default:
      'Write a small TypeScript function `parseRetryAfterMs(header: string | null, nowMs?: number): number | undefined` ' +
      'that handles RFC 9110 delay-seconds and HTTP-date values, rejecting negative numbers, floats, and invalid dates.',
    oop:
      'Design a small, strict TypeScript OOP `TokenBucket` rate-limiter class using composition (injectable clock) ' +
      'with `tryConsume(tokens?: number): boolean`, `availableTokens`, and `RangeError` input validation.',
  },
  ruby: {
    default:
      'Write a small Ruby class `RetryAfterParser` with `#parse_ms(header, now_ms:)` handling RFC 9110 delay-seconds ' +
      'and HTTP-date values, rejecting negative numbers, floats, and invalid dates.',
    oop:
      'Design a clean, idiomatic Ruby OOP `LRUCache` (with `#get`, `#set`, `#key?`, `#delete`, `#size`, ' +
      '`ArgumentError` on invalid capacity, and composition over inheritance). Include `# frozen_string_literal: true`.',
  },
};

function parseArgs(argv: readonly string[]): CliOptions {
  let lang: TargetLang = 'ts';
  let preset: Preset = 'default';
  let showThinking = false;
  let maxTokens = 8192;
  let writeLog = true;
  let verify = true;
  const taskParts: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--show-thinking') showThinking = true;
    else if (arg === '--no-log') writeLog = false;
    else if (arg === '--no-verify') verify = false;
    else if (arg === '--lang' && argv[i + 1]) lang = /^rb|ruby$/i.test(argv[++i] ?? '') ? 'ruby' : 'ts';
    else if (arg === '--preset' && argv[i + 1]) preset = /^oop$/i.test(argv[++i] ?? '') ? 'oop' : 'default';
    else if (arg === '--max-tokens' && argv[i + 1]) maxTokens = Math.max(512, Number(argv[++i]) || 8192);
    else if (arg === '--task' && argv[i + 1]) taskParts.push(argv[++i] ?? '');
    else if (!arg.startsWith('--')) taskParts.push(arg);
  }
  const task = taskParts.join(' ').trim() || DEFAULT_TASKS[lang][preset];
  return { lang, preset, task, showThinking, maxTokens, writeLog, verify };
}

function loadEnv(): void {
  try {
    process.loadEnvFile?.();
  } catch {
    // .env is optional when OPENCODE_API_KEY is exported in the shell
  }
}

function buildAgents(
  runId: string,
  models: { planner: string; builder: string; reviewer: string },
  opts: CliOptions,
) {
  const langLabel = opts.lang === 'ruby' ? 'Ruby' : 'TypeScript';
  const oopNote = opts.preset === 'oop'
    ? ' Apply pragmatic OOP (single responsibility, clear encapsulation, composition over inheritance, no speculative abstractions).'
    : '';
  const codeRules = opts.lang === 'ruby'
    ? 'Write clean, idiomatic Ruby (`# frozen_string_literal: true`, explicit validation, concise WHY comments only) inside a ```ruby fence.'
    : 'Write clean, minimal, strict TypeScript (no `any`, concise WHY comments only) inside a ```typescript fence.';
  return {
    Planner: {
      role: 'Planner' as const,
      model: models.planner,
      sessionId: `ses_starter_planner_${runId}`,
      systemPrompt: `You are a concise senior engineer planning a ${langLabel} task.${oopNote} Output a brief bullet plan (max 6 bullets): public API, rules, edge cases.`,
    },
    Builder: {
      role: 'Builder' as const,
      model: models.builder,
      sessionId: `ses_starter_builder_${runId}`,
      systemPrompt: `You are a pragmatic ${langLabel} developer.${oopNote} ${codeRules}`,
    },
    Reviewer: {
      role: 'Reviewer' as const,
      model: models.reviewer,
      sessionId: `ses_starter_reviewer_${runId}`,
      systemPrompt: `You are a strict ${langLabel} code reviewer.${oopNote} First line MUST be exactly "VERDICT: PASS" or "VERDICT: REVISE". Follow with at most 4 short bullet findings.`,
    },
  };
}

async function runStageOnce(ctx: {
  readonly stage: string;
  readonly agent: AgentSpec;
  readonly session: OpenCodeSession;
  readonly prompt: string;
  readonly opts: CliOptions;
  readonly telemetry: AgentTelemetry;
}): Promise<{ content: string; metrics: StageTelemetry }> {
  const { stage, agent, session, prompt, opts, telemetry } = ctx;
  const spanId = telemetry.startSpan(stage, { model: agent.model, sessionId: agent.sessionId });
  const view = createStageStreamView({ stage, model: agent.model, sessionId: agent.sessionId, spanId, showThinking: opts.showThinking });
  const startedAt = Date.now();
  const retriesBefore = telemetry.counters.retries;
  let ttftMs: number | undefined;
  let firstContentMs: number | undefined;
  let thinkingChars = 0;
  let content = '';
  const ticker = setInterval(() => {
    view.updateTicker({ stage, model: agent.model, elapsedMs: Date.now() - startedAt, ttftMs, thinkingChars, answerChars: content.length, httpStatus: telemetry.counters.lastEvent });
  }, 120);

  try {
    const stream = await session.chatStream({
      model: agent.model,
      messages: [
        { role: 'system', content: agent.systemPrompt },
        { role: 'user', content: prompt },
      ],
      max_tokens: opts.maxTokens,
    });
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta as { content?: string; reasoning_content?: string } | undefined;
      if (delta?.reasoning_content) {
        if (ttftMs === undefined) ttftMs = Date.now() - startedAt;
        thinkingChars += delta.reasoning_content.length;
        view.writeThinking(delta.reasoning_content);
      }
      if (delta?.content) {
        const now = Date.now() - startedAt;
        if (ttftMs === undefined) ttftMs = now;
        if (firstContentMs === undefined) firstContentMs = now;
        content += delta.content;
        view.writeContent(delta.content);
      }
    }
    const final = await stream.finalResult;
    const latencyMs = Date.now() - startedAt;
    const finishReason = final.choices[0]?.finish_reason ?? 'unknown';
    const usage = final.usage;
    const completionTokens = usage?.completion_tokens ?? 0;
    const metrics: StageTelemetry = {
      stage, spanId, model: agent.model, sessionId: agent.sessionId,
      status: finishReason === 'length' ? 'truncated' : 'ok', finishReason,
      ttftMs, firstContentMs, latencyMs,
      promptTokens: usage?.prompt_tokens ?? 0, completionTokens,
      reasoningTokens: usage?.opencode?.tokens?.reasoning ?? 0,
      cacheReadTokens: usage?.opencode?.tokens?.cache_read ?? 0,
      thinkingChars, answerChars: content.length,
      tokensPerSec: completionTokens / Math.max(0.05, (latencyMs - (ttftMs ?? 0)) / 1000),
      cost: usage?.cost ?? 0, listCost: usage?.opencode?.list_cost ?? 0,
      allowance: usage?.opencode?.allowance ?? 0,
      billingSource: usage?.opencode?.billing_source ?? 'unknown',
      retries: telemetry.counters.retries - retriesBefore,
    };
    clearInterval(ticker);
    view.finish(metrics);
    telemetry.recordStage(metrics);
    return { content: content.trim(), metrics };
  } catch (err) {
    clearInterval(ticker);
    throw err;
  }
}

async function runStageWithRetry(ctx: Parameters<typeof runStageOnce>[0]) {
  const first = await runStageOnce(ctx);
  if (first.content.length > 0 || first.metrics.finishReason !== 'length') return first;
  // Retry once on reasoning exhaustion before passing an empty draft downstream.
  return runStageOnce({
    ...ctx,
    stage: `${ctx.stage}*`,
    prompt: `${ctx.prompt}\n\nKeep your reasoning brief and emit the final output promptly.`,
  });
}

async function fetchUsageSafe(client: OpenCodeGoClient) {
  try {
    return await client.usage();
  } catch {
    return undefined;
  }
}

function shouldRevise(review: string, verifyFailed: boolean): boolean {
  return verifyFailed || /^\s*VERDICT:\s*REVISE\b/im.test(review);
}

async function main(): Promise<void> {
  loadEnv();
  const apiKey = process.env['OPENCODE_API_KEY'];
  if (!apiKey) {
    console.error('✗ OPENCODE_API_KEY is not set in .env or the environment.');
    process.exit(1);
  }
  const opts = parseArgs(process.argv.slice(2));
  const runId = Date.now().toString(36);
  const telemetry = createAgentTelemetry({ runId, apiKey, writeLog: opts.writeLog });

  // Keep allowanceGuard off: it checks GET /v1/usage globally and would block
  // zero-cost contributor models whenever the monthly Go window is at 100%.
  const client = new OpenCodeGoClient({
    apiKey,
    userAgent: 'ollama-sdk-starter-multi-agent/1.0.0',
    allowanceGuard: false,
    timeoutMs: 90_000,
    logger: telemetry.logger,
    onLifecycleEvent: telemetry.onLifecycleEvent,
  });

  const [freePool, usageBefore] = await Promise.all([discoverFreeModels(client), fetchUsageSafe(client)]);
  const assignment = assignRoleModels(freePool, {
    planner: process.env['OPENCODE_PLANNER_MODEL'],
    builder: process.env['OPENCODE_BUILDER_MODEL'],
    reviewer: process.env['OPENCODE_REVIEWER_MODEL'],
  });
  const agents = buildAgents(runId, {
    planner: assignment.planner.id, builder: assignment.builder.id, reviewer: assignment.reviewer.id,
  }, opts);
  const verifyLabel = opts.verify ? (opts.lang === 'ruby' ? 'ruby -w -c' : 'tsc') : 'off';
  telemetry.setUsageBefore(usageBefore);
  telemetry.emit('models.discovered', { pool: freePool.map((m) => m.id), assignment, lang: opts.lang, preset: opts.preset });

  renderHeader({
    runId, traceId: telemetry.traceId, task: opts.task,
    freePool: freePool.map((m) => m.id),
    roles: Object.values(agents).map((a) => ({ role: a.role, model: a.model })),
    privacySummary: formatPrivacySummary(freePool),
    usage: usageBefore, logPath: telemetry.logPath,
    showThinking: opts.showThinking, maxTokens: opts.maxTokens, verifyLabel,
  });

  const pipeline: Array<{ name: string; state: StageState }> = [
    { name: 'Plan', state: 'active' }, { name: 'Build', state: 'pending' },
    { name: 'Verify', state: opts.verify ? 'pending' : 'skipped' },
    { name: 'Review', state: 'pending' }, { name: 'Revise', state: 'pending' },
  ];
  const planner = client.session({ id: agents.Planner.sessionId });
  const builder = client.session({ id: agents.Builder.sessionId });
  const reviewer = client.session({ id: agents.Reviewer.sessionId });

  try {
    renderPipeline(pipeline);
    const plan = await runStageWithRetry({ stage: 'Plan', agent: agents.Planner, session: planner, prompt: opts.task, opts, telemetry });
    pipeline[0]!.state = plan.metrics.status;
    pipeline[1]!.state = 'active';
    renderPipeline(pipeline);

    const draft = await runStageWithRetry({ stage: 'Build', agent: agents.Builder, session: builder, prompt: `Task:\n${opts.task}\n\nPlan:\n${plan.content}`, opts, telemetry });
    pipeline[1]!.state = draft.metrics.status;

    let verifyNote = '';
    let verifyFailed = false;
    if (opts.verify) {
      pipeline[2]!.state = 'active';
      renderPipeline(pipeline);
      const check = await verifyCodeSnippet(draft.content, opts.lang);
      verifyFailed = !check.ok;
      pipeline[2]!.state = check.skipped ? 'skipped' : check.ok ? 'ok' : 'error';
      verifyNote = `\n\nVerification (${verifyLabel}):\n${check.summary}`;
      telemetry.emit('verify.code', { lang: opts.lang, ok: check.ok, skipped: check.skipped, summary: check.summary });
      console.log(`  [verify] ${check.summary}\n`);
    }

    pipeline[3]!.state = 'active';
    renderPipeline(pipeline);
    const review = await runStageWithRetry({ stage: 'Review', agent: agents.Reviewer, session: reviewer, prompt: `Task:\n${opts.task}\n\nCandidate implementation:\n${draft.content}${verifyNote}`, opts, telemetry });
    pipeline[3]!.state = review.metrics.status;

    if (shouldRevise(review.content, verifyFailed)) {
      pipeline[4]!.state = 'active';
      renderPipeline(pipeline);
      const langOut = opts.lang === 'ruby' ? 'Ruby' : 'TypeScript';
      const revised = await runStageWithRetry({ stage: 'Revise', agent: agents.Builder, session: builder, prompt: `Your previous solution:\n${draft.content}${verifyNote}\n\nReviewer feedback:\n${review.content}\n\nReturn the corrected ${langOut} code only.`, opts, telemetry });
      pipeline[4]!.state = revised.metrics.status;
      if (opts.verify) {
        const recheck = await verifyCodeSnippet(revised.content, opts.lang);
        telemetry.emit('verify.code.after_revise', { lang: opts.lang, ok: recheck.ok, skipped: recheck.skipped, summary: recheck.summary });
        console.log(`  [re-verify] ${recheck.summary}\n`);
      }
    } else {
      pipeline[4]!.state = 'skipped';
    }

    renderPipeline(pipeline);
    telemetry.setUsageAfter(await fetchUsageSafe(client));
    renderSummary(telemetry.stages, telemetry.counters, telemetry.logPath);
  } finally {
    telemetry.close();
  }
}

main().catch((err: unknown) => {
  console.error('✗ Multi-agent run failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
