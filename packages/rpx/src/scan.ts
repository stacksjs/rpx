/**
 * Per-route request body malware scanning for rpx (Guardian P8.20).
 *
 * Inspects configured content types (default `multipart/form-data` and
 * `application/octet-stream`) up to `maxBytes` before the request reaches the
 * upstream server:
 *   - Non-multipart bodies tee each incoming chunk to a streaming scanner
 *     (`@zig-utils/anti-virus` or a `zavd`/`clamd` `zINSTREAM` socket) while
 *     buffering up to the configured limit.
 *   - `multipart/form-data` bodies parse parts without modifying the raw wire
 *     bytes and scan each part individually so an infected verdict names the
 *     exact form field and filename.
 *   - Clean bodies are forwarded byte-identically to the upstream.
 *   - Infected bodies receive `403 Forbidden` and never reach the upstream.
 *   - Bodies exceeding `maxBytes` receive `413 Payload Too Large` by default
 *     (fail-closed so attackers cannot bypass scanning by padding), or stream
 *     uninspected only when `overLimit: 'allow'` is explicitly configured.
 */
import net from 'node:net'
import zlib from 'node:zlib'
import { debugLog } from './utils'

export const DEFAULT_SCAN_CONTENT_TYPES = [
  'multipart/form-data',
  'application/octet-stream',
] as const

export const DEFAULT_SCAN_MAX_BYTES: number = 64 * 1024 * 1024 // 64 MiB
export const DEFAULT_SCAN_TIMEOUT_MS: number = 10_000
const ZINSTREAM_CHUNK_SIZE = 64 * 1024

export type ScanVerdictKind = 'clean' | 'infected' | 'limited' | 'error'

export interface ScanVerdict {
  verdict: ScanVerdictKind
  signature: string | null
  field?: string | null
  filename?: string | null
}

export interface StreamingScanSession {
  write: (chunk: Uint8Array) => void | Promise<void>
  end: () => ScanVerdict | Promise<ScanVerdict>
  abort?: () => void | Promise<void>
}

export interface BodyScanner {
  scanBuffer: (bytes: Uint8Array) => ScanVerdict | Promise<ScanVerdict>
  openStream?: () => StreamingScanSession | Promise<StreamingScanSession>
}

export interface ScanOptions {
  /** Enable or disable scanning (defaults to `true` when an options object is passed). */
  enabled?: boolean
  /** Content-Type media types/prefixes to inspect (default: `multipart/form-data`, `application/octet-stream`). */
  contentTypes?: string[]
  /** Maximum request body size in bytes to buffer and scan (default: 64 MiB). */
  maxBytes?: number
  /** Policy when body exceeds `maxBytes`: `'reject'` (413, default) or `'allow'` (stream uninspected). */
  overLimit?: 'reject' | 'allow'
  /** Policy when the scanner backend is unavailable or errors: `'fail-closed'` (503, default) or `'fail-open'` (forward). */
  failMode?: 'fail-closed' | 'fail-open'
  /** Path to a `.zavdb` database loaded via `@zig-utils/anti-virus`. */
  dbPath?: string
  /** Allow unsigned `.zavdb` databases when loading via `@zig-utils/anti-virus`. */
  allowUnsigned?: boolean
  /** Unix domain socket path for `zavd` / `clamd` `zINSTREAM` scanning. */
  socketPath?: string
  /** TCP host for `zavd` / `clamd` `zINSTREAM` scanning (paired with `port`). */
  host?: string
  /** TCP port for `zavd` / `clamd` `zINSTREAM` scanning. */
  port?: number
  /** Socket connect/read timeout in milliseconds (default: 10000). */
  timeoutMs?: number
  /** Custom scanner or pre-opened `@zig-utils/anti-virus` Engine-compatible object. */
  scanner?: BodyScanner
}

export interface ResolvedScanOptions {
  contentTypes: string[]
  maxBytes: number
  overLimit: 'reject' | 'allow'
  failMode: 'fail-closed' | 'fail-open'
  dbPath?: string
  allowUnsigned: boolean
  socketPath?: string
  host?: string
  port?: number
  timeoutMs: number
  scanner?: BodyScanner
}

export interface ScanMetrics {
  scanned: number
  clean: number
  refused: number
  overLimit: number
  errors: number
  bypassed: number
  bytesScanned: number
}

const metrics: ScanMetrics = {
  scanned: 0,
  clean: 0,
  refused: 0,
  overLimit: 0,
  errors: 0,
  bypassed: 0,
  bytesScanned: 0,
}

export function getScanMetrics(): ScanMetrics {
  return { ...metrics }
}

export function resetScanMetrics(): void {
  metrics.scanned = 0
  metrics.clean = 0
  metrics.refused = 0
  metrics.overLimit = 0
  metrics.errors = 0
  metrics.bypassed = 0
  metrics.bytesScanned = 0
}

/**
 * Resolve a route's `scan` config value into runtime options. `false`/absent
 * returns `undefined` (zero overhead on routes without scanning).
 */
export function resolveScan(input: boolean | ScanOptions | undefined): ResolvedScanOptions | undefined {
  if (!input)
    return undefined
  if (input === true) {
    return {
      contentTypes: [...DEFAULT_SCAN_CONTENT_TYPES],
      maxBytes: DEFAULT_SCAN_MAX_BYTES,
      overLimit: 'reject',
      failMode: 'fail-closed',
      allowUnsigned: false,
      timeoutMs: DEFAULT_SCAN_TIMEOUT_MS,
    }
  }
  if (input.enabled === false)
    return undefined

  const contentTypes = (input.contentTypes && input.contentTypes.length > 0
    ? input.contentTypes
    : [...DEFAULT_SCAN_CONTENT_TYPES]
  ).map(ct => ct.trim().toLowerCase()).filter(Boolean)

  const maxBytes = typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 0
    ? Math.floor(input.maxBytes)
    : DEFAULT_SCAN_MAX_BYTES

  return {
    contentTypes,
    maxBytes,
    overLimit: input.overLimit === 'allow' ? 'allow' : 'reject',
    failMode: input.failMode === 'fail-open' ? 'fail-open' : 'fail-closed',
    dbPath: input.dbPath,
    allowUnsigned: input.allowUnsigned === true,
    socketPath: input.socketPath,
    host: input.host,
    port: input.port,
    timeoutMs: typeof input.timeoutMs === 'number' && input.timeoutMs > 0
      ? Math.floor(input.timeoutMs)
      : DEFAULT_SCAN_TIMEOUT_MS,
    scanner: input.scanner,
  }
}

export function shouldInspectContentType(contentTypeHeader: string | null, configured: string[]): boolean {
  if (!contentTypeHeader)
    return false
  const mediaType = contentTypeHeader.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!mediaType)
    return false
  for (const allowed of configured) {
    if (allowed === '*/*' || allowed === '*')
      return true
    if (allowed.endsWith('/*')) {
      const prefix = allowed.slice(0, -1)
      if (mediaType.startsWith(prefix))
        return true
    }
    else if (mediaType === allowed) {
      return true
    }
  }
  return false
}

export interface MultipartPart {
  name: string | null
  filename: string | null
  contentType: string | null
  contentTransferEncoding: string | null
  body: Uint8Array
}

const MAX_ZAVD_REPLY_BYTES = 4096
/** Cap parsed multipart parts to prevent part-count socket-flood DoS against zavd. */
const MAX_MULTIPART_PARTS = 1024
// eslint-disable-next-line no-control-regex
const MULTIPART_HEADER_CTL_RE = /[\x00-\x08\x0B-\x1F\x7F]/

export function extractMultipartBoundary(contentTypeHeader: string): string | null {
  const matches = [...contentTypeHeader.matchAll(/;\s*boundary=(?:"([^"]+)"|([^\s;]+))/gi)]
  if (matches.length !== 1)
    return null
  const match = matches[0]!
  return (match[1] ?? match[2] ?? '').trim() || null
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, start = 0): number {
  if (needle.length === 0)
    return start
  if (start > haystack.length - needle.length)
    return -1
  return Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).indexOf(needle, start)
}

function findNextLineBoundary(rawBody: Uint8Array, dashBoundary: Uint8Array, start: number): number {
  let searchFrom = start
  while (searchFrom <= rawBody.length - dashBoundary.length) {
    const idx = indexOfBytes(rawBody, dashBoundary, searchFrom)
    if (idx === -1)
      return -1
    // RFC 2046: boundary delimiter MUST appear at start of body or immediately after a line break.
    if (idx === 0 || rawBody[idx - 1] === 0x0A)
      return idx
    searchFrom = idx + 1
  }
  return -1
}

function parseContentDisposition(value: string): { name: string | null, filename: string | null } {
  const nameMatch = /;\s*name=(?:"([^"]*)"|([^\s;]+))/i.exec(value)
  const fileMatch = /;\s*filename=(?:"([^"]*)"|([^\s;]+))/i.exec(value)
  return {
    name: nameMatch ? (nameMatch[1] ?? nameMatch[2] ?? null) : null,
    filename: fileMatch ? (fileMatch[1] ?? fileMatch[2] ?? null) : null,
  }
}

interface MultipartParseResult {
  parts: MultipartPart[]
  complete: boolean
}

function parseMultipartPartsDetailed(rawBody: Uint8Array, boundary: string): MultipartParseResult {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const dashBoundary = encoder.encode(`--${boundary}`)
  const headerSepCrlf = encoder.encode('\r\n\r\n')
  const headerSepLf = encoder.encode('\n\n')

  const parts: MultipartPart[] = []
  let complete = false
  let skippedPart = false
  let pos = findNextLineBoundary(rawBody, dashBoundary, 0)
  if (pos === -1)
    return { parts, complete: false }

  while (pos !== -1) {
    pos += dashBoundary.length
    // Closing delimiter `--boundary--`
    if (pos + 1 < rawBody.length && rawBody[pos] === 0x2D && rawBody[pos + 1] === 0x2D) {
      complete = true
      break
    }
    // RFC 2046 §5.1.1 permits optional linear whitespace (SP / HTAB) after `--boundary`.
    while (pos < rawBody.length && (rawBody[pos] === 0x20 || rawBody[pos] === 0x09))
      pos++
    // Skip CRLF or LF after boundary
    if (pos + 1 < rawBody.length && rawBody[pos] === 0x0D && rawBody[pos + 1] === 0x0A)
      pos += 2
    else if (pos < rawBody.length && rawBody[pos] === 0x0A)
      pos += 1
    else
      break

    const nextBoundary = findNextLineBoundary(rawBody, dashBoundary, pos)
    if (nextBoundary === -1)
      break

    // Strip trailing CRLF or LF immediately preceding the next boundary.
    let partEnd = nextBoundary
    if (partEnd >= pos + 2 && rawBody[partEnd - 2] === 0x0D && rawBody[partEnd - 1] === 0x0A)
      partEnd -= 2
    else if (partEnd >= pos + 1 && rawBody[partEnd - 1] === 0x0A)
      partEnd -= 1

    const partSlice = rawBody.subarray(pos, partEnd)
    const crlfIdx = indexOfBytes(partSlice, headerSepCrlf, 0)
    const lfIdx = indexOfBytes(partSlice, headerSepLf, 0)
    let sepIdx = -1
    let sepLen = 0
    if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx <= lfIdx)) {
      sepIdx = crlfIdx
      sepLen = 4
    }
    else if (lfIdx !== -1) {
      sepIdx = lfIdx
      sepLen = 2
    }

    if (sepIdx !== -1) {
      if (parts.length >= MAX_MULTIPART_PARTS) {
        skippedPart = true
        break
      }
      const headerText = decoder.decode(partSlice.subarray(0, sepIdx))
      const body = partSlice.subarray(sepIdx + sepLen)
      let name: string | null = null
      let filename: string | null = null
      let contentType: string | null = null
      let contentTransferEncoding: string | null = null
      let malformedHeaders = false

      for (const line of headerText.split(/\r?\n/)) {
        if (line.length === 0)
          continue
        if (MULTIPART_HEADER_CTL_RE.test(line)) {
          malformedHeaders = true
          break
        }
        const colon = line.indexOf(':')
        if (colon <= 0) {
          malformedHeaders = true
          break
        }
        const key = line.slice(0, colon).trim().toLowerCase()
        const val = line.slice(colon + 1).trim()
        if (key === 'content-disposition') {
          const parsed = parseContentDisposition(val)
          name = parsed.name
          filename = parsed.filename
        }
        else if (key === 'content-type') {
          contentType = val
        }
        else if (key === 'content-transfer-encoding') {
          contentTransferEncoding = val.toLowerCase()
        }
      }
      if (malformedHeaders)
        skippedPart = true
      parts.push({ name, filename, contentType, contentTransferEncoding, body })
    }
    else {
      skippedPart = true
    }

    pos = nextBoundary
  }

  return { parts, complete: complete && !skippedPart }
}

/**
 * Parse RFC 7578 `multipart/form-data` parts as zero-copy subarrays of the
 * buffered raw wire bytes so forwarding can still send the exact original wire
 * bytes untouched.
 */
export function parseMultipartParts(rawBody: Uint8Array, boundary: string): MultipartPart[] {
  return parseMultipartPartsDetailed(rawBody, boundary).parts
}

/** Parse a `zavd` / `clamd` `zINSTREAM` reply (`stream: OK` or `stream: <sig> FOUND`). */
export function parseInstreamReply(replyText: string): ScanVerdict {
  const cleaned = replyText.replace(/\0+$/g, '').trim()
  if (/^stream:\s*OK$/i.test(cleaned))
    return { verdict: 'clean', signature: null }
  const found = /^stream:\s*(.+?)\s+FOUND$/i.exec(cleaned)
  if (found)
    return { verdict: 'infected', signature: found[1]!.trim() }
  return { verdict: 'error', signature: cleaned || 'zavd_error' }
}

/**
 * Create a streaming `BodyScanner` backed by a `zavd` / `clamd` Unix or TCP
 * socket using the `zINSTREAM\0` chunked protocol.
 */
export function createZavdSocketScanner(target: {
  socketPath?: string
  host?: string
  port?: number
  timeoutMs?: number
}): BodyScanner {
  const timeoutMs = target.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS

  const openStream = async (): Promise<StreamingScanSession> => {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = target.socketPath
        ? net.createConnection({ path: target.socketPath })
        : net.createConnection({ host: target.host ?? '127.0.0.1', port: target.port ?? 3310 })
      s.setTimeout(timeoutMs)
      const onError = (err: Error) => {
        s.off('timeout', onTimeout)
        s.destroy()
        reject(err)
      }
      const onTimeout = () => {
        const err = new Error('zavd socket connect timed out')
        s.off('error', onError)
        s.destroy(err)
        reject(err)
      }
      s.once('error', onError)
      s.once('timeout', onTimeout)
      s.once('connect', () => {
        s.off('error', onError)
        s.off('timeout', onTimeout)
        resolve(s)
      })
    })

    const replyChunks: Buffer[] = []
    let replyBytes = 0
    let replyReady = false
    let socketError: Error | null = null
    let finished = false
    let resolveReply: ((value: ScanVerdict) => void) | null = null
    let rejectReply: ((err: Error) => void) | null = null
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null

    const clearDeadline = () => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer)
        deadlineTimer = null
      }
    }
    const finishWithVerdict = () => {
      if (finished)
        return
      finished = true
      clearDeadline()
      const reply = Buffer.concat(replyChunks).toString('utf8')
      const verdict = parseInstreamReply(reply)
      socket.destroy()
      resolveReply?.(verdict)
    }
    const finishWithError = (err: Error) => {
      socketError = err
      if (finished)
        return
      finished = true
      clearDeadline()
      socket.destroy()
      rejectReply?.(err)
    }

    deadlineTimer = setTimeout(() => {
      finishWithError(new Error('zavd socket scan timed out'))
    }, timeoutMs)
    deadlineTimer.unref?.()

    socket.on('data', (chunk: Buffer) => {
      if (finished)
        return
      replyBytes += chunk.byteLength
      if (replyBytes > MAX_ZAVD_REPLY_BYTES) {
        finishWithError(new Error('zavd reply exceeded maximum length'))
        return
      }
      replyChunks.push(chunk)
      if (chunk.includes(0)) {
        replyReady = true
        if (resolveReply)
          finishWithVerdict()
      }
    })
    socket.on('error', (err: Error) => {
      finishWithError(err)
    })
    socket.on('timeout', () => {
      finishWithError(new Error('zavd socket scan timed out'))
    })
    socket.on('end', () => {
      replyReady = true
      if (resolveReply)
        finishWithVerdict()
    })
    socket.on('close', () => {
      if (!finished) {
        if (socketError)
          finishWithError(socketError)
        else {
          replyReady = true
          if (resolveReply)
            finishWithVerdict()
        }
      }
    })

    // Send `zINSTREAM\0` command header.
    try {
      await new Promise<void>((resolve, reject) => {
        socket.write(Buffer.from('zINSTREAM\0', 'utf8'), err => (err ? reject(err) : resolve()))
      })
    }
    catch (err) {
      clearDeadline()
      socket.destroy()
      throw err
    }

    const writeChunk = async (chunk: Uint8Array): Promise<void> => {
      // If zavd already emitted an early verdict (e.g. FOUND mid-stream) and
      // closed the socket, stop writing so `end()` returns that verdict instead
      // of failing with EPIPE (which would bypass blocking in fail-open mode).
      if (replyReady || finished)
        return
      if (socketError)
        throw socketError
      for (let off = 0; off < chunk.byteLength; off += ZINSTREAM_CHUNK_SIZE) {
        if (replyReady || finished)
          return
        const slice = chunk.subarray(off, Math.min(off + ZINSTREAM_CHUNK_SIZE, chunk.byteLength))
        const frame = Buffer.allocUnsafe(4 + slice.byteLength)
        frame.writeUInt32BE(slice.byteLength, 0)
        frame.set(slice, 4)
        try {
          await new Promise<void>((resolve, reject) => {
            socket.write(frame, err => (err ? reject(err) : resolve()))
          })
        }
        catch (err) {
          if (replyReady || replyChunks.length > 0)
            return
          throw err
        }
      }
    }

    const end = async (): Promise<ScanVerdict> => {
      if (replyReady && replyChunks.length > 0) {
        clearDeadline()
        socket.destroy()
        return parseInstreamReply(Buffer.concat(replyChunks).toString('utf8'))
      }
      if (socketError)
        throw socketError
      if (!replyReady && !finished) {
        const zero = Buffer.alloc(4, 0)
        try {
          await new Promise<void>((resolve, reject) => {
            socket.write(zero, err => (err ? reject(err) : resolve()))
          })
        }
        catch (err) {
          if (replyReady && replyChunks.length > 0) {
            clearDeadline()
            socket.destroy()
            return parseInstreamReply(Buffer.concat(replyChunks).toString('utf8'))
          }
          throw err
        }
      }
      if (replyReady && replyChunks.length > 0) {
        clearDeadline()
        socket.destroy()
        return parseInstreamReply(Buffer.concat(replyChunks).toString('utf8'))
      }
      if (socketError)
        throw socketError
      if (replyReady || finished) {
        finished = true
        clearDeadline()
        socket.destroy()
        return parseInstreamReply(Buffer.concat(replyChunks).toString('utf8'))
      }
      return await new Promise<ScanVerdict>((resolve, reject) => {
        resolveReply = resolve
        rejectReply = reject
      })
    }

    const abort = (): void => {
      finished = true
      clearDeadline()
      socket.destroy()
    }

    return { write: writeChunk, end, abort }
  }

  return {
    openStream,
    async scanBuffer(bytes: Uint8Array): Promise<ScanVerdict> {
      const session = await openStream()
      try {
        if (bytes.byteLength > 0)
          await session.write(bytes)
        return await session.end()
      }
      catch (err) {
        session.abort?.()
        throw err
      }
    },
  }
}

interface ZavEngineLike {
  scanBuffer: (bytes: Uint8Array) => { verdict: ScanVerdictKind, signature: string | null }
  stream?: () => {
    write: (chunk: Uint8Array) => void
    end: () => { verdict: ScanVerdictKind, signature: string | null }
    abort: () => void
  }
}

const zavEngineCache = new Map<string, Promise<BodyScanner>>()

async function loadZavScanner(dbPath: string, allowUnsigned: boolean): Promise<BodyScanner> {
  const cacheKey = `${dbPath}::${allowUnsigned ? '1' : '0'}`
  let cached = zavEngineCache.get(cacheKey)
  if (!cached) {
    cached = (async () => {
      // An optional peer, so most installs lack it. Minifying inlines a plain
      // constant into `import('...')`, and whoever then bundles the published
      // package fails to resolve it. A joined name stays a runtime lookup.
      const moduleName = ['@zig-utils', 'anti-virus'].join('/')
      const mod = await import(moduleName) as {
        openEngine: (path: string, opts?: { allowUnsigned?: boolean }) => ZavEngineLike
      }
      const engine = mod.openEngine(dbPath, { allowUnsigned })
      const scanner: BodyScanner = {
        scanBuffer(bytes: Uint8Array): ScanVerdict {
          const res = engine.scanBuffer(bytes)
          return { verdict: res.verdict, signature: res.signature }
        },
        openStream: engine.stream
          ? () => {
              const s = engine.stream!()
              return {
                write: chunk => s.write(chunk),
                end: () => {
                  const res = s.end()
                  return { verdict: res.verdict, signature: res.signature }
                },
                abort: () => s.abort(),
              }
            }
          : undefined,
      }
      return scanner
    })()
    zavEngineCache.set(cacheKey, cached)
  }
  try {
    return await cached
  }
  catch (err) {
    zavEngineCache.delete(cacheKey)
    throw err
  }
}

async function resolveScannerBackend(opts: ResolvedScanOptions): Promise<BodyScanner> {
  if (opts.scanner)
    return opts.scanner
  const socketPath = opts.socketPath ?? process.env.ZAVD_SOCKET
  if (socketPath)
    return createZavdSocketScanner({ socketPath, timeoutMs: opts.timeoutMs })
  if (opts.host || opts.port)
    return createZavdSocketScanner({ host: opts.host, port: opts.port, timeoutMs: opts.timeoutMs })
  const dbPath = opts.dbPath ?? process.env.ZAV_DB_PATH
  if (dbPath)
    return await loadZavScanner(dbPath, opts.allowUnsigned)
  throw new Error('No malware scanner configured (provide scan.scanner, scan.socketPath, scan.host/port, or scan.dbPath)')
}

export type ScanRequestOutcome =
  | { action: 'pass', body: ReadableStream<Uint8Array> | null, buffered?: Uint8Array }
  | { action: 'reject', response: Response }

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0)
    return new Uint8Array(0)
  if (chunks.length === 1)
    return chunks[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0)
        controller.enqueue(bytes)
      controller.close()
    },
  })
}

interface ByteStreamReader {
  read: () => Promise<{ done: boolean, value?: Uint8Array }>
  cancel: (reason?: unknown) => Promise<void>
}

function prependChunksToStream(
  prefixChunks: Uint8Array[],
  reader: ByteStreamReader,
): ReadableStream<Uint8Array> {
  let prefixIdx = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (prefixIdx < prefixChunks.length) {
        controller.enqueue(prefixChunks[prefixIdx++]!)
        return
      }
      const { done, value } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      if (value && value.byteLength > 0)
        controller.enqueue(value)
    },
    async cancel(reason) {
      await reader.cancel(reason)
    },
  })
}

function infectedResponse(verdict: ScanVerdict): Response {
  return new Response(
    JSON.stringify({
      error: 'malware_detected',
      signature: verdict.signature ?? 'unknown',
      field: verdict.field ?? null,
      filename: verdict.filename ?? null,
    }),
    {
      status: 403,
      headers: {
        'content-type': 'application/json',
        'x-content-type-options': 'nosniff',
        'x-guardian-verdict': 'infected',
      },
    },
  )
}

function overLimitResponse(maxBytes: number): Response {
  return new Response(
    JSON.stringify({
      error: 'payload_too_large',
      maxBytes,
    }),
    {
      status: 413,
      headers: {
        'content-type': 'application/json',
        'x-content-type-options': 'nosniff',
      },
    },
  )
}

function scannerUnavailableResponse(): Response {
  return new Response(
    JSON.stringify({
      error: 'scanner_unavailable',
      message: 'Malware scanner unavailable',
    }),
    {
      status: 503,
      headers: {
        'content-type': 'application/json',
        'x-content-type-options': 'nosniff',
      },
    },
  )
}

async function safeAbortSession(session: StreamingScanSession | null): Promise<void> {
  if (!session?.abort)
    return
  try {
    await session.abort()
  }
  catch {
    // ignore cleanup error
  }
}

/**
 * Inspect an incoming request body according to the route's `ResolvedScanOptions`.
 * Returns either `{ action: 'pass', body, buffered }` (with unmodified bytes
 * ready to forward byte-identically) or `{ action: 'reject', response }` (403/413/503).
 */
function unsupportedEncodingResponse(): Response {
  return new Response(
    JSON.stringify({
      error: 'unsupported_content_encoding',
      message: 'Compressed upload Content-Encoding cannot be inspected on this route',
    }),
    {
      status: 415,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    },
  )
}

/**
 * Decompress a single `Content-Encoding` layer bounded by `maxBytes` so a
 * compressed upload cannot bypass scanning or trigger a zip-bomb OOM.
 */
function decompressBounded(raw: Uint8Array, encoding: string, maxBytes: number): Uint8Array | 'over-limit' | 'unsupported' {
  const enc = encoding.trim().toLowerCase()
  if (!enc || enc === 'identity')
    return raw
  if (enc !== 'gzip' && enc !== 'x-gzip' && enc !== 'deflate' && enc !== 'br')
    return 'unsupported'

  try {
    let out: Buffer
    if (enc === 'gzip' || enc === 'x-gzip')
      out = zlib.gunzipSync(raw, { maxOutputLength: maxBytes })
    else if (enc === 'deflate')
      out = zlib.inflateSync(raw, { maxOutputLength: maxBytes })
    else
      out = zlib.brotliDecompressSync(raw, { maxOutputLength: maxBytes })
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
  }
  catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'Z_BUF_ERROR')
      return 'over-limit'
    throw err
  }
}

function decodeContentEncodingLayers(raw: Uint8Array, header: string, maxBytes: number): Uint8Array | 'over-limit' | 'unsupported' {
  const layers = header.split(',').map(s => s.trim().toLowerCase()).filter(s => s && s !== 'identity')
  if (layers.length === 0)
    return raw
  if (layers.length > 3)
    return 'unsupported'
  // RFC 9110 §8.4: Content-Encoding lists codings in the order applied; undo in reverse.
  let current = raw
  for (let i = layers.length - 1; i >= 0; i--) {
    const next = decompressBounded(current, layers[i]!, maxBytes)
    if (typeof next === 'string')
      return next
    current = next
  }
  return current
}

function decodeBase64PartBounded(partBody: Uint8Array, maxBytes: number): Uint8Array | null {
  // Base64 expands 3 bytes into 4 chars; reject inputs whose decoded size would exceed maxBytes.
  const b64 = Buffer.from(partBody.buffer, partBody.byteOffset, partBody.byteLength).toString('ascii').replace(/\s+/g, '')
  if (!b64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64))
    return null
  if (Math.ceil(b64.length * 3 / 4) > maxBytes)
    return null
  const decoded = Buffer.from(b64, 'base64')
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
}

export async function scanRequestBody(
  req: Request,
  opts: ResolvedScanOptions | undefined,
  verbose = false,
): Promise<ScanRequestOutcome> {
  if (!opts || req.body == null)
    return { action: 'pass', body: req.body }

  const contentType = req.headers.get('content-type')
  if (!shouldInspectContentType(contentType, opts.contentTypes))
    return { action: 'pass', body: req.body }

  const contentEncoding = req.headers.get('content-encoding')?.trim() ?? ''
  const hasContentEncoding = contentEncoding.length > 0 && contentEncoding.toLowerCase() !== 'identity'

  // Fast-path declared Content-Length over limit ONLY for reject mode; for
  // `overLimit: 'allow'` we must verify actual streamed bytes exceed `maxBytes`
  // so an attacker cannot bypass scanning by forging a huge Content-Length.
  const clHeader = req.headers.get('content-length')?.trim() ?? null
  if (opts.overLimit === 'reject' && clHeader !== null && /^\d+$/.test(clHeader)) {
    const declared = Number(clHeader)
    if (Number.isSafeInteger(declared) && declared > opts.maxBytes) {
      metrics.overLimit++
      debugLog('scan', `Rejected over-limit request (Content-Length=${declared} > ${opts.maxBytes})`, verbose)
      return { action: 'reject', response: overLimitResponse(opts.maxBytes) }
    }
  }

  let scanner: BodyScanner
  try {
    scanner = await resolveScannerBackend(opts)
  }
  catch (err) {
    metrics.errors++
    const msg = err instanceof Error ? err.message : String(err)
    debugLog('scan', `Scanner backend unavailable: ${msg}`, verbose)
    if (opts.failMode === 'fail-open') {
      metrics.bypassed++
      return { action: 'pass', body: req.body }
    }
    return { action: 'reject', response: scannerUnavailableResponse() }
  }

  const trimmedCt = contentType?.trim().toLowerCase() ?? ''
  const boundary = contentType && trimmedCt.startsWith('multipart/form-data')
    ? extractMultipartBoundary(contentType)
    : null

  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  let readerDone = false
  let rawBodyRef: Uint8Array | null = null

  // For non-multipart, uncompressed bodies with a streaming scanner, tee chunks
  // into the scanner as they arrive while buffering up to maxBytes for forwarding.
  let streamSession: StreamingScanSession | null = null
  if (!boundary && !hasContentEncoding && scanner.openStream) {
    try {
      streamSession = await scanner.openStream()
    }
    catch (err) {
      metrics.errors++
      const msg = err instanceof Error ? err.message : String(err)
      debugLog('scan', `Failed to open scan stream: ${msg}`, verbose)
      if (opts.failMode === 'fail-open') {
        metrics.bypassed++
        return { action: 'pass', body: prependChunksToStream([], reader) }
      }
      await reader.cancel().catch(() => {})
      return { action: 'reject', response: scannerUnavailableResponse() }
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        readerDone = true
        break
      }
      if (!value || value.byteLength === 0)
        continue

      totalBytes += value.byteLength
      chunks.push(value)

      if (totalBytes > opts.maxBytes) {
        metrics.overLimit++
        await safeAbortSession(streamSession)
        if (opts.overLimit === 'reject') {
          await reader.cancel().catch(() => {})
          debugLog('scan', `Rejected over-limit streamed body (${totalBytes} > ${opts.maxBytes})`, verbose)
          return { action: 'reject', response: overLimitResponse(opts.maxBytes) }
        }
        metrics.bypassed++
        return { action: 'pass', body: prependChunksToStream(chunks, reader) }
      }

      if (streamSession)
        await streamSession.write(value)
    }

    const rawBody = concatChunks(chunks, totalBytes)
    // Release chunk references immediately so we don't pin 2x body RAM during scanning.
    chunks.length = 0
    rawBodyRef = rawBody
    metrics.scanned++
    metrics.bytesScanned += rawBody.byteLength

    let bodyToScan = rawBody
    if (hasContentEncoding) {
      const decoded = decodeContentEncodingLayers(rawBody, contentEncoding, opts.maxBytes)
      if (decoded === 'over-limit') {
        metrics.overLimit++
        if (opts.overLimit === 'reject')
          return { action: 'reject', response: overLimitResponse(opts.maxBytes) }
        metrics.bypassed++
        return { action: 'pass', body: bytesToStream(rawBody), buffered: rawBody }
      }
      if (decoded === 'unsupported') {
        metrics.errors++
        if (opts.failMode === 'fail-closed')
          return { action: 'reject', response: unsupportedEncodingResponse() }
        metrics.bypassed++
        return { action: 'pass', body: bytesToStream(rawBody), buffered: rawBody }
      }
      bodyToScan = decoded
    }

    if (boundary) {
      const parsed = parseMultipartPartsDetailed(bodyToScan, boundary)
      let hadError = false
      if (parsed.parts.length > 0) {
        for (const part of parsed.parts) {
          const candidates: Uint8Array[] = [part.body]
          if (part.contentTransferEncoding === 'base64') {
            const decodedPart = decodeBase64PartBounded(part.body, opts.maxBytes)
            if (decodedPart)
              candidates.push(decodedPart)
          }
          for (const candidate of candidates) {
            const verdict = await scanner.scanBuffer(candidate)
            if (verdict.verdict === 'infected') {
              metrics.refused++
              const enriched: ScanVerdict = {
                verdict: 'infected',
                signature: verdict.signature,
                field: part.name,
                filename: part.filename,
              }
              debugLog('scan', `Blocked infected multipart field=${part.name ?? '(unnamed)'} sig=${verdict.signature ?? 'unknown'}`, verbose)
              return { action: 'reject', response: infectedResponse(enriched) }
            }
            if (verdict.verdict === 'error' || verdict.verdict === 'limited') {
              metrics.errors++
              hadError = true
              debugLog('scan', `Scanner returned ${verdict.verdict} on multipart part: ${verdict.signature ?? ''}`, verbose)
              if (opts.failMode === 'fail-closed')
                return { action: 'reject', response: scannerUnavailableResponse() }
            }
          }
        }
      }
      // If multipart parsing had no parts, skipped a headerless/malformed/excess
      // part, or lacked a clean closing delimiter, scan the entire wire body so
      // nothing can bypass inspection via malformed boundaries.
      if (parsed.parts.length === 0 || !parsed.complete) {
        const rawVerdict = await scanner.scanBuffer(bodyToScan)
        if (rawVerdict.verdict === 'infected') {
          metrics.refused++
          return { action: 'reject', response: infectedResponse(rawVerdict) }
        }
        if (rawVerdict.verdict === 'error' || rawVerdict.verdict === 'limited') {
          metrics.errors++
          hadError = true
          debugLog('scan', `Scanner returned ${rawVerdict.verdict} on raw multipart fallback: ${rawVerdict.signature ?? ''}`, verbose)
          if (opts.failMode === 'fail-closed')
            return { action: 'reject', response: scannerUnavailableResponse() }
        }
      }
      if (hadError)
        metrics.bypassed++
      else
        metrics.clean++
      return { action: 'pass', body: bytesToStream(rawBody), buffered: rawBody }
    }

    const verdict = streamSession
      ? await streamSession.end()
      : await scanner.scanBuffer(bodyToScan)

    if (verdict.verdict === 'infected') {
      metrics.refused++
      debugLog('scan', `Blocked infected body sig=${verdict.signature ?? 'unknown'}`, verbose)
      return { action: 'reject', response: infectedResponse(verdict) }
    }
    if (verdict.verdict === 'error' || verdict.verdict === 'limited') {
      metrics.errors++
      debugLog('scan', `Scanner returned ${verdict.verdict}: ${verdict.signature ?? ''}`, verbose)
      if (opts.failMode === 'fail-closed')
        return { action: 'reject', response: scannerUnavailableResponse() }
      metrics.bypassed++
      return { action: 'pass', body: bytesToStream(rawBody), buffered: rawBody }
    }

    metrics.clean++
    return { action: 'pass', body: bytesToStream(rawBody), buffered: rawBody }
  }
  catch (err) {
    await safeAbortSession(streamSession)
    metrics.errors++
    const msg = err instanceof Error ? err.message : String(err)
    debugLog('scan', `Scan error: ${msg}`, verbose)
    if (opts.failMode === 'fail-open') {
      metrics.bypassed++
      if (!readerDone)
        return { action: 'pass', body: prependChunksToStream(chunks, reader) }
      const partial = rawBodyRef ?? concatChunks(chunks, totalBytes)
      return { action: 'pass', body: bytesToStream(partial), buffered: partial }
    }
    if (!readerDone)
      await reader.cancel().catch(() => {})
    return { action: 'reject', response: scannerUnavailableResponse() }
  }
}
