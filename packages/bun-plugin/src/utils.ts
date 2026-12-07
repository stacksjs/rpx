import type { TlsConfig } from '@stacksjs/rpx'
import type { SudoCheckOptions } from './types'
import { execFile } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import * as fsp from 'node:fs/promises'
import path from 'node:path'
import * as process from 'node:process'
import { promisify } from 'node:util'
import { checkExistingCertificates, checkHosts, httpsConfig } from '@stacksjs/rpx'

export const execFileAsync: typeof execFile.__promisify__ = promisify(execFile)

/**
 * Sanitize an npm package name (including scoped names like `@stacksjs/my-app`)
 * into a valid single DNS hostname label.
 */
export function sanitizeDomainLabel(packageName: string): string {
  const cleaned = packageName
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '')
  return cleaned || 'app'
}

/**
 * Resolve `https` plugin option while preserving any custom `TlsConfig` fields
 * provided by the caller.
 */
export function resolvePluginHttps(https: boolean | Partial<TlsConfig> | undefined, domain: string): false | TlsConfig {
  if (!https)
    return false
  if (https === true)
    return httpsConfig({ to: domain })
  return {
    ...httpsConfig({ to: domain }),
    ...https,
  }
}

export function getHostsFilePath(): string {
  return process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
    : '/etc/hosts'
}

/** Check whether the current process can write the hosts file without mutating its mtime. */
export async function isHostsFileWritable(): Promise<boolean> {
  try {
    await fsp.access(getHostsFilePath(), fsConstants.W_OK)
    return true
  }
  catch {
    return false
  }
}

/**
 * Check if the operation requires sudo access
 */
export async function needsSudoAccess(options: SudoCheckOptions): Promise<boolean> {
  try {
    // Check if we need to generate certificates
    if (options.https) {
      const existingCerts = await checkExistingCertificates({
        to: options.domain,
        https: resolvePluginHttps(options.https, options.domain),
        verbose: options.verbose,
      })

      if (!existingCerts) {
        return true
      }
    }

    // Check if we need to modify hosts file without touching /etc/hosts mtime
    if (!options.domain.includes('localhost') && !options.domain.includes('127.0.0.1')) {
      const hostsExist = await checkHosts([options.domain], options.verbose)
      if (!hostsExist[0]) {
        return !(await isHostsFileWritable())
      }
    }

    return false
  }
  catch (error) {
    // If we can't check, don't assume we need sudo
    if (options.verbose)
      console.error('Error checking sudo requirements:', error)

    return false
  }
}
