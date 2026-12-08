# Request Routing

rpx supports flexible request routing, allowing you to direct traffic based on paths, hosts, and custom rules.

## Overview

Request routing lets you:

- Route different paths to different backends
- Split traffic between frontend and API servers
- Implement path-based microservices routing
- Create custom routing rules

## Path-Based Routing

### Basic Path Routing

Route specific paths to different servers:

```ts
import { startProxy } from '@stacksjs/rpx'

await startProxy({
  to: 'my-app.localhost',
  routes: [
    { path: '/api/*', from: 'localhost:3000' },
    { path: '/admin/*', from: 'localhost:3001' },
    { path: '/*', from: 'localhost:5173' }, // Default/fallback
  ],
})
```

Requests are routed as:

- `<https://my-app.localhost/api/users>` → `localhost:3000/api/users`
- `<https://my-app.localhost/admin/dashboard>` → `localhost:3001/admin/dashboard`
- `<https://my-app.localhost/about>` → `localhost:5173/about`

### Path Rewriting

Rewrite paths when forwarding:

```ts
await startProxy({
  to: 'my-app.localhost',
  routes: [
    {
      path: '/api/v1/*',
      from: 'localhost:3000',
      rewrite: '/api/$1', // /api/v1/users → /api/users
    },
    {
      path: '/legacy/*',
      from: 'localhost:3001',
      rewrite: '/$1', // /legacy/old-endpoint → /old-endpoint
    },
  ],
})
```

## Host-Based Routing

### Multiple Domains

Route different domains to different backends:

```ts
await startProxy({
  proxies: [
    { from: 'localhost:3000', to: 'api.localhost' },
    { from: 'localhost:3001', to: 'admin.localhost' },
    { from: 'localhost:5173', to: 'app.localhost' },
  ],
})
```

### Path-based routing within a host

Several `proxies` can share the same `to` host, each claiming a different
`path` prefix. The **longest matching prefix wins**, and a route with no `path`
(or `path: '/'`) is the host default. Routes can mix proxied apps and static
directories under one domain:

```ts
await startProxies({
  https: true,
  productionCerts: { certsDir: '/etc/rpx/certs' },
  hostsManagement: false, // real server, real DNS
  proxies: [
    // App: stacksjs.com/api/* → localhost:3000
    { to: 'stacksjs.com', path: '/api', from: 'localhost:3000' },
    // Docs: stacksjs.com/docs* → files in /var/www/docs
    { to: 'stacksjs.com', path: '/docs', static: '/var/www/docs', cleanUrls: true },
    // Public site: everything else → /var/www/public
    { to: 'stacksjs.com', static: '/var/www/public', cleanUrls: true },
  ],
})
```

Requests route as:

- `stacksjs.com/api/users` → proxied to `localhost:3000/api/users`
- `stacksjs.com/docs/guide` → served from `/var/www/docs/guide`
- `stacksjs.com/about` → served from `/var/www/public/about`
- `stacksjs.com/docs/guide.html` → 301 to `stacksjs.com/docs/guide`, keeping the
  `/docs` mount and any query string

For a **static** route the mount prefix is stripped before file resolution
(`/docs/guide` → `<root>/guide`); for a **proxy** route the prefix is preserved
by default (the app still sees `/api/...`), opt into stripping with
`stripBasePathPrefix: true`.

### Caching of static files

A static route answers each file with one of two `Cache-Control` values:

| File | `Cache-Control` |
|---|---|
| Name carries a content hash (`app.3b6e38bf.js`) | `public, max-age=31536000, immutable` |
| Everything else, HTML included | `public, max-age=<maxAge>`, or `no-cache` when `maxAge` is `0` (the default) |

`no-cache` lets a browser keep its copy but makes it revalidate on every use, so
a redeploy shows up at once. A hashed file never needs that: new content gets a
new name, so it is safe to keep for a year.

A name counts as hashed when it holds a run of lower-case hex characters with at
least one digit and one letter, either:

- 16 or more characters, set off by `.` or `-` (or starting the name):
  `modules.8f7da24a224231bd.js`, `main-0a1b2c3d4e5f6071.js`,
  `logo.stx-0f3a9c1d2b4e5f60.svg`, `social-20e2b1dc-fe6fcbc823ccc340-960.webp`
- 8 to 15 characters, after a `.` and right before the extension:
  `runtime.74fd0096.js`, `site.1b80b60bb64c.css`

The test is strict on purpose, because a wrong match pins a file that can change
in browsers for a year. These stay on the route default:

| Name | Why it is not a hash |
|---|---|
| `report-20261208.pdf`, `access.20261208.log` | digits only |
| `menu-cafe2024.pdf`, `flyer-2026dec08.pdf` | short run after a dash |
| `minutes.2026dec08.pdf` | spells a month |
| `photo-1522202176988-66273c2fd55f.jpg`, a UUID | 12 characters is an id, not a hash |
| `index-14z59p7m.js` (Bun), `chunk-K7QZ3M2A.js` (esbuild), `index-BSbC0ByJ.js` (Vite, Rollup) | not hex: `og-1200x630.png` fits the same alphabet |
| `page.3b6e38bf.html` | HTML never qualifies |

stx static builds are recognised: `/_stx/*.<hash>.js` and `.css`, the
`.stx-<hash>` public-asset aliases and the image variants. An 8-character hash
that happens to be all digits, about 1 in 40, falls back to the route default.
bunpress writes no hashed files, so a bunpress site is served entirely on the
route default.

To turn the rule off for a directory whose files look hashed but are edited in
place:

```ts
{ to: 'files.example.com', static: { dir: '/srv/files', immutable: false } }
```

### Wildcard Subdomains

Route wildcard subdomains:

```ts
await startProxy({
  proxies: [
    {
      from: 'localhost:3000',
      to: '*.api.localhost',
      // v1.api.localhost → localhost:3000
      // v2.api.localhost → localhost:3000
    },
  ],
})
```

### Dynamic Subdomain Routing

Route based on subdomain:

```ts
await startProxy({
  to: '*.tenant.localhost',
  routes: [
    {
      subdomain: '*',
      from: 'localhost:3000',
      headers: {
        'X-Tenant-ID': '$subdomain', // Pass subdomain as header
      },
    },
  ],
})
```

## Method-Based Routing

Route based on HTTP method:

```ts
await startProxy({
  to: 'my-app.localhost',
  routes: [
    {
      path: '/api/*',
      method: 'GET',
      from: 'localhost:3000', // Read replica
    },
    {
      path: '/api/*',
      method: ['POST', 'PUT', 'DELETE'],
      from: 'localhost:3001', // Write server
    },
  ],
})
```

## Header-Based Routing

Route based on request headers:

```ts
await startProxy({
  to: 'my-app.localhost',
  routes: [
    {
      path: '/api/*',
      headers: { 'X-API-Version': 'v2' },
      from: 'localhost:3001',
    },
    {
      path: '/api/*',
      headers: { 'X-API-Version': 'v1' },
      from: 'localhost:3000',
    },
    {
      path: '/api/*',
      from: 'localhost:3000', // Default
    },
  ],
})
```

## Routing Priority

Routes are matched in order of specificity:

1. Exact path matches first
2. Longer path prefixes before shorter
3. Routes with more conditions (headers, methods) before general routes
4. First matching route wins

```ts
await startProxy({
  to: 'my-app.localhost',
  routes: [
    // Most specific first
    { path: '/api/users/:id', from: 'localhost:3001' },
    { path: '/api/users', from: 'localhost:3000' },
    { path: '/api/*', from: 'localhost:3002' },
    { path: '/*', from: 'localhost:5173' }, // Fallback
  ],
})
```

## Common Patterns

### Frontend + API

Typical SPA setup with separate frontend and API:

```ts
await startProxy({
  to: 'my-app.localhost',
  routes: [
    // API routes
    { path: '/api/*', from: 'localhost:3000' },
    // WebSocket
    { path: '/ws', from: 'localhost:3000' },
    // Frontend (SPA)
    { path: '/*', from: 'localhost:5173' },
  ],
})
```

### Microservices

Route to different microservices:

```ts
await startProxy({
  to: 'app.localhost',
  routes: [
    { path: '/api/users/*', from: 'localhost:3001' },
    { path: '/api/products/*', from: 'localhost:3002' },
    { path: '/api/orders/*', from: 'localhost:3003' },
    { path: '/api/payments/*', from: 'localhost:3004' },
    { path: '/*', from: 'localhost:5173' },
  ],
})
```

### Blue-Green Deployment Testing

Test new versions before full deployment:

```ts
await startProxy({
  to: 'my-app.localhost',
  routes: [
    // 10% of traffic to new version
    {
      path: '/*',
      from: 'localhost:3001', // New version
      weight: 1,
    },
    // 90% of traffic to current version
    {
      path: '/*',
      from: 'localhost:3000', // Current version
      weight: 9,
    },
  ],
})
```

### A/B Testing

Route different users to different versions:

```ts
await startProxy({
  to: 'my-app.localhost',
  routes: [
    {
      path: '/*',
      headers: { 'X-AB-Group': 'B' },
      from: 'localhost:3001', // Version B
    },
    {
      path: '/*',
      from: 'localhost:3000', // Version A (default)
    },
  ],
})
```

## Request Modification

### Adding Headers

Add headers to proxied requests:

```ts
await startProxy({
  to: 'my-app.localhost',
  routes: [
    {
      path: '/api/*',
      from: 'localhost:3000',
      addHeaders: {
        'X-Proxy': 'rpx',
        'X-Request-Time': '$timestamp',
      },
    },
  ],
})
```

### Removing Headers

Remove headers before forwarding:

```ts
await startProxy({
  to: 'my-app.localhost',
  routes: [
    {
      path: '/api/*',
      from: 'localhost:3000',
      removeHeaders: ['X-Internal-Token'],
    },
  ],
})
```

## Debugging Routes

Enable verbose logging to see routing decisions:

```ts
await startProxy({
  to: 'my-app.localhost',
  routes: [...],
  verbose: true,
})
```

Output:
```
[rpx] GET /api/users → localhost:3000 (matched: /api/*)
[rpx] GET /dashboard → localhost:5173 (matched: /*)
[rpx] POST /api/users → localhost:3000 (matched: /api/*)
```

## Route Testing

Test your routing configuration:

```bash
# Test API route
curl https://my-app.localhost/api/users

# Test with headers
curl -H "X-API-Version: v2" https://my-app.localhost/api/users

# Test method routing
curl -X POST https://my-app.localhost/api/users
```

## Next Steps

- [Configuration](/advanced/configuration) - Advanced configuration options
- [Custom Middleware](/advanced/custom-middleware) - Add custom middleware
- [Performance](/advanced/performance) - Optimize routing performance
