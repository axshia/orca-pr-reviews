export type SyntaxLanguage =
  | 'ruby'
  | 'ts'
  | 'tsx'
  | 'js'
  | 'hcl'
  | 'yaml'
  | 'json'
  | 'sql'
  | 'python'
  | 'go'
  | 'rust'
  | 'shell'
  | 'css'
  | 'html'
  | 'diff'
  | 'plain'

function esc(raw: string): string {
  return raw.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      })[ch] || ch
  )
}

function wrapTok(cls: string, raw: string): string {
  return `<span class="${cls}">${esc(raw)}</span>`
}

/**
 * ファイル名またはコードブロックの言語指定子からシンタックスハイライト対象言語を判定する。
 */
export function detectSyntaxLanguage(filenameOrLang: string | null | undefined): SyntaxLanguage {
  const clean = (filenameOrLang || '').trim().toLowerCase()
  if (!clean) return 'plain'

  // コードフェンス指定子
  switch (clean) {
    case 'rb':
    case 'ruby':
    case 'erb':
    case 'rake':
      return 'ruby'
    case 'ts':
    case 'typescript':
      return 'ts'
    case 'tsx':
      return 'tsx'
    case 'js':
    case 'jsx':
    case 'javascript':
    case 'mjs':
    case 'vue':
    case 'svelte':
      return 'js'
    case 'tf':
    case 'tfvars':
    case 'hcl':
    case 'terraform':
      return 'hcl'
    case 'yml':
    case 'yaml':
      return 'yaml'
    case 'json':
    case 'jsonc':
      return 'json'
    case 'sql':
    case 'postgresql':
    case 'mysql':
    case 'graphql':
    case 'gql':
    case 'prisma':
      return 'sql'
    case 'py':
    case 'python':
      return 'python'
    case 'go':
    case 'golang':
      return 'go'
    case 'rs':
    case 'rust':
      return 'rust'
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'shell':
      return 'shell'
    case 'css':
    case 'scss':
    case 'sass':
      return 'css'
    case 'html':
    case 'xml':
    case 'svg':
      return 'html'
    case 'diff':
    case 'patch':
      return 'diff'
  }

  const base = clean.split('/').pop() || clean
  if (
    clean.endsWith('.rb') ||
    clean.endsWith('.rake') ||
    clean.endsWith('.gemspec') ||
    clean.endsWith('.erb') ||
    clean.endsWith('.ru') ||
    base === 'gemfile' ||
    base === 'rakefile'
  ) {
    return 'ruby'
  }
  if (clean.endsWith('.tsx')) return 'tsx'
  if (clean.endsWith('.ts') || clean.endsWith('.mts') || clean.endsWith('.cts')) return 'ts'
  if (
    clean.endsWith('.js') ||
    clean.endsWith('.jsx') ||
    clean.endsWith('.mjs') ||
    clean.endsWith('.vue') ||
    clean.endsWith('.svelte')
  ) {
    return 'js'
  }
  if (clean.endsWith('.tf') || clean.endsWith('.tfvars') || clean.endsWith('.hcl')) return 'hcl'
  if (clean.endsWith('.yml') || clean.endsWith('.yaml')) return 'yaml'
  if (clean.endsWith('.json') || clean.endsWith('.jsonc')) return 'json'
  if (
    clean.endsWith('.sql') ||
    clean.endsWith('.graphql') ||
    clean.endsWith('.gql') ||
    clean.endsWith('.prisma')
  ) {
    return 'sql'
  }
  if (clean.endsWith('.py')) return 'python'
  if (clean.endsWith('.go')) return 'go'
  if (clean.endsWith('.rs')) return 'rust'
  if (
    clean.endsWith('.sh') ||
    clean.endsWith('.bash') ||
    clean.endsWith('.zsh') ||
    base === 'dockerfile' ||
    base.startsWith('dockerfile.')
  ) {
    return 'shell'
  }
  if (clean.endsWith('.css') || clean.endsWith('.scss') || clean.endsWith('.sass')) return 'css'
  if (clean.endsWith('.html') || clean.endsWith('.htm') || clean.endsWith('.svg')) return 'html'

  return 'plain'
}

const RUBY_KEYWORDS = new Set([
  'def',
  'class',
  'module',
  'include',
  'extend',
  'prepend',
  'private',
  'protected',
  'public',
  'do',
  'end',
  'if',
  'elsif',
  'else',
  'unless',
  'case',
  'when',
  'then',
  'while',
  'until',
  'for',
  'in',
  'begin',
  'rescue',
  'ensure',
  'retry',
  'raise',
  'return',
  'next',
  'break',
  'yield',
  'super',
  'and',
  'or',
  'not',
  'defined?',
  'attr_reader',
  'attr_writer',
  'attr_accessor',
  'attr_readonly',
  'validates',
  'validate',
  'normalizes',
  'belongs_to',
  'has_many',
  'has_one',
  'scope',
  'enum',
  'before_validation',
  'before_save',
  'after_commit',
  'require',
  'require_relative',
  'describe',
  'context',
  'it',
  'let',
  'let!',
  'before',
  'expect'
])

const RUBY_LITERALS = new Set(['true', 'false', 'nil', 'self'])

const TS_KEYWORDS = new Set([
  'import',
  'export',
  'from',
  'default',
  'type',
  'interface',
  'enum',
  'implements',
  'extends',
  'const',
  'let',
  'var',
  'function',
  'class',
  'async',
  'await',
  'return',
  'if',
  'else',
  'switch',
  'case',
  'break',
  'continue',
  'for',
  'of',
  'in',
  'while',
  'do',
  'try',
  'catch',
  'finally',
  'throw',
  'new',
  'typeof',
  'instanceof',
  'keyof',
  'readonly',
  'as',
  'satisfies',
  'void',
  'delete',
  'yield',
  'private',
  'protected',
  'public',
  'static'
])

const TS_TYPES = new Set([
  'string',
  'number',
  'boolean',
  'unknown',
  'never',
  'any',
  'object',
  'bigint',
  'symbol',
  'Promise',
  'Record',
  'Partial',
  'Pick',
  'Omit',
  'Readonly',
  'Map',
  'Set',
  'Array'
])

const TS_LITERALS = new Set(['true', 'false', 'null', 'undefined', 'this'])

const HCL_KEYWORDS = new Set([
  'resource',
  'module',
  'variable',
  'locals',
  'data',
  'output',
  'provider',
  'terraform',
  'dynamic',
  'for_each',
  'count',
  'for',
  'in',
  'if',
  'endif'
])

const HCL_TYPES = new Set([
  'string',
  'number',
  'bool',
  'list',
  'map',
  'set',
  'object',
  'tuple',
  'optional',
  'any'
])

const PYTHON_KEYWORDS = new Set([
  'def',
  'class',
  'import',
  'from',
  'as',
  'return',
  'yield',
  'if',
  'elif',
  'else',
  'for',
  'while',
  'in',
  'not',
  'and',
  'or',
  'is',
  'with',
  'try',
  'except',
  'finally',
  'raise',
  'pass',
  'break',
  'continue',
  'async',
  'await',
  'lambda'
])

const GO_RUST_KEYWORDS = new Set([
  'func',
  'fn',
  'package',
  'import',
  'use',
  'mod',
  'pub',
  'struct',
  'enum',
  'trait',
  'impl',
  'interface',
  'type',
  'let',
  'mut',
  'var',
  'const',
  'if',
  'else',
  'match',
  'switch',
  'case',
  'for',
  'range',
  'while',
  'loop',
  'return',
  'defer',
  'go',
  'select',
  'where',
  'async',
  'await'
])

const SQL_KEYWORDS = new Set([
  'SELECT',
  'FROM',
  'WHERE',
  'JOIN',
  'LEFT',
  'RIGHT',
  'INNER',
  'OUTER',
  'ON',
  'GROUP',
  'BY',
  'ORDER',
  'ASC',
  'DESC',
  'LIMIT',
  'OFFSET',
  'HAVING',
  'INSERT',
  'INTO',
  'VALUES',
  'UPDATE',
  'SET',
  'DELETE',
  'CREATE',
  'ALTER',
  'DROP',
  'TABLE',
  'INDEX',
  'UNIQUE',
  'PRIMARY',
  'FOREIGN',
  'KEY',
  'REFERENCES',
  'CONSTRAINT',
  'ADD',
  'COLUMN',
  'NOT',
  'NULL',
  'DEFAULT',
  'AND',
  'OR',
  'IN',
  'EXISTS',
  'AS',
  'DISTINCT',
  'COUNT',
  'SUM',
  'MAX',
  'MIN',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'WITH',
  'FOR',
  'NO',
  'SHARE'
])

/**
 * 1 行のコード文字列を言語別にトークン分割し、XSS 安全な色分け済み HTML を返す。
 */
export function highlightCodeLineHtml(line: string, lang: SyntaxLanguage): string {
  if (!line) return ''

  if (lang === 'diff') {
    if (line.startsWith('@@')) return wrapTok('tok-sym', line)
    if (line.startsWith('+')) return wrapTok('tok-str', line)
    if (line.startsWith('-')) return wrapTok('tok-kw', line)
    return esc(line)
  }

  if (lang === 'yaml') return highlightYamlLine(line)
  if (lang === 'json') return highlightJsonLine(line)
  if (lang === 'hcl') return highlightHclLine(line)
  if (lang === 'sql') return highlightSqlLine(line)
  if (lang === 'html') return highlightHtmlLine(line)
  if (lang === 'css') return highlightCssLine(line)
  if (lang === 'ruby') return highlightRubyLine(line)
  if (lang === 'ts' || lang === 'tsx' || lang === 'js') return highlightTsLine(line, lang === 'tsx')
  if (lang === 'python') return highlightGenericCodeLine(line, '#', PYTHON_KEYWORDS, new Set(['True', 'False', 'None', 'self']))
  if (lang === 'go' || lang === 'rust') {
    return highlightGenericCodeLine(line, '//', GO_RUST_KEYWORDS, new Set(['true', 'false', 'nil', 'None', 'Some', 'Ok', 'Err', 'self']))
  }
  if (lang === 'shell') {
    return highlightGenericCodeLine(
      line,
      '#',
      new Set(['if', 'then', 'else', 'fi', 'for', 'in', 'do', 'done', 'case', 'esac', 'function', 'export', 'local', 'readonly', 'return', 'exit', 'set', 'FROM', 'RUN', 'COPY', 'ADD', 'ENV', 'WORKDIR', 'CMD', 'ENTRYPOINT', 'ARG']),
      new Set(['true', 'false'])
    )
  }

  return esc(line)
}

export function highlightCodeBlockHtml(code: string, lang: SyntaxLanguage): string {
  return code
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => highlightCodeLineHtml(l, lang))
    .join('\n')
}

function highlightYamlLine(line: string): string {
  // 行頭・空白直後の # コメントを分離（クォート外のみ）
  const { codePart, commentPart } = splitTrailingHashComment(line)
  let out = ''

  const keyMatch = codePart.match(/^(\s*(?:-\s+)?)([A-Za-z0-9_./-]+)(\s*:(?:\s|$))(.*)$/)
  if (keyMatch) {
    out += esc(keyMatch[1])
    out += wrapTok('tok-key', keyMatch[2])
    out += esc(keyMatch[3])
    out += highlightYamlValue(keyMatch[4])
  } else {
    out += highlightYamlValue(codePart)
  }

  if (commentPart) {
    out += wrapTok('tok-cmt', commentPart)
  }
  return out
}

function highlightYamlValue(val: string): string {
  if (!val) return ''
  const tokenRe = /"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[&*][A-Za-z0-9_-]+|\b(?:true|false|null|nullify|yes|no|all)\b|-?\b\d+(?:\.\d+)?\b/g
  let out = ''
  let last = 0
  for (const m of val.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    if (idx > last) out += esc(val.slice(last, idx))
    const tok = m[0]
    if (tok.startsWith('"') || tok.startsWith("'")) out += wrapTok('tok-str', tok)
    else if (tok.startsWith('&') || tok.startsWith('*')) out += wrapTok('tok-sym', tok)
    else if (/^-?\d/.test(tok)) out += wrapTok('tok-num', tok)
    else out += wrapTok('tok-lit', tok)
    last = idx + tok.length
  }
  if (last < val.length) out += esc(val.slice(last))
  return out
}

function highlightJsonLine(line: string): string {
  const tokenRe = /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g
  let out = ''
  let last = 0
  for (const m of line.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    if (idx > last) out += esc(line.slice(last, idx))
    if (m[1]) {
      if (m[2]) {
        out += wrapTok('tok-key', m[1]) + esc(m[2])
      } else {
        out += wrapTok('tok-str', m[1])
      }
    } else if (/^-?\d/.test(m[0])) {
      out += wrapTok('tok-num', m[0])
    } else {
      out += wrapTok('tok-lit', m[0])
    }
    last = idx + m[0].length
  }
  if (last < line.length) out += esc(line.slice(last))
  return out
}

function highlightHclLine(line: string): string {
  const tokenRe =
    /(?:#|\/\/).*$|"(?:\\.|[^"\\])*"|\b[A-Za-z_][A-Za-z0-9_-]*\b(?=\s*=)|\b[A-Za-z_][A-Za-z0-9_-]*\b|-?\b\d+(?:\.\d+)?\b/g
  let out = ''
  let last = 0
  for (const m of line.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    if (idx > last) out += esc(line.slice(last, idx))
    const tok = m[0]
    const after = line.slice(idx + tok.length)
    if (tok.startsWith('#') || tok.startsWith('//')) out += wrapTok('tok-cmt', tok)
    else if (tok.startsWith('"')) out += wrapTok('tok-str', tok)
    else if (/^\s*=[^=]/.test(after)) out += wrapTok('tok-key', tok)
    else if (HCL_KEYWORDS.has(tok)) out += wrapTok('tok-kw', tok)
    else if (HCL_TYPES.has(tok)) out += wrapTok('tok-typ', tok)
    else if (tok === 'true' || tok === 'false' || tok === 'null') out += wrapTok('tok-lit', tok)
    else if (/^-?\d/.test(tok)) out += wrapTok('tok-num', tok)
    else if (/^\s*\(/.test(after)) out += wrapTok('tok-fn', tok)
    else out += esc(tok)
    last = idx + tok.length
  }
  if (last < line.length) out += esc(line.slice(last))
  return out
}

function highlightRubyLine(line: string): string {
  // ClassName#method_name のインスタンスメソッド記法をコメントと誤認しないよう識別子直後の # は除外する
  const tokenRe =
    /(?<![A-Za-z0-9_])#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|:[A-Za-z_][A-Za-z0-9_?!]*|\b[A-Za-z_][A-Za-z0-9_?!]*:(?!:)|@{1,2}[A-Za-z_][A-Za-z0-9_]*|\$[A-Za-z_][A-Za-z0-9_]*|\b[A-Z][A-Za-z0-9_]*\b|\b[a-z_][A-Za-z0-9_]*[?!]|\b[a-z_][A-Za-z0-9_]*\b|-?\b\d[\d_]*(?:\.\d+)?\b/g
  let out = ''
  let last = 0
  for (const m of line.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    if (idx > last) out += esc(line.slice(last, idx))
    const tok = m[0]
    const prevCh = idx > 0 ? line[idx - 1] : ''
    const after = line.slice(idx + tok.length)

    if (tok.startsWith('#')) out += wrapTok('tok-cmt', tok)
    else if (tok.startsWith('"') || tok.startsWith("'")) out += wrapTok('tok-str', tok)
    else if (tok.startsWith(':') || tok.endsWith(':')) out += wrapTok('tok-sym', tok)
    else if (tok.startsWith('@') || tok.startsWith('$')) out += wrapTok('tok-var', tok)
    else if (/^[A-Z]/.test(tok)) out += wrapTok('tok-typ', tok)
    else if (prevCh !== '.' && prevCh !== '#' && RUBY_KEYWORDS.has(tok)) out += wrapTok('tok-kw', tok)
    else if (prevCh !== '.' && prevCh !== '#' && RUBY_LITERALS.has(tok)) out += wrapTok('tok-lit', tok)
    else if (
      tok.endsWith('?') ||
      tok.endsWith('!') ||
      /^\s*[(]/.test(after) ||
      prevCh === '.' ||
      prevCh === '#'
    ) {
      out += wrapTok('tok-fn', tok)
    } else if (/^-?\d/.test(tok)) {
      out += wrapTok('tok-num', tok)
    } else {
      out += esc(tok)
    }
    last = idx + tok.length
  }
  if (last < line.length) out += esc(line.slice(last))
  return out
}

function highlightTsLine(line: string, isTsx: boolean): string {
  const tokenRe = isTsx
    ? /\/\/.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|<\/?[A-Za-z][A-Za-z0-9._-]*|@[A-Za-z_][A-Za-z0-9_]*|\b[A-Za-z_$][A-Za-z0-9_$]*\b|-?\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b/g
    : /\/\/.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|@[A-Za-z_][A-Za-z0-9_]*|\b[A-Za-z_$][A-Za-z0-9_$]*\b|-?\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b/g

  let out = ''
  let last = 0
  for (const m of line.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    if (idx > last) out += esc(line.slice(last, idx))
    const tok = m[0]
    const prevCh = idx > 0 ? line[idx - 1] : ''
    const after = line.slice(idx + tok.length)

    if (tok.startsWith('//') || tok.startsWith('/*')) out += wrapTok('tok-cmt', tok)
    else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
      out += wrapTok('tok-str', tok)
    } else if (tok.startsWith('<')) {
      const slash = tok.startsWith('</') ? '</' : '<'
      out += esc(slash) + wrapTok('tok-tag', tok.slice(slash.length))
    } else if (tok.startsWith('@')) out += wrapTok('tok-sym', tok)
    else if (prevCh !== '.' && TS_KEYWORDS.has(tok)) out += wrapTok('tok-kw', tok)
    else if (prevCh !== '.' && TS_LITERALS.has(tok)) out += wrapTok('tok-lit', tok)
    else if (TS_TYPES.has(tok) || /^[A-Z]/.test(tok)) out += wrapTok('tok-typ', tok)
    else if (/^\s*\(/.test(after)) out += wrapTok('tok-fn', tok)
    else if (/^\s*:/.test(after) && prevCh !== '?') out += wrapTok('tok-key', tok)
    else if (/^-?(?:0x|\d)/.test(tok)) out += wrapTok('tok-num', tok)
    else out += esc(tok)

    last = idx + tok.length
  }
  if (last < line.length) out += esc(line.slice(last))
  return out
}

function highlightSqlLine(line: string): string {
  const tokenRe = /--.*$|'(?:''|[^'])*'|"[^"]*"|\b[A-Za-z_][A-Za-z0-9_]*\b|-?\b\d+(?:\.\d+)?\b/g
  let out = ''
  let last = 0
  for (const m of line.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    if (idx > last) out += esc(line.slice(last, idx))
    const tok = m[0]
    if (tok.startsWith('--')) out += wrapTok('tok-cmt', tok)
    else if (tok.startsWith("'")) out += wrapTok('tok-str', tok)
    else if (tok.startsWith('"')) out += wrapTok('tok-key', tok)
    else if (SQL_KEYWORDS.has(tok.toUpperCase())) out += wrapTok('tok-kw', tok)
    else if (/^-?\d/.test(tok)) out += wrapTok('tok-num', tok)
    else out += esc(tok)
    last = idx + tok.length
  }
  if (last < line.length) out += esc(line.slice(last))
  return out
}

function highlightHtmlLine(line: string): string {
  const tokenRe = /<!--[\s\S]*?-->|<\/?[A-Za-z][A-Za-z0-9:-]*|\b[A-Za-z_:][A-Za-z0-9_.:-]*(?==)|"[^"]*"|'[^']*'/g
  let out = ''
  let last = 0
  for (const m of line.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    if (idx > last) out += esc(line.slice(last, idx))
    const tok = m[0]
    if (tok.startsWith('<!--')) out += wrapTok('tok-cmt', tok)
    else if (tok.startsWith('<')) {
      const slash = tok.startsWith('</') ? '</' : '<'
      out += esc(slash) + wrapTok('tok-tag', tok.slice(slash.length))
    } else if (tok.startsWith('"') || tok.startsWith("'")) out += wrapTok('tok-str', tok)
    else out += wrapTok('tok-key', tok)
    last = idx + tok.length
  }
  if (last < line.length) out += esc(line.slice(last))
  return out
}

function highlightCssLine(line: string): string {
  const tokenRe = /\/\*[\s\S]*?\*\/|--[A-Za-z0-9_-]+|[.#][A-Za-z_-][A-Za-z0-9_-]*|\b[a-z-]+(?=\s*:)|#[0-9a-fA-F]{3,8}\b|-?\b\d+(?:\.\d+)?(?:px|em|rem|vh|vw|%|s|ms)?\b|"[^"]*"|'[^']*'/g
  let out = ''
  let last = 0
  for (const m of line.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    if (idx > last) out += esc(line.slice(last, idx))
    const tok = m[0]
    if (tok.startsWith('/*')) out += wrapTok('tok-cmt', tok)
    else if (tok.startsWith('--')) out += wrapTok('tok-var', tok)
    else if (tok.startsWith('.') || (tok.startsWith('#') && !/^#[0-9a-fA-F]{3,8}$/.test(tok))) {
      out += wrapTok('tok-typ', tok)
    } else if (tok.startsWith('"') || tok.startsWith("'")) out += wrapTok('tok-str', tok)
    else if (tok.startsWith('#') || /^-?\d/.test(tok)) out += wrapTok('tok-num', tok)
    else out += wrapTok('tok-key', tok)
    last = idx + tok.length
  }
  if (last < line.length) out += esc(line.slice(last))
  return out
}

function highlightGenericCodeLine(
  line: string,
  commentPrefix: '#' | '//',
  keywords: Set<string>,
  literals: Set<string>
): string {
  const tokenRe =
    commentPrefix === '#'
      ? /#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b[A-Za-z_][A-Za-z0-9_]*\b|-?\b\d+(?:\.\d+)?\b/g
      : /\/\/.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b[A-Za-z_][A-Za-z0-9_]*\b|-?\b\d+(?:\.\d+)?\b/g

  let out = ''
  let last = 0
  for (const m of line.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    if (idx > last) out += esc(line.slice(last, idx))
    const tok = m[0]
    const after = line.slice(idx + tok.length)
    if (tok.startsWith(commentPrefix)) out += wrapTok('tok-cmt', tok)
    else if (tok.startsWith('"') || tok.startsWith("'")) out += wrapTok('tok-str', tok)
    else if (keywords.has(tok)) out += wrapTok('tok-kw', tok)
    else if (literals.has(tok)) out += wrapTok('tok-lit', tok)
    else if (/^[A-Z]/.test(tok)) out += wrapTok('tok-typ', tok)
    else if (/^\s*\(/.test(after)) out += wrapTok('tok-fn', tok)
    else if (/^-?\d/.test(tok)) out += wrapTok('tok-num', tok)
    else out += esc(tok)
    last = idx + tok.length
  }
  if (last < line.length) out += esc(line.slice(last))
  return out
}

function splitTrailingHashComment(line: string): { codePart: string; commentPart: string } {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return { codePart: line.slice(0, i), commentPart: line.slice(i) }
    }
  }
  return { codePart: line, commentPart: '' }
}

/**
 * インラインコード（`...`）の内容を解析し、ファイルパスや言語構文に応じた色分け済み <code class="md-code ..."> HTML を返す。
 */
export function renderHighlightedInlineCodeHtml(
  rawCode: string,
  hintLang: SyntaxLanguage = 'plain'
): string {
  const trimmed = rawCode.trim()
  if (!trimmed) return `<code class="md-code"></code>`

  // 1. ファイルパス形式 (例: application/db/schema.rb, locals.tf, Card.tsx:L42)
  const fileMatch = trimmed.match(
    /^([A-Za-z0-9_./-]+\.(?:rb|rake|gemspec|erb|ts|tsx|js|jsx|vue|tf|tfvars|yml|yaml|json|sql|graphql|prisma|py|go|rs|sh|css|scss|html|md))(:L?\d+(?:-\d+)?)?$/i
  )
  if (fileMatch) {
    const fullPath = fileMatch[1]
    const linePart = fileMatch[2] || ''
    const fileLang = detectSyntaxLanguage(fullPath)
    const slashIdx = fullPath.lastIndexOf('/')
    const dirPart = slashIdx >= 0 ? fullPath.slice(0, slashIdx + 1) : ''
    const basePart = slashIdx >= 0 ? fullPath.slice(slashIdx + 1) : fullPath
    const baseCls =
      fileLang === 'ruby'
        ? 'tok-kw'
        : fileLang === 'ts' || fileLang === 'tsx' || fileLang === 'js'
          ? 'tok-num'
          : fileLang === 'yaml' || fileLang === 'json'
            ? 'tok-sym'
            : fileLang === 'hcl'
              ? 'tok-fn'
              : 'tok-key'
    return `<code class="md-code lang-${fileLang}">${dirPart ? `<span class="tok-cmt">${esc(dirPart)}</span>` : ''}${wrapTok(baseCls, basePart)}${linePart ? wrapTok('tok-lit', linePart) : ''}</code>`
  }

  // 2. スニペット構文から言語を自動推定（hintLang 指定があれば優先）
  let lang: SyntaxLanguage = hintLang
  if (lang === 'plain') {
    if (
      /::|^:[a-z_]|[a-z_][?!]\b|\b(?:def|end|validates|belongs_to|has_many|with_lock|nil)\b/.test(
        trimmed
      )
    ) {
      lang = 'ruby'
    } else if (/===|=>|\b(?:const|let|interface|async|await|undefined)\b/.test(trimmed)) {
      lang = 'ts'
    } else if (/^[a-z_][a-z0-9_]*:\s+(?:nullify|all|true|false|\S+)$/i.test(trimmed)) {
      lang = 'yaml'
    } else if (/\b(?:SELECT|UPDATE|INSERT|DELETE|CREATE|FOR NO KEY UPDATE)\b/.test(trimmed)) {
      lang = 'sql'
    } else if (/^[a-z_][a-z0-9_]*\s*=\s*/.test(trimmed)) {
      lang = 'hcl'
    } else {
      lang = 'ruby'
    }
  }

  const inner = highlightCodeLineHtml(trimmed, lang)
  // 単一スネークケース識別子など色タグが付かなかった場合も通常本文と明確に区別できる識別子色を付与する
  const hasSpan = inner.includes('<span ')
  const finalInner = hasSpan ? inner : `<span class="tok-id">${inner}</span>`
  return `<code class="md-code lang-${lang}">${finalInner}</code>`
}
