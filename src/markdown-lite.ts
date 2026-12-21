import {
  detectSyntaxLanguage,
  highlightCodeBlockHtml,
  renderHighlightedInlineCodeHtml,
  type SyntaxLanguage
} from './syntax-highlight'

// Orca の HTML フレームは CSP（img-src 'self' data: blob:）で外部 URL の画像を読めない。
// 描画時点では 1x1 の透明 GIF を置き、実体は view が Worker 経由で取得して差し替える。
export const MD_IMAGE_PLACEHOLDER_SRC =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

const MAX_URL_LENGTH = 2000
const MAX_IMAGE_DIMENSION = 1200
const MAX_HTML_BLOCK_DEPTH = 20
const MAX_INLINE_TAG_DEPTH = 16

function escHtml(raw: string): string {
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

function unescHtml(escaped: string): string {
  return escaped
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  colon: ':',
  tab: '\t',
  newline: '\n'
}

/**
 * 属性値と <pre> の中身に使う最小限の文字参照デコード。
 * `&#106;avascript:` のように文字参照でスキームを隠した URL を、デコード後の文字列で判定するために必要。
 * 数値参照はブラウザと同じくセミコロンなしでも解釈する。NUL は退避トークンの区切りと衝突するため捨てる。
 */
function decodeHtmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(
    /&(?:#(\d{1,7});?|#[xX]([0-9a-fA-F]{1,6});?|([A-Za-z]{2,8});)/g,
    (whole: string, dec?: string, hex?: string, name?: string) => {
      if (dec !== undefined || hex !== undefined) {
        const code = dec !== undefined ? parseInt(dec, 10) : parseInt(hex || '', 16)
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ''
        if (code >= 0xd800 && code <= 0xdfff) return ''
        return String.fromCodePoint(code)
      }
      const hit = NAMED_ENTITIES[(name || '').toLowerCase()]
      return hit ?? whole
    }
  )
}

/**
 * http / https の絶対 URL だけを通す。通過した値は呼び出し側で必ず escHtml してから属性に入れる。
 * 空白・制御文字・引用符を含む値は、属性の外へ抜ける細工の余地を残さないために拒否する。
 */
function sanitizeHttpUrl(rawValue: string | undefined): string | null {
  if (!rawValue) return null
  const value = decodeHtmlEntities(rawValue).trim()
  if (!value || value.length > MAX_URL_LENGTH) return null
  if (!/^https?:\/\//i.test(value)) return null
  if (/[\u0000-\u0020\u007f"'<>`\\]/.test(value)) return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
  } catch {
    return null
  }
  return value
}

type ParsedTag = {
  end: number
  closing: boolean
  name: string
  attrSource: string
}

// タグ名の直後は空白・スラッシュ・`>` のいずれかに限る。
// `#<Class:0x...>` や `<https://...>` のように名前の後へ別の記号が続くものをタグと誤認しないため。
const TAG_AT_RE = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:[\s/][^<>]*)?)>/y

function parseTagAt(text: string, index: number): ParsedTag | null {
  TAG_AT_RE.lastIndex = index
  const m = TAG_AT_RE.exec(text)
  if (!m) return null
  const attrSource = m[3] || ''
  // 退避トークンを含む属性値を出力へ戻すと、トークン展開時に属性の外へ HTML が漏れる。タグとして扱わずエスケープに回す。
  if (attrSource.includes('\u0000')) return null
  return {
    end: index + m[0].length,
    closing: m[1] === '/',
    name: m[2].toLowerCase(),
    attrSource
  }
}

/**
 * 属性を名前 → 値のマップに分解する。同名の属性はブラウザと同じく先勝ち。
 * ここで得た値をそのまま出力することはなく、許可した属性だけを検証してから組み立て直す。
 */
function parseTagAttributes(attrSource: string): Map<string, string> {
  const attrs = new Map<string, string>()
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(attrSource)) !== null) {
    const name = m[1].toLowerCase()
    if (attrs.has(name)) continue
    attrs.set(name, m[2] ?? m[3] ?? m[4] ?? '')
  }
  return attrs
}

function parseImageDimension(raw: string | undefined): number | null {
  const m = /^\s*(\d{1,4})(?:px)?\s*$/.exec(raw ?? '')
  if (!m) return null
  const n = Number(m[1])
  return n >= 1 && n <= MAX_IMAGE_DIMENSION ? n : null
}

function buildImageHtml(
  safeUrl: string,
  altRaw: string,
  widthRaw?: string,
  heightRaw?: string
): string {
  const alt = decodeHtmlEntities(altRaw)
    .replace(/[\u0000-\u001f]/g, ' ')
    .slice(0, 300)
  const width = parseImageDimension(widthRaw)
  const height = parseImageDimension(heightRaw)
  return (
    `<span class="md-img-wrap"><img class="md-img" src="${MD_IMAGE_PLACEHOLDER_SRC}"` +
    ` data-remote-src="${escHtml(safeUrl)}" alt="${escHtml(alt)}"` +
    `${width ? ` width="${width}"` : ''}${height ? ` height="${height}"` : ''} /></span>`
  )
}

const BLOCK_TAG_NAMES = new Set([
  'details',
  'summary',
  'p',
  'div',
  'ul',
  'ol',
  'li',
  'blockquote',
  'pre',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6'
])

// 入力のタグ名 → 出力する正規のタグ名。属性は一切引き継がない。
const PAIRED_INLINE_TAGS: Record<string, { name: string; openHtml: string }> = {
  strong: { name: 'strong', openHtml: '<strong>' },
  b: { name: 'strong', openHtml: '<strong>' },
  em: { name: 'em', openHtml: '<em>' },
  i: { name: 'em', openHtml: '<em>' },
  code: { name: 'code', openHtml: '<code class="md-code">' },
  sub: { name: 'sub', openHtml: '<sub>' },
  sup: { name: 'sup', openHtml: '<sup>' },
  del: { name: 'del', openHtml: '<del>' },
  s: { name: 's', openHtml: '<s>' },
  kbd: { name: 'kbd', openHtml: '<kbd>' }
}

type BlockEvent =
  | { type: 'text'; text: string }
  | { type: 'open'; name: string; attrSource: string }
  | { type: 'close'; name: string }
  | { type: 'pre-start'; rest: string }

/**
 * 1 行を「テキスト」と「許可したブロックタグ」のイベント列に分ける。
 * インラインコード（バッククォート）の中はタグとして解釈しない。
 */
function splitLineIntoBlockEvents(line: string): BlockEvent[] {
  if (!line.includes('<')) return [{ type: 'text', text: line }]

  const events: BlockEvent[] = []
  let buf = ''
  let i = 0
  const flushText = () => {
    if (buf.trim()) events.push({ type: 'text', text: buf })
    buf = ''
  }

  while (i < line.length) {
    const ch = line[i]
    if (ch === '`') {
      const close = line.indexOf('`', i + 1)
      if (close > i + 1) {
        buf += line.slice(i, close + 1)
        i = close + 1
        continue
      }
    } else if (ch === '<') {
      const tag = parseTagAt(line, i)
      if (tag && BLOCK_TAG_NAMES.has(tag.name)) {
        flushText()
        if (tag.name === 'pre' && !tag.closing) {
          // <pre> の中身は Markdown としてもタグとしても解釈しないため、行の残りを生のまま引き渡す
          events.push({ type: 'pre-start', rest: line.slice(tag.end) })
          return events
        }
        events.push(
          tag.closing
            ? { type: 'close', name: tag.name }
            : { type: 'open', name: tag.name, attrSource: tag.attrSource }
        )
        i = tag.end
        continue
      }
    }
    buf += ch
    i += 1
  }

  if (buf.trim() || events.length === 0) events.push({ type: 'text', text: buf })
  return events
}

/**
 * 見出しの深さ（1〜6）から出力するタグと class を決める。
 * パネル側の見出し（h1）と衝突しないようタグは 1 段下げる。class は元の深さを保ち、# と ## の強弱を CSS で付けられるようにする。
 * 4 段目より深い見出しは見た目を分けても読み分けられないため、h5.md-h4 にまとめる。
 */
function headingOutputFor(depth: number): { openHtml: string; closeHtml: string } {
  const tagLevel = Math.min(5, depth + 1)
  const classLevel = Math.min(4, depth)
  return {
    openHtml: `<h${tagLevel} class="md-h md-h${classLevel}">`,
    closeHtml: `</h${tagLevel}>`
  }
}

// GFM のパイプ表の区切り行（| --- | :---: | など）。2 列以上あるものだけを表として扱う
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?(?:\s*\|\s*:?-{2,}:?)+\s*\|?\s*$/
// 列数とセル数の上限。短い行を見出しの列数まで空セルで埋めるため、上限がないと小さな入力から巨大な DOM を作れてしまう
const MAX_TABLE_COLUMNS = 32
const MAX_TABLE_CELLS = 4000

/**
 * パイプ表の 1 行をセルに分ける。
 * `\|` はセルの区切りにせず文字の `|` に戻す。インラインコード（バッククォート）の中の `|` も区切りにしない。
 */
function splitTableRow(line: string): string[] {
  const cells: string[] = []
  let buf = ''
  let i = 0
  const text = line.trim()
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\' && text[i + 1] === '|') {
      buf += '|'
      i += 2
      continue
    }
    if (ch === '`') {
      const close = text.indexOf('`', i + 1)
      if (close > i + 1) {
        buf += text.slice(i, close + 1).replace(/\\\|/g, '|')
        i = close + 1
        continue
      }
    }
    if (ch === '|') {
      cells.push(buf.trim())
      buf = ''
      i += 1
      continue
    }
    buf += ch
    i += 1
  }
  cells.push(buf.trim())
  // 行頭と行末の | はセルの区切りではなく枠なので、その外側にできる空セルを捨てる
  if (text.startsWith('|')) cells.shift()
  if (cells.length > 0 && cells[cells.length - 1] === '' && /\|$/.test(text)) cells.pop()
  return cells
}

type HtmlBlockFrame = {
  // 見出しは h1〜h6 のどの閉じタグでも閉じられるよう 'heading' にまとめる
  name: 'details' | 'summary' | 'ul' | 'ol' | 'li' | 'blockquote' | 'heading'
  closeHtml: string
  // true の枠ではテキストを <p> で包まずインラインのまま出す（summary の中に <p> を入れると開閉マーカーと本文が別の行に割れる）
  phrasing: boolean
  hasContent: boolean
}

/**
 * XSS 安全性を保った軽量 Markdown -> HTML 変換。
 * コードブロックとインラインコードは言語別にシンタックスハイライトする。
 *
 * GitHub のコメントには生の HTML（<details>・<img>・<a> など）がよく混ざるため、許可リストにあるタグだけを
 * 属性を捨てた正規形に組み立て直して出力する。許可リストにないタグと解釈できない `<` はすべてエスケープしたまま残す。
 * 開いたタグは必ずこの関数の出力の中で閉じる。閉じ忘れた <a> や <strong> が出力の外へ漏れると、
 * パネル全体がリンクや太字になってしまうため。
 */
export function renderSafeMarkdownHtml(
  markdown: string,
  hintLang: SyntaxLanguage = 'plain'
): string {
  const rawInput = (markdown || '').replace(/\u0000/g, '').replace(/\r\n/g, '\n')
  if (!rawInput.trim()) return ''

  const cleaned = stripHtmlCommentsOutsideCodeFences(rawInput).trim()
  if (!cleaned) return ''

  const lines = cleaned.split('\n')
  const html: string[] = []
  let fenceMarker: '```' | '~~~' | null = null
  let fenceLang: SyntaxLanguage = hintLang
  let codeLines: string[] = []
  let listType: 'ul' | 'ol' | null = null
  let quoteLines: string[] = []
  let preLines: string[] | null = null
  const htmlStack: HtmlBlockFrame[] = []

  const closeList = () => {
    if (listType) {
      html.push(listType === 'ul' ? '</ul>' : '</ol>')
      listType = null
    }
  }

  const closeQuote = () => {
    if (quoteLines.length > 0) {
      html.push(
        `<blockquote class="md-quote">${quoteLines.map((q) => formatInlineMarkdown(q, hintLang)).join('<br />')}</blockquote>`
      )
      quoteLines = []
    }
  }

  const breakBlocks = () => {
    closeList()
    closeQuote()
  }

  const topFrame = (): HtmlBlockFrame | undefined => htmlStack[htmlStack.length - 1]

  const markParentHasContent = () => {
    const top = topFrame()
    if (top) top.hasContent = true
  }

  const openFrame = (
    name: HtmlBlockFrame['name'],
    openHtml: string,
    closeHtml: string,
    phrasing: boolean
  ) => {
    breakBlocks()
    // 入れ子の深さを悪用した巨大な DOM を作らせないため、上限を超えた開始タグは捨てる
    if (htmlStack.length >= MAX_HTML_BLOCK_DEPTH) return
    markParentHasContent()
    html.push(openHtml)
    htmlStack.push({ name, closeHtml, phrasing, hasContent: false })
  }

  const closeFrameByName = (name: HtmlBlockFrame['name']) => {
    let idx = -1
    for (let k = htmlStack.length - 1; k >= 0; k--) {
      if (htmlStack[k].name === name) {
        idx = k
        break
      }
    }
    // 対応する開始タグがない閉じタグは GitHub と同じく黙って捨てる
    if (idx === -1) return
    breakBlocks()
    while (htmlStack.length > idx) {
      const frame = htmlStack.pop()
      if (frame) html.push(frame.closeHtml)
    }
  }

  const hasFrame = (name: HtmlBlockFrame['name']): boolean =>
    htmlStack.some((frame) => frame.name === name)

  const flushPre = () => {
    if (preLines === null) return
    let content = preLines.join('\n')
    preLines = null
    content = content
      .replace(/^\s*<code(?:\s[^<>]*)?>/i, '')
      .replace(/<\/code\s*>\s*$/i, '')
      .replace(/^\n+/, '')
      .replace(/\s+$/, '')
    markParentHasContent()
    html.push(`<pre class="md-pre"><code>${escHtml(decodeHtmlEntities(content))}</code></pre>`)
  }

  const flushFence = () => {
    markParentHasContent()
    html.push(
      `<pre class="md-pre lang-${fenceLang}"><code>${highlightCodeBlockHtml(codeLines.join('\n'), fenceLang)}</code></pre>`
    )
    fenceMarker = null
    codeLines = []
  }

  const processTextLine = (rawLine: string) => {
    const line = rawLine.trimEnd()
    const top = topFrame()

    if (top?.phrasing) {
      if (!line.trim()) return
      if (top.hasContent) html.push('<br />')
      html.push(formatInlineMarkdown(line.trim(), hintLang))
      top.hasContent = true
      return
    }

    if (!line.trim()) {
      breakBlocks()
      return
    }

    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      breakBlocks()
      html.push('<hr class="md-hr" />')
      return
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)
    if (headingMatch) {
      breakBlocks()
      const heading = headingOutputFor(headingMatch[1].length)
      html.push(
        `${heading.openHtml}${formatInlineMarkdown(headingMatch[2], hintLang)}${heading.closeHtml}`
      )
      return
    }

    const quoteMatch = line.match(/^\s*>\s?(.*)$/)
    if (quoteMatch) {
      closeList()
      quoteLines.push(quoteMatch[1])
      return
    }
    closeQuote()

    const ulMatch = line.match(/^\s*[-*+]\s+(.+)$/)
    if (ulMatch) {
      if (listType !== 'ul') {
        closeList()
        listType = 'ul'
        html.push('<ul class="md-list">')
      }
      const itemBody = ulMatch[1]
      const taskMatch = itemBody.match(/^\[([ xX])\]\s+(.*)$/)
      if (taskMatch) {
        const checked = taskMatch[1].toLowerCase() === 'x'
        html.push(
          `<li class="md-task-item"><span class="md-checkbox ${checked ? 'checked' : ''}">${checked ? '✓' : ''}</span><span>${formatInlineMarkdown(taskMatch[2], hintLang)}</span></li>`
        )
      } else {
        html.push(`<li>${formatInlineMarkdown(itemBody, hintLang)}</li>`)
      }
      return
    }

    const olMatch = line.match(/^\s*\d+\.\s+(.+)$/)
    if (olMatch) {
      if (listType !== 'ol') {
        closeList()
        listType = 'ol'
        html.push('<ol class="md-list">')
      }
      html.push(`<li>${formatInlineMarkdown(olMatch[1], hintLang)}</li>`)
      return
    }

    closeList()
    html.push(`<p class="md-p">${formatInlineMarkdown(line, hintLang)}</p>`)
  }

  const handleOpenTag = (name: string, attrSource: string) => {
    switch (name) {
      case 'p':
      case 'div':
        // 段落の区切りとしてだけ扱い、タグ自体は出力しない
        breakBlocks()
        return
      case 'hr':
        breakBlocks()
        if (!topFrame()?.phrasing) html.push('<hr class="md-hr" />')
        return
      case 'details': {
        const isOpen = parseTagAttributes(attrSource).has('open')
        openFrame(
          'details',
          `<details class="md-details"${isOpen ? ' open' : ''}>`,
          '</details>',
          false
        )
        return
      }
      case 'summary':
        // <details> の外の <summary> は開閉できない飾りになるだけなので、区切りとして扱う
        if (!hasFrame('details')) {
          breakBlocks()
          return
        }
        if (topFrame()?.name === 'summary') closeFrameByName('summary')
        openFrame('summary', '<summary class="md-summary">', '</summary>', true)
        return
      case 'ul':
      case 'ol':
        openFrame(name, `<${name} class="md-list">`, `</${name}>`, false)
        return
      case 'li': {
        // </li> の省略は HTML で認められているため、直前の <li> が開いたままなら先に閉じる
        if (topFrame()?.name === 'li') closeFrameByName('li')
        const top = topFrame()
        if (top?.name !== 'ul' && top?.name !== 'ol') {
          openFrame('ul', '<ul class="md-list">', '</ul>', false)
        }
        openFrame('li', '<li>', '</li>', true)
        return
      }
      case 'blockquote':
        openFrame('blockquote', '<blockquote class="md-quote">', '</blockquote>', false)
        return
      default: {
        const headingMatch = /^h([1-6])$/.exec(name)
        if (!headingMatch) return
        // 見出しの入れ子は無効なので、開いたままの見出しは先に閉じる
        if (hasFrame('heading')) closeFrameByName('heading')
        // Markdown の見出しと同じ対応（# → h2.md-h1）に揃え、パネルの見出し階層を崩さない
        const heading = headingOutputFor(Number(headingMatch[1]))
        openFrame('heading', heading.openHtml, heading.closeHtml, true)
      }
    }
  }

  const handleCloseTag = (name: string) => {
    switch (name) {
      case 'p':
      case 'div':
        breakBlocks()
        return
      case 'details':
      case 'summary':
      case 'ul':
      case 'ol':
      case 'li':
      case 'blockquote':
        closeFrameByName(name)
        return
      default:
        if (/^h[1-6]$/.test(name)) closeFrameByName('heading')
    }
  }

  const processRawLine = (rawLine: string) => {
    // 1 行に <pre>...</pre> が大量に並ぶ入力でスタックを溢れさせないよう、行の残りは再帰ではなくループで処理する
    let pending: string | null = rawLine
    while (pending !== null) {
      const current: string = pending
      pending = null

      if (preLines !== null) {
        const closeMatch = /<\/pre\s*>/i.exec(current)
        if (!closeMatch) {
          preLines.push(current)
          return
        }
        preLines.push(current.slice(0, closeMatch.index))
        flushPre()
        const remainder = current.slice(closeMatch.index + closeMatch[0].length)
        if (remainder.trim()) pending = remainder
        continue
      }

      const fenceMatch = current.match(/^\s*(```|~~~)\s*([A-Za-z0-9_+-]*)/)
      if (fenceMatch) {
        const marker = fenceMatch[1] as '```' | '~~~'
        if (!fenceMarker) {
          breakBlocks()
          fenceMarker = marker
          const spec = (fenceMatch[2] || '').trim()
          fenceLang = spec ? detectSyntaxLanguage(spec) : hintLang
          codeLines = []
          return
        }
        if (fenceMarker === marker && !fenceMatch[2]) {
          flushFence()
          return
        }
      }

      if (fenceMarker) {
        codeLines.push(current)
        return
      }

      for (const ev of splitLineIntoBlockEvents(current)) {
        if (ev.type === 'text') {
          processTextLine(ev.text)
        } else if (ev.type === 'open') {
          handleOpenTag(ev.name, ev.attrSource)
        } else if (ev.type === 'close') {
          handleCloseTag(ev.name)
        } else {
          // pre-start は必ず行の最後のイベントになる
          breakBlocks()
          preLines = []
          pending = ev.rest
        }
      }
    }
  }

  let tableCellBudget = MAX_TABLE_CELLS
  const isFenceStart = (line: string): boolean => /^\s*(?:```|~~~)/.test(line)

  /**
   * start 行目から GFM のパイプ表を読めたら出力し、消費した行数を返す。表でなければ 0 を返す。
   * 表かどうかは次の行（区切り行）を見ないと決まらないため、行単位の processRawLine より前に判定する。
   */
  const tryConsumeTable = (start: number): number => {
    const headerLine = lines[start]
    const separatorLine = lines[start + 1]
    if (separatorLine === undefined || !headerLine.includes('|')) return 0
    if (isFenceStart(headerLine) || !TABLE_SEPARATOR_RE.test(separatorLine)) return 0

    const headerCells = splitTableRow(headerLine)
    const columnCount = headerCells.length
    // 見出しと区切り行の列数が合わないものは GFM でも表にならない
    if (columnCount < 2 || columnCount > MAX_TABLE_COLUMNS) return 0
    if (splitTableRow(separatorLine).length !== columnCount) return 0
    if (tableCellBudget < columnCount) return 0
    tableCellBudget -= columnCount

    const rowsHtml: string[] = []
    let next = start + 2
    while (next < lines.length && tableCellBudget >= columnCount) {
      const rowLine = lines[next]
      if (!rowLine.trim() || !rowLine.includes('|') || isFenceStart(rowLine)) break
      const cells = splitTableRow(rowLine)
      let rowHtml = ''
      for (let col = 0; col < columnCount; col++) {
        rowHtml += `<td>${formatInlineMarkdown(cells[col] ?? '', hintLang)}</td>`
      }
      rowsHtml.push(`<tr>${rowHtml}</tr>`)
      tableCellBudget -= columnCount
      next += 1
    }

    breakBlocks()
    markParentHasContent()
    const headHtml = headerCells
      .map((cell) => `<th>${formatInlineMarkdown(cell, hintLang)}</th>`)
      .join('')
    html.push(
      `<div class="md-table-wrap"><table class="md-table"><thead><tr>${headHtml}</tr></thead><tbody>${rowsHtml.join('')}</tbody></table></div>`
    )
    return next - start
  }

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    // コードブロックと <pre> の中、<summary> や見出しのようにインラインしか置けない枠の中では表を作らない
    if (preLines === null && fenceMarker === null && !topFrame()?.phrasing) {
      const consumed = tryConsumeTable(lineIndex)
      if (consumed > 0) {
        lineIndex += consumed - 1
        continue
      }
    }
    processRawLine(lines[lineIndex])
  }

  if (fenceMarker && codeLines.length > 0) flushFence()
  flushPre()
  breakBlocks()
  while (htmlStack.length > 0) {
    const frame = htmlStack.pop()
    if (frame) html.push(frame.closeHtml)
  }

  return html.join('')
}

function stripHtmlCommentsOutsideCodeFences(input: string): string {
  const lines = input.split('\n')
  const nonFenceChunks: string[] = []
  const outputSegments: string[] = []
  let fenceMarker: '```' | '~~~' | null = null

  const flushNonFence = () => {
    if (nonFenceChunks.length === 0) return
    const text = nonFenceChunks.join('\n')
    nonFenceChunks.length = 0
    outputSegments.push(stripHtmlCommentsLinear(text))
  }

  for (const line of lines) {
    const m = line.match(/^\s*(```|~~~)/)
    if (m) {
      const marker = m[1] as '```' | '~~~'
      if (!fenceMarker) {
        flushNonFence()
        fenceMarker = marker
        outputSegments.push(line)
        continue
      }
      if (fenceMarker === marker) {
        outputSegments.push(line)
        fenceMarker = null
        continue
      }
    }
    if (fenceMarker) {
      outputSegments.push(line)
    } else {
      nonFenceChunks.push(line)
    }
  }
  flushNonFence()
  return outputSegments.join('\n')
}

function stripHtmlCommentsLinear(text: string): string {
  let out = ''
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf('<!--', cursor)
    if (start === -1) {
      out += text.slice(cursor)
      break
    }
    out += text.slice(cursor, start)
    const end = text.indexOf('-->', start + 4)
    if (end === -1) {
      out += text.slice(start)
      break
    }
    cursor = end + 3
  }
  return out
}

type InlineContext = {
  // <a> の内側では Markdown リンクと裸 URL の自動リンクを止める（<a> の入れ子は無効な HTML になる）
  insideAnchor: boolean
}

const VOID_OUTPUT_TAGS = new Set(['img', 'br', 'hr'])

/**
 * 生成した HTML のタグが正しく入れ子になっているかを調べる。
 * 入力由来の `<` と `>` はすべてエスケープ済みで、残るタグはこのモジュールが生成したものだけなので、正規表現で走査できる。
 */
function isWellNestedHtml(html: string): boolean {
  const stack: string[] = []
  const tagRe = /<(\/?)([a-z][a-z0-9]*)(?![a-z0-9])[^>]*>/g
  let m: RegExpExecArray | null
  while ((m = tagRe.exec(html)) !== null) {
    const name = m[2]
    if (VOID_OUTPUT_TAGS.has(name)) continue
    if (!m[1]) {
      stack.push(name)
    } else if (stack.pop() !== name) {
      return false
    }
  }
  return stack.length === 0
}

function formatInlineMarkdown(raw: string, hintLang: SyntaxLanguage): string {
  const html = formatInlineMarkdownWith(raw, hintLang, true)
  if (isWellNestedHtml(html)) return html
  // <b> などの対のタグが Markdown のリンクや太字をまたぐと、タグの入れ子が崩れる（例: [<b>x](url)</b>）。
  // 崩れた HTML はブラウザの補正に頼ることになるため、対のタグを文字のまま残して描画し直す。
  const fallback = formatInlineMarkdownWith(raw, hintLang, false)
  return isWellNestedHtml(fallback) ? fallback : escHtml(raw)
}

function formatInlineMarkdownWith(
  raw: string,
  hintLang: SyntaxLanguage,
  allowPairedTags: boolean
): string {
  // 退避トークンは NUL 区切り。入力の NUL は入口で除去済みのため、本文からトークンを偽造できない。
  const tokens: string[] = []
  const stash = (renderedHtml: string): string => {
    const idx = tokens.length
    tokens.push(renderedHtml)
    return `\u0000TOK_${idx}\u0000`
  }

  const renderAnchorHtml = (safeUrl: string, innerHtml: string): string =>
    `<a href="#" role="link" tabindex="0" class="ext-link" data-external-url="${escHtml(safeUrl)}">${innerHtml}</a>`

  /**
   * 許可したインラインタグを正規形の HTML に置き換えて退避する。
   * 戻り値は「未エスケープのテキスト + 退避トークン」。退避しなかった `<` は後段の escHtml で必ずエスケープされる。
   */
  const convertInlineHtmlTags = (text: string, ctx: InlineContext): string => {
    if (!text.includes('<')) return text

    let out = ''
    let i = 0
    const openStack: string[] = []

    while (i < text.length) {
      const lt = text.indexOf('<', i)
      if (lt === -1) {
        out += text.slice(i)
        break
      }
      out += text.slice(i, lt)

      const tag = parseTagAt(text, lt)
      if (!tag) {
        out += '<'
        i = lt + 1
        continue
      }

      if (tag.name === 'br') {
        out += stash('<br />')
        i = tag.end
        continue
      }

      if (tag.name === 'img' && !tag.closing) {
        const attrs = parseTagAttributes(tag.attrSource)
        const safeSrc = sanitizeHttpUrl(attrs.get('src'))
        if (!safeSrc) {
          // src が http(s) でない画像はタグとして扱わず、文字列のまま見せる
          out += '<'
          i = lt + 1
          continue
        }
        out += stash(
          buildImageHtml(safeSrc, attrs.get('alt') ?? '', attrs.get('width'), attrs.get('height'))
        )
        i = tag.end
        continue
      }

      if (tag.name === 'a') {
        if (tag.closing) {
          // リンクにした <a> の閉じタグは下の分岐で開始タグと一緒に消費する。
          // ここへ来るのは、開始タグを捨てた <a> の閉じタグか、対応のない閉じタグだけなので捨てる。
          i = tag.end
          continue
        }
        const safeHref = ctx.insideAnchor
          ? null
          : sanitizeHttpUrl(parseTagAttributes(tag.attrSource).get('href'))
        if (!safeHref) {
          // http(s) 以外の href（javascript: など）と <a> の入れ子はリンクにしない。
          // 開始タグだけを捨てれば中身は通常のテキストとして残り、対になる閉じタグは上の分岐で捨てられる。
          i = tag.end
          continue
        }
        const closeRe = /<\/a\s*>/gi
        closeRe.lastIndex = tag.end
        const closeMatch = closeRe.exec(text)
        const innerEnd = closeMatch ? closeMatch.index : text.length
        const afterEnd = closeMatch ? closeMatch.index + closeMatch[0].length : text.length
        // 内側は insideAnchor で処理するため、ここからさらに <a> の探索へ再帰することはない
        const innerHtml = renderInlineSegment(text.slice(tag.end, innerEnd), { insideAnchor: true })
        if (innerHtml.trim()) out += stash(renderAnchorHtml(safeHref, innerHtml))
        i = afterEnd
        continue
      }

      const paired = allowPairedTags ? PAIRED_INLINE_TAGS[tag.name] : undefined
      if (paired) {
        if (!tag.closing) {
          if (openStack.length < MAX_INLINE_TAG_DEPTH) {
            out += stash(paired.openHtml)
            openStack.push(paired.name)
          }
        } else {
          const idx = openStack.lastIndexOf(paired.name)
          if (idx !== -1) {
            while (openStack.length > idx) {
              out += stash(`</${openStack.pop()}>`)
            }
          }
        }
        i = tag.end
        continue
      }

      out += '<'
      i = lt + 1
    }

    // 閉じ忘れたタグはこの単位の末尾で閉じ、後続の要素へ書式が漏れないようにする
    while (openStack.length > 0) {
      out += stash(`</${openStack.pop()}>`)
    }
    return out
  }

  /** 戻り値は「エスケープ済みテキスト + 退避トークン」。 */
  const renderInlineSegment = (segment: string, ctx: InlineContext): string => {
    let safe = escHtml(convertInlineHtmlTags(segment, ctx))

    // 画像 ![alt](url) は、リンクの [label](url) に先に食われないようリンクより前に処理する。
    // alt は属性値になるため、退避トークン（NUL）を含むものは対象から外す。
    safe = safe.replace(
      /!\[([^\][\n\u0000]*)\]\((https?:\/\/(?:(?!&(?:quot|#39|lt|gt);)[^\s)\u0000])+)\)/g,
      (whole: string, alt: string, url: string) => {
        const safeUrl = sanitizeHttpUrl(unescHtml(url))
        if (!safeUrl) return whole
        return stash(buildImageHtml(safeUrl, unescHtml(alt)))
      }
    )

    if (!ctx.insideAnchor) {
      safe = safe.replace(
        /\[([^\][\n]+)\]\((https?:\/\/(?:(?!&(?:quot|#39|lt|gt);)[^\s)\u0000`\\])+)\)/g,
        (_, label: string, url: string) =>
          stash(
            `<a href="#" role="link" tabindex="0" class="ext-link" data-external-url="${url}">${label}</a>`
          )
      )

      safe = safe.replace(
        /https?:\/\/(?:(?!&(?:quot|#39|lt|gt);)[^\s<)\u0000`\\])+/g,
        (url: string) => {
          const cleanUrl = url.replace(/[.,;:!?]+$/, '')
          const trailing = url.slice(cleanUrl.length)
          return (
            stash(
              `<a href="#" role="link" tabindex="0" class="ext-link" data-external-url="${cleanUrl}">${cleanUrl}</a>`
            ) + trailing
          )
        }
      )
    }

    safe = safe.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    return safe
  }

  // インラインコード `...` は中身をタグとして解釈させないため、最初に言語別カラーリング HTML へ変換して退避する
  const withCode = raw.replace(/`([^`]+)`/g, (_, codeText: string) =>
    stash(renderHighlightedInlineCodeHtml(codeText, hintLang))
  )

  let safe = renderInlineSegment(withCode, { insideAnchor: false })

  // 退避した HTML の中に別のトークンが入れ子で残るため、なくなるまで展開する
  for (let pass = 0; pass < 8 && safe.includes('\u0000TOK_'); pass++) {
    safe = safe.replace(/\u0000TOK_(\d+)\u0000/g, (_, idxStr: string) => {
      return tokens[Number(idxStr)] || ''
    })
  }

  return safe.replace(/\u0000/g, '')
}
