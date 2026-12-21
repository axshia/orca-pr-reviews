// Orca の HTML フレームは外部 URL 画像を直接読み込めない（CSP: img-src 'self' data: blob:）ため、
// Node Worker 側で GitHub アバターを取得してコンパクトな data URI としてキャッシュし、専用 RPC でオンデマンド配信する。

const MAX_AVATAR_BYTES = 40 * 1024
const MAX_CACHED_AVATARS = 320
const FETCH_TIMEOUT_MS = 5_000
const POSITIVE_TTL_MS = 7 * 24 * 3600 * 1000
const NEGATIVE_TTL_MS = 30 * 60 * 1000

export type AvatarCacheEntry = {
  // 取得失敗時のネガティブキャッシュは空文字 "" を格納する
  dataUri: string
  sourceUrl: string
  fetchedAt: number
}

export type AvatarFetcher = (
  url: string,
  signal: AbortSignal
) => Promise<{
  contentType: string
  bytes: Uint8Array
} | null>

export const defaultAvatarFetcher: AvatarFetcher = async (url, signal) => {
  const res = await fetch(url, { signal })
  if (!res.ok) return null
  const contentType = (res.headers.get('content-type') || 'image/png').split(';')[0].trim()
  if (!contentType.startsWith('image/')) return null
  const buf = new Uint8Array(await res.arrayBuffer())
  if (buf.byteLength === 0 || buf.byteLength > MAX_AVATAR_BYTES) return null
  return { contentType, bytes: buf }
}

function normalizeSmallAvatarUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return ''
    if (
      parsed.hostname !== 'avatars.githubusercontent.com' &&
      !parsed.hostname.endsWith('.githubusercontent.com') &&
      parsed.hostname !== 'github.com'
    ) {
      return ''
    }
    parsed.searchParams.set('s', '36')
    return parsed.toString()
  } catch {
    return ''
  }
}

export async function resolveAvatarDataUris(params: {
  targets: Map<string, string>
  existing: Record<string, AvatarCacheEntry>
  fetcher?: AvatarFetcher
}): Promise<{
  cache: Record<string, AvatarCacheEntry>
  dataUris: Record<string, string>
  changed: boolean
}> {
  const fetcher = params.fetcher ?? defaultAvatarFetcher
  const nextCache: Record<string, AvatarCacheEntry> = { ...params.existing }
  let changed = false
  const now = Date.now()

  const missing: { loginLower: string; url: string }[] = []
  for (const [login, rawUrl] of params.targets.entries()) {
    const loginLower = login.trim().toLowerCase()
    const url = normalizeSmallAvatarUrl(rawUrl)
    if (!loginLower || !url) continue
    const hit = nextCache[loginLower]
    if (hit && hit.sourceUrl === url) {
      const ttl = hit.dataUri ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS
      if (now - hit.fetchedAt < ttl) {
        continue
      }
    }
    missing.push({ loginLower, url })
  }

  const batch = missing.slice(0, 32)
  const concurrency = 6
  let cursor = 0

  async function workerLoop(): Promise<void> {
    while (cursor < batch.length) {
      const idx = cursor++
      const item = batch[idx]
      if (!item) break
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
      timer.unref?.()
      try {
        const fetched = await fetcher(item.url, controller.signal)
        if (fetched) {
          const b64 = Buffer.from(fetched.bytes).toString('base64')
          nextCache[item.loginLower] = {
            dataUri: `data:${fetched.contentType};base64,${b64}`,
            sourceUrl: item.url,
            fetchedAt: Date.now()
          }
        } else {
          nextCache[item.loginLower] = {
            dataUri: '',
            sourceUrl: item.url,
            fetchedAt: Date.now()
          }
        }
        changed = true
      } catch {
        nextCache[item.loginLower] = {
          dataUri: '',
          sourceUrl: item.url,
          fetchedAt: Date.now()
        }
        changed = true
      } finally {
        clearTimeout(timer)
      }
    }
  }

  if (batch.length > 0) {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, batch.length) }, () => workerLoop())
    )
  }

  const entries = Object.entries(nextCache)
  let trimmedCache = nextCache
  if (entries.length > MAX_CACHED_AVATARS) {
    entries.sort((a, b) => b[1].fetchedAt - a[1].fetchedAt)
    trimmedCache = Object.fromEntries(entries.slice(0, MAX_CACHED_AVATARS))
    changed = true
  }

  const dataUris: Record<string, string> = {}
  for (const [k, v] of Object.entries(trimmedCache)) {
    if (v.dataUri) {
      dataUris[k] = v.dataUri
    }
  }

  return { cache: trimmedCache, dataUris, changed }
}
