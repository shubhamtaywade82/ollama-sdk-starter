/**
 * Runs syntax/type verification on the first code fence extracted from an
 * agent's output (`tsc --noEmit --strict` for TypeScript, `ruby -c` for Ruby),
 * using an isolated temp directory that is always removed.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type TargetLang = 'ts' | 'ruby';

export interface VerifyResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly summary: string;
}

function extractCodeBlock(markdown: string, lang: TargetLang): string | undefined {
  const pattern =
    lang === 'ruby'
      ? /```(?:ruby|rb)\s*\n([\s\S]*?)```/i
      : /```(?:typescript|ts)\s*\n([\s\S]*?)```/i;
  return markdown.match(pattern)?.[1]?.trim();
}

export async function verifyCodeSnippet(
  markdown: string,
  lang: TargetLang,
): Promise<VerifyResult> {
  const code = extractCodeBlock(markdown, lang);
  if (!code) {
    const label = lang === 'ruby' ? 'Ruby' : 'TypeScript';
    return { ok: true, skipped: true, summary: `No ${label} code block found to verify.` };
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-verify-'));
  const ext = lang === 'ruby' ? 'rb' : 'ts';
  const filePath = path.join(tmpDir, `candidate.${ext}`);

  try {
    await fs.writeFile(filePath, `${code}\n`, 'utf8');
    if (lang === 'ruby') {
      const { stdout } = await execFileAsync('ruby', ['-w', '-c', filePath]);
      const summary = stdout.trim() || 'Syntax OK';
      return { ok: true, skipped: false, summary: `ruby -w -c: ${summary}` };
    }
    const tscBin = path.resolve(process.cwd(), 'node_modules/.bin/tsc');
    await execFileAsync(tscBin, [
      '--noEmit',
      '--strict',
      '--target',
      'ES2022',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      '--noUncheckedIndexedAccess',
      '--skipLibCheck',
      filePath,
    ]);
    return { ok: true, skipped: false, summary: 'tsc --strict --noUncheckedIndexedAccess: PASSED' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const output = (e.stderr || e.stdout || e.message || 'Verification failed').trim();
    return { ok: false, skipped: false, summary: output.replaceAll(tmpDir + path.sep, '') };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}
