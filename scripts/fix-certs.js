#!/usr/bin/env bun

/**
 * RPX Certificate Trust Helper
 * This script automates the process of trusting RPX Root CA certificates.
 * Run with: bun scripts/fix-certs.js
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

// Colors for terminal output
const colors = {
  reset: '\x1B[0m',
  red: '\x1B[31m',
  green: '\x1B[32m',
  yellow: '\x1B[33m',
  blue: '\x1B[34m',
  cyan: '\x1B[36m',
  bold: '\x1B[1m',
}

console.log(`${colors.blue}${colors.bold}===== RPX Certificate Trust Helper =====${colors.reset}`)
console.log(`${colors.cyan}This utility will help you trust the RPX development Root CA certificates${colors.reset}`)

// Find SSL directory and certificates
const sslDir = path.join(os.homedir(), '.stacks', 'ssl')

if (!fs.existsSync(sslDir)) {
  console.error(`${colors.red}Error: SSL directory not found at ${sslDir}${colors.reset}`)
  console.error(`${colors.yellow}Have you run 'rpx start' at least once to generate certificates?${colors.reset}`)
  process.exit(1)
}

// Find all certificate files (include singleton rpx-root-ca.crt as well as legacy *.ca.crt)
const files = fs.readdirSync(sslDir)
const isCaCertFile = file => file === 'rpx-root-ca.crt' || file.endsWith('.ca.crt')
const caCerts = files.filter(isCaCertFile)
const serverCerts = files.filter(file => file.endsWith('.crt') && !isCaCertFile(file))

if (caCerts.length === 0) {
  console.error(`${colors.red}No Root CA certificates (rpx-root-ca.crt or *.ca.crt) found in ${sslDir}${colors.reset}`)
  console.error(`${colors.yellow}Please run 'rpx start' first to generate certificates${colors.reset}`)
  process.exit(1)
}

console.log(`${colors.green}Found these certificates:${colors.reset}`)
console.log(`${colors.blue}CA Certificates:${colors.reset}`)
caCerts.forEach(cert => console.log(`- ${colors.green}${cert}${colors.reset}`))
if (serverCerts.length > 0) {
  console.log(`${colors.blue}Server Certificates (trusted automatically via their CA):${colors.reset}`)
  serverCerts.forEach(cert => console.log(`- ${colors.green}${cert}${colors.reset}`))
}

// Trust ONLY Root CA certificates based on platform (leaf server certs inherit trust)
const platform = os.platform()
console.log(`\n${colors.blue}${colors.bold}Trusting CA certificates on ${platform}...${colors.reset}`)

try {
  let succeeded = 0
  let failed = 0

  if (platform === 'darwin') {
    const loginKeychain = path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db')
    console.log(`${colors.yellow}This may prompt for your password...${colors.reset}`)

    for (const cert of caCerts) {
      const certPath = path.join(sslDir, cert)
      console.log(`${colors.blue}Trusting CA certificate: ${cert}${colors.reset}`)

      try {
        execFileSync('sudo', ['security', 'add-trusted-cert', '-d', '-r', 'trustRoot', '-k', '/Library/Keychains/System.keychain', certPath], { stdio: 'inherit' })
        execFileSync('security', ['add-trusted-cert', '-d', '-r', 'trustRoot', '-k', loginKeychain, certPath], { stdio: 'inherit' })
        console.log(`${colors.green}Successfully trusted CA certificate: ${cert}${colors.reset}`)
        succeeded++
      }
      catch (error) {
        failed++
        console.error(`${colors.red}Failed to trust CA certificate: ${cert}${colors.reset}`)
        console.error(error instanceof Error ? error.message : String(error))
      }
    }
  }
  else if (platform === 'linux') {
    console.log(`${colors.yellow}This may prompt for your password...${colors.reset}`)

    const hasUpdateCaTrust = fs.existsSync('/usr/bin/update-ca-trust') || fs.existsSync('/sbin/update-ca-trust')
    const certDir = hasUpdateCaTrust ? '/etc/pki/ca-trust/source/anchors' : '/usr/local/share/ca-certificates/rpx'
    execFileSync('sudo', ['mkdir', '-p', certDir], { stdio: 'inherit' })

    for (const cert of caCerts) {
      const certPath = path.join(sslDir, cert)
      console.log(`${colors.blue}Installing CA certificate: ${cert}${colors.reset}`)
      execFileSync('sudo', ['cp', certPath, path.join(certDir, cert)], { stdio: 'inherit' })
      succeeded++
    }

    console.log(`${colors.blue}Updating CA certificates...${colors.reset}`)
    if (hasUpdateCaTrust)
      execFileSync('sudo', ['update-ca-trust', 'extract'], { stdio: 'inherit' })
    else
      execFileSync('sudo', ['update-ca-certificates'], { stdio: 'inherit' })
    console.log(`${colors.green}Successfully installed CA certificates${colors.reset}`)
  }
  else if (platform === 'win32') {
    console.log(`${colors.yellow}This requires administrator privileges...${colors.reset}`)

    for (const cert of caCerts) {
      const certPath = path.join(sslDir, cert)
      console.log(`${colors.blue}Trusting CA certificate: ${cert}${colors.reset}`)

      try {
        // Use certutil directly with argv array — no temporary PowerShell script or string interpolation.
        execFileSync('certutil', ['-addstore', '-f', 'ROOT', certPath], { stdio: 'inherit' })
        console.log(`${colors.green}Successfully trusted CA certificate: ${cert}${colors.reset}`)
        succeeded++
      }
      catch (error) {
        failed++
        console.error(`${colors.red}Failed to trust CA certificate: ${cert}${colors.reset}`)
        console.error(error instanceof Error ? error.message : String(error))
      }
    }
  }
  else {
    console.log(`${colors.red}Automatic certificate trust is not supported on ${platform}${colors.reset}`)
    console.log(`${colors.yellow}Please manually trust the CA certificates in ${sslDir}${colors.reset}`)
    process.exit(1)
  }

  if (failed > 0 && succeeded === 0) {
    console.error(`${colors.red}Failed to trust all ${failed} CA certificate(s).${colors.reset}`)
    process.exit(1)
  }

  console.log(`\n${colors.blue}${colors.bold}===== Browser Instructions =====${colors.reset}`)
  console.log(`${colors.yellow}After trusting certificates:${colors.reset}`)
  console.log(`1. ${colors.green}Restart all browser instances${colors.reset}`)
  console.log(`2. If you still see warnings in Chrome/Edge/Arc, type ${colors.green}thisisunsafe${colors.reset} on the warning page`)
  console.log(`   (you won't see what you're typing, but it will bypass the warning)`)

  if (failed > 0) {
    console.warn(`\n${colors.yellow}${colors.bold}Completed with warnings: ${succeeded} trusted, ${failed} failed.${colors.reset}`)
    process.exit(1)
  }
  console.log(`\n${colors.green}${colors.bold}Certificate trust process completed!${colors.reset}`)
}
catch (error) {
  console.error(`${colors.red}Error: ${error instanceof Error ? error.message : String(error)}${colors.reset}`)
  process.exit(1)
}
