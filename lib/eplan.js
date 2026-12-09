/**
 * EPLAN Electric P8 bridge through the Windows Remote Client API.
 *
 * EPLAN 2.9+ ships Eplan.EplApi.RemoteClientu.dll; Windows PowerShell loads it
 * (no Python/pythonnet needed) and drives the running EPLAN instance. The
 * PowerShell helper receives a JSON command and writes a JSON result, so the
 * host only deals with files.
 */
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { windowsPowerShellPath } from './win.js'

const here = dirname(fileURLToPath(import.meta.url))
export const EPLAN_DRIVER = join(here, '..', 'powershell', 'eplan-remote.ps1')

/** Run one command through the PowerShell EPLAN driver and return its JSON result. */
export async function runEplan(command, timeoutMs = 240000) {
  const directory = mkdtempSync(join(tmpdir(), 'agentplc-eplan-'))
  const commandFile = join(directory, 'command.json')
  const resultFile = join(directory, 'result.json')
  writeFileSync(commandFile, JSON.stringify(command), 'utf8')
  try {
    const execution = await new Promise((resolvePromise) => {
      execFile(
        windowsPowerShellPath(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', EPLAN_DRIVER, '-CommandFile', commandFile, '-ResultFile', resultFile],
        { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => resolvePromise({ error, stdout, stderr }),
      )
    })
    try {
      const parsed = JSON.parse(readFileSync(resultFile, 'utf8'))
      return parsed
    } catch {
      const detail = `${execution.stderr || ''}${execution.stdout || ''}`.trim()
      return {
        ok: false,
        error: execution.error ? `${execution.error.message}${detail ? `: ${detail}` : ''}` : detail || 'EPLAN driver wrote no result.',
      }
    }
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // Temp files are disposable.
    }
  }
}

export function eplanStatus() {
  return runEplan({ action: 'status' }, 90000)
}

export function eplanOpen(path, openMode) {
  return runEplan({ action: 'open', path, openMode: openMode ?? '' }, 180000)
}

export function eplanExportPdf({ output, projectName, exportScheme }) {
  return runEplan({ action: 'exportPdf', output, projectName: projectName ?? '', exportScheme: exportScheme ?? '' }, 300000)
}

export function eplanAction(name, parameters = {}) {
  return runEplan({ action: 'action', name, parameters }, 240000)
}

/** Run a C# EPLAN script (ExecuteScript) inside the running EPLAN process. */
export function eplanRunScript(scriptPath) {
  return runEplan({ action: 'script', scriptPath }, 300000)
}
