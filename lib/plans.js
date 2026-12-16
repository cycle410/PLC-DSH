import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import { planStoreDir, sha256, stableStringify } from './audit.js'

const PLAN_TTL_MS = 2 * 60 * 60 * 1000
const MAX_DIRECTORY_FILES = 4000

function collectDirectory(directory, root = directory, files = []) {
  if (files.length >= MAX_DIRECTORY_FILES) return files
  let entries = []
  try {
    entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))
  } catch {
    return files
  }
  for (const entry of entries) {
    if (files.length >= MAX_DIRECTORY_FILES) break
    if (entry.name.toLowerCase().endsWith('.lck')) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) collectDirectory(path, root, files)
    else if (entry.isFile()) {
      try {
        const info = statSync(path)
        files.push({ path: relative(root, path).replace(/\\/g, '/'), size: info.size, mtimeMs: info.mtimeMs })
      } catch {
        // A concurrently deleted file is not a stable target; let the next check report the change.
      }
    }
  }
  return files
}

/** Fingerprint a target the way PLAN_STALE needs it: content for files, tree metadata for folders. */
export function fingerprintPath(path) {
  if (!path) return { path: null, exists: false }
  if (!existsSync(path)) return { path, exists: false }
  try {
    const info = statSync(path)
    if (info.isDirectory()) {
      const files = collectDirectory(path)
      return {
        path,
        exists: true,
        kind: 'directory',
        fileCount: files.length,
        truncated: files.length >= MAX_DIRECTORY_FILES,
        sha256: sha256(stableStringify(files)),
      }
    }
    return { path, exists: true, kind: 'file', size: info.size, mtimeMs: info.mtimeMs, sha256: sha256(readFileSync(path)) }
  } catch (error) {
    return { path, exists: null, error: error instanceof Error ? error.message : String(error) }
  }
}

export function fingerprintPaths(paths) {
  return [...new Set((Array.isArray(paths) ? paths : []).filter((path) => typeof path === 'string' && path.trim() !== ''))].map(
    (path) => fingerprintPath(path),
  )
}

/** Store a preview plan. Nothing is written to the target; only the plan file is created. */
export function createPlan({ tool, action, targets = [], payload, context }) {
  const id = randomUUID()
  const directory = planStoreDir()
  mkdirSync(directory, { recursive: true })
  const now = Date.now()
  const plan = {
    id,
    tool,
    action,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PLAN_TTL_MS).toISOString(),
    targets: fingerprintPaths(targets),
    payloadHash: sha256(stableStringify(payload ?? null)),
    ...(context === undefined ? {} : { context }),
  }
  writeFileSync(join(directory, `${id}.json`), `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
  return plan
}

export function loadPlan(id) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return null
  try {
    return JSON.parse(readFileSync(join(planStoreDir(), `${id}.json`), 'utf8'))
  } catch {
    return null
  }
}

/** Re-check a plan before execution; the target or payload must still be exactly what was previewed. */
export function verifyPlan(id, { targets = [], payload } = {}) {
  const plan = loadPlan(id)
  if (!plan) return { ok: false, code: 'PLAN_NOT_FOUND', error: 'No preview plan with this planId exists.' }
  if (Date.parse(plan.expiresAt) < Date.now()) return { ok: false, code: 'PLAN_EXPIRED', error: 'This preview plan has expired; create a new preview first.' }
  if (plan.usedAt) return { ok: false, code: 'PLAN_USED', error: 'This preview plan has already been executed; create a new preview first.' }
  if (payload !== undefined) {
    const current = sha256(stableStringify(payload ?? null))
    if (current !== plan.payloadHash) {
      return { ok: false, code: 'PLAN_MISMATCH', error: 'The requested payload differs from the previewed plan.' }
    }
  }
  const checkPaths = Array.isArray(targets) && targets.length > 0 ? targets : (Array.isArray(plan.targets) ? plan.targets.map((entry) => entry.path) : [])
  const currentTargets = fingerprintPaths(checkPaths)
  const previous = Array.isArray(plan.targets) ? plan.targets : []
  const changed = []
  for (const current of currentTargets) {
    const old = previous.find((entry) => entry.path === current.path)
    if (!old || stableStringify(old) !== stableStringify(current)) changed.push(current.path)
  }
  if (changed.length > 0) {
    return { ok: false, code: 'PLAN_STALE', error: `The target changed since the preview: ${changed.join(', ')}`, changed, plan }
  }
  return { ok: true, plan }
}

/** Mark a plan as consumed so an apply/preview cannot be replayed. */
export function markPlanUsed(id, details = {}) {
  const plan = loadPlan(id)
  if (!plan) return null
  plan.usedAt = new Date().toISOString()
  plan.usedOutcome = details.outcome ?? 'unknown'
  if (details.summary) plan.usedSummary = String(details.summary)
  try {
    writeFileSync(join(planStoreDir(), `${id}.json`), `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
  } catch {
    return null
  }
  return plan
}

/** Write a compact, non-secret preview descriptor for the tool/UI and for an audit record. */
export function describePlan(plan) {
  return {
    planId: plan.id,
    createdAt: plan.createdAt,
    expiresAt: plan.expiresAt,
    payloadHash: plan.payloadHash,
    targets: plan.targets,
  }
}
