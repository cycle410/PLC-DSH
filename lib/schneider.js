/**
 * Offline EcoStruxure Machine Expert - Basic (Modicon M221) support.
 *
 * The .smbp project is plain XML; the vendored backend (Apache-2.0, from
 * agentthink/plc-mcp-hub) validates M221 addresses and rewrites the rungs as IL,
 * then reads them back. Machine Expert itself is only needed to compile, so
 * offline editing works even when the vendor software is absent.
 */
import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const SCHNEIDER_CLI = join(here, '..', 'python', 'schneider_cli.py')
export const SCHNEIDER_TEMPLATES = join(here, '..', 'python', 'schneider', 'schneider_mcp', 'templates')

export function detectMachineExpert() {
  const candidates = []
  for (const base of ['C:\\Program Files (x86)\\Schneider Electric', 'C:\\Program Files\\Schneider Electric', 'D:\\Schneider Electric']) {
    if (!existsSync(base)) continue
    try {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory() && /Machine Expert/i.test(entry.name)) candidates.push(join(base, entry.name))
      }
    } catch {
      // Ignore an unreadable install folder.
    }
  }
  for (const candidate of candidates) {
    for (const relative of ['\\Machine Expert - Basic\\Machine Expert - Basic.exe', '\\Machine Expert\\Machine Expert.exe']) {
      const executable = candidate + relative
      if (existsSync(executable)) return { installed: true, path: executable, version: null }
    }
  }
  return { installed: false, path: null, version: null }
}

export function listTemplates() {
  if (!existsSync(SCHNEIDER_TEMPLATES)) return []
  try {
    return readdirSync(SCHNEIDER_TEMPLATES)
      .filter((name) => /\.smbp$/i.test(name))
      .map((name) => basename(name, '.smbp'))
  } catch {
    return []
  }
}

export async function runSchneider(python, action, args = {}, timeoutMs = 120000) {
  if (!python || !python.command) return { ok: false, error: 'Python 3 was not found; the Schneider backend needs it.' }
  if (!existsSync(SCHNEIDER_CLI)) return { ok: false, error: `Schneider CLI is missing: ${SCHNEIDER_CLI}` }
  const input = JSON.stringify({ action, args })
  return new Promise((resolvePromise) => {
    const child = execFile(
      python.command,
      ['-X', 'utf8', SCHNEIDER_CLI],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const text = String(stdout ?? '').trim()
        const line = text.split(/\r?\n/).filter((item) => item.trim().startsWith('{')).pop()
        if (!line) {
          resolvePromise({ ok: false, error: `${error?.message ?? 'no output'} ${String(stderr ?? '').slice(-500)}`.trim() })
          return
        }
        try {
          const result = JSON.parse(line)
          if (result && typeof result === 'object' && result.ok === false) {
            resolvePromise({ ...result, error: result.error ?? 'Schneider backend reported a failure.' })
          } else {
            resolvePromise({ ok: true, ...result })
          }
        } catch (parseError) {
          resolvePromise({ ok: false, error: `Could not parse the Schneider response: ${parseError.message}` })
        }
      },
    )
    child.stdin.write(input)
    child.stdin.end()
  })
}

export function resolveSmbpPath(path) {
  const absolute = resolve(String(path ?? ''))
  if (!/\.smbp$/i.test(absolute)) return { ok: false, error: 'path must end with .smbp' }
  return { ok: true, path: absolute }
}
