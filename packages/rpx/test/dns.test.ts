import { describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  devDomainsFromHosts,
  getDnsStatePath,
  loadDnsState,
  normalizeDevDomain,
  resolverBasenameForDomain,
  resolverBasenamesForDomains,
} from '../src/dns-state'
import { buildDnsReplyForPacket, contentLooksLikeRpxResolver, DNS_PORT } from '../src/dns'

describe('normalizeDevDomain', () => {
  it('accepts normal dev hostnames', () => {
    expect(normalizeDevDomain('postline.test')).toBe('postline.test')
    expect(normalizeDevDomain('api.Postline.COM')).toBe('api.postline.com')
  })

  it('rejects localhost and IPs', () => {
    expect(normalizeDevDomain('postline.localhost')).toBeNull()
    expect(normalizeDevDomain('localhost')).toBeNull()
    expect(normalizeDevDomain('127.0.0.1')).toBeNull()
  })

  it('rejects path-traversal dot sequences and invalid RFC 1123 labels', () => {
    expect(normalizeDevDomain('...')).toBeNull()
    expect(normalizeDevDomain('..')).toBeNull()
    expect(normalizeDevDomain('foo..test')).toBeNull()
    expect(normalizeDevDomain('-bad.test')).toBeNull()
    expect(normalizeDevDomain('bad-.test')).toBeNull()
    expect(resolverBasenameForDomain('...')).toBeNull()
  })
})

describe('resolverBasenameForDomain', () => {
  it('uses the registrable base under a dev-only TLD, not the whole TLD', () => {
    // Nothing real resolves under .test, so one file serving the base and all
    // its subdomains costs nothing and shadows nobody.
    expect(resolverBasenameForDomain('api.postline.test')).toBe('postline.test')
    expect(resolverBasenameForDomain('postline.test')).toBe('postline.test')
  })

  /**
   * A real domain gets the exact hostname, never its apex.
   *
   * `/etc/resolver/<name>` captures that name and every subdomain of it, and a
   * captured name resolves only through rpx's DNS server - so when that server
   * is not answering, every captured name stops resolving on the machine.
   *
   * Collapsing `dashboard.stacksjs.com` to `stacksjs.com` therefore took the
   * apex and every sibling with it. A mail client pointed at a real, running
   * mail server at `mail.stacksjs.com` timed out, because the name no longer
   * resolved. `dig` and `host` kept working the whole time - they query DNS
   * directly and never consult /etc/resolver - which is what made it read as a
   * server problem.
   */
  it('uses the exact hostname under a public TLD, so siblings keep resolving', () => {
    expect(resolverBasenameForDomain('dashboard.stacksjs.com')).toBe('dashboard.stacksjs.com')
    expect(resolverBasenameForDomain('api.myapp.com')).toBe('api.myapp.com')
  })

  it('still allows a real apex when that is what was asked for', () => {
    expect(resolverBasenameForDomain('myapp.com')).toBe('myapp.com')
  })

  it('does not create a resolver for localhost dev URLs', () => {
    expect(resolverBasenameForDomain('postline.localhost')).toBeNull()
  })
})

describe('resolverBasenamesForDomains', () => {
  it('deduplicates shared bases', () => {
    expect(resolverBasenamesForDomains([
      'postline.test',
      'api.postline.test',
      'cdn.postline.test',
    ])).toEqual(['postline.test'])
  })

  /**
   * Under a public TLD each host is its own file. More files, but a sibling
   * rpx was never asked to serve is never captured - which is the whole point.
   */
  it('keeps real hosts separate rather than merging them onto the apex', () => {
    expect(resolverBasenamesForDomains([
      'dashboard.stacksjs.com',
      'docs.stacksjs.com',
    ])).toEqual(['dashboard.stacksjs.com', 'docs.stacksjs.com'])
  })

  it('keeps distinct bases', () => {
    expect(resolverBasenamesForDomains(['foo.test', 'bar.test'])).toEqual(['bar.test', 'foo.test'])
  })
})

describe('devDomainsFromHosts', () => {
  it('filters localhost hosts', () => {
    expect(devDomainsFromHosts(['postline.test', 'postline.localhost'])).toEqual(['postline.test'])
  })
})

describe('contentLooksLikeRpxResolver', () => {
  it('detects rpx resolver file shape', () => {
    expect(contentLooksLikeRpxResolver(`nameserver 127.0.0.1\nport ${DNS_PORT}\n`)).toBe(true)
    expect(contentLooksLikeRpxResolver('nameserver 1.1.1.1\n')).toBe(false)
  })
})

describe('buildDnsReplyForPacket', () => {
  function makeQuery(name: string, qtype: number, flags = 0x0100, id = 0x1234): Buffer {
    const header = Buffer.alloc(12)
    header.writeUInt16BE(id, 0)
    header.writeUInt16BE(flags, 2)
    header.writeUInt16BE(1, 4)
    const parts: Buffer[] = [header]
    for (const label of name.split('.')) {
      parts.push(Buffer.from([label.length]), Buffer.from(label, 'ascii'))
    }
    parts.push(Buffer.from([0]), Buffer.from([0, qtype, 0, 1]))
    return Buffer.concat(parts)
  }

  it('returns NOERROR NODATA (not NXDOMAIN) for HTTPS (65) queries on configured domains', () => {
    const reply = buildDnsReplyForPacket(makeQuery('app.postline.test', 65), ['postline.test'])
    expect(reply).not.toBeNull()
    const flags = reply!.readUInt16BE(2)
    const rcode = flags & 0x0F
    const ancount = reply!.readUInt16BE(6)
    expect(rcode).toBe(0) // NOERROR
    expect(ancount).toBe(0) // NODATA
    expect((flags & 0x0400) !== 0).toBe(true) // AA=1
  })

  it('returns NXDOMAIN for unconfigured domains and ignores malformed/response packets', () => {
    const nx = buildDnsReplyForPacket(makeQuery('other.test', 1), ['postline.test'])
    expect(nx!.readUInt16BE(2) & 0x0F).toBe(3) // NXDOMAIN

    // Too short (<12 bytes)
    expect(buildDnsReplyForPacket(Buffer.alloc(8), ['postline.test'])).toBeNull()
    // QR=1 (response packet, not query)
    expect(buildDnsReplyForPacket(makeQuery('postline.test', 1, 0x8100), ['postline.test'])).toBeNull()
    // Reserved label type 0x40
    const badLabel = Buffer.alloc(18)
    badLabel.writeUInt16BE(1, 4)
    badLabel[12] = 0x41
    expect(buildDnsReplyForPacket(badLabel, ['postline.test'])).toBeNull()
  })

  it('returns RFC 1035 compression pointer answers, ANY A+AAAA, NOTIMP on non-QUERY opcode, and REFUSED on non-IN class', () => {
    const aReply = buildDnsReplyForPacket(makeQuery('app.postline.test', 1), ['postline.test'])
    expect(aReply).not.toBeNull()
    expect(aReply!.readUInt16BE(6)).toBe(1) // 1 A record
    // Answer name starts right after question; verify compression pointer 0xC00C
    const qEnd = makeQuery('app.postline.test', 1).length
    expect(aReply!.readUInt16BE(qEnd)).toBe(0xC00C)

    // ANY (255) returns both A and AAAA
    const anyReply = buildDnsReplyForPacket(makeQuery('app.postline.test', 255), ['postline.test'])
    expect(anyReply!.readUInt16BE(6)).toBe(2)

    // Non-standard opcode (IQUERY = 1 -> flags bit 11 set = 0x0800) returns NOTIMP (4)
    const notImp = buildDnsReplyForPacket(makeQuery('app.postline.test', 1, 0x0900), ['postline.test'])
    expect(notImp!.readUInt16BE(2) & 0x0F).toBe(4)

    // Non-IN class (CH = 3) returns REFUSED (5)
    const chQuery = makeQuery('app.postline.test', 1)
    chQuery.writeUInt16BE(3, chQuery.length - 2)
    const refused = buildDnsReplyForPacket(chQuery, ['postline.test'])
    expect(refused!.readUInt16BE(2) & 0x0F).toBe(5)
  })

  it('returns null instead of throwing on corrupt dns-state.json', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-dns-state-'))
    try {
      await fsp.writeFile(getDnsStatePath(dir), '{truncated json', 'utf8')
      expect(await loadDnsState(dir)).toBeNull()
    }
    finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })
})
