// Orca の HTML フレームは外部 URL 画像を直接読み込めない（CSP: img-src 'self' data: blob:）ため、
// コメント本文の画像は Node Worker 側で取得し、data URI にして専用 RPC で view へ渡す。
//
// 画像の URL は PR にコメントできる第三者が自由に書ける値なので、次の 3 点を守る。
// - GitHub のトークンは GitHub のホスト（github.com / *.githubusercontent.com）にしか送らない。リダイレクト先でも毎回判定し直す。
// - ループバックやプライベート IP への取得はしない（Worker を踏み台にした内部ネットワークへのアクセスを防ぐ）。
// - ラスタ画像（png / jpeg / gif / webp）だけを返す。SVG はスクリプトを含められるため返さない。

import dns from 'node:dns'
import https from 'node:https'
import net from 'node:net'

// Orca は plugin.request の応答を 1 MiB で打ち切る。base64 化で約 4/3 倍になるため、元のバイト数は 600 KB を上限にする。
export const MAX_IMAGE_BYTES = 600 * 1024
const MAX_CACHED_IMAGES = 30
const MAX_REDIRECT_HOPS = 5
const MAX_URL_LENGTH = 2000
const FETCH_TIMEOUT_MS = 12_000
const POSITIVE_TTL_MS = 30 * 60 * 1000
const NEGATIVE_TTL_MS = 5 * 60 * 1000

const ALLOWED_CONTENT_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export type ImageRejectReason = 'invalid_url' | 'too_large' | 'unsupported_type' | 'fetch_failed'

export type ImageResolveResult =
  | { dataUri: string; reason?: undefined }
  | { dataUri: null; reason: ImageRejectReason }

export type ImageTransportResponse = {
  status: number
  location: string | null
  contentType: string | null
  // 上限を超えた時点で本文の読み込みを打ち切った場合は tooLarge を true にし、bytes は返さない
  tooLarge: boolean
  bytes: Uint8Array | null
}

export type ImageTransport = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal; maxBytes: number }
) => Promise<ImageTransportResponse>

/**
 * リダイレクトを自動で追わない HTTPS GET。
 * fetch の自動リダイレクトに任せると、転送先へ Authorization ヘッダーが引き継がれるかどうかを実装依存にしてしまうため、
 * 1 ホップずつ応答を返して呼び出し側でトークンの要否を判定する。
 */
export const defaultImageTransport: ImageTransport = (url, init) =>
  new Promise<ImageTransportResponse>((resolve, reject) => {
    const req = https.request(
      url,
      { method: 'GET', headers: init.headers, signal: init.signal },
      (res) => {
        const status = res.statusCode ?? 0
        const header = (name: string): string | null => {
          const value = res.headers[name]
          if (Array.isArray(value)) return value[0] ?? null
          return value ?? null
        }
        const empty = { location: null, contentType: null, tooLarge: false, bytes: null }

        if (status >= 300 && status < 400) {
          res.resume()
          resolve({ ...empty, status, location: header('location') })
          return
        }
        if (status !== 200) {
          res.resume()
          resolve({ ...empty, status })
          return
        }

        const declaredLength = Number(header('content-length'))
        if (Number.isFinite(declaredLength) && declaredLength > init.maxBytes) {
          res.destroy()
          resolve({ ...empty, status, tooLarge: true })
          return
        }

        const chunks: Buffer[] = []
        let total = 0
        let settled = false
        res.on('data', (chunk: Buffer) => {
          if (settled) return
          total += chunk.length
          if (total > init.maxBytes) {
            // Content-Length を返さない応答でも、上限を超えた時点でダウンロードをやめる
            settled = true
            res.destroy()
            resolve({ ...empty, status, tooLarge: true })
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          if (settled) return
          settled = true
          resolve({
            status,
            location: null,
            contentType: header('content-type'),
            tooLarge: false,
            bytes: new Uint8Array(Buffer.concat(chunks))
          })
        })
        res.on('error', (err) => {
          if (settled) return
          settled = true
          reject(err)
        })
      }
    )
    req.on('error', reject)
    req.end()
  })

export async function defaultHostAddressResolver(hostname: string): Promise<string[]> {
  const records = await dns.promises.lookup(hostname, { all: true })
  return records.map((r) => r.address)
}

/** GitHub のトークンを送ってよいホストかどうか。前方・後方の部分一致で他ドメインを通さないよう完全一致とドット付き接尾辞だけを見る。 */
export function isGitHubImageHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'github.com' || host.endsWith('.githubusercontent.com')
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.').map((p) => Number(p))
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

export function isPrivateIpAddress(address: string): boolean {
  const addr = address.toLowerCase().replace(/^\[|\]$/g, '')
  const family = net.isIP(addr)
  if (family === 4) return isPrivateIpv4(addr)
  if (family !== 6) return false
  if (addr === '::' || addr === '::1') return true
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr)
  if (mapped) return isPrivateIpv4(mapped[1])
  // IPv4 射影アドレスの 16 進表記（::ffff:7f00:1 など）は判定を取りこぼしやすいため一律に拒否する
  if (addr.startsWith('::ffff:')) return true
  const firstGroup = parseInt(addr.split(':')[0] || '0', 16)
  if ((firstGroup & 0xfe00) === 0xfc00) return true
  if ((firstGroup & 0xffc0) === 0xfe80) return true
  return false
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true
  }
  return isPrivateIpAddress(host)
}

function parseFetchableImageUrl(rawUrl: string): URL | null {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > MAX_URL_LENGTH) return null
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  if (isBlockedHostname(parsed.hostname)) return null
  return parsed
}

/**
 * このホップに GitHub のトークンを付けるかどうか。
 * 署名付き URL（jwt や X-Amz-Signature をクエリに持つもの）は、それ自体が認可情報なのでトークンを重ねない。
 */
export function shouldAttachGitHubToken(url: URL): boolean {
  if (url.protocol !== 'https:' || url.port !== '') return false
  if (!isGitHubImageHost(url.hostname)) return false
  for (const key of url.searchParams.keys()) {
    const lower = key.toLowerCase()
    if (lower === 'jwt' || lower === 'token' || lower.startsWith('x-amz-')) return false
  }
  return true
}

/** 先頭のマジックバイトから実際の画像形式を判定する。Content-Type の自己申告だけを信じない。 */
export function sniffRasterImageType(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

type CacheEntry = { result: ImageResolveResult; storedAt: number }

export type ImageResolver = {
  resolve: (rawUrl: string) => Promise<ImageResolveResult>
}

export function createImageResolver(deps: {
  getGitHubToken: () => Promise<string | null>
  transport?: ImageTransport
  resolveHostAddresses?: (hostname: string) => Promise<string[]>
  now?: () => number
}): ImageResolver {
  const transport = deps.transport ?? defaultImageTransport
  const resolveHostAddresses = deps.resolveHostAddresses ?? defaultHostAddressResolver
  const now = deps.now ?? (() => Date.now())

  // Map の挿入順を LRU の順序として使う（参照のたびに入れ直す）
  const cache = new Map<string, CacheEntry>()
  const inFlight = new Map<string, Promise<ImageResolveResult>>()

  const readCache = (key: string): ImageResolveResult | null => {
    const hit = cache.get(key)
    if (!hit) return null
    const ttl = hit.result.dataUri ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS
    if (now() - hit.storedAt >= ttl) {
      cache.delete(key)
      return null
    }
    cache.delete(key)
    cache.set(key, hit)
    return hit.result
  }

  const writeCache = (key: string, result: ImageResolveResult): void => {
    cache.delete(key)
    cache.set(key, { result, storedAt: now() })
    while (cache.size > MAX_CACHED_IMAGES) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  const assertPublicHost = async (url: URL): Promise<boolean> => {
    if (isBlockedHostname(url.hostname)) return false
    // GitHub のホストは公開アドレスに解決される前提で DNS の確認を省く
    if (isGitHubImageHost(url.hostname)) return true
    if (net.isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0) return true
    try {
      const addresses = await resolveHostAddresses(url.hostname)
      if (addresses.length === 0) return false
      return !addresses.some((addr) => isPrivateIpAddress(addr))
    } catch {
      return false
    }
  }

  const fetchImage = async (startUrl: URL): Promise<ImageResolveResult> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    timer.unref?.()

    try {
      let current = startUrl
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        if (!(await assertPublicHost(current))) {
          return { dataUri: null, reason: hop === 0 ? 'invalid_url' : 'fetch_failed' }
        }

        const baseHeaders: Record<string, string> = {
          'User-Agent': 'orca-pr-reviews-plugin',
          Accept: 'image/png,image/jpeg,image/gif,image/webp'
        }

        // トークンの要否はホップごとに判定し直す。GitHub から外部ストレージへ転送された先にはトークンを付けない。
        let token: string | null = null
        if (shouldAttachGitHubToken(current)) {
          token = await deps.getGitHubToken()
        }

        let res = await transport(current.toString(), {
          headers: token ? { ...baseHeaders, Authorization: `Bearer ${token}` } : baseHeaders,
          signal: controller.signal,
          maxBytes: MAX_IMAGE_BYTES
        })

        // 公開アセットの配信ホストは Authorization 付きのリクエストを拒否することがあるため、トークンなしで 1 回だけ取り直す
        if (
          token &&
          current.hostname.toLowerCase() !== 'github.com' &&
          (res.status === 400 || res.status === 401 || res.status === 403)
        ) {
          res = await transport(current.toString(), {
            headers: baseHeaders,
            signal: controller.signal,
            maxBytes: MAX_IMAGE_BYTES
          })
        }

        if (res.status >= 300 && res.status < 400) {
          if (!res.location) return { dataUri: null, reason: 'fetch_failed' }
          let next: URL
          try {
            next = new URL(res.location, current)
          } catch {
            return { dataUri: null, reason: 'fetch_failed' }
          }
          const validated = parseFetchableImageUrl(next.toString())
          if (!validated) return { dataUri: null, reason: 'fetch_failed' }
          current = validated
          continue
        }

        if (res.tooLarge) return { dataUri: null, reason: 'too_large' }
        if (res.status !== 200 || !res.bytes) return { dataUri: null, reason: 'fetch_failed' }
        if (res.bytes.byteLength === 0) return { dataUri: null, reason: 'fetch_failed' }
        if (res.bytes.byteLength > MAX_IMAGE_BYTES) return { dataUri: null, reason: 'too_large' }

        const declaredType = (res.contentType || '').split(';')[0].trim().toLowerCase()
        if (!ALLOWED_CONTENT_TYPES.has(declaredType)) {
          return { dataUri: null, reason: 'unsupported_type' }
        }
        const sniffedType = sniffRasterImageType(res.bytes)
        if (!sniffedType) return { dataUri: null, reason: 'unsupported_type' }

        const b64 = Buffer.from(res.bytes).toString('base64')
        return { dataUri: `data:${sniffedType};base64,${b64}` }
      }
      return { dataUri: null, reason: 'fetch_failed' }
    } catch {
      return { dataUri: null, reason: 'fetch_failed' }
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    resolve: async (rawUrl: string): Promise<ImageResolveResult> => {
      const parsed = parseFetchableImageUrl(rawUrl)
      if (!parsed) return { dataUri: null, reason: 'invalid_url' }
      const key = parsed.toString()

      const cached = readCache(key)
      if (cached) return cached

      const pending = inFlight.get(key)
      if (pending) return pending

      const task = fetchImage(parsed)
        .then((result) => {
          writeCache(key, result)
          return result
        })
        .finally(() => {
          inFlight.delete(key)
        })
      inFlight.set(key, task)
      return task
    }
  }
}
