import type { BodyScanner, ScanVerdict } from '../src/scan'
import net from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { createProxyFetchHandler } from '../src/proxy-handler'
import {
  createZavdSocketScanner,
  getScanMetrics,
  parseMultipartParts,
  resetScanMetrics,
  resolveScan,
} from '../src/scan'

// Standard EICAR anti-malware test string (split to avoid static scanners flagging test source).
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$' + 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'

function createEicarScanner(): BodyScanner {
  const needle = new TextEncoder().encode(EICAR)
  const containsEicar = (buf: Uint8Array): boolean => {
    if (buf.length < needle.length)
      return false
    outer: for (let i = 0; i <= buf.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) {
        if (buf[i + j] !== needle[j])
          continue outer
      }
      return true
    }
    return false
  }
  const check = (bytes: Uint8Array): ScanVerdict =>
    containsEicar(bytes)
      ? { verdict: 'infected', signature: 'Eicar-Signature' }
      : { verdict: 'clean', signature: null }

  return {
    scanBuffer: check,
    openStream() {
      const chunks: Uint8Array[] = []
      return {
        write(chunk: Uint8Array) {
          chunks.push(chunk.slice())
        },
        end() {
          const total = chunks.reduce((acc, c) => acc + c.byteLength, 0)
          const merged = new Uint8Array(total)
          let off = 0
          for (const c of chunks) {
            merged.set(c, off)
            off += c.byteLength
          }
          return check(merged)
        },
      }
    },
  }
}

function buildMultipart(boundary: string, parts: Array<{ name: string, filename?: string, contentType?: string, data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder()
  const pieces: Uint8Array[] = []
  for (const part of parts) {
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"`
    if (part.filename)
      header += `; filename="${part.filename}"`
    header += '\r\n'
    if (part.contentType)
      header += `Content-Type: ${part.contentType}\r\n`
    header += '\r\n'
    pieces.push(enc.encode(header), part.data, enc.encode('\r\n'))
  }
  pieces.push(enc.encode(`--${boundary}--\r\n`))
  const total = pieces.reduce((acc, p) => acc + p.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of pieces) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

describe('per-route request body scanning (Guardian P8.20)', () => {
  let upstreamServer: ReturnType<typeof Bun.serve>
  let upstreamHost: string
  let upstreamHits: Array<{ path: string, contentType: string | null, body: Uint8Array }> = []

  let mockZavdServer: net.Server
  let mockZavdPort: number

  beforeAll(async () => {
    upstreamServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const buf = new Uint8Array(await req.arrayBuffer())
        upstreamHits.push({
          path: new URL(req.url).pathname,
          contentType: req.headers.get('content-type'),
          body: buf,
        })
        return new Response(JSON.stringify({ ok: true, bytes: buf.byteLength }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    upstreamHost = `127.0.0.1:${upstreamServer.port}`

    // Mock zavd / clamd zINSTREAM\0 server for socket streaming verification.
    const eicarScanner = createEicarScanner()
    mockZavdServer = net.createServer((socket) => {
      let buf = Buffer.alloc(0)
      let headerDone = false
      const payloadChunks: Buffer[] = []

      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        if (!headerDone) {
          const nul = buf.indexOf(0)
          if (nul === -1)
            return
          const cmd = buf.subarray(0, nul).toString('utf8')
          if (cmd !== 'zINSTREAM') {
            socket.end('ERROR unknown command\0')
            return
          }
          buf = buf.subarray(nul + 1)
          headerDone = true
        }
        while (buf.length >= 4) {
          const len = buf.readUInt32BE(0)
          if (len === 0) {
            const payload = Buffer.concat(payloadChunks)
            const verdict = eicarScanner.scanBuffer(new Uint8Array(payload)) as ScanVerdict
            const reply = verdict.verdict === 'infected'
              ? `stream: ${verdict.signature} FOUND\0`
              : 'stream: OK\0'
            socket.end(reply)
            return
          }
          if (buf.length < 4 + len)
            return
          payloadChunks.push(buf.subarray(4, 4 + len))
          buf = buf.subarray(4 + len)
        }
      })
    })
    await new Promise<void>((resolve) => {
      mockZavdServer.listen(0, '127.0.0.1', () => resolve())
    })
    mockZavdPort = (mockZavdServer.address() as net.AddressInfo).port
  })

  afterAll(async () => {
    upstreamServer.stop(true)
    await new Promise<void>(resolve => mockZavdServer.close(() => resolve()))
  })

  beforeEach(() => {
    upstreamHits = []
    resetScanMetrics()
  })

  it('refuses multipart POST containing EICAR with 403, names the field, and never hits upstream', async () => {
    const boundary = '----RpxScanBoundary123'
    const rawBody = buildMultipart(boundary, [
      { name: 'title', data: new TextEncoder().encode('Quarterly Report') },
      { name: 'attachment', filename: 'invoice.txt', contentType: 'text/plain', data: new TextEncoder().encode(EICAR) },
    ])

    const handler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ scanner: createEicarScanner() }),
    }))

    const req = new Request('https://upload.localhost/files', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(rawBody.byteLength),
      },
      body: rawBody,
    })

    const res = await handler(req)
    expect(res).toBeDefined()
    expect(res!.status).toBe(403)
    const json = await res!.json() as { error: string, signature: string, field: string, filename: string }
    expect(json.error).toBe('malware_detected')
    expect(json.signature).toBe('Eicar-Signature')
    expect(json.field).toBe('attachment')
    expect(json.filename).toBe('invoice.txt')

    // Upstream MUST NEVER see the infected request.
    expect(upstreamHits.length).toBe(0)

    const m = getScanMetrics()
    expect(m.scanned).toBe(1)
    expect(m.refused).toBe(1)
    expect(m.clean).toBe(0)
  })

  it('forwards clean multipart upload byte-identically to upstream', async () => {
    const boundary = '----RpxCleanBoundary456'
    const binaryPayload = new Uint8Array([0x00, 0x01, 0x7F, 0x80, 0xFE, 0xFF, 0x0D, 0x0A, 0x42, 0x99])
    const rawBody = buildMultipart(boundary, [
      { name: 'note', data: new TextEncoder().encode('clean upload') },
      { name: 'blob', filename: 'sample.bin', contentType: 'application/octet-stream', data: binaryPayload },
    ])

    const parts = parseMultipartParts(rawBody, boundary)
    expect(parts.length).toBe(2)
    expect(parts[1]!.name).toBe('blob')
    expect(parts[1]!.filename).toBe('sample.bin')

    const handler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ scanner: createEicarScanner() }),
    }))

    const req = new Request('https://upload.localhost/files', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(rawBody.byteLength),
      },
      body: rawBody,
    })

    const res = await handler(req)
    expect(res).toBeDefined()
    expect(res!.status).toBe(200)
    expect(upstreamHits.length).toBe(1)
    expect(upstreamHits[0]!.body).toEqual(rawBody)

    const m = getScanMetrics()
    expect(m.scanned).toBe(1)
    expect(m.clean).toBe(1)
    expect(m.refused).toBe(0)
  })

  it('streams application/octet-stream uploads through a zavd zINSTREAM socket', async () => {
    const zavdScanner = createZavdSocketScanner({ host: '127.0.0.1', port: mockZavdPort })
    const handler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ scanner: zavdScanner }),
    }))

    // 1. Infected octet-stream refused with 403
    const badBytes = new TextEncoder().encode(`prefix-${EICAR}-suffix`)
    const badRes = await handler(new Request('https://upload.localhost/bin', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': 'application/octet-stream',
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(badBytes.subarray(0, 16))
          controller.enqueue(badBytes.subarray(16))
          controller.close()
        },
      }),
    }))
    expect(badRes!.status).toBe(403)
    expect(upstreamHits.length).toBe(0)

    // 2. Clean octet-stream forwarded byte-identically
    const goodBytes = new Uint8Array(1024).map((_, idx) => idx & 0xFF)
    const goodRes = await handler(new Request('https://upload.localhost/bin', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': 'application/octet-stream',
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(goodBytes.subarray(0, 256))
          controller.enqueue(goodBytes.subarray(256))
          controller.close()
        },
      }),
    }))
    expect(goodRes!.status).toBe(200)
    expect(upstreamHits.length).toBe(1)
    expect(upstreamHits[0]!.body).toEqual(goodBytes)
  })

  it('refuses over-limit bodies with 413 by default and supports opt-in allow', async () => {
    const payload = new Uint8Array(2048).fill(0x41)

    // Default reject policy -> 413, never reaches upstream
    const rejectHandler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ maxBytes: 1024, scanner: createEicarScanner() }),
    }))
    const res413 = await rejectHandler(new Request('https://upload.localhost/big', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': 'application/octet-stream',
      },
      body: payload,
    }))
    expect(res413!.status).toBe(413)
    expect(upstreamHits.length).toBe(0)
    expect(getScanMetrics().overLimit).toBe(1)

    // Explicit overLimit: 'allow' streams passthrough
    const allowHandler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ maxBytes: 1024, overLimit: 'allow', scanner: createEicarScanner() }),
    }))
    const res200 = await allowHandler(new Request('https://upload.localhost/big', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': 'application/octet-stream',
      },
      body: payload,
    }))
    expect(res200!.status).toBe(200)
    expect(upstreamHits.length).toBe(1)
    expect(upstreamHits[0]!.body).toEqual(payload)
    expect(getScanMetrics().bypassed).toBe(1)
  })

  it('enforces fail-closed (503) by default and supports fail-open when scanner errors', async () => {
    const brokenScanner: BodyScanner = {
      scanBuffer() {
        throw new Error('scanner offline')
      },
    }
    const payload = new TextEncoder().encode('hello')

    const closedHandler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ failMode: 'fail-closed', scanner: brokenScanner }),
    }))
    const res503 = await closedHandler(new Request('https://upload.localhost/err', {
      method: 'POST',
      headers: { 'host': 'upload.localhost', 'content-type': 'application/octet-stream' },
      body: payload,
    }))
    expect(res503!.status).toBe(503)
    expect(upstreamHits.length).toBe(0)

    const openHandler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ failMode: 'fail-open', scanner: brokenScanner }),
    }))
    const res200 = await openHandler(new Request('https://upload.localhost/err', {
      method: 'POST',
      headers: { 'host': 'upload.localhost', 'content-type': 'application/octet-stream' },
      body: payload,
    }))
    expect(res200!.status).toBe(200)
    expect(upstreamHits.length).toBe(1)
    expect(upstreamHits[0]!.body).toEqual(payload)
  })

  it('skips non-configured content types without touching scanner', async () => {
    let calls = 0
    const countingScanner: BodyScanner = {
      scanBuffer() {
        calls++
        return { verdict: 'clean', signature: null }
      },
    }
    const handler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ scanner: countingScanner }),
    }))

    const jsonBody = JSON.stringify({ hello: 'world' })
    const res = await handler(new Request('https://upload.localhost/api', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': 'application/json',
        'content-length': String(jsonBody.length),
      },
      body: jsonBody,
    }))
    expect(res!.status).toBe(200)
    expect(calls).toBe(0)
    expect(upstreamHits.length).toBe(1)
    expect(new TextDecoder().decode(upstreamHits[0]!.body)).toBe(jsonBody)
  })

  it('catches EICAR in multipart with RFC 2046 trailing whitespace or missing closing delimiter', async () => {
    const boundary = 'B123'
    // First part benign, second boundary has trailing spaces (RFC 2046 LWSP) and no closing --boundary--
    const crafted = new TextEncoder().encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="ok"\r\n\r\nbenign\r\n`
      + `--${boundary}   \r\nContent-Disposition: form-data; name="evil"; filename="x.bin"\r\n\r\n${EICAR}\r\n`,
    )
    const handler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ scanner: createEicarScanner() }),
    }))
    const res = await handler(new Request('https://upload.localhost/files', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: crafted,
    }))
    expect(res!.status).toBe(403)
    expect(upstreamHits.length).toBe(0)
  })

  it('does not bypass scanning on forged large Content-Length under overLimit allow', async () => {
    const eicarBytes = new TextEncoder().encode(EICAR)
    const handler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ maxBytes: 1024, overLimit: 'allow', scanner: createEicarScanner() }),
    }))
    const res = await handler(new Request('https://upload.localhost/bin', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': 'application/octet-stream',
        'content-length': '999999',
      },
      body: eicarBytes,
    }))
    expect(res!.status).toBe(403)
    expect(upstreamHits.length).toBe(0)
  })

  it('preserves full unread stream when fail-open triggers mid-stream', async () => {
    const chunk1 = new TextEncoder().encode('first-chunk-')
    const chunk2 = new TextEncoder().encode('second-chunk-preserved')
    const failingStreamScanner: BodyScanner = {
      scanBuffer: () => ({ verdict: 'clean', signature: null }),
      openStream() {
        return {
          write() {
            throw new Error('stream write boom')
          },
          end: () => ({ verdict: 'clean', signature: null }),
          abort() {
            throw new Error('abort also failed')
          },
        }
      },
    }
    const handler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ failMode: 'fail-open', scanner: failingStreamScanner }),
    }))
    const res = await handler(new Request('https://upload.localhost/bin', {
      method: 'POST',
      headers: { 'host': 'upload.localhost', 'content-type': 'application/octet-stream' },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(chunk1)
          controller.enqueue(chunk2)
          controller.close()
        },
      }),
    }))
    expect(res!.status).toBe(200)
    expect(upstreamHits.length).toBe(1)
    expect(new TextDecoder().decode(upstreamHits[0]!.body)).toBe('first-chunk-second-chunk-preserved')
  })

  it('does not leak internal scanner error paths in 503 responses', async () => {
    const handler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({
        failMode: 'fail-closed',
        scanner: {
          scanBuffer() {
            throw new Error('ENOENT: /var/run/secret-internal-zavd.sock')
          },
        },
      }),
    }))
    const res = await handler(new Request('https://upload.localhost/bin', {
      method: 'POST',
      headers: { 'host': 'upload.localhost', 'content-type': 'application/octet-stream' },
      body: 'abc',
    }))
    expect(res!.status).toBe(503)
    const body = await res!.text()
    expect(body).not.toContain('secret-internal-zavd.sock')
  })

  it('blocks LF/CRLF multipart header-separator differential smuggling', async () => {
    const boundary = '----LfCrlfSmuggle'
    const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="evil.bin"\n\n${EICAR}\r\n\r\nclean-tail\r\n--${boundary}--\r\n`
    const handler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ scanner: createEicarScanner() }),
    }))
    const res = await handler(new Request('https://upload.localhost/upload', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: payload,
    }))
    expect(res!.status).toBe(403)
    expect(upstreamHits.length).toBe(0)
  })

  it('decompresses Content-Encoding: gzip and decodes base64 multipart parts before scanning', async () => {
    const zlib = await import('node:zlib')
    const gzEicar = zlib.gzipSync(Buffer.from(EICAR, 'utf8'))
    const handler = createProxyFetchHandler(() => ({
      sourceHost: upstreamHost,
      scan: resolveScan({ scanner: createEicarScanner() }),
    }))

    const gzRes = await handler(new Request('https://upload.localhost/bin', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': 'application/octet-stream',
        'content-encoding': 'gzip',
      },
      body: gzEicar,
    }))
    expect(gzRes!.status).toBe(403)
    expect(upstreamHits.length).toBe(0)

    const boundary = '----B64Part'
    const b64Eicar = Buffer.from(EICAR, 'utf8').toString('base64')
    const mpBody = `--${boundary}\r\nContent-Disposition: form-data; name="f"; filename="a.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64Eicar}\r\n--${boundary}--\r\n`
    const b64Res = await handler(new Request('https://upload.localhost/upload', {
      method: 'POST',
      headers: {
        'host': 'upload.localhost',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: mpBody,
    }))
    expect(b64Res!.status).toBe(403)
    expect(upstreamHits.length).toBe(0)
  })
})
