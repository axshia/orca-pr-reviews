import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

export type SpawnSpec = {
  command: string
  args: string[]
  cwd?: string
  stdin?: string
  timeoutMs?: number
  env?: Record<string, string | undefined>
  signal?: AbortSignal
  maxOutputBytes?: number
}

export type SpawnResult = {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  truncated?: boolean
}

export type CommandRunner = (spec: SpawnSpec) => Promise<SpawnResult>

const DEFAULT_MAX_OUTPUT_BYTES = 6 * 1024 * 1024

function buildChildEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  // Orca Helper から継承される ELECTRON_RUN_AS_NODE が子プロセスに悪影響を与えないよう除去する
  delete env.ELECTRON_RUN_AS_NODE
  env.GIT_TERMINAL_PROMPT = '0'
  env.GH_PROMPT_DISABLED = '1'
  env.NO_COLOR = '1'

  const home = env.HOME || os.homedir()
  const requiredDirs = [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin'
  ]
  const currentPath = (env.PATH || '').split(':').filter(Boolean)
  for (const dir of requiredDirs) {
    if (!currentPath.includes(dir)) {
      currentPath.push(dir)
    }
  }
  env.PATH = currentPath.join(':')

  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) {
        delete env[k]
      } else {
        env[k] = v
      }
    }
  }
  return env
}

export const defaultCommandRunner: CommandRunner = async (spec: SpawnSpec): Promise<SpawnResult> => {
  const maxBytes = spec.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const timeoutMs = spec.timeoutMs ?? 60_000
  const cwd = spec.cwd || os.tmpdir()

  return await new Promise<SpawnResult>((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd,
      env: buildChildEnv(spec.env),
      stdio: [spec.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdoutTruncated = false
    let timedOut = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (result: SpawnResult) => {
      if (settled) return
      settled = true
      if (timeoutHandle) clearTimeout(timeoutHandle)
      if (killTimer) clearTimeout(killTimer)
      if (spec.signal) spec.signal.removeEventListener('abort', onAbort)
      resolve(result)
    }

    const terminateChild = () => {
      if (child.killed) return
      child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        if (!settled) child.kill('SIGKILL')
      }, 2_000)
      killTimer.unref?.()
    }

    const onAbort = () => {
      terminateChild()
    }

    if (spec.signal) {
      if (spec.signal.aborted) {
        terminateChild()
      } else {
        spec.signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    const timeoutHandle =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            terminateChild()
          }, timeoutMs)
        : undefined
    timeoutHandle?.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < maxBytes) {
        const remaining = maxBytes - stdoutBytes
        if (chunk.byteLength > remaining) stdoutTruncated = true
        stdoutChunks.push(chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining))
        stdoutBytes += chunk.byteLength
      } else {
        stdoutTruncated = true
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < maxBytes) {
        const remaining = maxBytes - stderrBytes
        stderrChunks.push(chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining))
        stderrBytes += chunk.byteLength
      }
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      if (timeoutHandle) clearTimeout(timeoutHandle)
      if (killTimer) clearTimeout(killTimer)
      if (spec.signal) spec.signal.removeEventListener('abort', onAbort)
      reject(err)
    })

    child.on('close', (code) => {
      finish({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        ...(stdoutTruncated ? { truncated: true } : {})
      })
    })

    if (spec.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // 子プロセスが早期終了した場合の EPIPE を握りつぶし close イベントに委ねる
      })
      child.stdin.end(spec.stdin, 'utf8')
    }
  })
}

/**
 * Git リモート URL（SSH / HTTPS / git+https）から GitHub の "owner/repo" を抽出する。
 * GitHub 以外のホスト（GitLab 等）は null を返す。
 */
export function parseGitHubRepoFromRemote(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim()
  if (!trimmed) return null

  // SSH エイリアス（github.com-work 等）やポート指定付き SSH URL も許容する
  const sshMatch = trimmed.match(
    /^(?:ssh:\/\/)?git@github\.com(?:[-._a-z0-9]*)?(?::\d+)?[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i
  )
  if (sshMatch) {
    return `${sshMatch[1]}/${sshMatch[2]}`
  }

  const httpsMatch = trimmed.match(
    /^(?:git\+)?https?:\/\/(?:[^@\s/]+@)?github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i
  )
  if (httpsMatch) {
    return `${httpsMatch[1]}/${httpsMatch[2]}`
  }

  return null
}

/**
 * 設定欄の改行・カンマ・空白区切り文字列から重複のない "owner/repo" 一覧を抽出する。
 */
export function parseRepositorySettingList(raw: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []

  for (const token of raw.split(/[\n,\s]+/)) {
    const cleaned = token.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '')
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) {
      const key = cleaned.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        result.push(cleaned)
      }
    }
  }
  return result
}

/**
 * PR 本文の Markdown から Notion ページ URL を重複なく抽出する。
 */
export function extractNotionUrls(markdown: string): string[] {
  if (!markdown) return []
  const pattern = /https?:\/\/(?:www\.)?(?:notion\.so|[a-z0-9-]+\.notion\.site)\/[^\s)>\]"']+/gi
  const matches = markdown.match(pattern) ?? []
  const seen = new Set<string>()
  const urls: string[] = []

  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;!?]+$/, '')
    if (!seen.has(cleaned)) {
      seen.add(cleaned)
      urls.push(cleaned)
    }
  }
  return urls
}

export function parseReviewerList(raw: string | string[]): string[] {
  const items = Array.isArray(raw) ? raw : raw.split(/[\n,\s]+/)
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const cleaned = item.trim().replace(/^@/, '')
    if (!cleaned) continue
    const lower = cleaned.toLowerCase()
    if (!seen.has(lower)) {
      seen.add(lower)
      out.push(cleaned)
    }
  }
  return out
}
