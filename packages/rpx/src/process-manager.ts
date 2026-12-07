import type { ChildProcess } from 'node:child_process'
import type { StartOptions } from './types'
import { spawn } from 'node:child_process'
import * as process from 'node:process'
import { log } from './logger'
import { debugLog, safeStringify } from './utils'

export interface ManagedProcess {
  command: string
  cwd: string
  process: ChildProcess | null
  env?: Record<string, string>
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, signal)
      return
    }
    catch {
      // Fall back to signaling the direct child if group signaling fails (ESRCH / EPERM).
    }
  }
  try {
    child.kill(signal)
  }
  catch {
    // Process already exited.
  }
}

export class ProcessManager {
  private processes: Map<string, ManagedProcess> = new Map()
  private isShuttingDown = false

  async startProcess(id: string, options: StartOptions, verbose?: boolean): Promise<void> {
    if (this.processes.has(id)) {
      debugLog('start', `Process ${id} is already running`, verbose)
      return
    }

    const cwd = options.cwd || process.cwd()

    debugLog('start', `Starting process ${id}:`, verbose)
    debugLog('start', `  Command: ${options.command}`, verbose)
    debugLog('start', `  Working directory: ${cwd}`, verbose)
    debugLog('start', `  Environment variables: ${safeStringify(options.env)}`, verbose)

    // Spawn in its own process group on POSIX so `stopProcess` can reap the
    // shell and all descendant processes via `process.kill(-pid, signal)`.
    const isPosix = process.platform !== 'win32'
    const childProcess = isPosix
      ? spawn('sh', ['-c', options.command], {
          cwd,
          env: { ...process.env, ...options.env },
          detached: true,
          stdio: 'inherit',
        })
      : spawn(options.command, [], {
          cwd,
          env: { ...process.env, ...options.env },
          shell: true,
          stdio: 'inherit',
        })

    this.processes.set(id, {
      command: options.command,
      cwd,
      process: childProcess,
      env: options.env,
    })

    return new Promise((resolve, reject) => {
      let settled = false
      let startupTimer: ReturnType<typeof setTimeout> | null = null

      const finish = (err?: Error) => {
        if (settled)
          return
        settled = true
        if (startupTimer) {
          clearTimeout(startupTimer)
          startupTimer = null
        }
        if (err)
          reject(err)
        else
          resolve()
      }

      startupTimer = setTimeout(() => {
        if (!this.isShuttingDown && (childProcess.killed || childProcess.exitCode !== null || childProcess.signalCode !== null)) {
          this.processes.delete(id)
          finish(new Error(`Process ${id} exited during startup`))
        }
        else {
          debugLog('start', `Process ${id} started successfully`, verbose)
          finish()
        }
      }, 1000)

      childProcess.on('error', (err) => {
        this.processes.delete(id)
        if (!this.isShuttingDown) {
          debugLog('start', `Process ${id} failed to start: ${err}`, verbose)
          finish(err)
          // Do NOT signal the whole process down — a reverse proxy must outlive a
          // flaky managed upstream. The rejected promise lets the caller decide;
          // every other route keeps serving.
        }
        else {
          finish()
        }
      })

      childProcess.on('exit', (code, signal) => {
        // Always evict dead processes from the map (including exit code 0) so
        // `isRunning`, `startProcess`, and `stopProcess` never see stale handles.
        if (this.processes.get(id)?.process === childProcess)
          this.processes.delete(id)
        if (!this.isShuttingDown && (signal !== null || (code !== null && code !== 0))) {
          debugLog('start', `Process ${id} exited with code ${code}${signal ? ` (signal ${signal})` : ''}; leaving the proxy running`, verbose)
          finish(new Error(`Process ${id} exited with code ${code ?? signal}`))
          // No process.emit('SIGINT'): a child crashing after startup must not take
          // the reverse proxy down with it. (Post-startup this reject() is a no-op.)
        }
        else if (!settled) {
          finish()
        }
      })
    })
  }

  async stopProcess(id: string, verbose?: boolean): Promise<void> {
    const managed = this.processes.get(id)
    const child = managed?.process
    if (!child) {
      this.processes.delete(id)
      debugLog('start', `No process found for ${id}`, verbose)
      return
    }

    // If the child has already exited, never hang waiting for a future 'exit' event.
    if (child.exitCode !== null || child.signalCode !== null) {
      this.processes.delete(id)
      return
    }

    debugLog('start', `Stopping process ${id}`, verbose)

    return new Promise((resolve) => {
      let done = false

      const finish = () => {
        if (done)
          return
        done = true
        clearTimeout(killTimer)
        clearTimeout(hardTimer)
        if (this.processes.get(id)?.process === child)
          this.processes.delete(id)
        debugLog('start', `Process ${id} stopped`, verbose)
        resolve()
      }

      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          debugLog('start', `Force killing process ${id}`, verbose)
          signalProcessGroup(child, 'SIGKILL')
        }
      }, 3000)

      const hardTimer = setTimeout(() => {
        debugLog('start', `Timed out waiting for process ${id} exit`, verbose)
        finish()
      }, 5000)

      if (typeof killTimer.unref === 'function')
        killTimer.unref()
      if (typeof hardTimer.unref === 'function')
        hardTimer.unref()

      child.once('exit', finish)
      child.once('error', finish)

      signalProcessGroup(child, 'SIGTERM')
    })
  }

  async stopAll(verbose?: boolean): Promise<void> {
    if (this.isShuttingDown) {
      debugLog('start', 'Already shutting down, skipping duplicate stopAll call', verbose)
      return
    }

    this.isShuttingDown = true
    debugLog('start', 'Stopping all processes', verbose)

    const promises = Array.from(this.processes.keys()).map(id =>
      this.stopProcess(id, verbose).catch((err) => {
        log.error(`Failed to stop process ${id}:`, err)
      }),
    )

    await Promise.allSettled(promises)
    this.processes.clear()
    this.isShuttingDown = false
  }

  isRunning(id: string): boolean {
    const managed = this.processes.get(id)
    const child = managed?.process
    return !!child && !child.killed && child.exitCode === null && child.signalCode === null
  }
}

export const processManager: ProcessManager = new ProcessManager()
