/**
 * Runs strict `tsc --noEmit` on the first TypeScript code fence extracted from
 * an agent's output, using an isolated temp directory that is always removed.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface TypeCheckResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly summary: string;
}

function extractTsBlock(markdown: string): string | undefined {
  const match = markdown.match(/```(?:typescript|ts)\s*\n([\s\S]*?)```/i);
  return match?.[1]?.trim();
}

export async function verifyTypeScriptSnippet(markdown: string): Promise<TypeCheckResult> {
  const code = extractTsBlock(markdown);
  if (!code) {
    return { ok: true, skipped: true, summary: 'No TypeScript code block found to typecheck.' };
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-verify-'));
  const filePath = path.join(tmpDir, 'candidate.ts');
  const tscBin = path.resolve(process.cwd(), 'node_modules/.bin/tsc');

  try {
    await fs.writeFile(filePath, `${code}\n`, 'utf8');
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
    const output = (e.stdout || e.stderr || e.message || 'TypeScript check failed').trim();
    return { ok: false, skipped: false, summary: output.replaceAll(tmpDir + path.sep, '') };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}
