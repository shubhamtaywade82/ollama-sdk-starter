/**
 * Zero-dependency ANSI syntax highlighter and lightweight markdown line
 * formatter for streaming terminal output. Disables colors on non-TTY stdout.
 */

const IS_TTY = Boolean(process.stdout.isTTY);
const ansi = (code: string, s: string): string => (IS_TTY ? `\x1b[${code}m${s}\x1b[0m` : s);

const TS_KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
  'for', 'from', 'function', 'get', 'if', 'implements', 'import', 'in', 'instanceof',
  'interface', 'let', 'new', 'of', 'private', 'protected', 'public', 'readonly',
  'return', 'set', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'type', 'typeof', 'undefined', 'var', 'void', 'while', 'yield',
]);

const TS_TYPES = new Set([
  'Array', 'Boolean', 'Date', 'Error', 'Map', 'Math', 'Number', 'Object', 'Promise',
  'RangeError', 'Record', 'RegExp', 'Set', 'String', 'TypeError', 'boolean', 'never',
  'null', 'number', 'string', 'symbol', 'unknown',
]);

const RUBY_KEYWORDS = new Set([
  'alias', 'and', 'attr_accessor', 'attr_reader', 'attr_writer', 'begin', 'break',
  'case', 'class', 'def', 'defined?', 'do', 'else', 'elsif', 'end', 'ensure',
  'extend', 'false', 'for', 'if', 'in', 'include', 'module', 'next', 'nil', 'not',
  'or', 'prepend', 'private', 'protected', 'public', 'raise', 'redo', 'require',
  'require_relative', 'rescue', 'retry', 'return', 'self', 'super', 'then', 'true',
  'undef', 'unless', 'until', 'when', 'while', 'yield',
]);

// Single-pass tokenizers avoid corrupting ANSI escape sequences inserted earlier.
const TOKEN_RE =
  /(\/\/.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[dgimsuvy]*|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

const RUBY_TOKEN_RE =
  /(#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/(?![\s=])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[imxo]*|:[A-Za-z_][A-Za-z0-9_?!]*|@@?[A-Za-z_][A-Za-z0-9_]*|\b\d+(?:_\d+)*(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*[?!]?)/g;

function highlightRubyLine(line: string): string {
  return line.replace(RUBY_TOKEN_RE, (tok) => {
    if (tok.startsWith('#')) return ansi('2;3', tok);
    if (tok.startsWith('"') || tok.startsWith("'")) return ansi('32', tok);
    if (tok.startsWith('/')) return ansi('33', tok);
    if (tok.startsWith(':')) return ansi('35', tok);
    if (tok.startsWith('@')) return ansi('36', tok);
    if (/^\d/.test(tok)) return ansi('35', tok);
    if (RUBY_KEYWORDS.has(tok)) return ansi('1;36', tok);
    if (/^[A-Z]/.test(tok)) return ansi('33', tok);
    return tok;
  });
}

/** Highlights a single line of TypeScript, JavaScript, JSON, or Ruby source code. */
export function highlightCodeLine(line: string, lang: string): string {
  if (!IS_TTY) return line;
  if (/^(rb|ruby|gemspec|rake)$/i.test(lang)) {
    return highlightRubyLine(line);
  }
  if (lang && !/^(ts|typescript|js|javascript|tsx|jsx|mjs|cjs|json)$/i.test(lang)) {
    return ansi('37', line);
  }
  return line.replace(TOKEN_RE, (tok) => {
    if (tok.startsWith('//') || tok.startsWith('/*')) return ansi('2;3', tok);
    if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) return ansi('32', tok);
    if (tok.startsWith('/')) return ansi('33', tok);
    if (/^\d/.test(tok)) return ansi('35', tok);
    if (TS_KEYWORDS.has(tok)) return ansi('1;36', tok);
    if (TS_TYPES.has(tok)) return ansi('33', tok);
    return tok;
  });
}

/** Formats inline markdown prose (verdicts, bold, inline code). */
export function formatProseLine(line: string): string {
  if (!IS_TTY) return line;
  if (/^\s*VERDICT:\s*PASS\b/i.test(line)) {
    return ansi('1;32', `✓ ${line.trim()}`);
  }
  if (/^\s*VERDICT:\s*REVISE\b/i.test(line)) {
    return ansi('1;33', `△ ${line.trim()}`);
  }
  return line
    .replace(/`([^`]+)`/g, (_m, code: string) => ansi('36', code))
    .replace(/\*\*([^*]+)\*\*/g, (_m, bold: string) => ansi('1', bold));
}

export interface StreamingMarkdownRenderer {
  readonly write: (delta: string) => void;
  readonly flush: () => void;
}

/**
 * Line-buffered renderer that formats fenced code blocks with box borders,
 * dim line numbers, and syntax highlighting as chunks stream in.
 */
export function createStreamingMarkdownRenderer(prefix = '│ '): StreamingMarkdownRenderer {
  let buffer = '';
  let inCode = false;
  let codeLang = '';
  let codeLineNo = 0;
  const barWidth = 62;

  const renderLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, '');
    const fence = line.match(/^\s*```([A-Za-z0-9_+-]*)\s*$/);
    if (fence) {
      if (!inCode) {
        inCode = true;
        codeLang = fence[1] ?? '';
        codeLineNo = 0;
        const label = codeLang ? ` ${codeLang} ` : ' code ';
        const fill = '─'.repeat(Math.max(4, barWidth - label.length - 1));
        process.stdout.write(`${prefix}${ansi('2;36', `╭─${label}${fill}`)}\n`);
      } else {
        inCode = false;
        codeLang = '';
        process.stdout.write(`${prefix}${ansi('2;36', `╰${'─'.repeat(barWidth + 1)}`)}\n`);
      }
      return;
    }

    if (inCode) {
      codeLineNo += 1;
      const num = ansi('2', `${String(codeLineNo).padStart(2, ' ')} │ `);
      process.stdout.write(`${prefix}${ansi('2;36', '│')} ${num}${highlightCodeLine(line, codeLang)}\n`);
      return;
    }
    process.stdout.write(`${prefix}${formatProseLine(line)}\n`);
  };

  return {
    write: (delta) => {
      buffer += delta;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        renderLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf('\n');
      }
    },
    flush: () => {
      if (buffer.length > 0) {
        renderLine(buffer);
        buffer = '';
      }
      if (inCode) {
        inCode = false;
        process.stdout.write(`${prefix}${ansi('2;36', `╰${'─'.repeat(barWidth + 1)}`)}\n`);
      }
    },
  };
}
