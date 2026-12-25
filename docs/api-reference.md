# API Reference

This page documents the available APIs, functions, and types in the rpx library.

## Core Functions

### `startProxy(options)`

Starts a single reverse proxy.

```ts
import { startProxy } from '@stacksjs/rpx'

startProxy({
  from: 'localhost:3000',
  to: 'myapp.test',
  https: true
})
```

### `startProxies(options)`

Starts multiple reverse proxies.

```ts
import { startProxies } from '@stacksjs/rpx'

startProxies({
  https: true,
  proxies: [
    { from: 'localhost:3000', to: 'api.myapp.test' },
    { from: 'localhost:5173', to: 'app.myapp.test' }
  ]
})
```

When all routes share one listener, it resolves to a handle that can take a new
configuration without closing that listener. Otherwise it resolves to `null`.

```ts
const gateway = await startProxies(options)
const result = await gateway?.reload(nextOptions)
```

`{ status: 'applied' }` means the new routes are serving. Requests already in
flight finish against the route they started with. `{ status: 'restart', reason }`
means nothing changed because only a new process can serve the configuration, for
example when it needs a certificate the listener has not loaded. An invalid
configuration rejects, and the current routes keep serving.

### `startGateway(options)`

Starts a production gateway: reads every `*.json` fragment under `sitesDir`,
merges them, and hands the result to `startProxies`. Resolves once the
listeners are bound, then serves until `SIGINT` or `SIGTERM`. See
[Gateway mode](/config#gateway-mode).

```ts
import { startGateway } from '@stacksjs/rpx'

await startGateway({
  sitesDir: '/etc/rpx/sites.d',
  localCa: { dir: '/etc/rpx/local-ca', hosts: ['pi-stacks.local'], ips: ['192.168.1.20'] },
  maxTlsContexts: 64,
})
```

### `resolveGatewayOptions(options)`

The same merge without starting anything: returns the `startProxies` options a
sites directory assembles into. `readGatewayFragments(sitesDir)` and
`mergeGatewayFragments(fragments)` are the two halves it is built from.

### `ensureLocalCa(config, options?)`

Loads or creates the local Root CA under `config.dir`, then reuses or re-mints
the LAN leaf covering `hosts` and `ips`. Idempotent. Returns the PEMs, the SNI
entries, the default TLS context, the expiry, and why the leaf was re-minted.
See [`localCa`](/config#localca).

```ts
import { ensureLocalCa } from '@stacksjs/rpx'

const material = await ensureLocalCa({
  dir: '/etc/rpx/local-ca',
  hosts: ['pi-stacks.local'],
  ips: ['192.168.1.20'],
})
// material.caCert, material.notAfter, material.renewalReason
```

### `cleanup(options)`

Cleans up resources like hosts file entries and certificates.

```ts
import { cleanup } from '@stacksjs/rpx'

// Clean up everything
cleanup({
  hosts: true,
  certs: true,
  domains: ['myapp.test', 'api.myapp.test'],
  verbose: true
})
```

## Utility Functions

### `addHosts(hosts, verbose?)`

Adds entries to the hosts file.

```ts
import { addHosts } from '@stacksjs/rpx'

// Add entries to the hosts file
await addHosts(['myapp.test', 'api.myapp.test'], true)
```

### `removeHosts(hosts, verbose?)`

Removes entries from the hosts file.

```ts
import { removeHosts } from '@stacksjs/rpx'

// Remove entries from the hosts file
await removeHosts(['myapp.test', 'api.myapp.test'], true)
```

### `checkHosts(hosts, verbose?)`

Checks if hosts exist in the hosts file.

```ts
import { checkHosts } from '@stacksjs/rpx'

// Check if hosts exist in the hosts file
const exists = await checkHosts(['myapp.test', 'api.myapp.test'], true)
// Returns an array of booleans, e.g. [true, false]
```

### `generateCertificate(options)`

Generates SSL certificates for the given domains.

```ts
import { generateCertificate } from '@stacksjs/rpx'

// Generate certificates
await generateCertificate({
  to: 'myapp.test',
  https: {
    commonName: 'myapp.test',
    validityDays: 365
  }
})
```

### `cleanupCertificates(domain, verbose?)`

Cleans up certificates for a specific domain.

```ts
import { cleanupCertificates } from '@stacksjs/rpx'

// Clean up certificates
await cleanupCertificates('myapp.test', true)
```

## Types

### `ProxyOptions`

Options for configuring a single proxy.

```ts
interface ProxyOptions {
  from?: string // The source URL to proxy from (e.g., 'localhost:3000')
  to?: string // The destination URL to proxy to (e.g., 'myapp.test')
  https?: boolean | TlsOption // HTTPS configuration
  cleanup?: boolean | { // Cleanup configuration
    hosts?: boolean // Whether to clean up hosts file
    certs?: boolean // Whether to clean up certificates
  }
  verbose?: boolean // Whether to log verbose output
  cleanUrls?: boolean // Whether to clean URLs (remove .html extension)
  changeOrigin?: boolean // Rewrite the Origin header to the upstream target (default: false)
  start?: { // Command to start the proxied server
    command: string // Command to run
    cwd?: string // Working directory
    env?: Record<string, string> // Environment variables
  }
}
```

### `MultiProxyOptions`

Options for configuring multiple proxies.

```ts
interface MultiProxyOptions {
  https?: boolean | TlsOption // Shared HTTPS configuration
  cleanup?: boolean | { // Shared cleanup configuration
    hosts?: boolean
    certs?: boolean
  }
  changeOrigin?: boolean // Shared default for rewriting the Origin header (default: false)
  singlePortMode?: boolean // Route all proxies through one shared listener (default: false)
  httpPort?: number // Shared HTTP listener / redirect port (default: 80)
  httpsPort?: number // Shared HTTPS listener port (default: 443)
  proxies: Array<{ // Array of proxy configurations
    from: string
    to: string
    cleanUrls?: boolean
    changeOrigin?: boolean // Per-proxy override of the shared changeOrigin default
    start?: {
      command: string
      cwd?: string
      env?: Record<string, string>
    }
  }>
  verbose?: boolean // Whether to log verbose output
}
```

### `TlsOption`

Options for configuring TLS/SSL.

```ts
interface TlsOption {
  domain?: string // Domain name
  hostCertCN?: string // Host certificate common name
  caCertPath?: string // Path to CA certificate
  certPath?: string // Path to certificate
  keyPath?: string // Path to key
  altNameIPs?: string[] // Alternative IP addresses
  altNameURIs?: string[] // Alternative URIs
  organizationName?: string // Organization name
  countryName?: string // Country name
  stateName?: string // State/province name
  localityName?: string // Locality/city name
  commonName?: string // Common name
  validityDays?: number // Validity period in days
  verbose?: boolean // Whether to log verbose output
}
```

## Bun Plugin

### `rpxPlugin(options)`

Creates a Bun plugin for reverse proxy with pretty domains.

```ts
import rpxPlugin from 'bun-plugin-rpx'

export default {
  plugins: [
    rpxPlugin({
      domain: 'myapp.test', // Domain to use (optional, defaults to package.json name)
      https: true, // Whether to use HTTPS (optional, defaults to true)
      verbose: false // Whether to log verbose output (optional, defaults to false)
    })
  ]
}
```
