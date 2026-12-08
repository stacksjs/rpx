import type { ProxyConfig } from './types'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import * as process from 'node:process'
import { loadConfig } from 'bunfig'

export const defaultConfig: ProxyConfig = {
  from: 'localhost:5173',
  to: 'stacks.localhost',
  cleanUrls: false,
  https: {
    basePath: '',
    caCertPath: join(homedir(), '.stacks', 'ssl', `stacks.localhost.ca.crt`),
    certPath: join(homedir(), '.stacks', 'ssl', `stacks.localhost.crt`),
    keyPath: join(homedir(), '.stacks', 'ssl', `stacks.localhost.crt.key`),
  },
  cleanup: {
    certs: false,
    hosts: false,
  },
  vitePluginUsage: false,
  verbose: true,
  changeOrigin: false,
  /**
   * If true, will regenerate and re-trust certs that exist but are not trusted by the system.
   * If false, will use the existing cert even if not trusted (may result in browser warnings).
   */
  regenerateUntrustedCerts: true,
}

// Lazy-loaded config cached per working directory (avoids top-level await for `bun --compile`).
const _configCache = new Map<string, ProxyConfig>()

function cloneConfig(cfg: ProxyConfig): ProxyConfig {
  try {
    return structuredClone(cfg)
  }
  catch {
    return {
      ...cfg,
      https: typeof cfg.https === 'object' && cfg.https ? { ...cfg.https } : cfg.https,
      cleanup: typeof cfg.cleanup === 'object' && cfg.cleanup ? { ...cfg.cleanup } : cfg.cleanup,
    }
  }
}

export function clearConfigCache(cwd?: string): void {
  if (cwd === undefined) {
    _configCache.clear()
    return
  }
  _configCache.delete(resolve(cwd))
}

export async function getConfig(cwd: string = process.cwd()): Promise<ProxyConfig> {
  const resolvedCwd = resolve(cwd)
  const cached = _configCache.get(resolvedCwd)
  if (cached)
    return cloneConfig(cached)

  const loaded = await loadConfig({
    name: 'rpx',
    cwd: resolvedCwd,
    defaultConfig,
  })
  _configCache.set(resolvedCwd, loaded)
  return cloneConfig(loaded)
}

// For backwards compatibility - synchronous access with default fallback
export const config: ProxyConfig = defaultConfig
