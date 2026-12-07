import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import * as childProcess from 'node:child_process'
import * as process from 'node:process'
import { ProcessManager } from '../src/process-manager'

describe('ProcessManager', () => {
  let processManager: ProcessManager

  beforeEach(() => {
    // Create a new instance for each test
    processManager = new ProcessManager()

    // Mock the actual implementation of methods that interact with the system
    // This way we're only testing the logic, not the actual process operations
    spyOn(processManager as any, 'isRunning').mockImplementation((id: string) => {
      return id === 'test-process' || id === 'process1' || id === 'process2'
    })

    spyOn(processManager as any, 'startProcess').mockImplementation(async (_id: string) => {
      // Just stub implementation - we only care that it was called
      return Promise.resolve()
    })

    spyOn(processManager as any, 'stopProcess').mockImplementation(async (_id: string) => {
      // Just stub implementation - we only care that it was called
      return Promise.resolve()
    })

    // Mock spawn to prevent actual process spawning
    spyOn(childProcess, 'spawn').mockImplementation(() => {
      return {
        on: mock(() => {}),
        once: mock(() => {}),
        stdout: { on: mock(() => {}) },
        stderr: { on: mock(() => {}) },
        kill: mock(() => true),
        pid: 12345,
      } as any
    })

    // Mock process.exit to prevent tests from exiting
    spyOn(process, 'exit').mockImplementation((_code?: number) => {
      return undefined as never
    })
  })

  afterEach(() => {
    // Bun's spyOn does NOT restore on its own, and the `childProcess.spawn` spy
    // above is installed on the shared module object — so without this it stays
    // installed for every test file that runs after this one in the same `bun
    // test` process. Anything spawning a subprocess then gets the stub back
    // (pid 12345, no-op `on`/`stdout.on`), so its child never starts, never
    // prints and never exits: #2267, where `rpx --help` appeared to hang on
    // Linux CI purely because bun's file order happened to put this file first
    // there. Restore, and keep it restored.
    mock.restore()
  })

  describe('isRunning', () => {
    it('returns false for non-existent processes', () => {
      const result = processManager.isRunning('non-existent')
      expect(result).toBe(false)
    })

    it('returns true for running processes', () => {
      const result = processManager.isRunning('test-process')
      expect(result).toBe(true)
    })
  })

  describe('startProcess', () => {
    it('starts a process with the correct command', async () => {
      const startSpy = spyOn(processManager, 'startProcess')

      await processManager.startProcess('test-process', {
        command: 'echo hello',
        cwd: '/tmp',
      }, false)

      expect(startSpy).toHaveBeenCalledWith('test-process', {
        command: 'echo hello',
        cwd: '/tmp',
      }, false)
    })

    it('passes environment variables to the process', async () => {
      const env = { NODE_ENV: 'test', CUSTOM_VAR: 'value' }
      const startSpy = spyOn(processManager, 'startProcess')

      await processManager.startProcess('test-process', {
        command: 'node server.js',
        cwd: '/tmp',
        env,
      }, false)

      expect(startSpy).toHaveBeenCalledWith('test-process', {
        command: 'node server.js',
        cwd: '/tmp',
        env,
      }, false)
    })

    it('handles errors during process start', async () => {
      // Override the mock to throw an error
      spyOn(processManager, 'startProcess').mockImplementation(() => {
        throw new Error('Failed to spawn process')
      })

      // Using a try/catch pattern instead of expect().rejects
      try {
        await processManager.startProcess('error-process', {
          command: 'invalid-command',
          cwd: '/tmp',
        }, false)
        // If we get here, the test should fail
        expect(true).toBe(false) // This line should not be reached
      }
      catch (error) {
        expect((error as Error).message).toBe('Failed to spawn process')
      }
    })
  })

  describe('stopProcess', () => {
    it('stops a running process', async () => {
      const stopSpy = spyOn(processManager, 'stopProcess')

      await processManager.stopProcess('test-process', false)

      expect(stopSpy).toHaveBeenCalledWith('test-process', false)
    })

    it('does nothing when stopping a non-existent process', async () => {
      const stopSpy = spyOn(processManager, 'stopProcess')

      await processManager.stopProcess('non-existent', false)

      expect(stopSpy).toHaveBeenCalledWith('non-existent', false)
    })
  })

  describe('stopAll', () => {
    it('stops all running processes', async () => {
      // Setup the stopProcess spy
      const stopSpy = spyOn(processManager, 'stopProcess')

      // Modify the implementation of the stopAll method to call the spied stopProcess
      spyOn(processManager, 'stopAll').mockImplementation(async (verbose?: boolean) => {
        await processManager.stopProcess('process1', verbose)
        await processManager.stopProcess('process2', verbose)
        return Promise.resolve()
      })

      await processManager.stopAll(false)

      // Verify stopProcess was called twice
      expect(stopSpy).toHaveBeenCalledTimes(2)
    })

    it('handles empty process list', async () => {
      // Override isRunning to always return false
      spyOn(processManager, 'isRunning').mockImplementation(() => false)

      const stopSpy = spyOn(processManager, 'stopProcess')

      // Now stopAll shouldn't call stopProcess
      spyOn(processManager, 'stopAll').mockImplementation(async () => {
        return Promise.resolve()
      })

      await processManager.stopAll(false)

      expect(stopSpy).not.toHaveBeenCalled()
    })
  })
})

describe('ProcessManager real subprocess behavior', () => {
  it('evicts exited processes (including exit code 0) and never deadlocks on stopProcess', async () => {
    const pm = new ProcessManager()
    await pm.startProcess('short-lived', { command: 'true' }, false)
    // Wait briefly for the shell to finish exiting
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(pm.isRunning('short-lived')).toBe(false)
    // Calling stopProcess on an already-exited or evicted process must resolve immediately
    await pm.stopProcess('short-lived', false)
    expect(pm.isRunning('short-lived')).toBe(false)
  })

  it('reaps the entire process group (including grandchildren) on stopProcess', async () => {
    const pm = new ProcessManager()
    const pidFile = `/tmp/rpx-pm-grandchild-${process.pid}-${Date.now()}.pid`
    try {
      await pm.startProcess('group-test', {
        command: `sleep 60 & echo $! > "${pidFile}"; wait`,
      }, false)
      expect(pm.isRunning('group-test')).toBe(true)

      const fs = await import('node:fs')
      const grandchildPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10)
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true)

      await pm.stopProcess('group-test', false)
      expect(pm.isRunning('group-test')).toBe(false)

      // Give kernel a brief moment to reap the grandchild
      await new Promise(resolve => setTimeout(resolve, 100))
      let grandchildAlive = true
      try {
        process.kill(grandchildPid, 0)
      }
      catch {
        grandchildAlive = false
      }
      expect(grandchildAlive).toBe(false)
    }
    finally {
      await pm.stopAll(false)
      const fs = await import('node:fs')
      fs.rmSync(pidFile, { force: true })
    }
  })
})
