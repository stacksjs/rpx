import type { SingleProxyConfig } from '@stacksjs/rpx'
import type { VitePluginRpxOptions } from './types'
import { constants as fsConstants } from 'node:fs'
import * as fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as process from 'node:process'
import { httpsConfig } from '@stacksjs/rpx'

export function getDefaultSSLConfig(): { caCertPath: string, certPath: string, keyPath: string } {
  return {
    caCertPath: path.join(os.homedir(), '.stacks', 'ssl', `stacks.localhost.ca.crt`),
    certPath: path.join(os.homedir(), '.stacks', 'ssl', `stacks.localhost.crt`),
    keyPath: path.join(os.homedir(), '.stacks', 'ssl', `stacks.localhost.crt.key`),
  }
}

export function getHostsFilePath(): string {
  return process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
    : '/etc/hosts'
}

/** Check whether the current process can write the system hosts file without touching its mtime. */
export async function isHostsFileWritable(): Promise<boolean> {
  try {
    await fsp.access(getHostsFilePath(), fsConstants.W_OK)
    return true
  }
  catch {
    return false
  }
}

export function buildConfig(options: VitePluginRpxOptions, serverUrl?: string): SingleProxyConfig {
  const from = serverUrl || 'localhost:5173'
  const to = options.domain || 'rpx.localhost'

  const resolvedHttps = options.https === true
    ? httpsConfig({ ...options, to })
    : (options.https && typeof options.https === 'object')
        ? httpsConfig({ ...options, to, https: options.https })
        : false

  return {
    from,
    to,
    https: resolvedHttps,
    cleanup: options.cleanup ?? { hosts: true, certs: false },
    cleanUrls: options.cleanUrls ?? false,
    changeOrigin: options.changeOrigin ?? false,
    regenerateUntrustedCerts: options.regenerateUntrustedCerts ?? false,
    vitePluginUsage: true,
    verbose: options.verbose ?? false,
  }
}
