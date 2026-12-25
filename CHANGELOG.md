# Changelog

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.69...v0.11.70)

## 🐛 Bug Fixes

- **static**: follow the site root when a deploy moves it ([5f025e1](https://github.com/stacksjs/rpx/commit/5f025e12)) _(by Chris <chris@stacksjs.com>)_

## 🤖 Continuous Integration

- **release**: create the GitHub release after npm, in its own step ([0847c79](https://github.com/stacksjs/rpx/commit/0847c792)) _(by Chris <chris@stacksjs.com>)_

## Contributors

- _Chris <chris@stacksjs.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.68...v0.11.69)

## 🐛 Bug Fixes

- **scan**: keep the optional malware engine out of other bundles ([d155fa7](https://github.com/stacksjs/rpx/commit/d155fa7)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🔧 Chores

- release v0.11.69 ([8c21a80](https://github.com/stacksjs/rpx/commit/8c21a80)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.67...v0.11.68)

## ✨ Features

- **proxy**: name the real client behind a trusted CDN ([b60384c](https://github.com/stacksjs/rpx/commit/b60384c)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🔧 Chores

- release v0.11.68 ([5fc3092](https://github.com/stacksjs/rpx/commit/5fc3092)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.66...v0.11.67)

## ✨ Features

- **gateway**: take new routes without closing the shared listener ([8df92a4](https://github.com/stacksjs/rpx/commit/8df92a4)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🐛 Bug Fixes

- **gateway**: report malformed fragments in filename order ([1345356](https://github.com/stacksjs/rpx/commit/1345356)) _(by Chris <chrisbreuer93@gmail.com>)_
- **proxy**: forward request paths as the client encoded them ([2d2a563](https://github.com/stacksjs/rpx/commit/2d2a563)) _(by Chris <chrisbreuer93@gmail.com>)_
- **ci**: eliminate buddy-bot command injection and harden scripts ([7b7e244](https://github.com/stacksjs/rpx/commit/7b7e244)) _(by Chris <chrisbreuer93@gmail.com>)_
- **bench**: harden teardown, pipe handling, and driver error checks ([5e7c750](https://github.com/stacksjs/rpx/commit/5e7c750)) _(by Chris <chrisbreuer93@gmail.com>)_
- **plugins**: harden vite and bun plugin lifecycle, cleanup, and HMR ([0d26a8a](https://github.com/stacksjs/rpx/commit/0d26a8a)) _(by Chris <chrisbreuer93@gmail.com>)_
- **cli**: harden flag parsing, compiled startup, logs tail, and sites ([45c0b95](https://github.com/stacksjs/rpx/commit/45c0b95)) _(by Chris <chrisbreuer93@gmail.com>)_
- **start**: harden startup, port manager, process reaping, and config ([7caab7f](https://github.com/stacksjs/rpx/commit/7caab7f)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sites**: harden supervisor races, splash security, and resolver ([f013c75](https://github.com/stacksjs/rpx/commit/f013c75)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: fix socket timeouts, pumpBoth deadlock, and proxy loop ([d1ce0f9](https://github.com/stacksjs/rpx/commit/d1ce0f9)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: harden HTTP framing, body spooling, TLS and WAF hooks ([1cca695](https://github.com/stacksjs/rpx/commit/1cca695)) _(by Chris <chrisbreuer93@gmail.com>)_
- **daemon**: prevent cluster TLS downgrade, harden shutdown and runner ([2f038b0](https://github.com/stacksjs/rpx/commit/2f038b0)) _(by Chris <chrisbreuer93@gmail.com>)_
- **registry**: support redirect entries, safe reads, and gateway dedupe ([49b474a](https://github.com/stacksjs/rpx/commit/49b474a)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dns**: harden DNS packets, resolver ownership, and hosts locking ([2065797](https://github.com/stacksjs/rpx/commit/2065797)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sni**: harden SNI loading, wildcard discovery, and on-demand ACME ([e29cd4b](https://github.com/stacksjs/rpx/commit/e29cd4b)) _(by Chris <chrisbreuer93@gmail.com>)_
- **tls**: fix macOS trust verification, Root CA locking, and cert checks ([4e9225b](https://github.com/stacksjs/rpx/commit/4e9225b)) _(by Chris <chrisbreuer93@gmail.com>)_
- **utils**: prevent sudo password stdin leak and harden redaction ([8287dc1](https://github.com/stacksjs/rpx/commit/8287dc1)) _(by Chris <chrisbreuer93@gmail.com>)_
- **proxy**: harden websocket, compression, failover, and stripping ([712b951](https://github.com/stacksjs/rpx/commit/712b951)) _(by Chris <chrisbreuer93@gmail.com>)_
- **pool**: harden HTTP/1.1 framing, retries, aborts, and load balancing ([9939242](https://github.com/stacksjs/rpx/commit/9939242)) _(by Chris <chrisbreuer93@gmail.com>)_
- **static**: deny dotfiles by default and harden range and cache paths ([446d83f](https://github.com/stacksjs/rpx/commit/446d83f)) _(by Chris <chrisbreuer93@gmail.com>)_
- **routing**: harden path canonicalization, host matching, and redirects ([0235112](https://github.com/stacksjs/rpx/commit/0235112)) _(by Chris <chrisbreuer93@gmail.com>)_
- **auth**: add async bcrypt verification and harden realm and guards ([5dbff4c](https://github.com/stacksjs/rpx/commit/5dbff4c)) _(by Chris <chrisbreuer93@gmail.com>)_
- **scan**: harden multipart parsing, decompression, and early verdicts ([2828088](https://github.com/stacksjs/rpx/commit/2828088)) _(by Chris <chrisbreuer93@gmail.com>)_
- **scripts**: harden cert trust, bash 3.2 compat, and publish order ([f109f3c](https://github.com/stacksjs/rpx/commit/f109f3c)) _(by Chris <chrisbreuer93@gmail.com>)_
- **bun-plugin**: add serveWithRpx, preserve TLS, add unit tests ([971c5d6](https://github.com/stacksjs/rpx/commit/971c5d6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **vite-plugin**: wire real proxy lifecycle, fix utils, add real tests ([0061d99](https://github.com/stacksjs/rpx/commit/0061d99)) _(by Chris <chrisbreuer93@gmail.com>)_
- **cli**: load user config from cwd and validate CLI flags ([b5abe2b](https://github.com/stacksjs/rpx/commit/b5abe2b)) _(by Chris <chrisbreuer93@gmail.com>)_
- **start**: remove top-level signal hooks, fix redirects and options ([aa18e0f](https://github.com/stacksjs/rpx/commit/aa18e0f)) _(by Chris <chrisbreuer93@gmail.com>)_
- **daemon**: harden cluster-sni, lock, redirects, idleTimeout, races ([9a620f5](https://github.com/stacksjs/rpx/commit/9a620f5)) _(by Chris <chrisbreuer93@gmail.com>)_
- **registry**: watch auth, avoid tmp collisions, keep partial JSON ([684db07](https://github.com/stacksjs/rpx/commit/684db07)) _(by Chris <chrisbreuer93@gmail.com>)_
- **port-manager**: await probe close and synchronize port reservation ([f30405e](https://github.com/stacksjs/rpx/commit/f30405e)) _(by Chris <chrisbreuer93@gmail.com>)_
- **supervisor**: deduplicate cold starts, add touch, harden resolver ([c4229d4](https://github.com/stacksjs/rpx/commit/c4229d4)) _(by Chris <chrisbreuer93@gmail.com>)_
- **process-manager**: reap process groups and prevent stop deadlock ([3a3f11d](https://github.com/stacksjs/rpx/commit/3a3f11d)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: harden WAF framing, TLS shutdown, CLI, and sockets ([5c1c6f6](https://github.com/stacksjs/rpx/commit/5c1c6f6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: harden HTTP parser and body spooler against smuggling ([d54aad8](https://github.com/stacksjs/rpx/commit/d54aad8)) _(by Chris <chrisbreuer93@gmail.com>)_
- **imgx**: guard pixel bombs, cap blur, fix bare params and headers ([2a14056](https://github.com/stacksjs/rpx/commit/2a14056)) _(by Chris <chrisbreuer93@gmail.com>)_
- **proxy**: harden WebSockets, fetch fallback, cleanUrls, compression ([b29454d](https://github.com/stacksjs/rpx/commit/b29454d)) _(by Chris <chrisbreuer93@gmail.com>)_
- **load-balancer**: passive recovery cooldown, zero-alloc select, probes ([353b228](https://github.com/stacksjs/rpx/commit/353b228)) _(by Chris <chrisbreuer93@gmail.com>)_
- **routing**: O(labels) host lookup, canonical paths, redirect safety ([9c0d3a9](https://github.com/stacksjs/rpx/commit/9c0d3a9)) _(by Chris <chrisbreuer93@gmail.com>)_
- **proxy-pool**: fix buffer OOM, slot leaks, framing, and pool races ([86d339e](https://github.com/stacksjs/rpx/commit/86d339e)) _(by Chris <chrisbreuer93@gmail.com>)_
- **gateway**: normalize originGuard headers and harden fragment merge ([2833b82](https://github.com/stacksjs/rpx/commit/2833b82)) _(by Chris <chrisbreuer93@gmail.com>)_
- **tls**: remove shell injections, enforce 0600 keys, validate certs ([9f07577](https://github.com/stacksjs/rpx/commit/9f07577)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dns**: harden wire parser, return NODATA, and block traversal ([e8580c6](https://github.com/stacksjs/rpx/commit/e8580c6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **hosts**: prevent hosts injection, /tmp TOCTOU, and password leaks ([540a7cd](https://github.com/stacksjs/rpx/commit/540a7cd)) _(by Chris <chrisbreuer93@gmail.com>)_
- **utils**: avoid shell injection and argv leak in execSudoSync ([39b61d1](https://github.com/stacksjs/rpx/commit/39b61d1)) _(by Chris <chrisbreuer93@gmail.com>)_
- **static**: block symlink escape, open redirects, and add ETag/Range ([6b2649d](https://github.com/stacksjs/rpx/commit/6b2649d)) _(by Chris <chrisbreuer93@gmail.com>)_
- **scan**: harden multipart parsing, zavd socket, and stream errors ([6bd9406](https://github.com/stacksjs/rpx/commit/6bd9406)) _(by Chris <chrisbreuer93@gmail.com>)_
- **acme**: reject symlinks and bound challenge token file reads ([a32d1c3](https://github.com/stacksjs/rpx/commit/a32d1c3)) _(by Chris <chrisbreuer93@gmail.com>)_
- **origin-guard**: harden ACME exemption, secret check, and IPv6 host ([23a810f](https://github.com/stacksjs/rpx/commit/23a810f)) _(by Chris <chrisbreuer93@gmail.com>)_
- **auth**: harden ACME exemption and fail closed on htpasswd ([4d6dc6e](https://github.com/stacksjs/rpx/commit/4d6dc6e)) _(by Chris <chrisbreuer93@gmail.com>)_

## 👷 Build System

- **packages**: clean dist before build and harden binary packaging ([8432a92](https://github.com/stacksjs/rpx/commit/8432a92)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: forward run args, add lmdb option, fix README lint ([a57febf](https://github.com/stacksjs/rpx/commit/a57febf)) _(by Chris <chrisbreuer93@gmail.com>)_

## 💚 Continuous Integration

- **release**: route release and publish pipeline through pantry ([f0f3e7a](https://github.com/stacksjs/rpx/commit/f0f3e7a)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🔧 Chores

- release v0.11.67 ([9ac6df6](https://github.com/stacksjs/rpx/commit/9ac6df6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **build**: fix builds, deps, typecheck, CI, and remove stale files ([7500736](https://github.com/stacksjs/rpx/commit/7500736)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.65...v0.11.66)

## ✨ Features

- **rpx**: add per-route request body malware scanning ([bdd9290](https://github.com/stacksjs/rpx/commit/bdd9290)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#2278](https://github.com/stacksjs/rpx/issues/2278))
- **dataplane**: spool large and chunked bodies and scan uploads via @inspectFile ([3cbad17](https://github.com/stacksjs/rpx/commit/3cbad17)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#2279](https://github.com/stacksjs/rpx/issues/2279))

## 🔧 Chores

- release v0.11.66 ([bab3981](https://github.com/stacksjs/rpx/commit/bab3981)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.64...v0.11.65)

## 🐛 Bug Fixes

- **proxy-pool**: preserve bodyless representation length ([40e7cc7](https://github.com/stacksjs/rpx/commit/40e7cc7)) _(by Chris <chris@stacksjs.com>)_

## 🔧 Chores

- release v0.11.65 ([b7f68a3](https://github.com/stacksjs/rpx/commit/b7f68a3)) _(by Chris <chris@stacksjs.com>)_

## Contributors

- _Chris <chris@stacksjs.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.63...v0.11.64)

## 🐛 Bug Fixes

- **proxy**: strip upstream connection-scoped response headers ([6411a7b](https://github.com/stacksjs/rpx/commit/6411a7b9))

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.62...v0.11.63)

## 🐛 Bug Fixes

- **proxy-pool**: time RPX_UPSTREAM_TIMEOUT per request, not from dial ([51aa789](https://github.com/stacksjs/rpx/commit/51aa789)) _(by glennmichael123 <gtorregosa@gmail.com>)_ ([#2277](https://github.com/stacksjs/rpx/issues/2277))

## 🔧 Chores

- release v0.11.63 ([6aa30ce](https://github.com/stacksjs/rpx/commit/6aa30ce)) _(by Chris Breuer <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris Breuer <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.61...v0.11.62)

## 🐛 Bug Fixes

- **proxy**: deliver event streams without gzip buffering ([a05f7c4](https://github.com/stacksjs/rpx/commit/a05f7c4)) _(by Chris Breuer <chrisbreuer93@gmail.com>)_
- validate the commit message path supplied by Git ([33b841a](https://github.com/stacksjs/rpx/commit/33b841a)) _(by Chris Breuer <chrisbreuer93@gmail.com>)_

## 🔧 Chores

- release v0.11.62 ([6824290](https://github.com/stacksjs/rpx/commit/6824290)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _Chris Breuer <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.60...v0.11.61)

## 🐛 Bug Fixes

- **proxy**: support bounded uploads beyond the Bun default ([dc222c4](https://github.com/stacksjs/rpx/commit/dc222c4)) _(by Chris <chrisbreuer93@gmail.com>)_

## 📝 Documentation

- correct the RPX_HTTP2 note with the paired measurements ([f1b8e8f](https://github.com/stacksjs/rpx/commit/f1b8e8f)) _(by Chris <chrisbreuer93@gmail.com>)_
- note the measured HTTP/2 document delay before enabling RPX_HTTP2 ([e97b18b](https://github.com/stacksjs/rpx/commit/e97b18b)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🔧 Chores

- release v0.11.61 ([e656027](https://github.com/stacksjs/rpx/commit/e656027)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.59...v0.11.60)

## ✨ Features

- **proxy**: opt-in HTTP/2 on TLS listeners (RPX_HTTP2) ([07eea2a](https://github.com/stacksjs/rpx/commit/07eea2a)) _(by Chris <chrisbreuer93@gmail.com>)_

## ✅ Tests

- keep process environment live for cluster workers ([6e7c9c3](https://github.com/stacksjs/rpx/commit/6e7c9c3)) _(by Chris Breuer <chris@stacksjs.com>)_

## 🔧 Chores

- release v0.11.60 ([1182945](https://github.com/stacksjs/rpx/commit/1182945)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _Chris Breuer <chris@stacksjs.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.58...v0.11.59)

## 🐛 Bug Fixes

- **proxy**: preserve compressed streaming fallback responses ([4daac6d](https://github.com/stacksjs/rpx/commit/4daac6d)) _(by Chris Breuer <chris@stacksjs.com>)_

## 🔧 Chores

- release v0.11.59 ([e7e1e2e](https://github.com/stacksjs/rpx/commit/e7e1e2e)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _Chris Breuer <chris@stacksjs.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.57...v0.11.58)

## 🐛 Bug Fixes

- **tls**: unmatched names no longer get another tenant's cert ([54184a6](https://github.com/stacksjs/rpx/commit/54184a6)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.58 ([154950f](https://github.com/stacksjs/rpx/commit/154950f)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.56...v0.11.57)

## 🧹 Chores

- release v0.11.57 ([6e26b14](https://github.com/stacksjs/rpx/commit/6e26b14)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.55...v0.11.56)

## 🐛 Bug Fixes

- **on-demand**: a loaded wildcard covers its subdomains ([d366e81](https://github.com/stacksjs/rpx/commit/d366e81)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.56 ([c320807](https://github.com/stacksjs/rpx/commit/c320807)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.54...v0.11.55)

## 🐛 Bug Fixes

- **proxy**: give an upstream two minutes to answer, not 10s ([3d89661](https://github.com/stacksjs/rpx/commit/3d89661)) _(by Chris <chrisbreuer93@gmail.com>)_
- **release**: point the release script at @stacksjs/bumpx ([a3fd0fb](https://github.com/stacksjs/rpx/commit/a3fd0fb)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.55 ([92c909a](https://github.com/stacksjs/rpx/commit/92c909a)) _(by Chris <chrisbreuer93@gmail.com>)_
- run bun-git-hooks and @stacksjs/logsmith, not the unrelated npm 'git-hooks' and 'logsmith' ([706ba09](https://github.com/stacksjs/rpx/commit/706ba09)) _(by Chris <chrisbreuer93@gmail.com>)_
- release through @stacksjs/bumpx, not the unrelated npm 'bumpx' ([8a9c1ed](https://github.com/stacksjs/rpx/commit/8a9c1ed)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.53...v0.11.54)

## 🐛 Bug Fixes

- **ports**: verified search rejected every usable port ([e8d9c67](https://github.com/stacksjs/rpx/commit/e8d9c67)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.54 ([eb5359a](https://github.com/stacksjs/rpx/commit/eb5359a)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.52...v0.11.53)

## 🐛 Bug Fixes

- **static**: keep the mount prefix and query on a clean-URL redirect ([bee9402](https://github.com/stacksjs/rpx/commit/bee9402)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.53 ([41e929e](https://github.com/stacksjs/rpx/commit/41e929e)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.51...v0.11.52)

## 🚀 Features

- imgx integration — on-the-fly image transforms from query params ([a710d4b](https://github.com/stacksjs/rpx/commit/a710d4b)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **gateway**: say what was loaded and where it is listening ([1d604c3](https://github.com/stacksjs/rpx/commit/1d604c3)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🐛 Bug Fixes

- **supervisor**: stop reporting a shutdown as a readiness timeout ([9953f91](https://github.com/stacksjs/rpx/commit/9953f91)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **test**: restore the spawn spy that leaked into every later file ([3c176a6](https://github.com/stacksjs/rpx/commit/3c176a6)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## 📚 Documentation

- the local CA, gateway mode and running on a LAN ([bde99bb](https://github.com/stacksjs/rpx/commit/bde99bb)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧪 Tests

- stop leaking mocked module state across test files ([e197835](https://github.com/stacksjs/rpx/commit/e197835)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **proxy**: pin the whole forwarded header set on the HTTP path ([9e9137f](https://github.com/stacksjs/rpx/commit/9e9137f)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **cli**: skip the subprocess cases on Linux, where the CLI hangs ([eb8ad94](https://github.com/stacksjs/rpx/commit/eb8ad94)) _(by Chris <chrisbreuer93@gmail.com>)_
- **cli**: check the entry point starts, separately from what it serves ([bd0d57b](https://github.com/stacksjs/rpx/commit/bd0d57b)) _(by Chris <chrisbreuer93@gmail.com>)_
- **gateway**: give the spawned CLI longer to come up ([51325c7](https://github.com/stacksjs/rpx/commit/51325c7)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🤖 Continuous Integration

- leave the daemon suite out of the emulated arm64 job ([d2c85e0](https://github.com/stacksjs/rpx/commit/d2c85e0)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.52 ([88b14eb](https://github.com/stacksjs/rpx/commit/88b14eb)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update ts-images to 0.2.17 ([6370410](https://github.com/stacksjs/rpx/commit/6370410)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.50...v0.11.51)

## 🧪 Tests

- **gateway**: report why the spawned CLI never answered ([462dda0](https://github.com/stacksjs/rpx/commit/462dda0)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.51 ([f2b891c](https://github.com/stacksjs/rpx/commit/f2b891c)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.49...v0.11.50)

## 🐛 Bug Fixes

- **test**: stop the gateway test hiding its own failure in cleanup ([226e02d](https://github.com/stacksjs/rpx/commit/226e02d)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.50 ([c5acd68](https://github.com/stacksjs/rpx/commit/c5acd68)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.48...v0.11.49)

## 🐛 Bug Fixes

- **test**: wait on the clock in the gateway end-to-end test ([ead913f](https://github.com/stacksjs/rpx/commit/ead913f)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.49 ([64716e5](https://github.com/stacksjs/rpx/commit/64716e5)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.47...v0.11.48)

## 🐛 Bug Fixes

- **ci**: pin the gateway test's bind address, and scope the arm64 job ([c81002a](https://github.com/stacksjs/rpx/commit/c81002a)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.48 ([277dd2a](https://github.com/stacksjs/rpx/commit/277dd2a)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.46...v0.11.47)

## 🚀 Features

- **tls**: serve LAN hosts from a local CA, plus a gateway entry point ([2e7da1a](https://github.com/stacksjs/rpx/commit/2e7da1a)) _(by Chris <chrisbreuer93@gmail.com>)_

## 📚 Documentation

- the local CA, HTTP-only serving and the gateway command ([35319cd](https://github.com/stacksjs/rpx/commit/35319cd)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🤖 Continuous Integration

- **release**: compile the platform binaries the release advertises ([380a8fb](https://github.com/stacksjs/rpx/commit/380a8fb)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.47 ([f2ca52a](https://github.com/stacksjs/rpx/commit/f2ca52a)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: tlsx 0.13.19, for the Linux trust store and CA export ([0b99432](https://github.com/stacksjs/rpx/commit/0b99432)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.45...v0.11.46)

## 🐛 Bug Fixes

- **proxy**: forward the real client IP instead of a hardcoded loopback ([8c5f0ec](https://github.com/stacksjs/rpx/commit/8c5f0ec)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **ci**: setup-php 2.37.1, which closes the open advisory ([dc22091](https://github.com/stacksjs/rpx/commit/dc22091)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.46 ([221eb36](https://github.com/stacksjs/rpx/commit/221eb36)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.44...v0.11.45)

## 🐛 Bug Fixes

- **types**: annotate development TLD set ([e46cb2c](https://github.com/stacksjs/rpx/commit/e46cb2c)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dns**: never claim a real apex domain in /etc/resolver ([36d79a2](https://github.com/stacksjs/rpx/commit/36d79a2)) _(by Chris <chrisbreuer93@gmail.com>)_

## ⚡ Performance Improvements

- **proxy**: isolate event streams from the pool ([5af72a6](https://github.com/stacksjs/rpx/commit/5af72a6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **proxy**: stream gzip at the edge ([0ae0766](https://github.com/stacksjs/rpx/commit/0ae0766)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.45 ([96da206](https://github.com/stacksjs/rpx/commit/96da206)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.43...v0.11.44)

## 🐛 Bug Fixes

- gate on-demand tls to routable hosts ([3086fba](https://github.com/stacksjs/rpx/commit/3086fba)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.44 ([47da69f](https://github.com/stacksjs/rpx/commit/47da69f)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.42...v0.11.43)

## 📦 Build System

- use Bun production mode ([edbd4f6](https://github.com/stacksjs/rpx/commit/edbd4f6)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.43 ([18ab8d7](https://github.com/stacksjs/rpx/commit/18ab8d7)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.40...v0.11.41)

## 🐛 Bug Fixes

- **start**: bind the gateway listeners dual-stack too ([a836e3c](https://github.com/stacksjs/rpx/commit/a836e3c)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.41 ([3ec0fd1](https://github.com/stacksjs/rpx/commit/3ec0fd1)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.39...v0.11.40)

## 🐛 Bug Fixes

- **daemon**: listen dual-stack, not IPv4 only ([2034d3f](https://github.com/stacksjs/rpx/commit/2034d3f)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.40 ([4f70006](https://github.com/stacksjs/rpx/commit/4f70006)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.38...v0.11.39)

## 🐛 Bug Fixes

- **proxy**: tolerate clean chunk boundary closes ([853e4a0](https://github.com/stacksjs/rpx/commit/853e4a0)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.39 ([24c9a7b](https://github.com/stacksjs/rpx/commit/24c9a7b)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.37...v0.11.38)

## 🐛 Bug Fixes

- **proxy**: release upstreams on client abort ([e52f8cb](https://github.com/stacksjs/rpx/commit/e52f8cb)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.38 ([bedbd6c](https://github.com/stacksjs/rpx/commit/bedbd6c)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.36...v0.11.37)

## 🐛 Bug Fixes

- **cli**: report the installed package version ([860ef39](https://github.com/stacksjs/rpx/commit/860ef39)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.37 ([04a43db](https://github.com/stacksjs/rpx/commit/04a43db)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.35...v0.11.36)

## 🐛 Bug Fixes

- **tls**: restart supervised gateways after issuance ([059f750](https://github.com/stacksjs/rpx/commit/059f750)) _(by Chris <chrisbreuer93@gmail.com>)_
- **cli**: publish a valid executable entrypoint ([5f0500c](https://github.com/stacksjs/rpx/commit/5f0500c)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.36 ([ec4199f](https://github.com/stacksjs/rpx/commit/ec4199f)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.34...v0.11.35)

## 🐛 Bug Fixes

- **proxy**: handle canceled chunk streams ([ed628f6](https://github.com/stacksjs/rpx/commit/ed628f6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: report IPv6 and IPv4-mapped peers as REMOTE_ADDR ([fe5dcd2](https://github.com/stacksjs/rpx/commit/fe5dcd2)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: replace client-supplied forwarding headers, never append ([8feea7d](https://github.com/stacksjs/rpx/commit/8feea7d)) _(by Chris <chrisbreuer93@gmail.com>)_

## 📚 Documentation

- **dataplane**: wrap a bare URL for the markdown linter ([83c8435](https://github.com/stacksjs/rpx/commit/83c8435)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.35 ([97e74f5](https://github.com/stacksjs/rpx/commit/97e74f5)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.33...v0.11.34)

## 🚀 Features

- **dataplane**: terminate TLS via zig-tls ([94867d9](https://github.com/stacksjs/rpx/commit/94867d9)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: inspect every request on a keep-alive connection ([e96635c](https://github.com/stacksjs/rpx/commit/e96635c)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: inject X-Forwarded-For and -Proto headers ([cdb69c0](https://github.com/stacksjs/rpx/commit/cdb69c0)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: give the WAF the real client IP for REMOTE_ADDR ([e59dc5c](https://github.com/stacksjs/rpx/commit/e59dc5c)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: load @pmFromFile data files via the data dir ([31b56cc](https://github.com/stacksjs/rpx/commit/31b56cc)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: inspect origin responses through the WAF ([d3e2846](https://github.com/stacksjs/rpx/commit/d3e2846)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: inspect the request body through the WAF (phase 2) ([e6b8401](https://github.com/stacksjs/rpx/commit/e6b8401)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: inspect requests through zig-waf over the C ABI ([9a613d5](https://github.com/stacksjs/rpx/commit/9a613d5)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: parse the HTTP/1.1 request head before forwarding ([526f7c7](https://github.com/stacksjs/rpx/commit/526f7c7)) _(by Chris <chrisbreuer93@gmail.com>)_
- **dataplane**: port the reverse-proxy hot path to std.Io ([c320507](https://github.com/stacksjs/rpx/commit/c320507)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🐛 Bug Fixes

- **daemon**: never throw while detaching the SIGHUP handler ([fa95647](https://github.com/stacksjs/rpx/commit/fa95647)) _(by Chris <chrisbreuer93@gmail.com>)_
- **on-demand**: share one ACME account across every issued host ([285e0a6](https://github.com/stacksjs/rpx/commit/285e0a6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **on-demand**: issue trusted certs by default, not LE staging ([172ee05](https://github.com/stacksjs/rpx/commit/172ee05)) _(by Chris <chrisbreuer93@gmail.com>)_

## 📚 Documentation

- link the community as stacksjs.com/discord ([7c427b8](https://github.com/stacksjs/rpx/commit/7c427b8)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧪 Tests

- **dataplane**: fuzz the HTTP request-head parser ([e649526](https://github.com/stacksjs/rpx/commit/e649526)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.34 ([f7c6880](https://github.com/stacksjs/rpx/commit/f7c6880)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.32...v0.11.33)

## 🧹 Chores

- release v0.11.33 ([0e4c250](https://github.com/stacksjs/rpx/commit/0e4c250)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.31...v0.11.32)

## 🐛 Bug Fixes

- **tls**: release idle connection buffers ([9aa51d4](https://github.com/stacksjs/rpx/commit/9aa51d4)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.32 ([099501d](https://github.com/stacksjs/rpx/commit/099501d)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.30...v0.11.31)

## 🚀 Features

- **dev**: expose explicit system authorization ([e9474a6](https://github.com/stacksjs/rpx/commit/e9474a6)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.31 ([095d714](https://github.com/stacksjs/rpx/commit/095d714)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.29...v0.11.30)

## 🐛 Bug Fixes

- **start**: wire on-demand TLS into the startProxies shared path ([99512c7](https://github.com/stacksjs/rpx/commit/99512c7)) _(by Chris <chrisbreuer93@gmail.com>)_
- **on-demand**: adopt on-disk certs despite negative cache ([1cd1ac0](https://github.com/stacksjs/rpx/commit/1cd1ac0)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: require tlsx ^0.13.13 for bounded ACME requests ([0092b9f](https://github.com/stacksjs/rpx/commit/0092b9f)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧪 Tests

- **start**: restore spies after each start.test.ts test ([9403b26](https://github.com/stacksjs/rpx/commit/9403b26)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.30 ([6a9c988](https://github.com/stacksjs/rpx/commit/6a9c988)) _(by Chris <chrisbreuer93@gmail.com>)_
- release v0.11.29 ([b0e0e8b](https://github.com/stacksjs/rpx/commit/b0e0e8b)) _(by Chris <chrisbreuer93@gmail.com>)_
- release v0.11.28 ([e885c4e](https://github.com/stacksjs/rpx/commit/e885c4e)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.28...v0.11.29)

## 🐛 Bug Fixes

- **https**: never wildcard a public suffix in dev certs ([597a9c5](https://github.com/stacksjs/rpx/commit/597a9c5)) _(by Chris <chrisbreuer93@gmail.com>)_
- **daemon**: fall back to sudo when stopping the root daemon ([37587e2](https://github.com/stacksjs/rpx/commit/37587e2)) _(by Chris <chrisbreuer93@gmail.com>)_
- **daemon**: reap stale rpx hosts entries alongside registry GC ([0816bcd](https://github.com/stacksjs/rpx/commit/0816bcd)) _(by Chris <chrisbreuer93@gmail.com>)_
- **hosts**: exact host matching and pid-stamped rpx markers ([7804fb8](https://github.com/stacksjs/rpx/commit/7804fb8)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.29 ([9d6ffdb](https://github.com/stacksjs/rpx/commit/9d6ffdb)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: bump bun.sh to ^1.3.14 ([e3e3259](https://github.com/stacksjs/rpx/commit/e3e3259)) _(by Chris <chrisbreuer93@gmail.com>)_

## 📄 Miscellaneous

- Merge commit '10f6f9d3' ([57f6d49](https://github.com/stacksjs/rpx/commit/57f6d49)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.27...v0.11.28)

## 🐛 Bug Fixes

- **daemon**: rebuild upstream pool when entry's from changes ([e89e29f](https://github.com/stacksjs/rpx/commit/e89e29f)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.28 ([1872bfb](https://github.com/stacksjs/rpx/commit/1872bfb)) _(by Chris <chrisbreuer93@gmail.com>)_
- upgrade to TypeScript 7 ([acceaca](https://github.com/stacksjs/rpx/commit/acceaca)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: refresh bun.lock to pick up pickier 0.1.37 ([7cdb77a](https://github.com/stacksjs/rpx/commit/7cdb77a)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.25...HEAD)

## 🐛 Bug Fixes

- **test**: guard possibly-undefined Bun.serve port in lb test ([6b17957](https://github.com/stacksjs/rpx/commit/6b17957)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.24...HEAD)

## 🐛 Bug Fixes

- **lb**: forward loadBalancer config in single-route fallback path ([70c201a](https://github.com/stacksjs/rpx/commit/70c201a)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.23...HEAD)

## 🚀 Features

- **lb**: multi-upstream load balancing with health checks ([05cf8ac](https://github.com/stacksjs/rpx/commit/05cf8ac)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.22...v0.11.23)

## 🐛 Bug Fixes

- **daemon**: serve webroot ACME http-01 challenges on :80 ([eae9092](https://github.com/stacksjs/rpx/commit/eae9092)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.23 ([98a499e](https://github.com/stacksjs/rpx/commit/98a499e)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.21...v0.11.22)

## 🐛 Bug Fixes

- keep retrying :443 rebind so a slow port release can't unbind HTTPS ([122b881](https://github.com/stacksjs/rpx/commit/122b881)) _(by Chris <chrisbreuer93@gmail.com>)_
- bound the pre-open WebSocket pending buffer (OOM guard) ([38a0711](https://github.com/stacksjs/rpx/commit/38a0711)) _(by Chris <chrisbreuer93@gmail.com>)_
- drop fully-drained upstream pools from the global registry ([1a0b15c](https://github.com/stacksjs/rpx/commit/1a0b15c)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.22 ([e70704c](https://github.com/stacksjs/rpx/commit/e70704c)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.20...v0.11.21)

## 🚀 Features

- serve ACME http-01 challenges from the :80 redirect server ([530b011](https://github.com/stacksjs/rpx/commit/530b011)) _(by Chris <chrisbreuer93@gmail.com>)_
- add redirect route type to the gateway ([6969a73](https://github.com/stacksjs/rpx/commit/6969a73)) _(by Chris <chrisbreuer93@gmail.com>)_
- **cli**: rpx logs <host> to view an on-demand site's boot log ([b784885](https://github.com/stacksjs/rpx/commit/b784885)) _(by Chris <chrisbreuer93@gmail.com>)_
- **daemon**: forward RPX_/STACKS_RPX_ env through sudo elevation ([58af641](https://github.com/stacksjs/rpx/commit/58af641)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sites**: show live boot log on the starting splash ([1f9dc36](https://github.com/stacksjs/rpx/commit/1f9dc36)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sites**: serve the splash with a valid cert for booting hosts ([17a5fce](https://github.com/stacksjs/rpx/commit/17a5fce)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sites**: per-project manifest to define the dev startup manually ([274133c](https://github.com/stacksjs/rpx/commit/274133c)) _(by Chris <chrisbreuer93@gmail.com>)_
- **cli**: rpx daemon:start --on-demand and rpx sites ([c8c10fb](https://github.com/stacksjs/rpx/commit/c8c10fb)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sites**: wire on-demand sites into the daemon ([03ece76](https://github.com/stacksjs/rpx/commit/03ece76)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sites**: add the on-demand site supervisor ([d4aa5bf](https://github.com/stacksjs/rpx/commit/d4aa5bf)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sites**: resolve hosts to on-demand sites ([af2ed2e](https://github.com/stacksjs/rpx/commit/af2ed2e)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sites**: add on-demand site config types ([d2d0dec](https://github.com/stacksjs/rpx/commit/d2d0dec)) _(by Chris <chrisbreuer93@gmail.com>)_
- HTTP Basic auth for proxy and static routes ([77af8b7](https://github.com/stacksjs/rpx/commit/77af8b7)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🐛 Bug Fixes

- read ACME http-01 token from the flat webroot path ([2bb9f87](https://github.com/stacksjs/rpx/commit/2bb9f87)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sites**: force explicit SAN for on-demand hosts in the dev cert ([2b8850b](https://github.com/stacksjs/rpx/commit/2b8850b)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sites**: HTTP-aware readiness probe and crash recovery ([6528071](https://github.com/stacksjs/rpx/commit/6528071)) _(by Chris <chrisbreuer93@gmail.com>)_

## 📚 Documentation

- **sites**: manifest, Stacks default-on, readiness/cert/logs notes ([0c1e3f1](https://github.com/stacksjs/rpx/commit/0c1e3f1)) _(by Chris <chrisbreuer93@gmail.com>)_
- **sites**: document on-demand dev servers ([bc66d5e](https://github.com/stacksjs/rpx/commit/bc66d5e)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.21 ([a2a944d](https://github.com/stacksjs/rpx/commit/a2a944d)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.19...v0.11.20)

## 🚀 Features

- **proxy**: proxy WebSockets/wss in single-proxy mode (issue #26) ([ef6142a](https://github.com/stacksjs/rpx/commit/ef6142a)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#26](https://github.com/stacksjs/rpx/issues/26), [#26](https://github.com/stacksjs/rpx/issues/26))
- **proxy**: add singlePortMode for one shared listener across proxies ([128c33e](https://github.com/stacksjs/rpx/commit/128c33e)) _(by Chris <chrisbreuer93@gmail.com>)_
- **proxy**: document and test changeOrigin support ([c972d2d](https://github.com/stacksjs/rpx/commit/c972d2d)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🐛 Bug Fixes

- honor production certs in rpx shared gateway ([8a5c43a](https://github.com/stacksjs/rpx/commit/8a5c43a)) _(by Chris <chrisbreuer93@gmail.com>)_
- **proxy**: lifecycle/pool hardening — survive crashes, races, leaks ([4ad444c](https://github.com/stacksjs/rpx/commit/4ad444c)) _(by Chris <chrisbreuer93@gmail.com>)_
- **on-demand**: bound the negative cache and pre-filter junk hosts ([c683b8d](https://github.com/stacksjs/rpx/commit/c683b8d)) _(by Chris <chrisbreuer93@gmail.com>)_
- **proxy**: backpressure, framing/retry safety, proc-mgr + dns guards ([d8a2a31](https://github.com/stacksjs/rpx/commit/d8a2a31)) _(by Chris <chrisbreuer93@gmail.com>)_

## ♻️ Code Refactoring

- **cert**: consume tlsx cert helpers instead of reimplementing ([c329606](https://github.com/stacksjs/rpx/commit/c329606)) _(by Chris <chrisbreuer93@gmail.com>)_
- **cert**: use tlsx/X509Certificate instead of openssl; harden dns ([8715c91](https://github.com/stacksjs/rpx/commit/8715c91)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧪 Tests

- **rpx**: use bun server for change-origin integration ([93a4ae0](https://github.com/stacksjs/rpx/commit/93a4ae0)) _(by Chris <chrisbreuer93@gmail.com>)_
- **rpx**: avoid fixed change-origin port ([3f155b9](https://github.com/stacksjs/rpx/commit/3f155b9)) _(by Chris <chrisbreuer93@gmail.com>)_
- **rpx**: cover stacks deployment routing ([0213dad](https://github.com/stacksjs/rpx/commit/0213dad)) _(by Chris <chrisbreuer93@gmail.com>)_
- fix cross-file process-mock pollution and a watch-timing flake ([5de0e49](https://github.com/stacksjs/rpx/commit/5de0e49)) _(by Chris <chrisbreuer93@gmail.com>)_
- de-flake the suite (real ports, pre-provisioned certs, bind retry) ([3bfa84e](https://github.com/stacksjs/rpx/commit/3bfa84e)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🤖 Continuous Integration

- gate pantry commit publishing ([5cc1bf5](https://github.com/stacksjs/rpx/commit/5cc1bf5)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.20 ([cd559c2](https://github.com/stacksjs/rpx/commit/cd559c2)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: bump @stacksjs/tlsx to 0.13.9 ([e6b7268](https://github.com/stacksjs/rpx/commit/e6b7268)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.17...v0.11.18)

## 🚀 Features

- apply originGuard in startProxies shared handler ([c25bb65](https://github.com/stacksjs/rpx/commit/c25bb65)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.18 ([f8c062f](https://github.com/stacksjs/rpx/commit/f8c062f)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.16...v0.11.17)

## 🚀 Features

- add createOriginGuard for CDN-in-front origin lockdown ([97ffe1d](https://github.com/stacksjs/rpx/commit/97ffe1d)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.17 ([de10c8f](https://github.com/stacksjs/rpx/commit/de10c8f)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.15...v0.11.16)

## 🚀 Features

- **routing**: wire path-based host routes through daemon + in-process ([6764fe1](https://github.com/stacksjs/rpx/commit/6764fe1)) _(by Chris <chrisbreuer93@gmail.com>)_
- **routing**: path-based routing within a host ([57440bf](https://github.com/stacksjs/rpx/commit/57440bf)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.16 ([a422b32](https://github.com/stacksjs/rpx/commit/a422b32)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.14...v0.11.15)

## 🚀 Features

- **daemon**: wire on-demand TLS + ensureCert pre-warm ([a39f95d](https://github.com/stacksjs/rpx/commit/a39f95d)) _(by Chris <chrisbreuer93@gmail.com>)_
- **tls**: on-demand cert manager ([c7fff97](https://github.com/stacksjs/rpx/commit/c7fff97)) _(by Chris <chrisbreuer93@gmail.com>)_
- **types**: on-demand TLS config ([bb37b1c](https://github.com/stacksjs/rpx/commit/bb37b1c)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.11.15 ([6162a22](https://github.com/stacksjs/rpx/commit/6162a22)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: bump @stacksjs/tlsx to ^0.13.7 (ACME support) ([573b161](https://github.com/stacksjs/rpx/commit/573b161)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.13...v0.11.14)

## 🚀 Features

- **gateway**: wire ws proxying, static + wildcard routing, SNI certs ([53f01c1](https://github.com/stacksjs/rpx/commit/53f01c1)) _(by Chris <chrisbreuer93@gmail.com>)_
- **tls**: build per-domain SNI cert array from real PEMs ([3e9c391](https://github.com/stacksjs/rpx/commit/3e9c391)) _(by Chris <chrisbreuer93@gmail.com>)_
- **static**: serve a local directory per route ([4c7df33](https://github.com/stacksjs/rpx/commit/4c7df33)) _(by Chris <chrisbreuer93@gmail.com>)_
- **routing**: wildcard host matching ([0611472](https://github.com/stacksjs/rpx/commit/0611472)) _(by Chris <chrisbreuer93@gmail.com>)_
- **types**: static-route, wildcard, SNI cert + hosts-management config ([32e2d4b](https://github.com/stacksjs/rpx/commit/32e2d4b)) _(by Chris <chrisbreuer93@gmail.com>)_

### 🧹 Chores

- release v0.11.14 ([0acf16e](https://github.com/stacksjs/rpx/commit/0acf16e)) _(by Chris <chrisbreuer93@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.12...v0.11.13)

### 🐛 Bug Fixes

- **daemon**: self-elevate via sudo to bind privileged :443/:80 ([a9aef73](https://github.com/stacksjs/rpx/commit/a9aef73)) _(by Chris <chrisbreuer93@gmail.com>)_

### 🧹 Chores

- release v0.11.13 ([ad57358](https://github.com/stacksjs/rpx/commit/ad57358)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: refresh bun.lock to pick up @stacksjs/logsmith 0.2.3 ([da4018f](https://github.com/stacksjs/rpx/commit/da4018f)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.11...v0.11.12)

### 🧹 Chores

- release v0.11.12 ([27baac4](https://github.com/stacksjs/rpx/commit/27baac4)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: refresh bun.lock to pick up buddy-bot 0.9.20 ([bd4f216](https://github.com/stacksjs/rpx/commit/bd4f216)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.10...v0.11.11)

### 🐛 Bug Fixes

- **hosts**: skip .localhost in /etc/hosts and avoid interactive sudo ([e1b3a9d](https://github.com/stacksjs/rpx/commit/e1b3a9d)) _(by Chris <chrisbreuer93@gmail.com>)_

### 🧹 Chores

- release v0.11.11 ([23b881e](https://github.com/stacksjs/rpx/commit/23b881e)) _(by Chris <chrisbreuer93@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.9...v0.11.10)

### 🐛 Bug Fixes

- **dns**: use domain-scoped resolvers and reconcile stale overrides ([9da592e](https://github.com/stacksjs/rpx/commit/9da592e)) _(by Chris <chrisbreuer93@gmail.com>)_
- **scripts**: stop double-generating CHANGELOG on release ([43d0172](https://github.com/stacksjs/rpx/commit/43d0172)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### 🧹 Chores

- release v0.11.10 ([5002868](https://github.com/stacksjs/rpx/commit/5002868)) _(by Chris <chrisbreuer93@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.8...v0.11.9)

### 🧹 Chores

- release v0.11.9 ([2dc9e6c](https://github.com/stacksjs/rpx/commit/2dc9e6c)) _(by Chris <chrisbreuer93@gmail.com>)_
- improve macos support ([f7b7263](https://github.com/stacksjs/rpx/commit/f7b7263)) _(by Chris <chrisbreuer93@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.8...HEAD)

### 🧹 Chores

- improve macos support ([f7b7263](https://github.com/stacksjs/rpx/commit/f7b7263)) _(by Chris <chrisbreuer93@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.7...v0.11.8)

### 🚀 Features

- **daemon-runner**: add persistent registry entries and spawn options ([6b762ab](https://github.com/stacksjs/rpx/commit/6b762ab)) _(by Chris <chrisbreuer93@gmail.com>)_

### 🐛 Bug Fixes

- **daemon**: bootstrap TLS from registry with app hostname as CN ([1eb5ac3](https://github.com/stacksjs/rpx/commit/1eb5ac3)) _(by Chris <chrisbreuer93@gmail.com>)_
- **https**: improve local CA trust and certificate reuse on macOS ([1ff9b1d](https://github.com/stacksjs/rpx/commit/1ff9b1d)) _(by Chris <chrisbreuer93@gmail.com>)_
- **build**: stop prepending a second shebang to the cli bundle ([ea77504](https://github.com/stacksjs/rpx/commit/ea77504)) _(by Chris <chrisbreuer93@gmail.com>)_

### 🧹 Chores

- release v0.11.8 ([e36169d](https://github.com/stacksjs/rpx/commit/e36169d)) _(by Chris <chrisbreuer93@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.7...HEAD)

### 🚀 Features

- **daemon-runner**: add persistent registry entries and spawn options ([6b762ab](https://github.com/stacksjs/rpx/commit/6b762ab)) _(by Chris <chrisbreuer93@gmail.com>)_

### 🐛 Bug Fixes

- **daemon**: bootstrap TLS from registry with app hostname as CN ([1eb5ac3](https://github.com/stacksjs/rpx/commit/1eb5ac3)) _(by Chris <chrisbreuer93@gmail.com>)_
- **https**: improve local CA trust and certificate reuse on macOS ([1ff9b1d](https://github.com/stacksjs/rpx/commit/1ff9b1d)) _(by Chris <chrisbreuer93@gmail.com>)_
- **build**: stop prepending a second shebang to the cli bundle ([ea77504](https://github.com/stacksjs/rpx/commit/ea77504)) _(by Chris <chrisbreuer93@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.6...v0.11.7)

### 🐛 Bug Fixes

- **rpx**: emit cli build into bin directory ([6d5a4c8](https://github.com/stacksjs/rpx/commit/6d5a4c8)) _(by Chris <chrisbreuer93@gmail.com>)_
- **rpx**: poll registry watcher changes ([c458483](https://github.com/stacksjs/rpx/commit/c458483)) _(by Chris <chrisbreuer93@gmail.com>)_

### 🧹 Chores

- release v0.11.7 ([538be65](https://github.com/stacksjs/rpx/commit/538be65)) _(by Chris <chrisbreuer93@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.6...HEAD)

### 🐛 Bug Fixes

- **rpx**: emit cli build into bin directory ([6d5a4c8](https://github.com/stacksjs/rpx/commit/6d5a4c8)) _(by Chris <chrisbreuer93@gmail.com>)_
- **rpx**: poll registry watcher changes ([c458483](https://github.com/stacksjs/rpx/commit/c458483)) _(by Chris <chrisbreuer93@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.5...v0.11.6)

### 🚀 Features

- rpx daemon, registry, proxy-handler + tests ([5da2485](https://github.com/stacksjs/rpx/commit/5da2485)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### 🐛 Bug Fixes

- **rpx**: redact debug output and refresh untrusted certs ([1dc2258](https://github.com/stacksjs/rpx/commit/1dc2258)) _(by Chris <chrisbreuer93@gmail.com>)_
- **rpx**: use clapp for cli runtime ([ba5b2e6](https://github.com/stacksjs/rpx/commit/ba5b2e6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **rpx**: trust root certificates once ([0d06657](https://github.com/stacksjs/rpx/commit/0d06657)) _(by Chris <chrisbreuer93@gmail.com>)_
- **rpx**: harden package build tooling ([a4248bf](https://github.com/stacksjs/rpx/commit/a4248bf)) _(by Chris <chrisbreuer93@gmail.com>)_
- **test**: skip flaky fs.watch coalesce test on CI ([aa25ae1](https://github.com/stacksjs/rpx/commit/aa25ae1)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **test**: poll for fs.watch fire on slow CI filesystems ([0d35194](https://github.com/stacksjs/rpx/commit/0d35194)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### 🧹 Chores

- release v0.11.6 ([371a88d](https://github.com/stacksjs/rpx/commit/371a88d)) _(by Chris <chrisbreuer93@gmail.com>)_
- **rpx**: update clapp runtime ([73072ff](https://github.com/stacksjs/rpx/commit/73072ff)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([d9eaef7](https://github.com/stacksjs/rpx/commit/d9eaef7)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([1798c96](https://github.com/stacksjs/rpx/commit/1798c96)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- switch lint scripts from eslint to pickier across all 3 packages ([5532226](https://github.com/stacksjs/rpx/commit/5532226)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **release**: decouple npm publish from cross-platform binary builds ([576cf0c](https://github.com/stacksjs/rpx/commit/576cf0c)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([4c78008](https://github.com/stacksjs/rpx/commit/4c78008)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### ⏪ Reverts

- keep staged-lint kebab + bunx gitlint shorthand ([4cdf9ad](https://github.com/stacksjs/rpx/commit/4cdf9ad)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.5...HEAD)

### 🚀 Features

- rpx daemon, registry, proxy-handler + tests ([5da2485](https://github.com/stacksjs/rpx/commit/5da2485)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### 🐛 Bug Fixes

- **rpx**: redact debug output and refresh untrusted certs ([1dc2258](https://github.com/stacksjs/rpx/commit/1dc2258)) _(by Chris <chrisbreuer93@gmail.com>)_
- **rpx**: use clapp for cli runtime ([ba5b2e6](https://github.com/stacksjs/rpx/commit/ba5b2e6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **rpx**: trust root certificates once ([0d06657](https://github.com/stacksjs/rpx/commit/0d06657)) _(by Chris <chrisbreuer93@gmail.com>)_
- **rpx**: harden package build tooling ([a4248bf](https://github.com/stacksjs/rpx/commit/a4248bf)) _(by Chris <chrisbreuer93@gmail.com>)_
- **test**: skip flaky fs.watch coalesce test on CI ([aa25ae1](https://github.com/stacksjs/rpx/commit/aa25ae1)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **test**: poll for fs.watch fire on slow CI filesystems ([0d35194](https://github.com/stacksjs/rpx/commit/0d35194)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### 🧹 Chores

- **rpx**: update clapp runtime ([73072ff](https://github.com/stacksjs/rpx/commit/73072ff)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([d9eaef7](https://github.com/stacksjs/rpx/commit/d9eaef7)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([1798c96](https://github.com/stacksjs/rpx/commit/1798c96)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- switch lint scripts from eslint to pickier across all 3 packages ([5532226](https://github.com/stacksjs/rpx/commit/5532226)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **release**: decouple npm publish from cross-platform binary builds ([576cf0c](https://github.com/stacksjs/rpx/commit/576cf0c)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([4c78008](https://github.com/stacksjs/rpx/commit/4c78008)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### ⏪ Reverts

- keep staged-lint kebab + bunx gitlint shorthand ([4cdf9ad](https://github.com/stacksjs/rpx/commit/4cdf9ad)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.4...v0.11.5)

## 🐛 Bug Fixes

- **path-rewrites**: preserve path by default, expose resolvePathRewrite helper ([4df7d1d](https://github.com/stacksjs/rpx/commit/4df7d1d)) _(by Chris <chrisbreuer93@gmail.com>)_
- **changelog**: demote h3 sections to h2 ([fdebaaf](https://github.com/stacksjs/rpx/commit/fdebaaf)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add setup-bun to publish-commit job ([d996606](https://github.com/stacksjs/rpx/commit/d996606)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### 🤖 Continuous Integration

- drop redundant setup-bun (pantry installs bun via deps.yaml) ([021e19d](https://github.com/stacksjs/rpx/commit/021e19d)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### 🧹 Chores

- release v0.11.5 ([066a81b](https://github.com/stacksjs/rpx/commit/066a81b)) _(by Chris <chrisbreuer93@gmail.com>)_
- refresh bun.lock and apply pickier --fix ([6d8acfc](https://github.com/stacksjs/rpx/commit/6d8acfc)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- refresh bun.lock ([91d827b](https://github.com/stacksjs/rpx/commit/91d827b)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- refresh bun.lock to pick up latest pickier ([732d1dd](https://github.com/stacksjs/rpx/commit/732d1dd)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- fresh install to pick up dtsx 0.9.14 and bunfig 0.15.9 ([449c417](https://github.com/stacksjs/rpx/commit/449c417)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.4...HEAD)

### 🐛 Bug Fixes

- **path-rewrites**: preserve path by default, expose resolvePathRewrite helper ([4df7d1d](https://github.com/stacksjs/rpx/commit/4df7d1d)) _(by Chris <chrisbreuer93@gmail.com>)_
- **changelog**: demote h3 sections to h2 ([fdebaaf](https://github.com/stacksjs/rpx/commit/fdebaaf)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add setup-bun to publish-commit job ([d996606](https://github.com/stacksjs/rpx/commit/d996606)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### 🤖 Continuous Integration

- drop redundant setup-bun (pantry installs bun via deps.yaml) ([021e19d](https://github.com/stacksjs/rpx/commit/021e19d)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### 🧹 Chores

- refresh bun.lock and apply pickier --fix ([6d8acfc](https://github.com/stacksjs/rpx/commit/6d8acfc)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- refresh bun.lock ([91d827b](https://github.com/stacksjs/rpx/commit/91d827b)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- refresh bun.lock to pick up latest pickier ([732d1dd](https://github.com/stacksjs/rpx/commit/732d1dd)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- fresh install to pick up dtsx 0.9.14 and bunfig 0.15.9 ([449c417](https://github.com/stacksjs/rpx/commit/449c417)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.3...v0.11.4)

## 🚀 Features

- ship src/ and add release scripts ([87ca44d](https://github.com/stacksjs/rpx/commit/87ca44d)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🐛 Bug Fixes

- revert lint script and fix CHANGELOG heading ([f45da79](https://github.com/stacksjs/rpx/commit/f45da79)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## 🧹 Chores

- release v0.11.4 ([db4c1d6](https://github.com/stacksjs/rpx/commit/db4c1d6)) _(by Chris <chrisbreuer93@gmail.com>)_
- fresh install to pick up pickier 0.1.21 ([1c2381e](https://github.com/stacksjs/rpx/commit/1c2381e)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.2...v0.11.3)

## 🚀 Features

- add path-based routing with pathRewrites config ([d8f8ce0](https://github.com/stacksjs/rpx/commit/d8f8ce0)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## 🐛 Bug Fixes

- chain pantry publish:commit calls for single-arg CLI ([d090369](https://github.com/stacksjs/rpx/commit/d090369)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- resolve typecheck errors ([63ba8e4](https://github.com/stacksjs/rpx/commit/63ba8e4)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- resolve typecheck errors ([26dde11](https://github.com/stacksjs/rpx/commit/26dde11)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## 🧹 Chores

- release v0.11.3 ([c1e1b3d](https://github.com/stacksjs/rpx/commit/c1e1b3d)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- exclude .sh files from pickier lint until shell linter bugs are fixed ([0fb4305](https://github.com/stacksjs/rpx/commit/0fb4305)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- fix remaining shell lint warnings ([e30510c](https://github.com/stacksjs/rpx/commit/e30510c)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- fix shell lint warnings in scripts ([cefaf5d](https://github.com/stacksjs/rpx/commit/cefaf5d)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add publishConfig so "bun" condition resolves on npm installs ([aa6886e](https://github.com/stacksjs/rpx/commit/aa6886e)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- gitignore pantry directory ([a9858a2](https://github.com/stacksjs/rpx/commit/a9858a2)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- fix lint errors ([bf7e4bc](https://github.com/stacksjs/rpx/commit/bf7e4bc)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- update vscode config ([fc82e6c](https://github.com/stacksjs/rpx/commit/fc82e6c)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- fix lint errors ([5698c1c](https://github.com/stacksjs/rpx/commit/5698c1c)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- repo cleanup and modernization ([632f4ce](https://github.com/stacksjs/rpx/commit/632f4ce)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add git-hooks config ([ad60c2b](https://github.com/stacksjs/rpx/commit/ad60c2b)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- use Pantry action for publish-commit and add job dependencies ([13d78d3](https://github.com/stacksjs/rpx/commit/13d78d3)) _(by Chris <chrisbreuer93@gmail.com>)_
- fix better-dx version to ^0.2.7 ([244fc43](https://github.com/stacksjs/rpx/commit/244fc43)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- migrate to better-dx ([096e5eb](https://github.com/stacksjs/rpx/commit/096e5eb)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- update pantry lockfile ([cd45a3c](https://github.com/stacksjs/rpx/commit/cd45a3c)) _(by Chris <chrisbreuer93@gmail.com>)_
- pre-acquire sudo priveleges ([3c12f35](https://github.com/stacksjs/rpx/commit/3c12f35)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([6924cbe](https://github.com/stacksjs/rpx/commit/6924cbe)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([cbe07d1](https://github.com/stacksjs/rpx/commit/cbe07d1)) _(by Chris <chrisbreuer93@gmail.com>)_
- remove file ignores from pickier config ([1a1f3ed](https://github.com/stacksjs/rpx/commit/1a1f3ed)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add CLAUDE.md and CHANGELOG.md to pickier ignores ([bdd97bc](https://github.com/stacksjs/rpx/commit/bdd97bc)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- remove .pickierignore ([8bcc3ea](https://github.com/stacksjs/rpx/commit/8bcc3ea)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- enrich CLAUDE.md with detailed project context from README ([8a6eb04](https://github.com/stacksjs/rpx/commit/8a6eb04)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- update CLAUDE.md with project context and crosswind details ([7355f18](https://github.com/stacksjs/rpx/commit/7355f18)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add proper claude code guidelines ([f55c4d1](https://github.com/stacksjs/rpx/commit/f55c4d1)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- use pantry monorepo action instead of pantry-setup ([152c9df](https://github.com/stacksjs/rpx/commit/152c9df)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- ignore claude config in linter ([f931a57](https://github.com/stacksjs/rpx/commit/f931a57)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add claude code guidelines ([e842f6d](https://github.com/stacksjs/rpx/commit/e842f6d)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([8702f7d](https://github.com/stacksjs/rpx/commit/8702f7d)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([f161a0b](https://github.com/stacksjs/rpx/commit/f161a0b)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([f04231a](https://github.com/stacksjs/rpx/commit/f04231a)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.2...HEAD)

## 🚀 Features

- add path-based routing with pathRewrites config ([d8f8ce0](https://github.com/stacksjs/rpx/commit/d8f8ce0)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## 🐛 Bug Fixes

- chain pantry publish:commit calls for single-arg CLI ([d090369](https://github.com/stacksjs/rpx/commit/d090369)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- resolve typecheck errors ([63ba8e4](https://github.com/stacksjs/rpx/commit/63ba8e4)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- resolve typecheck errors ([26dde11](https://github.com/stacksjs/rpx/commit/26dde11)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## 🧹 Chores

- exclude .sh files from pickier lint until shell linter bugs are fixed ([0fb4305](https://github.com/stacksjs/rpx/commit/0fb4305)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- fix remaining shell lint warnings ([e30510c](https://github.com/stacksjs/rpx/commit/e30510c)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- fix shell lint warnings in scripts ([cefaf5d](https://github.com/stacksjs/rpx/commit/cefaf5d)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add publishConfig so "bun" condition resolves on npm installs ([aa6886e](https://github.com/stacksjs/rpx/commit/aa6886e)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- gitignore pantry directory ([a9858a2](https://github.com/stacksjs/rpx/commit/a9858a2)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- fix lint errors ([bf7e4bc](https://github.com/stacksjs/rpx/commit/bf7e4bc)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- update vscode config ([fc82e6c](https://github.com/stacksjs/rpx/commit/fc82e6c)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- fix lint errors ([5698c1c](https://github.com/stacksjs/rpx/commit/5698c1c)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- repo cleanup and modernization ([632f4ce](https://github.com/stacksjs/rpx/commit/632f4ce)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add git-hooks config ([ad60c2b](https://github.com/stacksjs/rpx/commit/ad60c2b)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- use Pantry action for publish-commit and add job dependencies ([13d78d3](https://github.com/stacksjs/rpx/commit/13d78d3)) _(by Chris <chrisbreuer93@gmail.com>)_
- fix better-dx version to ^0.2.7 ([244fc43](https://github.com/stacksjs/rpx/commit/244fc43)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- migrate to better-dx ([096e5eb](https://github.com/stacksjs/rpx/commit/096e5eb)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- update pantry lockfile ([cd45a3c](https://github.com/stacksjs/rpx/commit/cd45a3c)) _(by Chris <chrisbreuer93@gmail.com>)_
- pre-acquire sudo priveleges ([3c12f35](https://github.com/stacksjs/rpx/commit/3c12f35)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([6924cbe](https://github.com/stacksjs/rpx/commit/6924cbe)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([cbe07d1](https://github.com/stacksjs/rpx/commit/cbe07d1)) _(by Chris <chrisbreuer93@gmail.com>)_
- remove file ignores from pickier config ([1a1f3ed](https://github.com/stacksjs/rpx/commit/1a1f3ed)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add CLAUDE.md and CHANGELOG.md to pickier ignores ([bdd97bc](https://github.com/stacksjs/rpx/commit/bdd97bc)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- remove .pickierignore ([8bcc3ea](https://github.com/stacksjs/rpx/commit/8bcc3ea)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- enrich CLAUDE.md with detailed project context from README ([8a6eb04](https://github.com/stacksjs/rpx/commit/8a6eb04)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- update CLAUDE.md with project context and crosswind details ([7355f18](https://github.com/stacksjs/rpx/commit/7355f18)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add proper claude code guidelines ([f55c4d1](https://github.com/stacksjs/rpx/commit/f55c4d1)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- use pantry monorepo action instead of pantry-setup ([152c9df](https://github.com/stacksjs/rpx/commit/152c9df)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- ignore claude config in linter ([f931a57](https://github.com/stacksjs/rpx/commit/f931a57)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- add claude code guidelines ([e842f6d](https://github.com/stacksjs/rpx/commit/e842f6d)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([8702f7d](https://github.com/stacksjs/rpx/commit/8702f7d)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([f161a0b](https://github.com/stacksjs/rpx/commit/f161a0b)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([f04231a](https://github.com/stacksjs/rpx/commit/f04231a)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.1...v0.11.2)

## 🧹 Chores

- release v0.11.2 ([3186276](https://github.com/stacksjs/rpx/commit/3186276)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([066a131](https://github.com/stacksjs/rpx/commit/066a131)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([03d9ae1](https://github.com/stacksjs/rpx/commit/03d9ae1)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.1...HEAD)

## 🧹 Chores

- wip ([066a131](https://github.com/stacksjs/rpx/commit/066a131)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([03d9ae1](https://github.com/stacksjs/rpx/commit/03d9ae1)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.0...v0.11.1)

## 🧹 Chores

- release v0.11.1 ([7df22de](https://github.com/stacksjs/rpx/commit/7df22de)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([07c5cce](https://github.com/stacksjs/rpx/commit/07c5cce)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([afc9383](https://github.com/stacksjs/rpx/commit/afc9383)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([7900bc4](https://github.com/stacksjs/rpx/commit/7900bc4)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([00d9f82](https://github.com/stacksjs/rpx/commit/00d9f82)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([f09bca2](https://github.com/stacksjs/rpx/commit/f09bca2)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([de435de](https://github.com/stacksjs/rpx/commit/de435de)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([ae40be2](https://github.com/stacksjs/rpx/commit/ae40be2)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([eb71cbf](https://github.com/stacksjs/rpx/commit/eb71cbf)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([04e22ea](https://github.com/stacksjs/rpx/commit/04e22ea)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([e65a1bd](https://github.com/stacksjs/rpx/commit/e65a1bd)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- minor improvements ([556902d](https://github.com/stacksjs/rpx/commit/556902d)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([82f10df](https://github.com/stacksjs/rpx/commit/82f10df)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.11.0...HEAD)

## 🧹 Chores

- wip ([07c5cce](https://github.com/stacksjs/rpx/commit/07c5cce)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([afc9383](https://github.com/stacksjs/rpx/commit/afc9383)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([7900bc4](https://github.com/stacksjs/rpx/commit/7900bc4)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([00d9f82](https://github.com/stacksjs/rpx/commit/00d9f82)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([f09bca2](https://github.com/stacksjs/rpx/commit/f09bca2)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([de435de](https://github.com/stacksjs/rpx/commit/de435de)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([ae40be2](https://github.com/stacksjs/rpx/commit/ae40be2)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([eb71cbf](https://github.com/stacksjs/rpx/commit/eb71cbf)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([04e22ea](https://github.com/stacksjs/rpx/commit/04e22ea)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([e65a1bd](https://github.com/stacksjs/rpx/commit/e65a1bd)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- minor improvements ([556902d](https://github.com/stacksjs/rpx/commit/556902d)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([82f10df](https://github.com/stacksjs/rpx/commit/82f10df)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.10.0...v0.11.0)

## 🚀 Features

- add `regenerateUntrustedCerts` option ([d20da7f](https://github.com/stacksjs/rpx/commit/d20da7f))
- add initial vite plugin ([55dc0ff](https://github.com/stacksjs/rpx/commit/55dc0ff))
- support brew ([6815906](https://github.com/stacksjs/rpx/commit/6815906))
- add support for `changeOrigin` ([1c18ebf](https://github.com/stacksjs/rpx/commit/1c18ebf))
- add bun plugin ([dd4cbdd](https://github.com/stacksjs/rpx/commit/dd4cbdd))

## 🐛 Bug Fixes

- publish commit script ([dcad22d](https://github.com/stacksjs/rpx/commit/dcad22d))
- ensure consistent behavior in all environments ([1b49571](https://github.com/stacksjs/rpx/commit/1b49571))

## 📚 Documentation

- adjust config ([e630432](https://github.com/stacksjs/rpx/commit/e630432))
- add features & advanced sections ([bfca216](https://github.com/stacksjs/rpx/commit/bfca216))
- mention HMR usage in Vite ([4b9145c](https://github.com/stacksjs/rpx/commit/4b9145c))

## 🧹 Chores

- release v0.11.0 ([21fb710](https://github.com/stacksjs/rpx/commit/21fb710))
- **deps**: update all non-major dependencies (#1383) ([dc20c87](https://github.com/stacksjs/rpx/commit/dc20c87)) ([#1383](https://github.com/stacksjs/rpx/issues/1383), [#1383](https://github.com/stacksjs/rpx/issues/1383))
- wip ([2e4a195](https://github.com/stacksjs/rpx/commit/2e4a195))
- wip ([43d6ce2](https://github.com/stacksjs/rpx/commit/43d6ce2))
- wip ([e320d20](https://github.com/stacksjs/rpx/commit/e320d20))
- wip ([2da0e9f](https://github.com/stacksjs/rpx/commit/2da0e9f))
- wip ([7ab610a](https://github.com/stacksjs/rpx/commit/7ab610a))
- wip ([c52c190](https://github.com/stacksjs/rpx/commit/c52c190))
- wip ([8303cf4](https://github.com/stacksjs/rpx/commit/8303cf4))
- wip ([4ed24a7](https://github.com/stacksjs/rpx/commit/4ed24a7))
- wip ([2916005](https://github.com/stacksjs/rpx/commit/2916005))
- wip ([8fd62e4](https://github.com/stacksjs/rpx/commit/8fd62e4))
- update cover and og-image ([2565640](https://github.com/stacksjs/rpx/commit/2565640))
- **deps**: update all non-major dependencies (#41) ([068c46d](https://github.com/stacksjs/rpx/commit/068c46d)) ([#41](https://github.com/stacksjs/rpx/issues/41), [#41](https://github.com/stacksjs/rpx/issues/41))
- **deps**: update dependency @stacksjs/eslint-config to 4.14.0-beta.3 (#44) ([9820b57](https://github.com/stacksjs/rpx/commit/9820b57)) ([#44](https://github.com/stacksjs/rpx/issues/44), [#44](https://github.com/stacksjs/rpx/issues/44))
- **deps**: update dependency actions/checkout to v5.0.0 (#45) ([cefbeee](https://github.com/stacksjs/rpx/commit/cefbeee)) ([#45](https://github.com/stacksjs/rpx/issues/45), [#45](https://github.com/stacksjs/rpx/issues/45))
- **deps**: update dependency bunfig to 0.15.0 (#46) ([ef9dff0](https://github.com/stacksjs/rpx/commit/ef9dff0)) ([#46](https://github.com/stacksjs/rpx/issues/46), [#46](https://github.com/stacksjs/rpx/issues/46))
- **deps**: update all non-major dependencies (#50) ([66f0ede](https://github.com/stacksjs/rpx/commit/66f0ede)) ([#50](https://github.com/stacksjs/rpx/issues/50), [#50](https://github.com/stacksjs/rpx/issues/50))
- **deps**: update dependency buddy-bot to 0.9.7 (#48) ([01eeee4](https://github.com/stacksjs/rpx/commit/01eeee4)) ([#48](https://github.com/stacksjs/rpx/issues/48), [#48](https://github.com/stacksjs/rpx/issues/48))
- add clarity and improve logging ([fdb56a1](https://github.com/stacksjs/rpx/commit/fdb56a1))
- update tooling ([9cf45cf](https://github.com/stacksjs/rpx/commit/9cf45cf))
- **deps**: update all non-major dependencies (#40) ([26e17fc](https://github.com/stacksjs/rpx/commit/26e17fc)) ([#40](https://github.com/stacksjs/rpx/issues/40), [#40](https://github.com/stacksjs/rpx/issues/40))
- improve certificate handling ([a2a508e](https://github.com/stacksjs/rpx/commit/a2a508e))
- **deps**: update all non-major dependencies (#39) ([20d105c](https://github.com/stacksjs/rpx/commit/20d105c)) ([#39](https://github.com/stacksjs/rpx/issues/39), [#39](https://github.com/stacksjs/rpx/issues/39))
- housekeeping ([c15a182](https://github.com/stacksjs/rpx/commit/c15a182))
- several bun plugin updates ([865c37e](https://github.com/stacksjs/rpx/commit/865c37e))
- **deps**: update all non-major dependencies (#38) ([6bd4d95](https://github.com/stacksjs/rpx/commit/6bd4d95)) ([#38](https://github.com/stacksjs/rpx/issues/38), [#38](https://github.com/stacksjs/rpx/issues/38))
- remove unused logic ([8bf169f](https://github.com/stacksjs/rpx/commit/8bf169f))
- add more tests ([a00e547](https://github.com/stacksjs/rpx/commit/a00e547))
- adjust showcase page ([6199374](https://github.com/stacksjs/rpx/commit/6199374))
- add rpx shebang to package ([db0d5be](https://github.com/stacksjs/rpx/commit/db0d5be))
- improve meta images ([e6e99b1](https://github.com/stacksjs/rpx/commit/e6e99b1))
- adjust bin paths ([3f57222](https://github.com/stacksjs/rpx/commit/3f57222))
- lint ([38cef0c](https://github.com/stacksjs/rpx/commit/38cef0c))
- add root build script ([893c6c6](https://github.com/stacksjs/rpx/commit/893c6c6))
- resolve ci test failure ([dd96b1c](https://github.com/stacksjs/rpx/commit/dd96b1c))
- resolve typecheck ([65dec53](https://github.com/stacksjs/rpx/commit/65dec53))
- **deps**: update dependency bun-plugin-dtsx to ^0.21.12 (#36) ([e247ceb](https://github.com/stacksjs/rpx/commit/e247ceb)) ([#36](https://github.com/stacksjs/rpx/issues/36), [#36](https://github.com/stacksjs/rpx/issues/36))
- add test suite ([36a4b5f](https://github.com/stacksjs/rpx/commit/36a4b5f))
- restructure to workspaces ([497f50d](https://github.com/stacksjs/rpx/commit/497f50d))
- use `stacksjs/action-releaser` ([503ead6](https://github.com/stacksjs/rpx/commit/503ead6))
- resolve published type issue (#35) ([669c220](https://github.com/stacksjs/rpx/commit/669c220)) ([#35](https://github.com/stacksjs/rpx/issues/35), [#35](https://github.com/stacksjs/rpx/issues/35))
- **deps**: update all non-major dependencies (#32) ([60ed8b4](https://github.com/stacksjs/rpx/commit/60ed8b4)) ([#32](https://github.com/stacksjs/rpx/issues/32), [#32](https://github.com/stacksjs/rpx/issues/32))
- add zip and stargazers ([21075c0](https://github.com/stacksjs/rpx/commit/21075c0))
- **deps**: update all non-major dependencies (#29) ([dd14881](https://github.com/stacksjs/rpx/commit/dd14881)) ([#29](https://github.com/stacksjs/rpx/issues/29), [#29](https://github.com/stacksjs/rpx/issues/29))
- **deps**: update dependency unocss to v66 (#31) ([4b25776](https://github.com/stacksjs/rpx/commit/4b25776)) ([#31](https://github.com/stacksjs/rpx/issues/31), [#31](https://github.com/stacksjs/rpx/issues/31))
- add stacksjs/docs and cursor rules ([6b62c25](https://github.com/stacksjs/rpx/commit/6b62c25))
- enhance funding ([fb2bd8d](https://github.com/stacksjs/rpx/commit/fb2bd8d))
- **deps**: update all non-major dependencies (#28) ([ebe9e0e](https://github.com/stacksjs/rpx/commit/ebe9e0e)) ([#28](https://github.com/stacksjs/rpx/issues/28), [#28](https://github.com/stacksjs/rpx/issues/28))
- enhance postcard ([cd825ed](https://github.com/stacksjs/rpx/commit/cd825ed))
- add github funding info ([cfd1417](https://github.com/stacksjs/rpx/commit/cfd1417))
- **deps**: update all non-major dependencies (#27) ([f49c148](https://github.com/stacksjs/rpx/commit/f49c148)) ([#27](https://github.com/stacksjs/rpx/issues/27), [#27](https://github.com/stacksjs/rpx/issues/27))
- adjust readme ([f8cac17](https://github.com/stacksjs/rpx/commit/f8cac17))
- refactor to `logToConsole` ([c78d105](https://github.com/stacksjs/rpx/commit/c78d105))
- adjust link color ([94089f5](https://github.com/stacksjs/rpx/commit/94089f5))
- improve cli output spacing ([b199b2a](https://github.com/stacksjs/rpx/commit/b199b2a))

## 📄 Miscellaneous

- Merge pull request #57 from stacksjs/renovate/actions-checkout-6.x ([6c89390](https://github.com/stacksjs/rpx/commit/6c89390)) ([#57](https://github.com/stacksjs/rpx/issues/57), [#57](https://github.com/stacksjs/rpx/issues/57))
- Merge pull request #49 from stacksjs/buddy-bot/update-non-major-updates-1758782554781 ([2731dd9](https://github.com/stacksjs/rpx/commit/2731dd9)) ([#49](https://github.com/stacksjs/rpx/issues/49), [#49](https://github.com/stacksjs/rpx/issues/49))

## Contributors

- Adelino Ngomacha <adelinob335@gmail.com>
- Chris <chrisbreuer93@gmail.com>
- Joshua Kifer <joshua@moonlight.pm>
- cab-mikee <mike.cabz32@gmail.com>
- glennmichael123 <gtorregosa@gmail.com>
- renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>

[Compare changes](https://github.com/stacksjs/rpx/compare/v0.10.0...HEAD)

## 🚀 Features

- add `regenerateUntrustedCerts` option ([d20da7f](https://github.com/stacksjs/rpx/commit/d20da7f))
- add initial vite plugin ([55dc0ff](https://github.com/stacksjs/rpx/commit/55dc0ff))
- support brew ([6815906](https://github.com/stacksjs/rpx/commit/6815906))
- add support for `changeOrigin` ([1c18ebf](https://github.com/stacksjs/rpx/commit/1c18ebf))
- add bun plugin ([dd4cbdd](https://github.com/stacksjs/rpx/commit/dd4cbdd))

## 🐛 Bug Fixes

- publish commit script ([dcad22d](https://github.com/stacksjs/rpx/commit/dcad22d))
- ensure consistent behavior in all environments ([1b49571](https://github.com/stacksjs/rpx/commit/1b49571))

## 📚 Documentation

- adjust config ([e630432](https://github.com/stacksjs/rpx/commit/e630432))
- add features & advanced sections ([bfca216](https://github.com/stacksjs/rpx/commit/bfca216))
- mention HMR usage in Vite ([4b9145c](https://github.com/stacksjs/rpx/commit/4b9145c))

## 🧹 Chores

- **deps**: update all non-major dependencies (#1383) ([dc20c87](https://github.com/stacksjs/rpx/commit/dc20c87)) ([#1383](https://github.com/stacksjs/rpx/issues/1383), [#1383](https://github.com/stacksjs/rpx/issues/1383))
- wip ([2e4a195](https://github.com/stacksjs/rpx/commit/2e4a195))
- wip ([43d6ce2](https://github.com/stacksjs/rpx/commit/43d6ce2))
- wip ([e320d20](https://github.com/stacksjs/rpx/commit/e320d20))
- wip ([2da0e9f](https://github.com/stacksjs/rpx/commit/2da0e9f))
- wip ([7ab610a](https://github.com/stacksjs/rpx/commit/7ab610a))
- wip ([c52c190](https://github.com/stacksjs/rpx/commit/c52c190))
- wip ([8303cf4](https://github.com/stacksjs/rpx/commit/8303cf4))
- wip ([4ed24a7](https://github.com/stacksjs/rpx/commit/4ed24a7))
- wip ([2916005](https://github.com/stacksjs/rpx/commit/2916005))
- wip ([8fd62e4](https://github.com/stacksjs/rpx/commit/8fd62e4))
- update cover and og-image ([2565640](https://github.com/stacksjs/rpx/commit/2565640))
- **deps**: update all non-major dependencies (#41) ([068c46d](https://github.com/stacksjs/rpx/commit/068c46d)) ([#41](https://github.com/stacksjs/rpx/issues/41), [#41](https://github.com/stacksjs/rpx/issues/41))
- **deps**: update dependency @stacksjs/eslint-config to 4.14.0-beta.3 (#44) ([9820b57](https://github.com/stacksjs/rpx/commit/9820b57)) ([#44](https://github.com/stacksjs/rpx/issues/44), [#44](https://github.com/stacksjs/rpx/issues/44))
- **deps**: update dependency actions/checkout to v5.0.0 (#45) ([cefbeee](https://github.com/stacksjs/rpx/commit/cefbeee)) ([#45](https://github.com/stacksjs/rpx/issues/45), [#45](https://github.com/stacksjs/rpx/issues/45))
- **deps**: update dependency bunfig to 0.15.0 (#46) ([ef9dff0](https://github.com/stacksjs/rpx/commit/ef9dff0)) ([#46](https://github.com/stacksjs/rpx/issues/46), [#46](https://github.com/stacksjs/rpx/issues/46))
- **deps**: update all non-major dependencies (#50) ([66f0ede](https://github.com/stacksjs/rpx/commit/66f0ede)) ([#50](https://github.com/stacksjs/rpx/issues/50), [#50](https://github.com/stacksjs/rpx/issues/50))
- **deps**: update dependency buddy-bot to 0.9.7 (#48) ([01eeee4](https://github.com/stacksjs/rpx/commit/01eeee4)) ([#48](https://github.com/stacksjs/rpx/issues/48), [#48](https://github.com/stacksjs/rpx/issues/48))
- add clarity and improve logging ([fdb56a1](https://github.com/stacksjs/rpx/commit/fdb56a1))
- update tooling ([9cf45cf](https://github.com/stacksjs/rpx/commit/9cf45cf))
- **deps**: update all non-major dependencies (#40) ([26e17fc](https://github.com/stacksjs/rpx/commit/26e17fc)) ([#40](https://github.com/stacksjs/rpx/issues/40), [#40](https://github.com/stacksjs/rpx/issues/40))
- improve certificate handling ([a2a508e](https://github.com/stacksjs/rpx/commit/a2a508e))
- **deps**: update all non-major dependencies (#39) ([20d105c](https://github.com/stacksjs/rpx/commit/20d105c)) ([#39](https://github.com/stacksjs/rpx/issues/39), [#39](https://github.com/stacksjs/rpx/issues/39))
- housekeeping ([c15a182](https://github.com/stacksjs/rpx/commit/c15a182))
- several bun plugin updates ([865c37e](https://github.com/stacksjs/rpx/commit/865c37e))
- **deps**: update all non-major dependencies (#38) ([6bd4d95](https://github.com/stacksjs/rpx/commit/6bd4d95)) ([#38](https://github.com/stacksjs/rpx/issues/38), [#38](https://github.com/stacksjs/rpx/issues/38))
- remove unused logic ([8bf169f](https://github.com/stacksjs/rpx/commit/8bf169f))
- add more tests ([a00e547](https://github.com/stacksjs/rpx/commit/a00e547))
- adjust showcase page ([6199374](https://github.com/stacksjs/rpx/commit/6199374))
- add rpx shebang to package ([db0d5be](https://github.com/stacksjs/rpx/commit/db0d5be))
- improve meta images ([e6e99b1](https://github.com/stacksjs/rpx/commit/e6e99b1))
- adjust bin paths ([3f57222](https://github.com/stacksjs/rpx/commit/3f57222))
- lint ([38cef0c](https://github.com/stacksjs/rpx/commit/38cef0c))
- add root build script ([893c6c6](https://github.com/stacksjs/rpx/commit/893c6c6))
- resolve ci test failure ([dd96b1c](https://github.com/stacksjs/rpx/commit/dd96b1c))
- resolve typecheck ([65dec53](https://github.com/stacksjs/rpx/commit/65dec53))
- **deps**: update dependency bun-plugin-dtsx to ^0.21.12 (#36) ([e247ceb](https://github.com/stacksjs/rpx/commit/e247ceb)) ([#36](https://github.com/stacksjs/rpx/issues/36), [#36](https://github.com/stacksjs/rpx/issues/36))
- add test suite ([36a4b5f](https://github.com/stacksjs/rpx/commit/36a4b5f))
- restructure to workspaces ([497f50d](https://github.com/stacksjs/rpx/commit/497f50d))
- use `stacksjs/action-releaser` ([503ead6](https://github.com/stacksjs/rpx/commit/503ead6))
- resolve published type issue (#35) ([669c220](https://github.com/stacksjs/rpx/commit/669c220)) ([#35](https://github.com/stacksjs/rpx/issues/35), [#35](https://github.com/stacksjs/rpx/issues/35))
- **deps**: update all non-major dependencies (#32) ([60ed8b4](https://github.com/stacksjs/rpx/commit/60ed8b4)) ([#32](https://github.com/stacksjs/rpx/issues/32), [#32](https://github.com/stacksjs/rpx/issues/32))
- add zip and stargazers ([21075c0](https://github.com/stacksjs/rpx/commit/21075c0))
- **deps**: update all non-major dependencies (#29) ([dd14881](https://github.com/stacksjs/rpx/commit/dd14881)) ([#29](https://github.com/stacksjs/rpx/issues/29), [#29](https://github.com/stacksjs/rpx/issues/29))
- **deps**: update dependency unocss to v66 (#31) ([4b25776](https://github.com/stacksjs/rpx/commit/4b25776)) ([#31](https://github.com/stacksjs/rpx/issues/31), [#31](https://github.com/stacksjs/rpx/issues/31))
- add stacksjs/docs and cursor rules ([6b62c25](https://github.com/stacksjs/rpx/commit/6b62c25))
- enhance funding ([fb2bd8d](https://github.com/stacksjs/rpx/commit/fb2bd8d))
- **deps**: update all non-major dependencies (#28) ([ebe9e0e](https://github.com/stacksjs/rpx/commit/ebe9e0e)) ([#28](https://github.com/stacksjs/rpx/issues/28), [#28](https://github.com/stacksjs/rpx/issues/28))
- enhance postcard ([cd825ed](https://github.com/stacksjs/rpx/commit/cd825ed))
- add github funding info ([cfd1417](https://github.com/stacksjs/rpx/commit/cfd1417))
- **deps**: update all non-major dependencies (#27) ([f49c148](https://github.com/stacksjs/rpx/commit/f49c148)) ([#27](https://github.com/stacksjs/rpx/issues/27), [#27](https://github.com/stacksjs/rpx/issues/27))
- adjust readme ([f8cac17](https://github.com/stacksjs/rpx/commit/f8cac17))
- refactor to `logToConsole` ([c78d105](https://github.com/stacksjs/rpx/commit/c78d105))
- adjust link color ([94089f5](https://github.com/stacksjs/rpx/commit/94089f5))
- improve cli output spacing ([b199b2a](https://github.com/stacksjs/rpx/commit/b199b2a))

## 📄 Miscellaneous

- Merge pull request #57 from stacksjs/renovate/actions-checkout-6.x ([6c89390](https://github.com/stacksjs/rpx/commit/6c89390)) ([#57](https://github.com/stacksjs/rpx/issues/57), [#57](https://github.com/stacksjs/rpx/issues/57))
- Merge pull request #49 from stacksjs/buddy-bot/update-non-major-updates-1758782554781 ([2731dd9](https://github.com/stacksjs/rpx/commit/2731dd9)) ([#49](https://github.com/stacksjs/rpx/issues/49), [#49](https://github.com/stacksjs/rpx/issues/49))

## Contributors

- Adelino Ngomacha <adelinob335@gmail.com>
- Chris <chrisbreuer93@gmail.com>
- Joshua Kifer <joshua@moonlight.pm>
- cab-mikee <mike.cabz32@gmail.com>
- glennmichael123 <gtorregosa@gmail.com>
- renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>

## v0.9.1...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.9.1...main)

## 🚀 Enhancements

- Add start option ([6ce8217](https://github.com/stacksjs/rpx/commit/6ce8217))
- **ci:** Add `publish-commit` workflow ([ac87fba](https://github.com/stacksjs/rpx/commit/ac87fba))

## 📖 Documentation

- Update unocss ([374424a](https://github.com/stacksjs/rpx/commit/374424a))
- Add analytics ([6ee18ef](https://github.com/stacksjs/rpx/commit/6ee18ef))
- Update intro, usage and install ([847c33e](https://github.com/stacksjs/rpx/commit/847c33e))
- Enhance install docs ([8a1415a](https://github.com/stacksjs/rpx/commit/8a1415a))
- Enhance docs context ([3475b27](https://github.com/stacksjs/rpx/commit/3475b27))
- Enhance docs config ([0f95a37](https://github.com/stacksjs/rpx/commit/0f95a37))
- Improve docs config ([040ab86](https://github.com/stacksjs/rpx/commit/040ab86))
- Update install section ([ed08896](https://github.com/stacksjs/rpx/commit/ed08896))
- Add doc blocks ([401f2df](https://github.com/stacksjs/rpx/commit/401f2df))
- Adjust keywords ([33962ae](https://github.com/stacksjs/rpx/commit/33962ae))
- Adjust code theme ([3e8244e](https://github.com/stacksjs/rpx/commit/3e8244e))
- Improve showcase ([1340e58](https://github.com/stacksjs/rpx/commit/1340e58))
- Improve showcase ([6c5566e](https://github.com/stacksjs/rpx/commit/6c5566e))
- Improve sponsor docs ([c872a22](https://github.com/stacksjs/rpx/commit/c872a22))
- Adjust title ([f001b98](https://github.com/stacksjs/rpx/commit/f001b98))

## 🏡 Chore

- Enhance team css ([4680bf8](https://github.com/stacksjs/rpx/commit/4680bf8))
- Enahnce css ([2252a82](https://github.com/stacksjs/rpx/commit/2252a82))
- Enhance team description ([bc85d49](https://github.com/stacksjs/rpx/commit/bc85d49))
- Minor updates ([53d4957](https://github.com/stacksjs/rpx/commit/53d4957))
- Update readme ([7092c72](https://github.com/stacksjs/rpx/commit/7092c72))
- Add bunfig ([eb129dd](https://github.com/stacksjs/rpx/commit/eb129dd))
- Revert unconfig ([7ae9314](https://github.com/stacksjs/rpx/commit/7ae9314))
- Adjust renovate config ([fc109ec](https://github.com/stacksjs/rpx/commit/fc109ec))
- Update eslint ([87d9090](https://github.com/stacksjs/rpx/commit/87d9090))
- Improve sponsor.md ([771089a](https://github.com/stacksjs/rpx/commit/771089a))
- Add dev deps ([b7599ea](https://github.com/stacksjs/rpx/commit/b7599ea))
- Lint ([db1f1de](https://github.com/stacksjs/rpx/commit/db1f1de))
- Adjust lockfile name ([54dc1d2](https://github.com/stacksjs/rpx/commit/54dc1d2))
- Update bun ([b564405](https://github.com/stacksjs/rpx/commit/b564405))
- Improve ctrl c exit handling ([22acca6](https://github.com/stacksjs/rpx/commit/22acca6))
- Update eslint config ([a9c0a78](https://github.com/stacksjs/rpx/commit/a9c0a78))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))
- Cab-mikee ([@cab-mikee](http://github.com/cab-mikee))

## v0.9.0...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.9.0...main)

## 🏡 Chore

- Update bun version ([13d6955](https://github.com/stacksjs/rpx/commit/13d6955))
- Improve node support ([bba6f59](https://github.com/stacksjs/rpx/commit/bba6f59))
- Remove include option ([631c382](https://github.com/stacksjs/rpx/commit/631c382))
- Lint ([67d36c8](https://github.com/stacksjs/rpx/commit/67d36c8))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.8.1...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.8.1...main)

## 🩹 Fixes

- Properly utilize cleanup ([2128973](https://github.com/stacksjs/rpx/commit/2128973))

## 🏡 Chore

- Config changes ([51d56d2](https://github.com/stacksjs/rpx/commit/51d56d2))
- Minor adjustments ([5d81278](https://github.com/stacksjs/rpx/commit/5d81278))
- Update tlsx ([31581b8](https://github.com/stacksjs/rpx/commit/31581b8))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))
- Cab-mikee ([@cab-mikee](http://github.com/cab-mikee))

## v0.8.0...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.8.0...main)

## 🏡 Chore

- Update eslint ([ac666c7](https://github.com/stacksjs/rpx/commit/ac666c7))
- Enhance docs ([05f937b](https://github.com/stacksjs/rpx/commit/05f937b))
- Enhance docs ([ce6ee4b](https://github.com/stacksjs/rpx/commit/ce6ee4b))
- Added iconify-json/carbon ([5fe085d](https://github.com/stacksjs/rpx/commit/5fe085d))
- Change unocss version ([c9d2481](https://github.com/stacksjs/rpx/commit/c9d2481))
- Enhance contributor content ([1a80f1f](https://github.com/stacksjs/rpx/commit/1a80f1f))
- Readme and lint  changes ([b91147d](https://github.com/stacksjs/rpx/commit/b91147d))
- Enhance config ([0892893](https://github.com/stacksjs/rpx/commit/0892893))
- Add bun lock text file ([f3a4fc9](https://github.com/stacksjs/rpx/commit/f3a4fc9))
- Build for node ([303473b](https://github.com/stacksjs/rpx/commit/303473b))
- Use only dev deps ([d1b7c9d](https://github.com/stacksjs/rpx/commit/d1b7c9d))
- Lint ([4b6b191](https://github.com/stacksjs/rpx/commit/4b6b191))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))
- Cab-mikee ([@cab-mikee](http://github.com/cab-mikee))

## v0.7.1...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.7.1...main)

## 🚀 Enhancements

- Allow for cleaning up certificates ([a22b7d7](https://github.com/stacksjs/rpx/commit/a22b7d7))

## 🏡 Chore

- Update bun ([434a163](https://github.com/stacksjs/rpx/commit/434a163))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.7.0...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.7.0...main)

## 🩹 Fixes

- Properly pass vitePluginUsage ([f5b520b](https://github.com/stacksjs/rpx/commit/f5b520b))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.6.5...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.6.5...main)

## 🚀 Enhancements

- Allow for vite plugin usage ([64d7852](https://github.com/stacksjs/rpx/commit/64d7852))

## 🏡 Chore

- Docs updates ([5672ee8](https://github.com/stacksjs/rpx/commit/5672ee8))
- Docs updates ([79ce3c6](https://github.com/stacksjs/rpx/commit/79ce3c6))
- Add default docs theme ([eadc187](https://github.com/stacksjs/rpx/commit/eadc187))
- Wip ([a8566e0](https://github.com/stacksjs/rpx/commit/a8566e0))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.6.4...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.6.4...main)

## 🏡 Chore

- Update tlsx ([b5f1fc8](https://github.com/stacksjs/rpx/commit/b5f1fc8))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.6.3...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.6.3...main)

## 🏡 Chore

- Remove ununsed import ([3facd5f](https://github.com/stacksjs/rpx/commit/3facd5f))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.6.2...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.6.2...main)

## 🩹 Fixes

- Paths after splitting ([bb64b43](https://github.com/stacksjs/rpx/commit/bb64b43))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.6.1...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.6.1...main)

## 🏡 Chore

- Add splitting to build ([e74cdaf](https://github.com/stacksjs/rpx/commit/e74cdaf))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.6.0...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.6.0...main)

## 🏡 Chore

- Update readme examples ([4284e7e](https://github.com/stacksjs/rpx/commit/4284e7e))
- Minify build ([a00f9e6](https://github.com/stacksjs/rpx/commit/a00f9e6))
- Add bun options ([96bbef6](https://github.com/stacksjs/rpx/commit/96bbef6))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.5.1...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.5.1...main)

## 🚀 Enhancements

- Add cleanUrls option ([52ab5f8](https://github.com/stacksjs/rpx/commit/52ab5f8))

## 🏡 Chore

- Add eslint comments ([cd13a99](https://github.com/stacksjs/rpx/commit/cd13a99))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.5.0...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.5.0...main)

## 🏡 Chore

- Move some functionality to utils ([5d1effc](https://github.com/stacksjs/rpx/commit/5d1effc))
- Adjust sudo handling ([dd194be](https://github.com/stacksjs/rpx/commit/dd194be))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.4.1...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.4.1...main)

## 🏡 Chore

- Wip ([022f58e](https://github.com/stacksjs/rpx/commit/022f58e))
- Several improvements ([1e6266c](https://github.com/stacksjs/rpx/commit/1e6266c))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.4.0...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.4.0...main)

## 🏡 Chore

- Update readme ([08e61e8](https://github.com/stacksjs/rpx/commit/08e61e8))
- Ensure verbose is configurable ([0c2bb22](https://github.com/stacksjs/rpx/commit/0c2bb22))
- Add default export ([c064d8d](https://github.com/stacksjs/rpx/commit/c064d8d))
- Ensure verbose is false by default ([ee341b2](https://github.com/stacksjs/rpx/commit/ee341b2))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.3.1...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.3.1...main)

## 🚀 Enhancements

- Ensure multiple proxies work ([7420091](https://github.com/stacksjs/rpx/commit/7420091))

## 🩹 Fixes

- Ensure /etc/hosts is cleaned if configured ([501027c](https://github.com/stacksjs/rpx/commit/501027c))

## 🏡 Chore

- Several updates ([b519c5b](https://github.com/stacksjs/rpx/commit/b519c5b))
- Lint ([c47d212](https://github.com/stacksjs/rpx/commit/c47d212))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.3.0...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.3.0...main)

## 🏡 Chore

- Adjust readme ([8fd4f68](https://github.com/stacksjs/rpx/commit/8fd4f68))
- Some cleanup ([d8bf326](https://github.com/stacksjs/rpx/commit/d8bf326))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.2.0...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.2.0...main)

## 🚀 Enhancements

- /etc/hosts management ([53c930f](https://github.com/stacksjs/rpx/commit/53c930f))

## 🏡 Chore

- Update tlsx ([562613d](https://github.com/stacksjs/rpx/commit/562613d))
- Improve httpsConfig handling ([5d62350](https://github.com/stacksjs/rpx/commit/5d62350))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.1.1...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.1.1...main)

## 🚀 Enhancements

- Allow for `https` boolean ([6153960](https://github.com/stacksjs/rpx/commit/6153960))

## 🏡 Chore

- Export cleanup ([5565a04](https://github.com/stacksjs/rpx/commit/5565a04))
- Reset tests ([a758d40](https://github.com/stacksjs/rpx/commit/a758d40))
- Update readme ([10bdade](https://github.com/stacksjs/rpx/commit/10bdade))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.1.0...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.1.0...main)

## 🚀 Enhancements

- Attach binaries ([a2453d1](https://github.com/stacksjs/rpx/commit/a2453d1))
- Auto generate ssl certs ([7f50167](https://github.com/stacksjs/rpx/commit/7f50167))

## 🏡 Chore

- Adjust lint:fix ([bfb06a4](https://github.com/stacksjs/rpx/commit/bfb06a4))
- Add stacks/biome-config ([553492b](https://github.com/stacksjs/rpx/commit/553492b))
- Add test to handle whether port 80 is in use ([b0c494c](https://github.com/stacksjs/rpx/commit/b0c494c))
- Adjust readme ([92e5fa2](https://github.com/stacksjs/rpx/commit/92e5fa2))
- Adjust cover ([d1fcac8](https://github.com/stacksjs/rpx/commit/d1fcac8))
- Adjust readme ([ecd9b5c](https://github.com/stacksjs/rpx/commit/ecd9b5c))
- Wip ([2ab3250](https://github.com/stacksjs/rpx/commit/2ab3250))
- Several improvements ([f33d379](https://github.com/stacksjs/rpx/commit/f33d379))
- Housekeeping ([1cdf696](https://github.com/stacksjs/rpx/commit/1cdf696))
- Core refactor ([8996c0c](https://github.com/stacksjs/rpx/commit/8996c0c))
- Get https to work ([4782f43](https://github.com/stacksjs/rpx/commit/4782f43))
- Resolve type errors ([4e30d5d](https://github.com/stacksjs/rpx/commit/4e30d5d))
- Lint ([1529f60](https://github.com/stacksjs/rpx/commit/1529f60))
- Adjust vscode settings ([c095ad1](https://github.com/stacksjs/rpx/commit/c095ad1))

## ❤️ Contributors

- Chris ([@chrisbbreuer](http://github.com/chrisbbreuer))

## v0.0.1...main

[compare changes](https://github.com/stacksjs/rpx/compare/v0.0.1...main)

## 🏡 Chore

- Wip ([c5e31d5](https://github.com/stacksjs/rpx/commit/c5e31d5))
- Wip ([6020df1](https://github.com/stacksjs/rpx/commit/6020df1))
- Wip ([be3dde1](https://github.com/stacksjs/rpx/commit/be3dde1))
- Wip ([e9e0feb](https://github.com/stacksjs/rpx/commit/e9e0feb))
- Wip ([383854c](https://github.com/stacksjs/rpx/commit/383854c))
- Wip ([363445b](https://github.com/stacksjs/rpx/commit/363445b))
- Add `rp` ([beced3c](https://github.com/stacksjs/rpx/commit/beced3c))
- Wip ([99cf0df](https://github.com/stacksjs/rpx/commit/99cf0df))
- Wip ([c9341a4](https://github.com/stacksjs/rpx/commit/c9341a4))
- Use `bun publish` ([6f6ae9d](https://github.com/stacksjs/rpx/commit/6f6ae9d))
- Add tests ([da19c51](https://github.com/stacksjs/rpx/commit/da19c51))
- Ignore docs cache ([81f2296](https://github.com/stacksjs/rpx/commit/81f2296))
- Use bunx ([ec65717](https://github.com/stacksjs/rpx/commit/ec65717))
- Adjust examples ([d4745fc](https://github.com/stacksjs/rpx/commit/d4745fc))
- Adjust build process ([1e5c63c](https://github.com/stacksjs/rpx/commit/1e5c63c))
- Remove postcompile ([52a9bc6](https://github.com/stacksjs/rpx/commit/52a9bc6))
- Remove lint:fix-unsafe ([91ad947](https://github.com/stacksjs/rpx/commit/91ad947))

## ❤️ Contributors

- Chris <chrisbreuer93@gmail.com>

## ...main

## 🏡 Chore

- Initial commit ([beb4d96](https://github.com/stacksjs/rpx/commit/beb4d96))
- Wip ([8e3fce6](https://github.com/stacksjs/rpx/commit/8e3fce6))
- Wip ([bbb6783](https://github.com/stacksjs/rpx/commit/bbb6783))
- Wip ([2cfb363](https://github.com/stacksjs/rpx/commit/2cfb363))
- Wip ([6bb85ac](https://github.com/stacksjs/rpx/commit/6bb85ac))
- Wip ([602c9e1](https://github.com/stacksjs/rpx/commit/602c9e1))
- Wip ([5986105](https://github.com/stacksjs/rpx/commit/5986105))
- Wip ([c2bfec6](https://github.com/stacksjs/rpx/commit/c2bfec6))
- Wip ([454dd58](https://github.com/stacksjs/rpx/commit/454dd58))
- Wip ([b55ae41](https://github.com/stacksjs/rpx/commit/b55ae41))
- Wip ([e2f1350](https://github.com/stacksjs/rpx/commit/e2f1350))
- Wip ([61b2aa5](https://github.com/stacksjs/rpx/commit/61b2aa5))
- Wip ([a80283b](https://github.com/stacksjs/rpx/commit/a80283b))
- Wip ([97b9b16](https://github.com/stacksjs/rpx/commit/97b9b16))
- Wip ([fc8d633](https://github.com/stacksjs/rpx/commit/fc8d633))
- Wip ([e924f9c](https://github.com/stacksjs/rpx/commit/e924f9c))
- Wip ([249e8fa](https://github.com/stacksjs/rpx/commit/249e8fa))
- Wip ([1045bb1](https://github.com/stacksjs/rpx/commit/1045bb1))
- Wip ([c0a8bad](https://github.com/stacksjs/rpx/commit/c0a8bad))
- Wip ([f28b118](https://github.com/stacksjs/rpx/commit/f28b118))
- Wip ([712a5bf](https://github.com/stacksjs/rpx/commit/712a5bf))
- Wip ([2786e8d](https://github.com/stacksjs/rpx/commit/2786e8d))
- Wip ([1290366](https://github.com/stacksjs/rpx/commit/1290366))
- Wip ([030a8b7](https://github.com/stacksjs/rpx/commit/030a8b7))
- Wip ([2116f75](https://github.com/stacksjs/rpx/commit/2116f75))
- Wip ([5352f7a](https://github.com/stacksjs/rpx/commit/5352f7a))
- Wip ([1b99dd0](https://github.com/stacksjs/rpx/commit/1b99dd0))

## ❤️ Contributors

- Chris <chrisbreuer93@gmail.com>
