import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

/** User-level store shared by every DSH profile on this machine. */
export function agentPlcDataDir() {
  const base = process.env.APPDATA || join(process.env.USERPROFILE || '.', 'AppData', 'Roaming')
  return join(base, 'dsh-agentplc')
}

export function auditLogPath() {
  return join(agentPlcDataDir(), 'audit.jsonl')
}

export function planStoreDir() {
  return join(agentPlcDataDir(), 'plans')
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** Deterministic JSON so a hash does not depend on object key insertion order. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(',')}]`
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function readAuditEntries() {
  const file = auditLogPath()
  if (!existsSync(file)) return []
  const entries = []
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line))
    } catch {
      // A truncated final line is possible after a crash; it must not make the whole log unreadable.
      entries.push({ corrupt: true, raw: line.slice(0, 300) })
    }
  }
  return entries
}

function entryHash(record) {
  const { hash, ...rest } = record
  return sha256(stableStringify(rest))
}

/** Append one record to the hash chain and return it (including seq/hash/prevHash). */
export function appendAudit(entry) {
  const file = auditLogPath()
  mkdirSync(join(agentPlcDataDir()), { recursive: true })
  const previous = readAuditEntries().filter((item) => !item.corrupt)
  const last = previous[previous.length - 1]
  const record = {
    ...entry,
    seq: (typeof last?.seq === 'number' ? last.seq : 0) + 1,
    at: new Date().toISOString(),
    prevHash: typeof last?.hash === 'string' ? last.hash : 'genesis',
  }
  record.hash = entryHash(record)
  appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
  return record
}

/** Verify the whole chain; any corruption, gap or rewrite invalidates the entries after it. */
export function verifyAuditChain(entries = readAuditEntries()) {
  const problems = []
  let previousHash = 'genesis'
  let expectedSeq = 1
  for (const [index, entry] of entries.entries()) {
    if (entry.corrupt) {
      problems.push({ seq: expectedSeq, index, reason: 'corrupt JSON line' })
      continue
    }
    if (entry.seq !== expectedSeq) problems.push({ seq: entry.seq, index, reason: `expected seq ${expectedSeq}` })
    if (entry.prevHash !== previousHash) problems.push({ seq: entry.seq, index, reason: 'prevHash does not match the previous entry' })
    if (entryHash(entry) !== entry.hash) problems.push({ seq: entry.seq, index, reason: 'entry hash does not match its content' })
    previousHash = entry.hash
    expectedSeq = (typeof entry.seq === 'number' ? entry.seq : expectedSeq) + 1
  }
  return { ok: problems.length === 0, entries: entries.length, head: previousHash, problems }
}

/** Recent audit records plus chain status; this is read-only. */
export function readAudit(options = {}) {
  const entries = readAuditEntries()
  const limit = Math.max(1, Math.min(1000, Number(options.limit ?? 100) || 100))
  const tool = typeof options.tool === 'string' && options.tool ? options.tool : undefined
  const filtered = tool ? entries.filter((entry) => entry.tool === tool) : entries
  return {
    path: auditLogPath(),
    total: entries.length,
    verification: verifyAuditChain(entries),
    entries: filtered.slice(-limit),
  }
}

/** Standard stage record; status is intentionally explicit instead of a boolean. */
export function stage(name, status, detail = '') {
  return { name, status, ...(detail ? { detail: String(detail) } : {}) }
}

export function outcomeFromStages(stages) {
  const byName = Object.fromEntries((stages ?? []).map((entry) => [entry.name, entry.status]))
  if (byName.write === 'failed') return 'failed'
  if (byName.write === 'unknown') return 'unknown'
  if (byName.write === 'passed') return byName.compile === 'failed' || byName.readback === 'failed' ? 'failed' : 'committed'
  return 'unknown'
}
