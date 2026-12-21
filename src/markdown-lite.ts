import {
  detectSyntaxLanguage,
  highlightCodeBlockHtml,
  renderHighlightedInlineCodeHtml,
  type SyntaxLanguage
} from './syntax-highlight'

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

/**
 * XSS 安全性を保った軽量 Markdown -> HTML 変換（コードブロック＆インラインコードの言語別シンタックスハイライト対応）。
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

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^\s*(```|~~~)\s*([A-Za-z0-9_+-]*)/)
    if (fenceMatch) {
      const marker = fenceMatch[1] as '```' | '~~~'
      if (!fenceMarker) {
        closeList()
        closeQuote()
        fenceMarker = marker
        const spec = (fenceMatch[2] || '').trim()
        fenceLang = spec ? detectSyntaxLanguage(spec) : hintLang
        codeLines = []
        continue
      }
      if (fenceMarker === marker && !fenceMatch[2]) {
        html.push(
          `<pre class="md-pre lang-${fenceLang}"><code>${highlightCodeBlockHtml(codeLines.join('\n'), fenceLang)}</code></pre>`
        )
        fenceMarker = null
        codeLines = []
        continue
      }
    }

    if (fenceMarker) {
      codeLines.push(rawLine)
      continue
    }

    const line = rawLine.trimEnd()
    if (!line.trim()) {
      closeList()
      closeQuote()
      continue
    }

    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      closeList()
      closeQuote()
      html.push('<hr class="md-hr" />')
      continue
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)
    if (headingMatch) {
      closeList()
      closeQuote()
      const level = Math.min(4, headingMatch[1].length + 1)
      html.push(
        `<h${level} class="md-h md-h${level}">${formatInlineMarkdown(headingMatch[2], hintLang)}</h${level}>`
      )
      continue
    }

    const quoteMatch = line.match(/^\s*>\s?(.*)$/)
    if (quoteMatch) {
      closeList()
      quoteLines.push(quoteMatch[1])
      continue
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
      continue
    }

    const olMatch = line.match(/^\s*\d+\.\s+(.+)$/)
    if (olMatch) {
      if (listType !== 'ol') {
        closeList()
        listType = 'ol'
        html.push('<ol class="md-list">')
      }
      html.push(`<li>${formatInlineMarkdown(olMatch[1], hintLang)}</li>`)
      continue
    }

    closeList()
    html.push(`<p class="md-p">${formatInlineMarkdown(line, hintLang)}</p>`)
  }

  closeList()
  closeQuote()
  if (fenceMarker && codeLines.length > 0) {
    html.push(
      `<pre class="md-pre lang-${fenceLang}"><code>${highlightCodeBlockHtml(codeLines.join('\n'), fenceLang)}</code></pre>`
    )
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

function formatInlineMarkdown(raw: string, hintLang: SyntaxLanguage): string {
  let safe = escHtml(raw)

  const tokens: string[] = []
  const stash = (renderedHtml: string): string => {
    const idx = tokens.length
    tokens.push(renderedHtml)
    return `\u0000TOK_${idx}\u0000`
  }

  // インラインコード `...` を言語別カラーリング HTML に変換して退避
  safe = safe.replace(/`([^`]+)`/g, (_, escapedCodeText: string) =>
    stash(renderHighlightedInlineCodeHtml(unescHtml(escapedCodeText), hintLang))
  )

  safe = safe.replace(
    /\[([^\][\n]+)\]\((https?:\/\/(?:(?!&(?:quot|#39|lt|gt);)[^\s)\u0000])+)\)/g,
    (_, label: string, url: string) =>
      stash(
        `<a href="#" role="link" tabindex="0" class="ext-link" data-external-url="${url}">${label}</a>`
      )
  )

  safe = safe.replace(
    /https?:\/\/(?:(?!&(?:quot|#39|lt|gt);)[^\s<)\u0000])+/g,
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

  safe = safe.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')

  for (let pass = 0; pass < 4 && safe.includes('\u0000TOK_'); pass++) {
    safe = safe.replace(/\u0000TOK_(\d+)\u0000/g, (_, idxStr: string) => {
      return tokens[Number(idxStr)] || ''
    })
  }

  return safe
}
