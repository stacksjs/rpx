import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as tlsx from '@stacksjs/tlsx'
import { buildSniTlsConfig, serverNameFromCertFilename } from '../src/sni'

describe('serverNameFromCertFilename', () => {
  it('maps <domain>.crt to the domain (lowercased)', () => {
    expect(serverNameFromCertFilename('api.example.com.crt')).toBe('api.example.com')
    expect(serverNameFromCertFilename('API.Example.COM.crt')).toBe('api.example.com')
  })

  it('maps _wildcard.<apex>.crt to *.<apex>', () => {
    expect(serverNameFromCertFilename('_wildcard.example.com.crt')).toBe('*.example.com')
  })

  it('ignores non-crt files and malformed wildcard filenames', () => {
    expect(serverNameFromCertFilename('api.example.com.key')).toBeNull()
    expect(serverNameFromCertFilename('readme.txt')).toBeNull()
    expect(serverNameFromCertFilename('.crt')).toBeNull()
    expect(serverNameFromCertFilename('_wildcard..crt')).toBeNull()
    expect(serverNameFromCertFilename('_wildcard.com.crt')).toBeNull()
  })
})

describe('buildSniTlsConfig', () => {
  let dir: string
  let pairA: { cert: string, key: string }
  let pairB: { cert: string, key: string }
  let explicitPair: { cert: string, key: string }

  beforeAll(async () => {
    const ca = await tlsx.createRootCA({ commonName: 'sni-test-ca', organization: 'rpx', validityYears: 1, verbose: false })
    const mint = async (domain: string) => {
      const leaf = await tlsx.generateCertificate({
        domain,
        domains: [domain],
        commonName: domain,
        organizationName: 'rpx',
        validityDays: 30,
        rootCA: { certificate: ca.certificate, privateKey: ca.privateKey },
        verbose: false,
      })
      return { cert: leaf.certificate, key: leaf.privateKey }
    }
    ;[pairA, pairB, explicitPair] = await Promise.all([
      mint('api.example.com'),
      mint('wildcard.example.com'),
      mint('explicit.example.com'),
    ])
  })

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-sni-test-'))
  })
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  const writePair = async (base: string, pair = pairA) => {
    await fsp.writeFile(path.join(dir, `${base}.crt`), pair.cert)
    await fsp.writeFile(path.join(dir, `${base}.key`), pair.key)
  }

  it('builds entries from a certsDir convention', async () => {
    await writePair('api.example.com', pairA)
    await writePair('_wildcard.example.com', pairB)

    const entries = await buildSniTlsConfig({ certsDir: dir })
    const byName = new Map(entries.map(e => [e.serverName, e]))

    expect(byName.get('api.example.com')).toEqual({
      serverName: 'api.example.com',
      cert: pairA.cert,
      key: pairA.key,
    })
    expect(byName.get('*.example.com')).toEqual({
      serverName: '*.example.com',
      cert: pairB.cert,
      key: pairB.key,
    })
  })

  it('skips a cert whose key file is missing, corrupt, or mismatched', async () => {
    await fsp.writeFile(path.join(dir, 'missing-key.example.com.crt'), pairA.cert)
    await fsp.writeFile(path.join(dir, 'corrupt.example.com.crt'), 'NOT-A-PEM')
    await fsp.writeFile(path.join(dir, 'corrupt.example.com.key'), 'NOT-A-KEY')
    await fsp.writeFile(path.join(dir, 'mismatch.example.com.crt'), pairA.cert)
    await fsp.writeFile(path.join(dir, 'mismatch.example.com.key'), pairB.key)
    await writePair('good.example.com', pairA)

    const entries = await buildSniTlsConfig({ certsDir: dir })
    expect(entries.map(e => e.serverName)).toEqual(['good.example.com'])
  })

  it('explicit domains map takes precedence over certsDir', async () => {
    await writePair('api.example.com', pairA)
    const certPath = path.join(dir, 'explicit.crt')
    const keyPath = path.join(dir, 'explicit.key')
    await fsp.writeFile(certPath, explicitPair.cert)
    await fsp.writeFile(keyPath, explicitPair.key)

    const entries = await buildSniTlsConfig({
      certsDir: dir,
      domains: { 'api.example.com': { certPath, keyPath } },
    })
    const api = entries.find(e => e.serverName === 'api.example.com')
    expect(api?.cert).toBe(explicitPair.cert)
    expect(api?.key).toBe(explicitPair.key)
  })

  it('loads only allowlisted certsDir server names while retaining explicit domains', async () => {
    await writePair('routed.example.com', pairA)
    await writePair('mail.example.com', pairB)
    const explicitCertPath = path.join(dir, 'explicit.crt')
    const explicitKeyPath = path.join(dir, 'explicit.key')
    await fsp.writeFile(explicitCertPath, explicitPair.cert)
    await fsp.writeFile(explicitKeyPath, explicitPair.key)

    const entries = await buildSniTlsConfig({
      certsDir: dir,
      certsDirServerNames: ['routed.example.com'],
      domains: {
        'explicit.example.com': {
          certPath: explicitCertPath,
          keyPath: explicitKeyPath,
        },
      },
    })

    expect(entries.map(entry => entry.serverName).sort()).toEqual([
      'explicit.example.com',
      'routed.example.com',
    ])
  })

  it('returns an empty array when nothing is usable', async () => {
    const entries = await buildSniTlsConfig({ certsDir: path.join(dir, 'does-not-exist') })
    expect(entries).toEqual([])
  })
})
