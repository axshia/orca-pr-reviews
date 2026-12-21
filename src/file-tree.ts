import type { PrChangedFile } from './types'

export type FileIconKind =
  | 'ts'
  | 'tsx'
  | 'js'
  | 'ruby'
  | 'vue'
  | 'style'
  | 'html'
  | 'json'
  | 'yaml'
  | 'sql'
  | 'markdown'
  | 'test'
  | 'go'
  | 'python'
  | 'rust'
  | 'config'
  | 'image'
  | 'default'

export type FileTreeDirectoryNode = {
  kind: 'dir'
  // 単一子フォルダを連結した表示名（例: "app/controllers/api"）
  name: string
  // 一意のフルパスキー
  fullPath: string
  fileCount: number
  children: FileTreeNode[]
}

export type FileTreeFileNode = {
  kind: 'file'
  name: string
  fullPath: string
  file: PrChangedFile
  iconKind: FileIconKind
}

export type FileTreeNode = FileTreeDirectoryNode | FileTreeFileNode

type MutableDir = {
  name: string
  fullPath: string
  dirs: Map<string, MutableDir>
  files: PrChangedFile[]
}

/**
 * フラットな変更ファイル一覧から、単一子ディレクトリを自動連結（compact）した階層ツリーを構築する。
 */
export function buildCompactedFileTree(files: PrChangedFile[]): FileTreeNode[] {
  const root: MutableDir = {
    name: '',
    fullPath: '',
    dirs: new Map(),
    files: []
  }

  for (const file of files) {
    const cleanPath = file.filename.replace(/^\/+|\/+$/g, '')
    if (!cleanPath) continue
    const segments = cleanPath.split('/')
    let cursor = root
    let currentPath = ''

    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]
      currentPath = currentPath ? `${currentPath}/${seg}` : seg
      let child = cursor.dirs.get(seg)
      if (!child) {
        child = {
          name: seg,
          fullPath: currentPath,
          dirs: new Map(),
          files: []
        }
        cursor.dirs.set(seg, child)
      }
      cursor = child
    }

    cursor.files.push(file)
  }

  return convertDirChildren(root)
}

function convertDirChildren(dir: MutableDir): FileTreeNode[] {
  const dirNodes: FileTreeDirectoryNode[] = []

  const sortedDirs = Array.from(dir.dirs.values()).sort((a, b) =>
    a.name.localeCompare(b.name)
  )

  for (const sub of sortedDirs) {
    // 子がサブディレクトリ1つだけで直下にファイルがない場合は "a/b/c" に連結する
    let compacted = sub
    let mergedName = sub.name
    while (compacted.dirs.size === 1 && compacted.files.length === 0) {
      const onlyChild = Array.from(compacted.dirs.values())[0]
      mergedName = `${mergedName}/${onlyChild.name}`
      compacted = onlyChild
    }

    const children = convertDirChildren(compacted)
    const fileCount = countFilesInNodes(children)
    dirNodes.push({
      kind: 'dir',
      name: mergedName,
      fullPath: compacted.fullPath,
      fileCount,
      children
    })
  }

  const fileNodes: FileTreeFileNode[] = dir.files
    .slice()
    .sort((a, b) => baseNameOf(a.filename).localeCompare(baseNameOf(b.filename)))
    .map((f) => ({
      kind: 'file',
      name: baseNameOf(f.filename),
      fullPath: f.filename,
      file: f,
      iconKind: detectFileIconKind(f.filename)
    }))

  return [...dirNodes, ...fileNodes]
}

function countFilesInNodes(nodes: FileTreeNode[]): number {
  let count = 0
  for (const n of nodes) {
    if (n.kind === 'file') count += 1
    else count += n.fileCount
  }
  return count
}

export function baseNameOf(filePath: string): string {
  const idx = filePath.lastIndexOf('/')
  return idx >= 0 ? filePath.slice(idx + 1) : filePath
}

export function dirNameOf(filePath: string): string {
  const idx = filePath.lastIndexOf('/')
  return idx >= 0 ? filePath.slice(0, idx) : ''
}

/**
 * AI 解析が出力したファイルパス（先頭 ./ や末尾 :L42 を含む場合あり）を PR の変更ファイル一覧と照合する。
 */
export function resolveChangedFileByAiPath(
  files: PrChangedFile[],
  rawPath: string | null | undefined
): PrChangedFile | null {
  const cleaned = (rawPath || '')
    .trim()
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/:L?\d+(?:-\d+)?$/i, '')
    .trim()
  if (!cleaned) return null

  const exact = files.find(
    (f) => f.filename === cleaned || f.previousFilename === cleaned
  )
  if (exact) return exact

  const suffixMatches = files.filter(
    (f) =>
      f.filename.endsWith(`/${cleaned}`) ||
      (f.previousFilename ? f.previousFilename.endsWith(`/${cleaned}`) : false)
  )
  return suffixMatches.length === 1 ? suffixMatches[0] : null
}

export function detectFileIconKind(filename: string): FileIconKind {
  const lower = filename.toLowerCase()
  const base = baseNameOf(lower)

  if (
    /(?:_spec\.rb|\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs))$/.test(lower)
  ) {
    return 'test'
  }
  if (lower.endsWith('.tsx')) return 'tsx'
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'ts'
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs')) return 'js'
  if (
    lower.endsWith('.rb') ||
    lower.endsWith('.rake') ||
    lower.endsWith('.gemspec') ||
    lower.endsWith('.erb') ||
    base === 'gemfile' ||
    base === 'rakefile'
  ) {
    return 'ruby'
  }
  if (lower.endsWith('.vue') || lower.endsWith('.svelte')) return 'vue'
  if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.sass')) return 'style'
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html'
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) return 'json'
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'yaml'
  if (
    lower.endsWith('.sql') ||
    lower.endsWith('.graphql') ||
    lower.endsWith('.gql') ||
    lower.endsWith('.prisma')
  ) {
    return 'sql'
  }
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'markdown'
  if (lower.endsWith('.go')) return 'go'
  if (lower.endsWith('.py')) return 'python'
  if (lower.endsWith('.rs')) return 'rust'
  if (/\.(?:png|jpe?g|gif|webp|svg|ico)$/.test(lower)) return 'image'
  if (
    base === 'dockerfile' ||
    base.startsWith('.env') ||
    lower.endsWith('.toml') ||
    lower.endsWith('.sh') ||
    lower.endsWith('.lock')
  ) {
    return 'config'
  }
  return 'default'
}

const ICON_BADGE_SPEC: Record<FileIconKind, { color: string; label?: string }> = {
  ts: { color: '#3178c6', label: 'TS' },
  tsx: { color: '#38bdf8', label: 'TSX' },
  js: { color: '#eab308', label: 'JS' },
  ruby: { color: '#e11d48', label: 'RB' },
  vue: { color: '#10b981', label: 'V' },
  style: { color: '#a855f7', label: '#' },
  html: { color: '#f97316', label: '<>' },
  json: { color: '#f59e0b', label: '{}' },
  yaml: { color: '#ec4899', label: 'YML' },
  sql: { color: '#06b6d4', label: 'DB' },
  markdown: { color: '#94a3b8', label: 'MD' },
  test: { color: '#22c55e', label: 'SPEC' },
  go: { color: '#00add8', label: 'GO' },
  python: { color: '#3b82f6', label: 'PY' },
  rust: { color: '#f97316', label: 'RS' },
  config: { color: '#8b949e', label: 'CFG' },
  image: { color: '#14b8a6', label: 'IMG' },
  default: { color: '#7c8594' }
}

export function renderFolderIconSvg(isOpen: boolean): string {
  return isOpen
    ? `<svg class="ft-icon folder open" viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M1.75 3.5A1.25 1.25 0 0 1 3 2.25h3.1c.38 0 .74.17.98.47l.84 1.03H13A1.25 1.25 0 0 1 14.25 5v1.25H2.9L1.75 12V3.5Z" fill="#e5a93b" fill-opacity="0.35" stroke="#e5a93b" stroke-width="1.2"/><path d="M2.6 6.25h11.9l-1.35 6.25a1.1 1.1 0 0 1-1.07.87H2.5a.75.75 0 0 1-.73-.92l.83-6.2Z" fill="#e5a93b" fill-opacity="0.85"/></svg>`
    : `<svg class="ft-icon folder" viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M1.75 3.75c0-.69.56-1.25 1.25-1.25h3.05c.38 0 .74.17.98.47l.82 1.03H13c.69 0 1.25.56 1.25 1.25v7c0 .69-.56 1.25-1.25 1.25H3c-.69 0-1.25-.56-1.25-1.25v-8.5Z" fill="#d29922" fill-opacity="0.75" stroke="#e5a93b" stroke-width="1.1"/></svg>`
}

export function renderFileIconByKindSvg(kind: FileIconKind): string {
  const spec = ICON_BADGE_SPEC[kind]

  if (kind === 'ruby') {
    return `<svg class="ft-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><polygon points="5,2.2 11,2.2 14,6 8,13.8 2,6" fill="#e11d48" fill-opacity="0.22" stroke="#f43f5e" stroke-width="1.25" stroke-linejoin="round"/><path d="M2.3 6h11.4M5 2.3 8 6l3-3.7M8 6v7.5" stroke="#f43f5e" stroke-width="1"/></svg>`
  }
  if (kind === 'test') {
    return `<svg class="ft-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M6 2.25h4M6.75 2.25v3.4L3.2 11.9A1.3 1.3 0 0 0 4.33 13.8h7.34a1.3 1.3 0 0 0 1.13-1.9L9.25 5.65v-3.4" stroke="#22c55e" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.5 10.2h7" stroke="#22c55e" stroke-width="1.1"/></svg>`
  }
  if (!spec.label) {
    return `<svg class="ft-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M3.5 2h6l3 3v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z" stroke="${spec.color}" stroke-width="1.2"/><path d="M9.5 2v3h3" stroke="${spec.color}" stroke-width="1.2"/></svg>`
  }

  const safeLabel = spec.label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const fontSize = spec.label.length >= 4 ? '4.4' : spec.label.length === 3 ? '5.2' : '6.2'
  return `<svg class="ft-icon" viewBox="0 0 16 16" width="15" height="15" fill="none" aria-hidden="true"><rect x="1" y="1.5" width="14" height="13" rx="3" fill="${spec.color}" fill-opacity="0.18" stroke="${spec.color}" stroke-width="1.15"/><text x="8" y="10.4" text-anchor="middle" fill="${spec.color}" font-family="-apple-system,BlinkMacSystemFont,monospace" font-size="${fontSize}" font-weight="800">${safeLabel}</text></svg>`
}

export function renderFileTypeIconSvg(filename: string): string {
  return renderFileIconByKindSvg(detectFileIconKind(filename))
}
