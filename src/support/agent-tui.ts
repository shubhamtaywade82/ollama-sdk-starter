/**
 * Zero-dependency ANSI terminal UI for the OpenCode multi-agent runner.
 * Degrades cleanly when stdout is not a TTY (e.g. CI or piped logs).
 */
import type { OpenCodeGoUsageResponse } from '@nemesis-oss/ollama-sdk';
import type { LifecycleCounters, StageTelemetry } from './agent-telemetry.js';
import { createStreamingMarkdownRenderer } from './code-highlight.js';

const IS_TTY = Boolean(process.stdout.isTTY);
const c = {
  reset: (s: string) => (IS_TTY ? `\x1b[0m${s}\x1b[0m` : s),
  bold: (s: string) => (IS_TTY ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (IS_TTY ? `\x1b[2m${s}\x1b[0m` : s),
  cyan: (s: string) => (IS_TTY ? `\x1b[36m${s}\x1b[0m` : s),
  green: (s: string) => (IS_TTY ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (IS_TTY ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s: string) => (IS_TTY ? `\x1b[31m${s}\x1b[0m` : s),
  magenta: (s: string) => (IS_TTY ? `\x1b[35m${s}\x1b[0m` : s),
};

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function renderBar(percent: number, width = 14): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  const raw = `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
  if (clamped >= 100) return c.red(raw);
  if (clamped >= 75) return c.yellow(raw);
  return c.green(raw);
}

function fmtMs(ms: number | undefined): string {
  if (ms === undefined) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function wrapText(text: string, width = 72): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    if (line.length + word.length + 1 > width && line.length > 0) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export type StageState = 'pending' | 'active' | 'ok' | 'truncated' | 'error' | 'skipped';

export interface TuiHeaderInfo {
  readonly runId: string;
  readonly traceId: string;
  readonly task: string;
  readonly freePool: readonly string[];
  readonly roles: ReadonlyArray<{ readonly role: string; readonly model: string }>;
  readonly privacySummary: string;
  readonly usage: OpenCodeGoUsageResponse | undefined;
  readonly logPath: string | undefined;
  readonly showThinking: boolean;
  readonly maxTokens: number;
  readonly verifyTypeScript: boolean;
}

export interface TickerSnapshot {
  readonly stage: string;
  readonly model: string;
  readonly elapsedMs: number;
  readonly ttftMs: number | undefined;
  readonly thinkingChars: number;
  readonly answerChars: number;
  readonly httpStatus: string;
}

export function renderHeader(info: TuiHeaderInfo): void {
  const width = 76;
  const bar = '═'.repeat(width);
  console.log(c.cyan(`╔${bar}╗`));
  console.log(c.cyan(`║`) + ` ${c.bold('OpenCode Go Multi-Agent Studio')} ${c.dim(`(free contributor tier)`)}`);
  console.log(c.cyan(`╠${bar}╣`));
  console.log(
    `  ${c.dim('run')} ${c.bold(info.runId)}   ${c.dim('trace')} ${info.traceId}   ` +
      `${c.dim('maxTokens')} ${info.maxTokens}   ${c.dim('verify')} ${info.verifyTypeScript ? 'tsc' : 'off'}   ` +
      `${c.dim('thinking')} ${info.showThinking ? 'stream' : 'ticker'}`,
  );
  if (info.logPath) {
    console.log(`  ${c.dim('trace log')} ${info.logPath}`);
  }
  console.log(`  ${c.dim('free pool')} ${info.freePool.join(', ')}`);
  console.log(`  ${c.dim('roles')} ${info.roles.map((r) => `${c.magenta(r.role)}→${r.model}`).join('  ')}`);
  console.log(`  ${c.dim('privacy')} ${c.yellow(info.privacySummary)}`);

  if (info.usage) {
    console.log('');
    for (const [name, win] of Object.entries(info.usage.usage)) {
      const paddedStatus = win.status.padEnd(13);
      const status = win.status === 'ok' ? c.green(paddedStatus) : c.red(paddedStatus);
      const reset = new Date(win.resetsAt).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
      console.log(
        `  ${name.padEnd(8)} [${renderBar(win.percent)}] ${String(win.percent).padStart(3)}%  ${status} ${c.dim(`resets ${reset}`)}`,
      );
    }
  }

  console.log('');
  for (const line of wrapText(info.task, width - 8)) {
    console.log(`  ${c.dim('task')}  ${line}`);
  }
  console.log(c.cyan(`╚${bar}╝\n`));
}

export function renderPipeline(states: ReadonlyArray<{ readonly name: string; readonly state: StageState }>): void {
  const icon = (s: StageState): string => {
    if (s === 'ok') return c.green('●');
    if (s === 'active') return c.cyan('◐');
    if (s === 'truncated') return c.yellow('▲');
    if (s === 'error') return c.red('✗');
    if (s === 'skipped') return c.dim('—');
    return c.dim('○');
  };
  const label = states.map((s) => `${icon(s.state)} ${s.state === 'active' ? c.bold(s.name) : s.name}`).join(c.dim('  ──▶  '));
  console.log(`  ${label}\n`);
}

export function createStageStreamView(options: {
  readonly stage: string;
  readonly model: string;
  readonly sessionId: string;
  readonly spanId: string;
  readonly showThinking: boolean;
}) {
  let spinIdx = 0;
  let thinkingHeaderShown = false;
  let answerStarted = false;
  let tickerActive = false;
  const markdown = createStreamingMarkdownRenderer('│ ');

  console.log(
    c.cyan(`┌─ ${c.bold(options.stage)}`) +
      `  ${c.magenta(options.model)}  ${c.dim(`session=${options.sessionId} span=${options.spanId}`)}`,
  );

  const clearLine = (): void => {
    if (IS_TTY && tickerActive) {
      process.stdout.write('\r\x1b[2K');
      tickerActive = false;
    }
  };

  return {
    updateTicker: (snap: TickerSnapshot): void => {
      if (!IS_TTY || answerStarted || options.showThinking) return;
      const frame = SPINNER[spinIdx++ % SPINNER.length] ?? '⠋';
      const line =
        `${c.cyan(frame)} ${c.dim('reasoning')} ${snap.thinkingChars} chars  ` +
        `${c.dim('elapsed')} ${fmtMs(snap.elapsedMs)}  ${c.dim('ttft')} ${fmtMs(snap.ttftMs)}  ` +
        `${c.dim(snap.httpStatus)}`;
      process.stdout.write(`\r\x1b[2K  ${line}`);
      tickerActive = true;
    },
    writeThinking: (delta: string): void => {
      if (!options.showThinking) return;
      if (!thinkingHeaderShown) {
        process.stdout.write(c.dim('│ [thinking]\n│ '));
        thinkingHeaderShown = true;
      }
      process.stdout.write(c.dim(delta.replaceAll('\n', '\n│ ')));
    },
    writeContent: (delta: string): void => {
      if (!answerStarted) {
        clearLine();
        if (thinkingHeaderShown) process.stdout.write('\n│\n');
        answerStarted = true;
      }
      markdown.write(delta);
    },
    finish: (metrics: StageTelemetry): void => {
      clearLine();
      markdown.flush();
      if (!answerStarted && !thinkingHeaderShown) {
        process.stdout.write(`│ ${c.yellow(`(empty output; finishReason=${metrics.finishReason})`)}\n`);
      }
      const badge =
        metrics.status === 'ok'
          ? c.green('OK')
          : metrics.status === 'truncated'
            ? c.yellow('TRUNCATED')
            : c.red('ERROR');
      console.log(
        `└─ ${badge}  ${c.dim('ttft')}=${fmtMs(metrics.ttftMs)}  ${c.dim('total')}=${fmtMs(metrics.latencyMs)}  ` +
          `${c.dim('speed')}=${metrics.tokensPerSec.toFixed(1)} tok/s  ` +
          `${c.dim('tok')}=${metrics.promptTokens}/${metrics.completionTokens} (reason=${metrics.reasoningTokens})  ` +
          `${c.dim('cost')}=$${metrics.cost}\n`,
      );
    },
  };
}

export function renderSummary(
  stages: readonly StageTelemetry[],
  counters: LifecycleCounters,
  logPath: string | undefined,
): void {
  const header =
    `  ${'Stage'.padEnd(9)} ${'Model'.padEnd(24)} ${'Status'.padEnd(9)} ${'TTFT'.padStart(7)} ` +
    `${'Total'.padStart(7)} ${'tok/s'.padStart(7)} ${'In/Out/Rsn'.padStart(14)} ${'Cost'.padStart(6)}`;
  console.log(c.cyan(`╔${'═'.repeat(88)}╗`));
  console.log(c.bold('  Telemetry & Observability Summary'));
  console.log(c.dim(header));
  console.log(c.dim(`  ${'─'.repeat(86)}`));

  let totalMs = 0;
  let totalIn = 0;
  let totalOut = 0;
  let totalReason = 0;
  let totalCost = 0;
  let totalList = 0;

  for (const s of stages) {
    totalMs += s.latencyMs;
    totalIn += s.promptTokens;
    totalOut += s.completionTokens;
    totalReason += s.reasoningTokens;
    totalCost += s.cost;
    totalList += s.listCost;
    const tokStr = `${s.promptTokens}/${s.completionTokens}/${s.reasoningTokens}`;
    console.log(
      `  ${s.stage.padEnd(9)} ${s.model.padEnd(24)} ${s.status.padEnd(9)} ${fmtMs(s.ttftMs).padStart(7)} ` +
        `${fmtMs(s.latencyMs).padStart(7)} ${s.tokensPerSec.toFixed(1).padStart(7)} ${tokStr.padStart(14)} ` +
        `$${s.cost}`.padStart(6),
    );
  }

  console.log(c.dim(`  ${'─'.repeat(86)}`));
  console.log(
    `  ${c.bold('Totals')}: ${stages.length} stage(s) | ${fmtMs(totalMs)} | ` +
      `in=${totalIn} out=${totalOut} reason=${totalReason} | cost=$${totalCost} (list=$${totalList.toFixed(4)})`,
  );
  console.log(
    `  ${c.bold('HTTP')}: ${counters.requests} req | ${c.green(`${counters.successes} ok`)} | ` +
      `${counters.retries} retries | ${counters.errors > 0 ? c.red(`${counters.errors} err`) : '0 err'}`,
  );
  if (logPath) console.log(`  ${c.bold('Trace')}: ${logPath}`);
  console.log(c.cyan(`╚${'═'.repeat(88)}╝`));
}
