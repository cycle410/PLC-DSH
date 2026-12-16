import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEnvironmentCache } from './env.js'
import { createProjectStore, resolveScanRoots } from './inventory.js'
import { describeInventory, filterInventory, inventorySysmac, inventoryTia, inventoryToCsv } from './io-inventory.js'
import { addUserRoot, loadUserRoots, removeUserRoot, rootsStorePath } from './roots-store.js'
import { buildSysmacProject } from './smc2-write.js'
import { parseSysmacProject } from './smc2.js'
import { verifySysmacProject } from './sysmac-verify.js'
import { reviewStSources } from './sysmac-review.js'
import { compileWithSysmac } from './sysmac-compile.js'
import { convertSt, convertStToText, converterReady, detectPython, readStSource } from './st.js'
import { describeTia, planTia, runTia } from './tia.js'
import { detectMachineExpert, listTemplates, runSchneider } from './schneider.js'
import { eplanAction, eplanExportPdf, eplanOpen, eplanRunScript, eplanStatus } from './eplan.js'
import { appendAudit, auditLogPath, outcomeFromStages, planStoreDir, readAudit, sha256, stableStringify, stage } from './audit.js'
import { createPlan, describePlan, fingerprintPath, fingerprintPaths, loadPlan, markPlanUsed, verifyPlan } from './plans.js'
import { lintScl } from './scl-lint.js'
import { sysmacPointTable, tiaPointTable } from './hmi.js'
import {
  HMI_TOOL_ROUTES,
  HMI_WRITE_TOOLS,
  callHmiTool,
  describeHmiService,
  ensureHmiInstanceSelected,
  ensureHmiService,
  getHmiServiceStatus,
  hmiCanvasBaseline,
  hmiPlanPreflight,
  resolveHmiService,
} from './hmi-service.js'

function auditWrite(event) {
  try {
    return appendAudit(event)
  } catch (error) {
    // A write has already happened; an audit storage failure must be reported, not hide the result.
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function normalizeStBody(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

/** Compare the requested ST bodies with what was actually stored back in the .smc2. */
function readbackBodies(path, expected) {
  try {
    const project = parseSysmacProject(path, { maxVariables: 0 })
    const byName = new Map((project.pous ?? []).map((pou) => [pou.name, pou]))
    const mismatches = []
    for (const body of expected) {
      if (!body || typeof body.name !== 'string' || typeof body.stText !== 'string' || body.stText.trim() === '') continue
      const stored = byName.get(body.name)
      if (!stored) {
        mismatches.push({ pou: body.name, reason: 'missing' })
        continue
      }
      if (normalizeStBody(stored.stText) !== normalizeStBody(body.stText)) {
        mismatches.push({
          pou: body.name,
          reason: 'content',
          expected: normalizeStBody(body.stText).slice(0, 300),
          actual: normalizeStBody(stored.stText).slice(0, 300),
        })
      }
    }
    return { ok: mismatches.length === 0, checked: expected.length, matched: expected.length - mismatches.length, mismatches }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), checked: expected.length, matched: 0, mismatches: [] }
  }
}



const MAX_TOOL_JSON = 60000

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EXAMPLE_DIR = join(PLUGIN_ROOT, 'examples')

/**
 * The bundled demo template lives outside the scanned roots, so allow it as a
 * read-only template without weakening the roots rule for arbitrary paths.
 */
function bundledExampleTemplate(input) {
  if (typeof input !== 'string' || input.trim() === '') return undefined
  if (!/\.smc2$/i.test(input.trim())) return undefined
  const candidate = resolve(input.trim())
  const rel = relative(EXAMPLE_DIR, candidate)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined
  return existsSync(candidate) ? candidate : undefined
}

function clip(text, max) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}\n... (truncated at ${max} characters)` : value
}

/** Tool data must stay parseable JSON, so an oversized payload degrades into a bounded preview. */
function jsonBlock(value) {
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    text = '"unserializable result"'
  }
  if (text.length <= MAX_TOOL_JSON) return text
  return JSON.stringify({
    truncated: true,
    note: `The full result was ${text.length} characters; narrow the request to see all of it.`,
    preview: text.slice(0, 8000),
  })
}

/** Every tool answers with one sentence plus JSON text, so the schema has one shared shape. */
function toolOutput(dataDescription) {
  return {
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['ok', 'summary', 'data'],
      properties: {
        ok: { type: 'boolean' },
        summary: { type: 'string' },
        data: { type: 'string', description: dataDescription },
      },
    },
    render: (_args, value) => [{ type: 'text', text: value.summary }],
  }
}

function toolResult(ok, summary, data) {
  return { ok, summary, data: jsonBlock(data) }
}

const SIMATIC_BLOCK_KIND = {
  PlcFunctionBlock: 'FB',
  PlcFunction: 'FC',
  PlcOrganizationBlock: 'OB',
  PlcGlobalDB: 'DB',
  PlcInstanceDB: 'InstanceDB',
  PlcBackgroundDB: 'InstanceDB',
}

/** Short block kind from the Openness CLR type name (TypeIdentifier is empty on V16 blocks). */
function blockKind(entry) {
  const value = String(entry ?? '')
  return SIMATIC_BLOCK_KIND[value] ?? (value === '' ? 'block' : value)
}

/**
 * Turn the readBlocks export list into parsed interfaces and remove the temp directory.
 * Shared by the plc_tia tool and the panel's block-interface route.
 */
async function finalizeReadBlocks(data) {
  const { parseBlockInterface } = await import('./simatic-interface.js')
  for (const block of data.blocks ?? []) {
    if (!block.file) continue
    if (block.exportError) {
      block.interfaceError = /Inconsistent/i.test(block.exportError)
        ? 'The block is inconsistent (it has compile errors), so TIA refuses to export it; fix the errors and read it again.'
        : block.exportError
      delete block.file
      continue
    }
    try {
      const parsed = parseBlockInterface(readFileSync(block.file, 'utf8'))
      block.sections = parsed.sections
      if (parsed.error) block.interfaceError = parsed.error
    } catch (error) {
      block.interfaceError = error instanceof Error ? error.message : String(error)
    }
    delete block.file
  }
  if (data.directory) {
    try {
      rmSync(data.directory, { recursive: true, force: true })
    } catch {
      // A leftover temp directory is not worth failing the read.
    }
    delete data.directory
  }
  return data
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function download(body, mediaType, fileName) {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': mediaType,
      'cache-control': 'no-store',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    },
  })
}

/** Panel-facing projection of a parsed project: no bulk source text, bounded samples. */
function projectSummary(project) {
  if (project.kind === 'sysmac') {
    const { variables, ...rest } = project
    return {
      ...rest,
      pous: project.pous.map(({ stText, sections, ...pou }) => ({
        ...pou,
        stChars: stText === undefined ? 0 : stText.length,
        sections: sections.map(({ stText: sectionText, rungs, ...section }) => ({
          ...section,
          stChars: sectionText === undefined ? 0 : sectionText.length,
          rungsPreview: rungs.slice(0, 8).map((rung) => (rung.comment ? `${rung.text}   // ${rung.comment}` : rung.text)),
        })),
      })),
      tables: project.tables.map(({ variables: rows, ...table }) => table),
      variableSample: variables.slice(0, 400),
      variableSampleSize: Math.min(variables.length, 400),
      variableSampleLimited: variables.length > 400,
    }
  }
  if (project.kind === 'st') {
    return { ...project, source: clip(project.source, 12000), sourceTruncated: (project.source ?? '').length >= 12000 }
  }
  return project
}

export class AgentPlcService {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = { ...(config ?? {}) }
    this.configRoots = Array.isArray(this.config.projectRoots) ? [...this.config.projectRoots] : []
    this.refreshRoots()
    this.environment = createEnvironmentCache(60000)
    this.pythonCache = undefined
    /** IO inventory is expensive for TIA (one TIA launch); keep the last read for two minutes. */
    this.ioCache = new Map()
  }

  /** Merge profile-configured roots with the user-level store and rebuild the scanner. */
  refreshRoots() {
    const userRoots = loadUserRoots()
    this.config.projectRoots = [...new Set([...this.configRoots, ...userRoots])]
    this.store = createProjectStore(this.config)
    return { config: this.configRoots, user: userRoots, effective: this.config.projectRoots }
  }

  async env(refresh = false) {
    return this.environment(refresh)
  }

  async python(refresh = false) {
    if (!refresh && this.pythonCache !== undefined) return this.pythonCache
    this.pythonCache = await detectPython(refresh)
    return this.pythonCache
  }

  async state(refresh = false) {
    const [environment, python] = await Promise.all([this.env(refresh), this.python(refresh)])
    const inventory = this.store.inventory(refresh)
    return {
      generatedAt: new Date().toISOString(),
      roots: inventory.roots,
      truncated: inventory.truncated,
      visitedDirectories: inventory.visitedDirectories,
      projects: inventory.projects,
      counts: {
        total: inventory.projects.length,
        sysmac: inventory.projects.filter((project) => project.kind === 'sysmac').length,
        tia: inventory.projects.filter((project) => project.kind === 'tia').length,
        schneider: inventory.projects.filter((project) => project.kind === 'schneider').length,
        st: inventory.projects.filter((project) => project.kind === 'st').length,
      },
      environment,
      schneider: { machineExpert: detectMachineExpert(), templates: listTemplates() },
      converter: { ready: converterReady(), python: python ? `${python.command} ${python.version}` : null },
    }
  }

  project(path) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    return { ok: true, project: projectSummary(inspected.project) }
  }

  pou(path, name) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    if (inspected.project.kind !== 'sysmac') return { ok: false, error: 'POU sources are available for OMRON .smc2 projects.' }
    const pou = inspected.project.pous.find((candidate) => candidate.name === name)
    if (!pou) {
      return {
        ok: false,
        error: `POU not found: ${name}`,
        available: inspected.project.pous.map((candidate) => candidate.name),
      }
    }
    return {
      ok: true,
      pou: {
        name: pou.name,
        type: pou.type,
        language: pou.language,
        sectionCount: pou.sectionCount,
        stLines: pou.stLines,
        rungCount: pou.rungCount,
        stText: pou.stText === undefined ? undefined : clip(pou.stText, 200000),
        sections: pou.sections.map((section) => ({
          name: section.name,
          bodyGuid: section.bodyGuid,
          language: section.language,
          rungCount: section.rungCount,
          rungsTruncated: section.rungs.length > 400,
          stLines: section.stLines,
          stText: section.stText === undefined ? undefined : clip(section.stText, 200000),
          stTextTruncated: section.stText === undefined ? false : section.stText.length >= 200000,
          rungs: section.rungs
            .slice(0, 400)
            .map((rung) => ({ text: rung.text, comment: rung.comment, stText: rung.stText === undefined ? undefined : clip(rung.stText, 4000) })),
        })),
      },
    }
  }

  async stSource(path) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    if (inspected.project.kind !== 'st') return { ok: false, error: 'This path is not an .st source file.' }
    return { ok: true, source: readStSource(inspected.project.path), name: inspected.project.name }
  }

  async stXml(path, format = 'iec61131-10') {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    if (inspected.project.kind !== 'st') return { ok: false, error: 'ST conversion needs an .st source file.' }
    return convertStToText(inspected.project.path, format)
  }

  csv(path) {
    return this.store.csv(path)
  }

  /** Offline lint for one .smc2 project: undeclared names, duplicates, addresses, unbalanced blocks. */
  verify(path) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    if (inspected.project.kind !== 'sysmac') return { ok: false, error: 'Static verification is available for OMRON .smc2 projects.' }
    try {
      return { ok: true, result: verifySysmacProject(inspected.project.path) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Read a Machine Expert - Basic .smbp through the vendored backend (panel detail). */
  async schneiderRead(path) {
    const absolute = resolve(String(path ?? ''))
    if (!/\.smbp$/i.test(absolute)) return { ok: false, error: 'Schneider projects must end with .smbp.' }
    if (!existsSync(absolute)) return { ok: false, error: `Schneider project not found: ${absolute}` }
    const python = await this.python()
    if (!python) return { ok: false, error: 'Python 3 was not found; the Schneider backend needs it.' }
    const result = await runSchneider(python, 'read_program', { path: absolute })
    return result.ok === false ? result : { ...result, ok: true, path: absolute }
  }

  /** Design review of every ST POU, using the plc-skill alarm/interlock/scan-cycle checklists. */
  review(path) {    const projectResult = this.project(path)
    if (!projectResult.ok) return { ok: false, error: projectResult.error }
    const project = projectResult.project
    const sources = []
    for (const pou of project.pous ?? []) {
      if (String(pou.language ?? '').toUpperCase() !== 'ST') continue
      const result = this.pou(project.path ?? path, pou.name)
      if (result.ok && result.pou?.stText) sources.push({ name: pou.name, stText: result.pou.stText })
    }
    const findings = reviewStSources(sources)
    const counts = { P1: 0, P2: 0, P3: 0 }
    for (const finding of findings) counts[finding.severity] = (counts[finding.severity] ?? 0) + 1
    return { ok: true, project: project.name, path: project.path, pous: sources.length, counts, findings }
  }

  /** Panel entry point: create a project from query parameters (no tool call involved). */
  async createProject(options = {}) {
    const inspected = this.store.inspect(options.template)
    const example = inspected.ok ? undefined : bundledExampleTemplate(options.template)
    if (!inspected.ok && !example) return { ok: false, error: inspected.error }
    if (inspected.ok && inspected.project.kind !== 'sysmac') return { ok: false, error: 'A create template must be an OMRON .smc2 project.' }
    const templatePath = inspected.ok ? inspected.project.path : example
    const projectName = options.projectName && String(options.projectName).trim() !== '' ? options.projectName : example ? 'AgentPLC_项目' : undefined
    let output = options.output && String(options.output).trim() !== '' ? options.output : undefined
    if (!output && example) {
      const documents = join(homedir(), 'Documents')
      mkdirSync(documents, { recursive: true })
      output = join(documents, `${projectName}.smc2`)
    }
    const result = buildSysmacProject({
      template: templatePath,
      output,
      projectName,
      controller: options.controller,
      variablesMode: options.variablesMode,
      variables: options.variables,
      pous: options.pous,
      overwrite: options.overwrite === true,
    })
    const newPous = Array.isArray(options.newPous) ? options.newPous : []
    if (newPous.length > 0) {
      try {
        const { addPousToProject } = await import('./smc2-add-pou.js')
        const pouResult = addPousToProject({ template: result.path, output: result.path, pous: newPous, overwrite: true })
        result.newPous = pouResult.added
      } catch (error) {
        try {
          const { rmSync } = await import('node:fs')
          rmSync(result.path, { force: true })
        } catch {
          // Nothing to clean up.
        }
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    const verification = verifySysmacProject(result.path)
    result.verification = verification
    const expectedBodies = [...(Array.isArray(options.pous) ? options.pous : []), ...newPous].filter(
      (pou) => pou && typeof pou.name === 'string' && typeof pou.stText === 'string' && pou.stText.trim() !== '',
    )
    if (expectedBodies.length > 0) result.readback = readbackBodies(result.path, expectedBodies)
    let compiled
    if (options.compile === true) {
      compiled = await this.compile(result.path)
      result.vendorCompile = compiled
    }
    // ok means "the file was built". Static-check errors or a failing vendor compile are
    // reported alongside it, so the panel can show them instead of a bare HTTP 400.
    const stages = [
      stage('write', 'passed', `${result.sizeBytes} bytes written`),
      stage(
        'readback',
        result.readback ? (result.readback.ok === false ? 'failed' : 'passed') : verification ? 'unverified' : 'not_run',
        result.readback ? `matched ${result.readback.matched}/${result.readback.checked} POU body(ies)` : verification ? 'static verification only' : 'verification and read-back disabled',
      ),
      stage(
        'compile',
        compiled ? (typeof compiled.errorCount === 'number' ? (compiled.errorCount === 0 ? 'passed' : 'failed') : compiled.ok ? 'passed' : 'failed') : 'not_run',
        compiled ? compiled.error ?? `${compiled.errorCount ?? '?'} error(s)` : 'compile:true was not requested',
      ),
      stage('save', 'passed', 'project file exists and was parsed after writing'),
    ]
    const audit = auditWrite({
      tool: 'plc_sysmac',
      action: 'create',
      target: result.path,
      planId: null,
      stages,
      outcome: 'committed',
      verificationErrors: verification.errors,
      verificationWarnings: verification.warnings,
    })
    return {
      ok: true,
      built: true,
      path: result.path,
      sizeBytes: result.sizeBytes,
      projectName: result.projectName,
      newPous: result.newPous ?? [],
      backupPath: result.backupPath ?? null,
      verification,
      readback: result.readback ?? null,
      verificationErrors: verification.errors,
      verificationWarnings: verification.warnings,
      stages,
      outcome: 'committed',
      audit,
      compile: compiled
        ? {
            ok: compiled.ok,
            errorCount: compiled.errorCount,
            warningCount: compiled.warningCount,
            messages: compiled.messages,
            error: compiled.error,
          }
        : null,
    }
  }

  /** Bundled .smc2 templates, offered by the panel even when no project is scanned yet. */
  examples() {
    const examples = []
    try {
      for (const name of readdirSync(EXAMPLE_DIR)) {
        if (name.toLowerCase().endsWith('.smc2')) examples.push({ name, path: join(EXAMPLE_DIR, name), bundled: true })
      }
    } catch {
      // The shipped examples folder is optional.
    }
    return { ok: true, examples }
  }

  /** Vendor compile probe: elevated helper copies the project, builds it in Sysmac and OCRs the result. */
  async compile(path, options = {}) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    if (inspected.project.kind !== 'sysmac') return { ok: false, error: 'The Sysmac compile probe works on OMRON .smc2 projects.' }
    return compileWithSysmac(inspected.project.path, options)
  }

  /** Read one TIA project's devices and blocks through Openness (slow: starts TIA in the background). */
  async tiaList(path) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    if (inspected.project.kind !== 'tia') return { ok: false, error: 'This path is not a TIA Portal project.' }
    const environment = await this.env()
    const result = await runTia({ action: 'list', projectPath: inspected.project.path, saveProject: false }, environment, {
      timeoutMs: 240000,
    })
    if (!result.ok) {
      return {
        ok: false,
        error: (result.errors ?? []).join(' ') || result.result?.error || result.stderr || 'Openness list failed',
        readiness: result.readiness ?? null,
        enablement: result.enablement ?? result.readiness?.enablement ?? null,
      }
    }
    return { ok: true, project: inspected.project, data: result.result?.data, attempts: result.attempts }
  }

  /** Read one TIA project's PLC tag tables through Openness (slow: starts TIA in the background). */
  async tiaTags(path) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    if (inspected.project.kind !== 'tia') return { ok: false, error: 'Tag tables are available for TIA Portal projects.' }
    const environment = await this.env()
    const projectPath = inspected.project.path
    const version = /\.ap\d{2}$/i.test(projectPath)
      ? undefined
      : typeof this.config.tiaDefaultVersion === 'string'
        ? this.config.tiaDefaultVersion
        : 'V16'
    const result = await runTia({ action: 'listTags', projectPath, version, saveProject: false }, environment, { timeoutMs: 300000 })
    if (!result.ok) {
      return {
        ok: false,
        error: (result.errors ?? []).join(' ') || result.result?.error || result.stderr || 'Openness listTags failed',
        readiness: result.readiness ?? null,
        enablement: result.enablement ?? result.readiness?.enablement ?? null,
      }
    }
    return { ok: true, project: inspected.project, data: result.result?.data }
  }

  /** One normalized IO table for either controller: OMRON is parsed offline, Siemens needs Openness. */
  async ioInventory(path, options = {}) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    const cacheKey = inspected.project.path
    const cached = this.ioCache.get(cacheKey)
    if (!options.refresh && cached && Date.now() - cached.at < 120000) return cached.result
    let result
    if (inspected.project.kind === 'sysmac') {
      try {
        result = { ok: true, inventory: inventorySysmac(inspected.project.path) }
      } catch (error) {
        result = { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    } else if (inspected.project.kind === 'tia') {
      const tags = await this.tiaTags(inspected.project.path)
      result = tags.ok
        ? { ok: true, inventory: inventoryTia(tags.data ?? {}, { project: inspected.project.name, path: inspected.project.path }) }
        : { ok: false, error: tags.error, readiness: tags.readiness, enablement: tags.enablement }
    } else {
      result = { ok: false, error: 'The IO inventory works on OMRON .smc2 and Siemens TIA Portal projects.' }
    }
    if (result.ok) this.ioCache.set(cacheKey, { at: Date.now(), result })
    return result
  }

  /** Build a Weintek point-table draft for one project without writing anything. */
  async hmiTable(path, options = {}) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) throw new Error(inspected.error)
    const kind = inspected.project.kind
    if (kind !== 'sysmac' && kind !== 'tia') throw new Error('HMI point-table export works on OMRON .smc2 and Siemens TIA Portal projects.')
    const format = options?.format && options.format !== 'auto' ? options.format : kind === 'sysmac' ? 'sysmac-txt' : 's7-csv'
    if (kind === 'sysmac' && format !== 'sysmac-txt') throw new Error('OMRON .smc2 uses the Sysmac eight-column TXT format.')
    if (kind === 'tia' && format !== 's7-csv') throw new Error('TIA Portal uses the S7 absolute CSV format.')
    let inventory
    if (kind === 'sysmac') {
      inventory = inventorySysmac(inspected.project.path)
    } else {
      const tags = await this.ioInventory(inspected.project.path)
      if (!tags.ok) throw new Error(tags.error ?? 'TIA tag read failed')
      inventory = tags.inventory
    }
    const table = kind === 'sysmac'
      ? sysmacPointTable(inventory, { device: options?.device ?? '' })
      : tiaPointTable(inventory, { device: options?.device ?? inspected.project.name })
    return {
      ...table,
      name: `${inspected.project.name}.hmi.${format === 'sysmac-txt' ? 'txt' : 'csv'}`,
      project: inspected.project,
    }
  }

  /** Read TIA block interfaces for the panel: export the blocks and parse their Simatic ML. */
  async tiaBlocks(path, options = {}) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    if (inspected.project.kind !== 'tia') return { ok: false, error: 'Block interfaces are available for TIA Portal projects.' }
    const environment = await this.env()
    const projectPath = inspected.project.path
    const version = /\.ap\d{2}$/i.test(projectPath)
      ? undefined
      : typeof this.config.tiaDefaultVersion === 'string'
        ? this.config.tiaDefaultVersion
        : 'V16'
    const blocks = Array.isArray(options.blocks) ? options.blocks.filter((name) => typeof name === 'string' && name.trim() !== '') : []
    const limit = typeof options.limit === 'number' ? options.limit : undefined
    const result = await runTia({ action: 'readBlocks', projectPath, blockPaths: blocks, limit, version }, environment, { timeoutMs: 300000 })
    if (!result.ok) {
      return {
        ok: false,
        error: (result.errors ?? []).join(' ') || result.result?.error || result.stderr || 'Openness readBlocks failed',
        readiness: result.readiness ?? null,
      }
    }
    const data = result.result?.data ?? {}
    if (Array.isArray(data.blocks)) await finalizeReadBlocks(data)
    return { ok: true, project: inspected.project.name, data }
  }

  /** Compile one TIA project through Openness for the panel (slow: starts TIA in the background). */
  async tiaCompile(path) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    if (inspected.project.kind !== 'tia') return { ok: false, error: 'Compile works on TIA Portal projects.' }
    const environment = await this.env()
    const projectPath = inspected.project.path
    const version = /\.ap\d{2}$/i.test(projectPath)
      ? undefined
      : typeof this.config.tiaDefaultVersion === 'string'
        ? this.config.tiaDefaultVersion
        : 'V16'
    const result = await runTia({ action: 'compile', projectPath, version, saveProject: false }, environment, { timeoutMs: 300000 })
    if (!result.ok) {
      return {
        ok: false,
        error: (result.errors ?? []).join(' ') || result.result?.error || result.stderr || 'Openness compile failed',
        readiness: result.readiness ?? null,
      }
    }
    return { ok: true, project: inspected.project.name, data: result.result?.data ?? {} }
  }

  /** Delete blocks from one TIA project and recompile (used by the panel's cleanup action). */
  async tiaDeleteBlocks(path, blocks) {
    const inspected = this.store.inspect(path)
    if (!inspected.ok) return { ok: false, error: inspected.error }
    if (inspected.project.kind !== 'tia') return { ok: false, error: 'Deleting blocks works on TIA Portal projects.' }
    const names = Array.isArray(blocks) ? blocks.filter((name) => typeof name === 'string' && name.trim() !== '') : []
    if (names.length === 0) return { ok: false, error: 'At least one block name is required.' }
    const environment = await this.env()
    const projectPath = inspected.project.path
    const version = /\.ap\d{2}$/i.test(projectPath)
      ? undefined
      : typeof this.config.tiaDefaultVersion === 'string'
        ? this.config.tiaDefaultVersion
        : 'V16'
    const result = await runTia({ action: 'deleteBlocks', projectPath, blockPaths: names, version, saveProject: true }, environment, { timeoutMs: 300000 })
    if (!result.ok) {
      return {
        ok: false,
        error: (result.errors ?? []).join(' ') || result.result?.error || result.stderr || 'Openness deleteBlocks failed',
        readiness: result.readiness ?? null,
      }
    }
    return { ok: true, project: inspected.project.name, data: result.result?.data ?? {} }
  }

  /** Routes the panel reads. Every route is read-only GET data or a generated download. */
  registerRoutes(webServer) {
    const disposers = []
    const route = (path, resource) => {
      disposers.push(webServer.register({ kind: 'exact', path, resource }))
    }
    // Resource routes only answer GET/HEAD, so the create endpoint owns its own request/response.
    const routeHandler = (path, handler) => {
      disposers.push(webServer.register({ kind: 'exact', path, handler }))
    }

    route('/agentplc/api/state', async (request) => {
      const refresh = new URL(request.url).searchParams.get('refresh') === '1'
      try {
        return json(await this.state(refresh))
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/project', async (request) => {
      const path = new URL(request.url).searchParams.get('path')
      try {
        const result = this.project(path)
        return json(result, result.ok ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/pou', async (request) => {
      const url = new URL(request.url)
      try {
        const result = this.pou(url.searchParams.get('path'), url.searchParams.get('name'))
        return json(result, result.ok ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/variables.csv', async (request) => {
      const path = new URL(request.url).searchParams.get('path')
      try {
        const result = this.csv(path)
        if (!result.ok) return json(result, 400)
        return download(`\uFEFF${result.text}`, 'text/csv; charset=utf-8', result.name)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/st-xml', async (request) => {
      const url = new URL(request.url)
      const path = url.searchParams.get('path')
      const format = url.searchParams.get('format') === 'plcopen' ? 'plcopen' : 'iec61131-10'
      try {
        const result = await this.stXml(path, format)
        if (!result.ok) return json(result, 400)
        const suffix = format === 'plcopen' ? '.plcopen.xml' : '.sysmac.xml'
        return download(result.xml, 'application/xml; charset=utf-8', `${result.name}${suffix}`)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/st-source', async (request) => {
      const path = new URL(request.url).searchParams.get('path')
      try {
        const result = await this.stSource(path)
        return json(result, result.ok ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/tia/list', async (request) => {
      const path = new URL(request.url).searchParams.get('path')
      try {
        const result = await this.tiaList(path)
        return json(result, result.ok ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/tia/blocks', async (request) => {
      const params = new URL(request.url).searchParams
      const path = params.get('path')
      const block = params.get('block')
      const limitParam = Number(params.get('limit'))
      try {
        const result = await this.tiaBlocks(path, {
          blocks: block ? [block] : undefined,
          limit: Number.isFinite(limitParam) && limitParam > 0 ? limitParam : undefined,
        })
        return json(result, result.ok ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/tia/compile', async (request) => {
      const path = new URL(request.url).searchParams.get('path')
      try {
        const result = await this.tiaCompile(path)
        return json(result, result.ok ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/eplan/status', async () => {
      try {
        const result = await eplanStatus()
        return json(result, result.ok ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/schneider/read', async (request) => {      const path = new URL(request.url).searchParams.get('path')
      try {
        const result = await this.schneiderRead(path)
        return json(result, result.ok ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/io', async (request) => {
      const params = new URL(request.url).searchParams
      const path = params.get('path')
      try {
        const result = await this.ioInventory(path, { refresh: params.get('fresh') === '1' })
        return json(result, result.ok ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/io.csv', async (request) => {
      const path = new URL(request.url).searchParams.get('path')
      try {
        const result = await this.ioInventory(path)
        if (!result.ok) return json(result, 400)
        return download(inventoryToCsv(result.inventory), 'text/csv; charset=utf-8', `${result.inventory.project || 'agentplc'}-io.csv`)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/hmi-points', async (request) => {
      const url = new URL(request.url)
      const path = url.searchParams.get('path')
      try {
        const table = await this.hmiTable(path, {
          format: url.searchParams.get('outputFormat') ?? url.searchParams.get('format'),
          device: url.searchParams.get('device') ?? undefined,
        })
        if (table.rows === 0) return json({ ok: false, error: 'No supported global scalar point was found in this project.' }, 400)
        const mediaType = table.format === 'sysmac-txt' ? 'text/plain; charset=utf-8' : 'text/csv; charset=utf-8'
        return download(table.text, mediaType, table.name)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/sysmac/verify', async (request) => {
      const path = new URL(request.url).searchParams.get('path')
      try {
        const result = this.verify(path)
        return json(result, result.ok ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/sysmac/review', async (request) => {
      const path = new URL(request.url).searchParams.get('path')
      try {
        const result = this.review(path)
        return json(result, result.ok ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/sysmac/compile', async (request) => {
      const path = new URL(request.url).searchParams.get('path')
      try {
        const result = await this.compile(path, {})
        // A finished compile may still contain errors; those belong in the body, not an HTTP failure.
        const ran = typeof result.errorCount === 'number'
        return json(result, ran ? 200 : 400)
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/pick-folder', async () => {
      try {
        const { mkdtempSync, writeFileSync } = await import('node:fs')
        const { tmpdir } = await import('node:os')
        const { join } = await import('node:path')
        const { run } = await import('./win.js')
        const directory = mkdtempSync(join(tmpdir(), 'agentplc-pick-'))
        const script = join(directory, 'pick.vbs')
        writeFileSync(
          script,
          'Set shell = CreateObject("Shell.Application")\n' +
            'Set folder = shell.BrowseForFolder(0, "Select a PLC project folder", 0)\n' +
            'If Not folder Is Nothing Then WScript.Echo folder.Self.Path\n',
          'utf8',
        )
        const result = await run('cscript.exe', ['//nologo', script], { timeoutMs: 90000 })
        const lines = String(result.stdout ?? '').trim().split(/\r?\n/).filter(Boolean)
        const path = lines.length > 0 ? lines[lines.length - 1].trim() : ''
        return json({ ok: Boolean(path), path })
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/roots', async (request) => {
      const params = new URL(request.url).searchParams
      const action = params.get('action')
      let path = params.get('path')
      const path64 = params.get('path64')
      if (path64) {
        try {
          path = Buffer.from(path64, 'base64').toString('utf8')
        } catch {
          // Fall back to the plain path parameter.
        }
      }
      try {
        if (action === 'add' || action === 'remove') {
          if (!path) return json({ ok: false, error: 'path is required for add/remove' }, 400)
          if (action === 'add') {
            const resolved = resolve(path)
            if (!existsSync(resolved)) return json({ ok: false, error: `Folder not found: ${resolved}` }, 400)
            let directory = false
            try {
              directory = statSync(resolved).isDirectory()
            } catch {
              directory = false
            }
            if (!directory) return json({ ok: false, error: `Not a folder: ${resolved}` }, 400)
            addUserRoot(resolved)
          } else {
            removeUserRoot(path)
          }
          const roots = this.refreshRoots()
          return json({ ok: true, ...roots, store: rootsStorePath() })
        }
        return json({ ok: true, config: this.configRoots, user: loadUserRoots(), effective: this.config.projectRoots, store: rootsStorePath() })
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    route('/agentplc/api/examples', async () => {
      try {
        return json(this.examples())
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
      }
    })

    const writeJson = (res, status, value) => {
      const text = JSON.stringify(value)
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(text),
      })
      res.end(text)
    }

    routeHandler('/agentplc/api/create', async (req, res) => {
      // POST carries the whole request as JSON so ST bodies never travel in a URL; GET stays as a fallback.
      const parseJson = (raw, field) => {
        if (!raw) return undefined
        try {
          return JSON.parse(raw)
        } catch {
          throw new Error(`Invalid JSON in the "${field}" parameter.`)
        }
      }
      try {
        let input
        if (req.method === 'POST') {
          const chunks = []
          let size = 0
          for await (const chunk of req) {
            size += chunk.length
            if (size > 4_000_000) {
              writeJson(res, 413, { ok: false, error: 'The request body is larger than 4 MB.' })
              return
            }
            chunks.push(chunk)
          }
          let body
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''))
          } catch {
            writeJson(res, 400, { ok: false, error: 'The request body is not valid JSON.' })
            return
          }
          input = body && typeof body === 'object' ? body : {}
        } else {
          const params = new URL(req.url ?? '', 'http://localhost').searchParams
          input = {
            template: params.get('template') ?? undefined,
            output: params.get('output') ?? undefined,
            projectName: params.get('projectName') ?? undefined,
            controller: params.get('controller') ?? undefined,
            variablesMode: params.get('variablesMode') ?? undefined,
            variables: parseJson(params.get('variables'), 'variables'),
            pous: parseJson(params.get('pous'), 'pous'),
            newPous: parseJson(params.get('newPous'), 'newPous') ?? [],
            compile: params.get('compile') === 'true',
            overwrite: params.get('overwrite') === 'true',
          }
        }
        const result = await this.createProject({
          template: input.template,
          output: input.output,
          projectName: input.projectName,
          controller: input.controller,
          variablesMode: input.variablesMode,
          variables: input.variables,
          pous: input.pous,
          newPous: Array.isArray(input.newPous) ? input.newPous : [],
          compile: input.compile === true,
          overwrite: input.overwrite === true,
        })
        writeJson(res, result.ok ? 200 : 400, result)
      } catch (error) {
        writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })

    routeHandler('/agentplc/api/tia/delete', async (req, res) => {
      try {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: 'Use POST with {"path","blocks"}.' })
          return
        }
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 1_000_000) {
            writeJson(res, 413, { ok: false, error: 'The request body is larger than 1 MB.' })
            return
          }
          chunks.push(chunk)
        }
        let body
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          writeJson(res, 400, { ok: false, error: 'The request body is not valid JSON.' })
          return
        }
        const result = await this.tiaDeleteBlocks(body?.path, body?.blocks)
        writeJson(res, result.ok ? 200 : 400, result)
      } catch (error) {
        writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })

    return () => disposers.forEach((dispose) => dispose())
  }

  registerTools(tools) {
    const disposers = []
    disposers.push(tools.register(this.#environmentTool()))
    disposers.push(tools.register(this.#sysmacTool()))
    disposers.push(tools.register(this.#stTool()))
    disposers.push(tools.register(this.#tiaTool()))
    disposers.push(tools.register(this.#ioTool()))
    disposers.push(tools.register(this.#schneiderTool()))
    disposers.push(tools.register(this.#eplanTool()))
    disposers.push(tools.register(this.#auditTool()))
    disposers.push(tools.register(this.#hmiTool()))
    return () => disposers.forEach((dispose) => dispose())
  }

  #hmiTool() {
    return {
      name: 'plc_hmi',
      description:
        'Weintek EasyBuilder Pro integration. "status" reports the EasyBuilder Pro installation and local HMI service state; ' +
        '"points" writes an import candidate (Sysmac eight-column TXT for .smc2, S7 absolute CSV for TIA); ' +
        '"service" checks or starts the local EBPro AI Studio service (MIT); "windows" lists open EBPro windows; "canvas" reads the active canvas; ' +
        '"tools" lists supported AI Studio tools; "call" forwards one named read-only AI Studio tool; ' +
        '"plan" creates a read-only HMI preview plan for a write tool and "apply" executes that plan after approval, with canvas readback and audit. ' +
        'Generated files are drafts: choose the driver/device, verify the mapping and compile in EasyBuilder Pro. It never downloads to an HMI and never talks to a live PLC.',
      parameters: {
        action: { type: 'string', required: true, enum: ['status', 'points', 'service', 'windows', 'canvas', 'tools', 'call', 'plan', 'apply'], description: 'Operation to run.' },
        path: { type: 'string', description: 'points: absolute .smc2 file or TIA project path.' },
        outputFormat: { type: 'string', enum: ['auto', 'sysmac-txt', 's7-csv'], description: 'points: output format; auto chooses by project kind.' },
        output: { type: 'string', description: 'points: output file; defaults to <project>.hmi.txt or <project>.hmi.csv beside the project.' },
        device: { type: 'string', description: 'points: EasyBuilder device name (also used as Sysmac HOST); defaults to the project name for S7/blank for Sysmac.' },
        start: { type: 'boolean', description: 'service/windows/canvas/call/plan/apply: start the configured EBPro AI Studio service when it is down.' },
        tool: { type: 'string', description: 'call/plan: AI Studio tool name from action "tools".' },
        arguments: { type: 'object', additionalProperties: true, description: 'call/plan: tool arguments object.' },
        planId: { type: 'string', description: 'apply: planId returned by action "plan".' },
      },
      output: toolOutput('HMI compatibility status or the generated point-table summary as JSON.'),
      execute: async (args) => {
        const action = String(args?.action ?? '')
        if (action === 'status') {
          const environment = await this.env(args?.refresh === true)
          const eb = environment.ecosystem?.easyBuilderPro ?? { installed: false, installs: [] }
          const hmiService = resolveHmiService(this.config)
          const serviceState = await getHmiServiceStatus(hmiService, { timeoutMs: 3000 })
          return toolResult(true, `EasyBuilder Pro ${eb.installed ? `found (${eb.installs.length} install(s))` : 'was not found'}; HMI service ${serviceState.running ? 'is running' : `is not running (${serviceState.error ?? serviceState.code ?? 'unavailable'})`}.`, {
            easyBuilderPro: eb,
            service: serviceState,
            routes: [
              { id: 'ebpro-ai-studio', license: 'MIT', tools: 35, verifiedEditor: 'EasyBuilder Pro 6.10.02.421s', requires: 'desktop EBPro with an open project; Python 3.10+' },
              { id: 'weintek-easybuilder-mcp', license: 'no general license declared', tools: 36, verifiedEditor: 'EasyBuilder Pro 6.10.02.284s', requires: 'Python 3.13; reference only unless the author grants a license' },
              { id: 'ebpro-hmi-toolkit', license: 'MIT', tools: 'README only (external wheel)', requires: 'emtp-toolkit wheel; source not in the repository' },
            ],
            note: 'EBPro AI Studio (MIT) is the local HMI execution layer; point-table export is built in. HMI writes go through plan/apply and are audited.',
          })
        }
        const hmiService = resolveHmiService(this.config)
        if (action === 'service') {
          const state = await ensureHmiService(hmiService, { start: args?.start === true, timeoutMs: 45000 })
          return toolResult(state.ok, state.ok ? (state.running ? 'HMI service is running.' : 'HMI service started.') : (state.error ?? 'HMI service is not running.'), state)
        }
        if (action === 'tools') {
          const tools = Object.entries(HMI_TOOL_ROUTES).map(([id, [method, path, query]]) => ({ id, method, path, write: HMI_WRITE_TOOLS.has(id) }))
          return toolResult(true, `${tools.length} EBPro AI Studio tool(s) available through action "call".`, { tools })
        }
        if (action === 'plan') {
          if (!args?.tool) throw new Error('action plan requires tool (an HMI write tool name from action "tools").')
          if (!HMI_TOOL_ROUTES[args.tool]) throw new Error(`Unknown Weintek tool: ${args.tool}`)
          if (!HMI_WRITE_TOOLS.has(args.tool)) {
            return toolResult(false, `HMI tool ${args.tool} is read-only; use action "call" directly.`, { code: 'HMI_TOOL_NOT_WRITE', tool: args.tool })
          }
          const state = await ensureHmiService(hmiService, { start: args?.start === true })
          if (!state.ok) return toolResult(false, state.error ?? 'HMI service is not running.', state)
          const current = await hmiCanvasBaseline(hmiService)
          if (!current.ok) return toolResult(false, current.error ?? 'Could not read the active EBPro canvas.', current)
          const writeArgs = args?.arguments && typeof args.arguments === 'object' ? args.arguments : {}
          const preflight = await hmiPlanPreflight(hmiService, args.tool, writeArgs, current.baseline)
          if (!preflight.ok) {
            return toolResult(false, `HMI preview failed: ${preflight.error ?? preflight.code ?? 'preflight rejected the layout'}`, {
              code: preflight.code ?? 'HMI_PLAN_PREFLIGHT_FAILED',
              tool: args.tool,
              baseline: current.baseline,
              validation: preflight.validation?.body ?? preflight.validation ?? null,
            })
          }
          const validation = preflight.validation && typeof preflight.validation === 'object'
            ? { ok: preflight.validation.ok !== false, errors: preflight.validation.errors ?? [], warnings: preflight.validation.warnings ?? [], count: preflight.validation.count ?? null }
            : null
          const payload = { tool: args.tool, arguments: writeArgs }
          const plan = createPlan({
            tool: 'plc_hmi',
            action: `hmi:${args.tool}`,
            targets: [],
            payload,
            context: { tool: args.tool, arguments: writeArgs, baseline: current.baseline, preflight: validation },
          })
          const audit = auditWrite({
            tool: 'plc_hmi',
            action: `plan:${args.tool}`,
            target: current.baseline.project ?? 'ebpro',
            planId: plan.id,
            stages: [stage('preview', 'passed', 'HMI preview plan created; no EBPro write')],
            outcome: 'planned',
            summary: `HMI preview plan for ${args.tool}`,
          })
          return toolResult(true, `HMI preview plan created (${plan.id}); no EBPro change. Review and approve before apply.`, {
            planId: plan.id,
            tool: args.tool,
            arguments: writeArgs,
            baseline: current.baseline,
            preflight: validation,
            createdAt: plan.createdAt,
            expiresAt: plan.expiresAt,
            audit,
          })
        }
        if (action === 'apply') {
          if (!args?.planId) throw new Error('action apply requires planId.')
          const verified = verifyPlan(args.planId)
          if (!verified.ok) return toolResult(false, `${verified.code}: ${verified.error}`, verified)
          const plan = verified.plan
          const context = plan?.context
          if (!context || !HMI_WRITE_TOOLS.has(context.tool) || !HMI_TOOL_ROUTES[context.tool]) {
            return toolResult(false, 'PLAN_MISMATCH: this plan has no valid HMI write context.', { code: 'PLAN_MISMATCH' })
          }
          const payload = { tool: context.tool, arguments: context.arguments ?? {} }
          if (sha256(stableStringify(payload)) !== plan.payloadHash) {
            return toolResult(false, 'PLAN_MISMATCH: the stored HMI plan payload does not match its preview hash.', { code: 'PLAN_MISMATCH' })
          }
          const state = await ensureHmiService(hmiService, { start: args?.start === true })
          if (!state.ok) return toolResult(false, state.error ?? 'HMI service is not running.', state)
          const before = await hmiCanvasBaseline(hmiService)
          if (!before.ok) return toolResult(false, before.error ?? 'Could not read the EBPro canvas before applying the plan.', { code: before.code ?? 'HMI_CANVAS_READ_FAILED', ...before })
          if (stableStringify(before.baseline) !== stableStringify(context.baseline)) {
            return toolResult(false, 'PLAN_STALE: the active EBPro project, page, or canvas changed since the preview; create a new preview.', {
              code: 'PLAN_STALE',
              planId: args.planId,
              preview: context.baseline,
              current: before.baseline,
            })
          }
          const write = await callHmiTool(hmiService, context.tool, context.arguments ?? {}, { timeoutMs: 600000 })
          const body = write.body
          const review = Boolean(body && (body.state === 'pending' || body.state === 'needs_review' || body.ok === false))
          let writeStatus
          let outcome
          let writeDetail
          if (!write.ok) {
            const ambiguous = write.code === 'HMI_SERVICE_TIMEOUT' || write.code === 'HMI_SERVICE_UNAVAILABLE' || (typeof write.status === 'number' && write.status >= 500)
            writeStatus = ambiguous ? 'unknown' : 'failed'
            outcome = ambiguous ? 'unknown' : 'failed'
            writeDetail = write.error ?? write.code ?? `HTTP ${write.status ?? 'error'}`
          } else if (review) {
            writeStatus = 'unknown'
            outcome = 'unknown'
            writeDetail = body.message ?? 'AI Studio reported an unconfirmed or review-needed state.'
          } else {
            writeStatus = 'passed'
            outcome = 'committed'
            writeDetail = `HTTP ${write.status ?? 200}${typeof body?.count === 'number' ? `, ${body.count} object(s)` : ''}`
          }
          let readback = null
          let readbackStage
          const after = await hmiCanvasBaseline(hmiService)
          if (after.ok) {
            const changed = stableStringify(after.baseline) !== stableStringify(context.baseline)
            readback = { before: context.baseline, after: after.baseline, changed }
            readbackStage = stage('readback', 'passed', `canvas read back: ${after.baseline.widgetCount} object(s); ${changed ? 'changed' : 'unchanged'} since preview`)
          } else {
            readbackStage = stage('readback', 'unknown', after.error ?? 'canvas readback failed')
          }
          if (outcome === 'committed' && readbackStage.status !== 'passed') outcome = 'unknown'
          const saveStage = context.tool === 'save_project'
            ? stage('save', writeStatus, writeDetail)
            : stage('save', 'not_run', 'save_project was not called')
          const stages = [
            stage('write', writeStatus, writeDetail),
            readbackStage,
            stage('compile', 'not_run', 'compile/simulate in EasyBuilder Pro after review'),
            saveStage,
          ]
          const summary = outcome === 'committed'
            ? `HMI ${context.tool} applied and canvas read back.`
            : outcome === 'unknown'
              ? `HMI ${context.tool} result is unverified; inspect EBPro before any retry.`
              : `HMI ${context.tool} failed: ${writeDetail}`
          const audit = auditWrite({
            tool: 'plc_hmi',
            action: `apply:${context.tool}`,
            target: before.baseline.project ?? 'ebpro',
            planId: args.planId,
            stages,
            outcome,
            summary,
          })
          markPlanUsed(args.planId, { outcome, summary })
          return toolResult(
            outcome === 'committed',
            summary + (outcome === 'unknown' ? ' OUTCOME_UNKNOWN: do not retry automatically; inspect EBPro first.' : ''),
            {
              planId: args.planId,
              tool: context.tool,
              baseline: context.baseline,
              current: after.ok ? after.baseline : null,
              result: write,
              readback,
              stages,
              outcome,
              audit,
            },
          )
        }
        if (action === 'windows' || action === 'canvas' || action === 'call') {
          const state = await ensureHmiService(hmiService, { start: args?.start === true })
          if (!state.ok) return toolResult(false, state.error ?? 'HMI service is not running.', state)
          let result
          if (action === 'windows') {
            result = await callHmiTool(hmiService, 'list_project_windows', {})
          } else if (action === 'canvas') {
            const selected = await ensureHmiInstanceSelected(hmiService)
            if (!selected.ok) return toolResult(false, selected.error ?? 'No EBPro project window is selected.', selected)
            result = await callHmiTool(hmiService, 'read_active_canvas', args?.arguments ?? {})
          } else {
            if (!args?.tool) throw new Error('action call requires tool (an AI Studio tool name from action "tools").')
            if (!HMI_TOOL_ROUTES[args.tool]) throw new Error(`Unknown Weintek tool: ${args.tool}`)
            if (HMI_WRITE_TOOLS.has(args.tool)) {
              return toolResult(false, `HMI write tool ${args.tool} is gated: first use action "plan" with the tool and arguments, review the read-only preview, then use action "apply" with its planId.`, { code: 'HMI_WRITE_REQUIRES_PLAN', tool: args.tool })
            }
            const noSelection = ['get_ebpro_environment', 'list_project_windows', 'select_ebpro_instance', 'query_ebpro_docs']
            if (!noSelection.includes(args.tool)) {
              const selected = await ensureHmiInstanceSelected(hmiService)
              if (!selected.ok) return toolResult(false, selected.error ?? 'No EBPro project window is selected.', selected)
            }
            result = await callHmiTool(hmiService, args.tool, args?.arguments && typeof args.arguments === 'object' ? args.arguments : {})
          }
          if (!result.ok) {
            return toolResult(false, `HMI ${action}${args?.tool ? ` (${args.tool})` : ''} failed: ${result.error ?? result.code ?? 'unknown error'}`, result)
          }
          return toolResult(true, `HMI ${action}${args?.tool ? ` (${args.tool})` : ''} succeeded.`, result)
        }
        if (action !== 'points') throw new Error('action must be status, points, service, windows, canvas, tools, call, plan or apply.')
        if (!args?.path) throw new Error('action points requires path.')
        const table = await this.hmiTable(args.path, {
          format: args?.outputFormat ?? args?.format,
          device: args?.device,
        })
        const project = table.project
        const defaultOutput = join(dirname(project.path), `${project.name}.hmi.${table.format === 'sysmac-txt' ? 'txt' : 'csv'}`)
        if (table.rows === 0) {
          return toolResult(false, `No supported global scalar point was found; no file written. ${table.note}`, {
            format: table.format,
            rows: 0,
            skipped: table.skipped,
            skippedCount: table.skippedCount ?? table.skipped.length,
            note: table.note,
          })
        }
        const output = args?.output ? resolve(String(args.output)) : defaultOutput
        mkdirSync(dirname(output), { recursive: true })
        writeFileSync(output, table.text, 'utf8')
        const stages = [
          stage('write', 'passed', `${table.rows} row(s) written`),
          stage('readback', 'unverified', 'file header and row count checked; EasyBuilder Pro import was not run'),
          stage('compile', 'not_run', 'compile in EasyBuilder Pro after importing'),
        ]
        const audit = auditWrite({
          tool: 'plc_hmi',
          action: 'points',
          target: output,
          planId: null,
          stages,
          outcome: 'committed',
          summary: `${table.rows} point(s), ${table.skippedCount ?? table.skipped.length} skipped (${table.format})`,
        })
        return toolResult(
          true,
          `Wrote ${table.rows} point(s) to ${output} (${table.format}${table.skippedCount ? `, ${table.skippedCount} skipped` : ''}). ${table.note}`,
          { path: output, format: table.format, rows: table.rows, skipped: table.skipped, skippedCount: table.skippedCount ?? table.skipped.length, note: table.note, stages, outcome: 'committed', audit },
        )
      },
    }
  }

  #auditTool() {
    return {
      name: 'plc_audit',
      description:
        'Read the plugin write-audit log. Every write records a hash-chained entry (tool, action, target, outcome, stages, planId). ' +
        '"list" returns recent records and verifies the whole chain; "verify" returns only the chain verification. Read-only.',
      parameters: {
        action: { type: 'string', enum: ['list', 'verify'], description: 'list (default) or verify.' },
        limit: { type: 'number', description: 'Maximum records returned by list (default 100, max 1000).' },
        tool: { type: 'string', description: 'Optional exact tool-name filter, e.g. plc_tia.' },
      },
      output: toolOutput('Audit records and hash-chain verification as JSON.'),
      execute: async (args) => {
        const action = String(args?.action ?? 'list')
        if (action !== 'list' && action !== 'verify') throw new Error('action must be list or verify.')
        const result = readAudit({ limit: args?.limit, tool: args?.tool })
        const chain = result.verification
        const summary = chain.ok
          ? `Audit chain OK (${chain.entries} record(s), head ${chain.head.slice(0, 12)}...), ${result.entries.length} shown; log ${result.path}.`
          : `Audit chain BROKEN (${chain.problems.length} problem(s)); ${result.entries.length} shown; log ${result.path}.`
        return toolResult(chain.ok, summary, action === 'verify' ? result.verification : result)
      },
    }
  }

  #eplanTool() {
    return {
      name: 'plc_eplan',
      description:
        'Drive the running EPLAN Electric P8 instance through its Remote Client API (Windows PowerShell, no EPLAN restart). ' +
        'EPLAN 2.9.4 is installed here; Remote Client must be allowed under File > Settings > Workstation > Interfaces > Remote access. ' +
        'Actions: status (installs, process, remote port), open (open a .elk project), exportPdf (export the current/selected project to PDF), ' +
        'and action (run a named EPLAN action with parameters, the escape hatch for project/report/export actions not wrapped here). ' +
        'script runs a C# script inside EPLAN through ExecuteScript (this is how pages/symbols can be created programmatically; the script runs with the users full privileges, so only run scripts you wrote and reviewed). ' +
        'Reads and writes happen in EPLAN itself; nothing is downloaded to a PLC. Prefer exportPdf and read-only actions unless the user explicitly asks to modify the project.',
      parameters: {
        action: { type: 'string', required: true, enum: ['status', 'open', 'exportPdf', 'action', 'script'], description: 'Operation to run against EPLAN.' },
        path: { type: 'string', description: 'open: absolute .elk project path.' },
        openMode: { type: 'string', enum: ['Standard', 'ReadOnly', 'Exclusive'], description: 'open: EPLAN open mode.' },
        output: { type: 'string', description: 'exportPdf: absolute PDF output path (workspace recommended).' },
        projectName: { type: 'string', description: 'exportPdf: optional project name; omit for the focused project.' },
        exportScheme: { type: 'string', description: 'exportPdf: optional EPLAN export scheme name.' },
        name: { type: 'string', description: 'action: EPLAN action name, e.g. "export" or "ProjectOpen".' },
        parameters: { type: 'object', additionalProperties: true, description: 'action: EPLAN action parameters as a JSON object.' },
        scriptPath: { type: 'string', description: 'script: absolute path to a C# script containing an [Start] method.' },
      },
      output: toolOutput('EPLAN installation/process/remote status, or the action result, as JSON.'),
      execute: async (args) => {
        const action = args?.action
        if (action === 'status') {
          const result = await eplanStatus()
          if (result.ok !== true) return toolResult(false, `EPLAN status failed: ${result.error ?? 'unknown error'}`, result)
          const install = result.installs?.[0]
          const summary =
            `EPLAN ${install ? install.version : 'not installed'}${install ? ` at ${install.path}` : ''}; ` +
            `process ${result.process ? `PID ${result.process.id} (${result.process.responding ? 'responding' : 'not responding'})` : 'not running'}; ` +
            `remote port ${result.port ?? 'unknown'}.`
          return toolResult(true, summary, result)
        }
        if (action === 'open') {
          if (!args?.path) throw new Error('action open requires path (a .elk project).')
          const result = await eplanOpen(args.path, args.openMode)
          return toolResult(result.ok === true, result.ok === true ? `Opened ${result.path} in EPLAN.` : `EPLAN open failed: ${result.error ?? result.result?.message ?? 'unknown error'}`, result)
        }
        if (action === 'exportPdf') {
          if (!args?.output) throw new Error('action exportPdf requires output (a PDF path).')
          const result = await eplanExportPdf({ output: args.output, projectName: args.projectName, exportScheme: args.exportScheme })
          const summary = result.ok === true
            ? `Exported the EPLAN project to ${result.output} (${Math.round((result.sizeBytes ?? 0) / 1024)} KB).`
            : `EPLAN PDF export failed: ${result.error ?? result.result?.message ?? 'no file was written'}`
          return toolResult(result.ok === true, summary, result)
        }
        if (action === 'action') {
          if (!args?.name) throw new Error('action action requires name (the EPLAN action name).')
          const result = await eplanAction(args.name, args.parameters ?? {})
          return toolResult(result.ok === true, result.ok === true ? `EPLAN action ${args.name} finished.` : `EPLAN action ${args.name} failed: ${result.error ?? result.result?.message ?? 'unknown error'}`, result)
        }
        if (action === 'script') {
          if (!args?.scriptPath) throw new Error('action script requires scriptPath (a .cs file with an [Start] method).')
          const result = await eplanRunScript(args.scriptPath)
          return toolResult(result.ok === true, result.ok === true ? `EPLAN script executed: ${args.scriptPath}` : `EPLAN script failed: ${result.error ?? result.result?.message ?? 'unknown error'}`, result)
        }
        throw new Error('action must be status, open, exportPdf, action or script.')
      },
    }
  }

  #schneiderTool() {
    return {
      name: 'plc_schneider',
      description:
        'Work with Schneider EcoStruxure Machine Expert - Basic (Modicon M221) .smbp projects offline. ' +
        'The .smbp file is plain XML: this tool validates M221 addresses (inputs %I0.n, outputs %Q0.n, memory %Mn, system %Sn, timer %TMn.Q, counter %Cn.D), ' +
        'writes ladder as IL into the first POU, keeps a .bak, and reads the stored rungs back to confirm the write. ' +
        'Rungs are JSON: {"comment": "Run", "elements": [{"kind":"NO","args":["%I0.0"]}, {"kind":"NC","args":["%I0.1"]}, {"kind":"OUT","args":["%M0"]}]}; ' +
        'parallel branches use {"branch": [[elements...], [elements...]]}. Timers: TON/TOF/TP with [%TMn, preset, base]; counters: CTU with [%Cn, preset, reset?]. ' +
        'Offline editing needs only Python 3; compiling requires Machine Expert - Basic itself (this tool does not drive its GUI, so compile there). ' +
        'write is a preview/apply pair: call write with preview:true, then pass the returned planId; PLAN_STALE/PLAN_MISMATCH is refused. ' +
        'Nothing is downloaded or written to a live controller.',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['status', 'instructions', 'listTemplates', 'new', 'write', 'read', 'validate'],
          description:
            'status: Python/template/Machine Expert detection. instructions: supported element kinds. listTemplates: bundled controllers. ' +
            'new: copy a bundled empty .smbp to path. write: replace the first POU rungs with your JSON and read them back. ' +
            'read: show the stored rungs/IL/symbols. validate: check rungs without writing.',
        },
        path: { type: 'string', description: 'Absolute .smbp path (new/write/read, optional for validate).' },
        template: { type: 'string', description: 'new: template name, default TM221M16R.' },
        rungs: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'write/validate: rung JSON array.' },
        symbols: { type: 'object', additionalProperties: { type: 'string' }, description: 'write/validate: optional symbol per address, e.g. {"%I0.0":"START_PB"}.' },
        preview: { type: 'boolean', description: 'write: validate rungs and return a planId without modifying the .smbp.' },
        planId: { type: 'string', description: 'write: planId returned by preview:true; required for the actual write; PLAN_STALE/PLAN_MISMATCH is refused.' },
      },
      output: toolOutput('Schneider detection, validation findings, or the read-back rungs/IL, as JSON.'),
      execute: async (args) => {
        const action = args?.action
        const python = await this.python()
        if (action === 'status') {
          const machineExpert = detectMachineExpert()
          const templates = listTemplates()
          const data = {
            python: python ? `${python.command} ${python.version}` : null,
            machineExpert,
            templates,
            offlineEditing: python !== null,
          }
          const summary =
            `Schneider Machine Expert - Basic: ${machineExpert.installed ? `installed at ${machineExpert.path}` : 'not installed (offline .smbp editing still works)'}; ` +
            `templates ${templates.join(', ') || 'none'}; Python ${python ? python.version : 'missing'}.`
          return toolResult(true, summary, data)
        }
        if (!python) return toolResult(false, 'Python 3 was not found; the Schneider backend needs it.', { python: null })
        if (action === 'listTemplates') {
          const templates = listTemplates()
          return toolResult(true, `Schneider templates: ${templates.join(', ') || 'none'}.`, { templates })
        }
        const run = (name, payload) => runSchneider(python, name, payload)
        if (action === 'instructions') {
          const result = await run('instructions', {})
          return toolResult(result.ok, result.ok ? `Schneider element kinds: ${Object.keys(result.kinds ?? {}).join(', ')}.` : result.error, result)
        }
        if (action === 'new') {
          if (!args?.path) throw new Error('action new requires path (a .smbp file to create).')
          const result = await run('new_project', { path: args.path, template: args.template })
          const stages = [stage('write', result.ok ? 'passed' : 'failed', result.ok ? String(result.path) : result.error ?? 'create failed'), stage('readback', 'not_run'), stage('compile', 'not_run', 'Machine Expert - Basic is not installed')]
          const audit = result.ok ? auditWrite({ tool: 'plc_schneider', action: 'new', target: result.path, stages, outcome: 'committed' }) : null
          return toolResult(result.ok, result.ok ? `Created ${result.path} from template ${result.template}.` : result.error, { ...result, stages, outcome: result.ok ? 'committed' : 'failed', audit })
        }
        if (action === 'write') {
          if (!args?.path) throw new Error('action write requires path.')
          if (!Array.isArray(args?.rungs)) throw new Error('action write requires rungs (a JSON array).')
          const payload = { path: args.path, rungs: args.rungs, symbols: args.symbols ?? {} }
          if (args?.preview === true) {
            const validation = await run('validate', payload)
            if (!validation.ok) {
              return toolResult(false, `Schneider preview rejected: ${(validation.findings ?? []).map((finding) => finding.message ?? finding).join('; ') || validation.error}`, {
                ...validation,
                preview: true,
              })
            }
            const record = createPlan({ tool: 'plc_schneider', action: 'write', targets: [args.path], payload })
            return toolResult(true, `Schneider preview ready — no write. planId ${record.id}; call write with this planId to apply.`, {
              preview: true,
              planId: record.id,
              plan: describePlan(record),
              validation,
            })
          }
          if (!args?.planId) {
            throw new Error('plc_schneider write is a write operation. Call write with preview:true first, then pass the returned planId.')
          }
          const check = verifyPlan(args.planId, { payload })
          if (!check.ok) {
            auditWrite({
              tool: 'plc_schneider',
              action: 'write',
              target: args.path,
              planId: args.planId,
              stages: [],
              outcome: 'stale',
              summary: `${check.code}: ${check.error}`,
            })
            return toolResult(false, `${check.code}: ${check.error}`, { ok: false, code: check.code, error: check.error, changed: check.changed, planId: args.planId })
          }
          const result = await run('write_program', payload)
          const summary = result.ok
            ? `Wrote ${result.rungs} rung(s) to ${result.path}; read-back matches: ${result.il_matches === true ? 'yes' : 'no'}${result.backup ? `; backup ${result.backup}` : ''}.`
            : `Schneider write rejected: ${(result.findings ?? []).map((finding) => finding.message ?? finding).join('; ') || result.error}`
          const stages = [
            stage('write', result.ok ? 'passed' : 'failed', result.ok ? `${result.rungs} rung(s) written` : 'rejected before writing'),
            stage('readback', result.ok ? (result.il_matches === true ? 'passed' : 'failed') : 'not_run', result.ok ? `IL read-back ${result.il_matches === true ? 'matched' : 'did not match'}` : 'not run'),
            stage('compile', 'not_run', 'Machine Expert - Basic is not installed; compile the copy there'),
          ]
          const outcome = result.ok ? 'committed' : 'failed'
          const audit = result.ok ? auditWrite({ tool: 'plc_schneider', action: 'write', target: result.path, planId: args.planId, stages, outcome, summary }) : null
          return toolResult(result.ok === true, summary, { ...result, stages, outcome, audit })
        }
        if (action === 'read') {
          if (!args?.path) throw new Error('action read requires path.')
          const result = await run('read_program', { path: args.path })
          const rungs = result?.pous?.[0]?.rungs?.length ?? 0
          return toolResult(result.ok !== false, `Read ${result.path ?? args.path}: ${result.pous?.length ?? 0} POU(s), first POU ${rungs} rung(s).`, result)
        }
        if (action === 'validate') {
          if (!Array.isArray(args?.rungs)) throw new Error('action validate requires rungs (a JSON array).')
          const result = await run('validate', { path: args.path, rungs: args.rungs, symbols: args.symbols ?? {} })
          const findings = result.findings ?? []
          return toolResult(result.ok === true, result.ok === true ? 'Rungs are valid for the M221 template.' : `Validation: ${findings.map((finding) => finding.message ?? finding).join('; ')}`, result)
        }
        throw new Error('action must be status, instructions, listTemplates, new, write, read or validate.')
      },
    }
  }

  #environmentTool() {
    return {
      name: 'plc_env',
      description:
        'Detect this machine\'s PLC engineering toolchain before promising automation: Siemens TIA Portal installations with the Openness assembly, ' +
        'the current user\'s "Siemens TIA Openness" group membership, OMRON Sysmac Studio, Weintek EasyBuilder Pro, STEP 7-Micro/WIN SMART, ' +
        'Mitsubishi GX Works2/3, EPLAN platforms, Automation Engineering Workbench, .NET Framework, Windows PowerShell, Python 3, ' +
        'and the directories scanned for projects. Read-only.',
      parameters: {
        refresh: { type: 'boolean', description: 'Probe again instead of using the cached snapshot (cache lives 60 seconds).' },
      },
      output: toolOutput('The full detection snapshot as JSON.'),
      execute: async (args) => {
        const environment = await this.env(args?.refresh === true)
        const python = await this.python()
        const data = {
          tiaPortal: environment.tiaPortal,
          sysmacStudio: environment.sysmacStudio,
          ecosystem: environment.ecosystem,
          runtime: environment.runtime,
          python: python ? `${python.command} ${python.version}` : null,
          converterReady: converterReady(),
          scanRoots: resolveScanRoots(this.config),
          auditLog: auditLogPath(),
          planStore: planStoreDir(),
        }
        const summary = [
          environment.tiaPortal.installed
            ? `TIA Portal ${environment.tiaPortal.installs.map((install) => install.version).join('/')} installed; ` +
              `Openness APIs ${environment.tiaPortal.apis.map((api) => `${api.version}@${api.portal}`).join(', ') || 'missing'}; ` +
              `Openness group ${environment.tiaPortal.userInOpennessGroup === true ? 'member' : environment.tiaPortal.userInOpennessGroup === false ? 'not a member (automation blocked)' : 'unknown'}` +
              `${environment.tiaPortal.enablement ? `; enable with "${environment.tiaPortal.enablement.command}" in an elevated shell, then sign out and back in` : ''}.`
            : 'TIA Portal: not installed.',
          environment.sysmacStudio.installed ? 'OMRON Sysmac Studio: installed.' : 'OMRON Sysmac Studio: not installed (offline .smc2 reading and creation still work).',
          `Python 3: ${python ? python.version : 'not found'} (needed for ST to Sysmac XML conversion).`,
          `Ecosystem: EasyBuilder Pro ${environment.ecosystem?.easyBuilderPro?.installed ? 'installed' : 'not found'}; ` +
            `Micro/WIN SMART ${environment.ecosystem?.microWinSmart?.installed ? 'installed' : 'not found'}; ` +
            `GX Works ${environment.ecosystem?.gxWorks?.installed ? 'installed' : 'not found'}; ` +
            `EPLAN ${environment.ecosystem?.eplan?.installs?.map((install) => install.version).join('/') || 'not found'}; ` +
            `TIA Workbench ${environment.ecosystem?.tiaWorkbench?.installed ? 'installed' : 'not found'}.`,
          `Scanning ${data.scanRoots.length} project root(s).`,
        ].join(' ')
        return toolResult(true, summary, data)
      },
    }
  }

  #sysmacTool() {
    return {
      name: 'plc_sysmac',
      description:
        'Work with OMRON Sysmac Studio projects offline: list projects under the scanned roots, summarize one project ' +
        '(controller, tasks, POUs with language and line counts, variable tables), filter its variable table, read one POU body ' +
        '(ST source or ladder rungs), and CREATE a new .smc2 project from a template .smc2 by writing your ST bodies and global ' +
        'variable table into it. Reading and creation need no Sysmac Studio installation; the produced .smc2 opens in Sysmac Studio. ' +
        'Creation is a preview/apply pair: call create with preview:true, then create again with the returned planId; the target or inputs changing in between returns PLAN_STALE/PLAN_MISMATCH. ' +
        'Rules that keep generated programs compilable: (1) the global variable table accepts only ordinary data types (BOOL/INT/REAL/...); ' +
        'function-block instances such as TON belong in the POU-local table with scope VAR. (2) Every global variable used by a program must ' +
        'also be declared in that POU with scope VAR_EXTERNAL (same name and type) — otherwise Sysmac reports 未定义的标识符. ' +
        '(3) ST only: ladder editing and IO assignment (AT addresses) are NOT automated; tasks cannot be created or their periods changed, ' +
        'though a new program can be attached to an existing task by name. ' +
        '(4) Prefer compile:true and fix the compiler errors it returns; warnings are usually ignorable. ' +
        '(5) create with autoFix:true adds the missing VAR_EXTERNAL mirrors for new programs before writing (declarations only).',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['scan', 'overview', 'variables', 'pou', 'export-variables', 'create', 'verify', 'review', 'compile', 'design'],
          description:
            'scan: list projects. overview: summarize one project. variables: filter one project\'s variables. ' +
            'pou: read one POU body. export-variables: write the variable table as CSV. ' +
            'create: write a new .smc2 project from a template plus your ST bodies and variables. ' +
            'verify: run the offline static check on one project (undeclared names, duplicate variables, duplicate addresses, unbalanced blocks). ' +
            'review: design review of every ST POU (alarm level/edge, interlock dropped after start, close timeout disabled, dead edge instances, duplicate assignments, self-referential latches) with severity, line and suggestion. ' +
            'design: read-only inventory for planning (existing POUs, global variables with IO addresses, tasks) — no file is written. ' +
            'compile: ask Sysmac Studio to run "check all programs" (F7) and "rebuild controller" on a copy of the project, then read the compiler messages back (requires confirming one UAC prompt).',
        },
        path: { type: 'string', description: 'Absolute .smc2 path; required for overview/variables/pou/export-variables.' },
        pou: { type: 'string', description: 'POU name for action "pou", as listed by action "overview".' },
        query: { type: 'string', description: 'Case-insensitive filter over variable name, data type, address and comment (action "variables").' },
        limit: { type: 'integer', description: 'Maximum rows for action "variables" (default 120, max 1000).' },
        output: {
          type: 'string',
          description:
            'For export-variables: CSV path (defaults next to the project). For create: the new .smc2 path ' +
            '(defaults to the template directory with the project name).',
        },
        template: {
          type: 'string',
          description:
            'Action "create": absolute .smc2 template path, normally found with action "scan". ' +
            'The bundled examples/AgentPLC_Demo.smc2 is accepted as a fallback (no scan root needed); with it, output defaults to Documents.',
        },
        projectName: { type: 'string', description: 'Action "create": project name written into the new archive.' },
        controller: {
          type: 'string',
          description: 'Action "create": controller model string, such as "NX502-1600 Ver. 1.66". Omit to keep the template controller.',
        },
        variablesMode: {
          type: 'string',
          enum: ['replace', 'merge', 'keep'],
          description:
            'Action "create": how the global variable table is written. replace (default) uses only the supplied variables; ' +
            'merge keeps the template variables and adds/replaces by name; keep leaves the template table untouched.',
        },
        variables: {
          type: 'array',
          description: 'Action "create": global variables to write: name, dataType, optional address, comment, initialValue, networkPublish, retain, readOnly. Only ordinary data types here (BOOL/INT/REAL/...); TON and other function-block instances must go into newPous[].variables with scope VAR.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', required: true },
              dataType: { type: 'string', required: true },
              address: { type: 'string' },
              comment: { type: 'string' },
              initialValue: { type: 'string' },
              networkPublish: { type: 'string' },
              retain: { type: 'boolean' },
              readOnly: { type: 'boolean' },
            },
          },
        },
        pous: {
          type: 'array',
          description: 'Action "create": ST bodies to write into the template\'s existing POUs, matched by name.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', required: true },
              stText: { type: 'string', required: true },
            },
          },
        },
        overwrite: { type: 'boolean', description: 'Action "create": replace an existing output file (default false).' },
        preview: {
          type: 'boolean',
          description: 'Action "create": validate the template/input and return a planId without building or writing the .smc2.',
        },
        planId: {
          type: 'string',
          description: 'Action "create": planId returned by preview:true; required for the actual build. A changed template/target/input returns PLAN_STALE or PLAN_MISMATCH.',
        },
        verify: {
          type: 'boolean',
          description:
            'Action "create": run the offline static check on the written archive (default true). ' +
            'The check is not the vendor compiler; it catches undeclared identifiers, duplicate variables, duplicate AT addresses and unbalanced blocks.',
        },
        autoFix: {
          type: 'boolean',
          description:
            'Action "create": before writing, add VAR_EXTERNAL mirrors for globals that newPous bodies use but do not declare (default false). ' +
            'Only declarations are added, matched against the project global table; the ST body and other POUs are untouched, and the vendor compile still decides.',
        },
        keepScreenshot: { type: 'boolean', description: 'Action "compile": keep the Sysmac screenshot used as an OCR fallback (default false).' },
        compile: {
          type: 'boolean',
          description:
            'Action "create": run the vendor compile right after writing the archive (default false). ' +
            'It copies the project, opens Sysmac Studio elevated, runs check-all-programs and rebuild, and returns the real compiler errors. ' +
            'Takes 1-2 minutes and one UAC confirmation; warnings are reported but usually ignorable.',
        },
        newPous: {
          type: 'array',
          description:
            'Action "create": add new POUs by cloning the template program entity (fresh GUIDs, body, local variable table). ' +
            'Task assignment stays with the user: a new program is not attached to any task unless you pass taskName or associateTask:true. ' +
            'Names must not collide with existing POUs or each other. Put local VAR declarations (TON/FB instances) and the VAR_EXTERNAL mirrors ' +
            'of the globals this POU reads/writes into variables, or the program will not compile.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'New POU name, e.g. PRG_NewDemo.' },
              type: { type: 'string', enum: ['Program', 'FunctionBlock'], description: 'POU kind: Program (task-associated, default) or FunctionBlock (called from code).' },
              stText: { type: 'string', description: 'ST body to write into the new POU.' },
              associateTask: {
                type: 'boolean',
                description:
                  'Program only: pass true to attach the new program to the first task (or the taskName when both are given). ' +
                  'Default false — the user assigns tasks in Sysmac Studio, and the result reports whether the POU is attached.',
              },
              taskName: {
                type: 'string',
                description:
                  'Program only: exact task name to attach to, such as "PrimaryTask". Giving a taskName attaches the program even without associateTask.',
              },
              variables: {
                type: 'array',
                description: 'Local variables to append to the new POU table (default type BOOL).',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'Variable name.' },
                    dataType: { type: 'string', description: 'IEC type such as BOOL, INT, REAL; function-block types (TON) belong in scope VAR.' },
                    scope: { type: 'string', enum: ['VAR', 'VAR_EXTERNAL'], description: 'VAR (internal, default) or VAR_EXTERNAL (mirror of a global variable used by the program).' },
                    address: { type: 'string', description: 'Optional AT address.' },
                    comment: { type: 'string', description: 'Optional comment.' },
                  },
                },
              },
            },
            required: ['name', 'stText'],
          },
        },
      },
      output: toolOutput('Structured JSON result.'),
      execute: async (args) => {
        const action = String(args?.action ?? '')
        if (action === 'scan') {
          const inventory = this.store.inventory(true)
          const projects = inventory.projects.map((project) => ({
            kind: project.kind,
            name: project.name,
            path: project.path,
            version: project.version,
            modifiedAt: project.modifiedAt,
            sizeBytes: project.sizeBytes,
          }))
          const counts = projects.reduce((total, project) => {
            total[project.kind] = (total[project.kind] ?? 0) + 1
            return total
          }, {})
          return toolResult(
            true,
            `Found ${projects.length} project item(s) under ${inventory.roots.join(', ')}: ${counts.sysmac ?? 0} .smc2, ${counts.tia ?? 0} TIA, ${counts.schneider ?? 0} .smbp, ${counts.st ?? 0} .st${inventory.truncated ? ' (scan hit its limit)' : ''}.`,
            { roots: inventory.roots, truncated: inventory.truncated, counts, projects },
          )
        }
        if (action === 'export-variables') {
          const result = this.csv(args?.path)
          if (!result.ok) throw new Error(result.error)
          const target = args?.output ? String(args.output) : undefined
          const inspected = this.store.inspect(args?.path)
          if (!inspected.ok) throw new Error(inspected.error)
          const { writeFileSync } = await import('node:fs')
          const { dirname, join } = await import('node:path')
          const path = target ?? join(dirname(inspected.project.path), `${inspected.project.name}.variables.csv`)
          writeFileSync(path, `\uFEFF${result.text}`, 'utf8')
          const stages = [
            stage('write', 'passed', `${result.text.split('\n').length - 1} variable row(s) written`),
            stage('readback', 'not_run'),
            stage('compile', 'not_run', 'variable CSV export only'),
          ]
          const audit = auditWrite({ tool: 'plc_sysmac', action: 'export-variables', target: path, stages, outcome: 'committed' })
          return toolResult(true, `Wrote ${result.text.split('\n').length - 1} variable rows to ${path}.`, { path, stages, outcome: 'committed', audit })
        }

        if (action === 'create') {
          const requestedTemplate = args?.template ?? args?.path
          const inspected = this.store.inspect(requestedTemplate)
          const example = inspected.ok ? undefined : bundledExampleTemplate(requestedTemplate)
          if (!inspected.ok && !example) throw new Error(inspected.error)
          if (inspected.ok && inspected.project.kind !== 'sysmac') throw new Error('A create template must be an OMRON .smc2 project.')
          const templatePath = inspected.ok ? inspected.project.path : example
          const exampleName = 'AgentPLC_项目'
          const projectName = typeof args?.projectName === 'string' && args.projectName.trim() !== '' ? args.projectName : example ? exampleName : undefined
          let output = typeof args?.output === 'string' && args.output.trim() !== '' ? args.output : undefined
          if (!output && example) {
            // Writing next to the bundled example would pollute the plugin install.
            const documents = join(homedir(), 'Documents')
            mkdirSync(documents, { recursive: true })
            output = join(documents, `${projectName}.smc2`)
          }
          // Tool arguments may be frozen by the host; clone before autoFix adds declarations.
          const requestedNewPous = (Array.isArray(args?.newPous) ? args.newPous : [])
            .filter((pou) => pou && pou.name)
            .map((pou) => ({ ...pou, variables: Array.isArray(pou.variables) ? [...pou.variables] : [] }))
          let autoFixReport = []
          let autoFixError
          if (args?.autoFix === true && requestedNewPous.length > 0) {
            try {
              const { completeExternalMirrors } = await import('./sysmac-autofix.js')
              autoFixReport = completeExternalMirrors({
                template: templatePath,
                variables: args?.variables,
                variablesMode: args?.variablesMode,
                newPous: requestedNewPous,
              })
            } catch (error) {
              autoFixError = error instanceof Error ? error.message : String(error)
            }
          }
          // The create request is a preview/apply pair. A plan binds the template, target and all ST/variable input.
          const sysmacCreatePayload = {
            template: templatePath,
            output,
            projectName,
            controller: args?.controller,
            variablesMode: args?.variablesMode,
            variables: args?.variables,
            pous: args?.pous,
            newPous: requestedNewPous,
            overwrite: args?.overwrite === true,
            verify: args?.verify !== false,
            compile: args?.compile === true,
            autoFix: args?.autoFix === true,
          }
          if (args?.preview === true) {
            const record = createPlan({
              tool: 'plc_sysmac',
              action: 'create',
              targets: [templatePath, output].filter(Boolean),
              payload: sysmacCreatePayload,
            })
            return toolResult(true, `Create preview ready — no file written. planId ${record.id}; call create with this planId to write.`, {
              preview: true,
              planId: record.id,
              plan: describePlan(record),
              template: templatePath,
              output,
              projectName,
              variables: Array.isArray(args?.variables) ? args.variables.length : undefined,
              pous: Array.isArray(args?.pous) ? args.pous.map((pou) => pou?.name).filter(Boolean) : [],
              newPous: requestedNewPous.map((pou) => pou.name),
              autoFix: autoFixReport,
              autoFixError,
              note: 'Preview validates the template and input only; no .smc2 was built. The apply call rebuilds with the same arguments and refuses PLAN_STALE / PLAN_MISMATCH.',
            })
          }
          if (!args?.planId) {
            throw new Error('plc_sysmac create is a write operation. Call create with preview:true first, then pass the returned planId.')
          }
          const planCheck = verifyPlan(args.planId, { payload: sysmacCreatePayload })
          if (!planCheck.ok) {
            auditWrite({
              tool: 'plc_sysmac',
              action: 'create',
              target: output,
              planId: args.planId,
              stages: [],
              outcome: 'stale',
              summary: `${planCheck.code}: ${planCheck.error}`,
            })
            return toolResult(false, `${planCheck.code}: ${planCheck.error}`, {
              ok: false,
              code: planCheck.code,
              error: planCheck.error,
              changed: planCheck.changed,
              planId: args.planId,
            })
          }
          const result = buildSysmacProject({
            template: templatePath,
            output,
            projectName,
            controller: args?.controller,
            variablesMode: args?.variablesMode,
            variables: args?.variables,
            pous: args?.pous,
            overwrite: args?.overwrite === true,
          })
          result.autoFix = autoFixReport
          if (autoFixError) result.autoFixError = autoFixError
          const written = result.changes.pous.reduce((total, pou) => total + pou.lines, 0)
          if (requestedNewPous.length > 0) {
            try {
              const { addPousToProject } = await import('./smc2-add-pou.js')
              const pouResult = addPousToProject({
                template: result.path,
                output: result.path,
                pous: requestedNewPous,
                overwrite: true,
              })
              result.newPous = pouResult.added
              result.pousAfterCreate = pouResult.pous
              const { statSync } = await import('node:fs')
              result.sizeBytes = statSync(result.path).size
            } catch (error) {
              try {
                const { rmSync } = await import('node:fs')
                rmSync(result.path, { force: true })
              } catch {
                // Leave nothing half-written behind.
              }
              throw error
            }
          }
          let verification
          if (args?.verify !== false) {
            try {
              verification = verifySysmacProject(result.path)
              result.verification = verification
            } catch (error) {
              result.verificationError = error instanceof Error ? error.message : String(error)
            }
          }
          const expectedBodies = [...(Array.isArray(args?.pous) ? args.pous : []), ...requestedNewPous].filter(
            (pou) => pou && typeof pou.name === 'string' && typeof pou.stText === 'string' && pou.stText.trim() !== '',
          )
          if (expectedBodies.length > 0) result.readback = readbackBodies(result.path, expectedBodies)
          const readbackNote = result.readback
            ? `Read-back: ${result.readback.matched}/${result.readback.checked} POU body/bodies matched` +
              `${result.readback.mismatches?.length ? ` — mismatch: ${result.readback.mismatches.map((item) => item.pou).join(', ')}` : ''}. `
            : ''
          const auditCreate = (compiled) => {
            const compileStage = compiled
              ? stage(
                  'compile',
                  typeof compiled.errorCount === 'number' ? (compiled.errorCount === 0 ? 'passed' : 'failed') : compiled.ok ? 'passed' : 'failed',
                  typeof compiled.errorCount === 'number' ? `${compiled.errorCount} error(s), ${compiled.warningCount ?? '?'} warning(s)` : compiled.error ?? 'vendor compile did not run',
                )
              : stage('compile', 'not_run', 'pass compile:true to run the Sysmac compiler')
            const readbackStage = result.readback
              ? stage('readback', result.readback.ok === false ? 'failed' : 'passed', `matched ${result.readback.matched}/${result.readback.checked} POU body(ies)`)
              : verification
                ? stage('readback', 'unverified', 'static verification only; no ST body was requested for read-back')
                : stage('readback', 'not_run', 'read-back and verification were disabled')
            const stages = [
              stage('write', 'passed', `${result.sizeBytes} bytes written`),
              readbackStage,
              compileStage,
              stage('save', 'passed', 'project file exists and was parsed after writing'),
            ]
            const audit = auditWrite({
              tool: 'plc_sysmac',
              action: 'create',
              target: result.path,
              planId: args?.planId ?? null,
              stages,
              outcome: 'committed',
              summary: summary.slice(0, 500),
              verificationErrors: verification?.errors,
              verificationWarnings: verification?.warnings,
            })
            return { stages, outcome: 'committed', audit }
          }
          const rewrittenPous = result.changes.pous.map((pou) => pou.name)
          const rewrittenNote =
            rewrittenPous.length > 0
              ? ` (${rewrittenPous.slice(0, 8).join(', ')}${rewrittenPous.length > 8 ? `, +${rewrittenPous.length - 8} more` : ''})`
              : ''
          const autoFixNote =
            autoFixReport.length > 0
              ? `, auto-fix added ${autoFixReport.reduce((total, entry) => total + entry.added.length, 0)} VAR_EXTERNAL mirror(s): ${autoFixReport
                  .map((entry) => `${entry.pou} (${entry.added.join(', ')})`)
                  .join('; ')}`
              : ''
          const autoFixErrorNote = autoFixError ? `, autoFix failed: ${autoFixError}` : ''
          const summary =
            `Created ${result.path} (${(result.sizeBytes / 1024 / 1024).toFixed(2)} MB): ` +
            `${result.changes.variables} global variable(s) written (${result.changes.variablesMode ?? 'replace'}), ` +
            `${result.changes.pous.length} POU(s) / ${written} ST line(s) rewritten${rewrittenNote}` +
            `${result.newPous?.length ? `, ${result.newPous.length} new POU(s): ${result.newPous.map((pou) => `${pou.name}${pou.task ? ` (task ${pou.task})` : pou.type === 'Program' ? ' (no task)' : ''}`).join(', ')}` : ''}` +
            autoFixNote +
            autoFixErrorNote +
            `${result.changes.controller ? `, controller "${args.controller}"` : ''}` +
            `${result.warnings.length > 0 ? `, ${result.warnings.length} warning(s)` : ''}. ` +
            (verification
              ? `Static check: ${verification.errors} error(s), ${verification.warnings} warning(s)` +
                `${verification.issues.length > 0 ? ` — first: ${verification.issues.slice(0, 3).map((issue) => issue.message).join('; ')}` : ''}. `
              : '') +
            readbackNote
          if (args?.compile === true) {
            // The output may live outside the scanned roots (Documents, %TEMP%); this file was
            // just written by create, so compile it directly instead of re-applying the roots gate.
            const compiled = await compileWithSysmac(result.path, {})
            result.vendorCompile = compiled
            if (!compiled.ok) {
              return toolResult(false, `${summary}Vendor compile could not run: ${compiled.error}`, { ...result, ...auditCreate(compiled) })
            }
            const compileMessages = Array.isArray(compiled.messages) ? compiled.messages : []
            const detail = compileMessages
              .slice(0, 4)
              .map((message) => `${message.text} (${message.program || '?'} ${message.location})`)
              .join(' | ')
            const vendorSummary =
              `Vendor compile: ${compiled.errorCount ?? '?'} error(s), ${compiled.warningCount ?? '?'} warning(s)` +
              `${detail ? ` — ${detail}` : ''}.`
            return toolResult(compiled.errorCount === 0, `${summary}${vendorSummary}`, { ...result, ...auditCreate(compiled) })
          }
          return toolResult(true, `${summary}Open it in Sysmac Studio to run the vendor compiler.`, { ...result, ...auditCreate(undefined) })
        }

        if (action === 'review') {
          const result = this.review(args?.path)
          if (!result.ok) throw new Error(result.error)
          const first = result.findings
            .slice(0, 3)
            .map((finding) => `${finding.severity} ${finding.pou}:${finding.line} ${finding.title}`)
            .join('; ')
          const summary =
            `Design review of ${result.project}: ${result.findings.length} finding(s) ` +
            `(P1 ${result.counts.P1 ?? 0}, P2 ${result.counts.P2 ?? 0}, P3 ${result.counts.P3 ?? 0}) across ${result.pous} ST POU(s).` +
            `${first ? ` First: ${first}` : ''}`
          return toolResult((result.counts.P1 ?? 0) === 0, summary, result)
        }

        if (action === 'verify') {
          const result = this.verify(args?.path)
          if (!result.ok) throw new Error(result.error)
          const verified = result.result
          const summary =
            `Static check of ${verified.project}: ${verified.errors} error(s), ${verified.warnings} warning(s) ` +
            `across ${verified.stats.pous} POU(s) and ${verified.stats.variables} variable(s).` +
            `${verified.issues.length > 0 ? ` First: ${verified.issues.slice(0, 3).map((issue) => issue.message).join('; ')}` : ''}`
          return toolResult(verified.errors === 0, summary, verified)
        }

        if (action === 'compile') {
          const result = await this.compile(args?.path, { keepScreenshot: args?.keepScreenshot === true })
          if (!result.ok) throw new Error(result.error ?? 'The Sysmac compile probe failed.')
          const messages = Array.isArray(result.messages) ? result.messages : []
          const errorCount = typeof result.errorCount === 'number' ? result.errorCount : null
          const warningCount = typeof result.warningCount === 'number' ? result.warningCount : null
          const detail = messages
            .slice(0, 3)
            .map((message) => `${message.text} (${message.program || '?'} ${message.location})`)
            .join(' | ')
          const summary =
            `Sysmac build finished: ${errorCount ?? '?'} error(s), ${warningCount ?? '?'} warning(s)` +
            `${detail ? ` — ${detail}` : ''}` +
            `${!messages.length && Array.isArray(result.errorLines) && result.errorLines.length > 0 ? ` — OCR: ${result.errorLines.slice(0, 2).join(' | ')}` : ''}.`
          const succeeded = errorCount === 0 || (errorCount === null && messages.length === 0)
          return toolResult(succeeded, summary, result)
        }

        if (action === 'design') {
          const { parseSysmacProject } = await import('./smc2.js')
          const inspected = this.store.inspect(args?.path)
          if (!inspected.ok) throw new Error(inspected.error)
          if (inspected.project.kind !== 'sysmac') throw new Error('design works on OMRON .smc2 projects.')
          const parsed = parseSysmacProject(inspected.project.path, { maxVariables: 8000 })
          const globals = (parsed.tables ?? [])
            .filter((table) => table.scope === 'Global')
            .flatMap((table) => table.variables ?? [])
          const design = {
            project: parsed.name ?? parsed.projectName,
            pous: (parsed.pous ?? []).map((pou) => ({ name: pou.name, type: pou.type, language: pou.language, stLines: pou.stLines })),
            tables: (parsed.tables ?? []).map((table) => ({
              name: table.name,
              scope: table.scope,
              varScopes: [...new Set((table.variables ?? []).map((variable) => variable.scope).filter(Boolean))],
              owner: table.owner ?? null,
              count: (table.variables ?? []).length,
            })),
            globals: globals.map((variable) => ({
              name: variable.name,
              dataType: variable.dataType,
              address: variable.address,
              comment: variable.comment,
            })),
            ioCandidates: globals
              .filter((variable) => variable.address)
              .map((variable) => ({ name: variable.name, address: variable.address, dataType: variable.dataType })),
            tasks: (parsed.tasks ?? []).map((task) => ({ name: task.name, type: task.type })),
          }
          return toolResult(
            true,
            `Design inventory for ${design.project}: ${design.pous.length} POU(s), ${design.globals.length} global variable(s), ${design.ioCandidates.length} with an IO address.`,
            design,
          )
        }

        const path = args?.path
        if (!path) throw new Error(`Action "${action}" requires a project path.`)
        if (action === 'overview') {
          const result = this.project(path)
          if (!result.ok) throw new Error(result.error)
          const project = result.project
          const summary = [
            `OMRON project ${project.name}`,
            project.cpu ? `controller ${project.cpu.model}${project.cpu.firmware ? ` firmware ${project.cpu.firmware}` : ''}` : 'controller unknown',
            `${project.pous.length} POU(s)`,
            `${project.variableCount} variable(s) in ${project.tables.length} table(s)`,
            project.tasks.length > 0 ? `tasks: ${project.tasks.map((task) => task.name).join(', ')}` : 'no task metadata',
          ].join('; ')
          return toolResult(true, `${summary}.`, project)
        }
        if (action === 'variables') {
          const inspected = this.store.inspect(path)
          if (!inspected.ok) throw new Error(inspected.error)
          if (inspected.project.kind !== 'sysmac') throw new Error('Variable tables are available for OMRON .smc2 projects.')
          const query = String(args?.query ?? '').trim().toLowerCase()
          const limit = Math.min(1000, Math.max(1, Number(args?.limit ?? 120)))
          const rows = inspected.project.variables.filter((variable) =>
            query === ''
              ? true
              : [variable.name, variable.dataType, variable.address, variable.comment, variable.table]
                  .join(' ')
                  .toLowerCase()
                  .includes(query),
          )
          return toolResult(
            true,
            `${rows.length} of ${inspected.project.variableCount} variable(s) match${query ? ` "${query}"` : ''}; returning ${Math.min(rows.length, limit)}.`,
            { total: rows.length, returned: Math.min(rows.length, limit), variables: rows.slice(0, limit) },
          )
        }
        if (action === 'pou') {
          const name = String(args?.pou ?? '').trim()
          if (!name) throw new Error('Action "pou" requires the pou name.')
          const result = this.pou(path, name)
          if (!result.ok) throw new Error(`${result.error}${result.available ? ` Available: ${result.available.join(', ')}` : ''}`)
          const pou = result.pou
          const summary =
            pou.sectionCount > 1
              ? `POU ${pou.name} (${pou.type}) has ${pou.sectionCount} sections: ${pou.rungCount} ladder rung(s), ${pou.stLines} ST line(s).`
              : pou.language === 'ST'
                ? `POU ${pou.name} (${pou.type}) is Structured Text with ${pou.stLines} line(s).`
                : `POU ${pou.name} (${pou.type}) is ${pou.language} with ${pou.rungCount} rung(s).`
          return toolResult(true, summary, pou)
        }
        throw new Error(`Unknown action: ${action}`)
      },
    }
  }

  #stTool() {
    return {
      name: 'plc_st',
      description:
        'Convert IEC 61131-3 Structured Text sources into XML in one of two standard formats: ' +
        '"iec61131-10" (default) writes the IEC 61131-10 document with the OMRON Smc extension that Sysmac Studio imports; ' +
        '"plcopen" writes a vendor-neutral PLCopen TC6 2.01 document (dataTypes + pous, ST bodies as CDATA). ' +
        'The converter uses the workspace\'s own XSD-validated implementation. ' +
        'Action "scan" lists .st files under the scanned roots; action "lint" runs the read-only SCL/TIA preflight ' +
        '(trailing // comments, VAR_TEMP timer/edge instances, unbalanced blocks, CASE WITHOUT ELSE/duplicate labels, repeated writers); ' +
        'action "convert" writes one XML file and reports the POU/type counts.',
      parameters: {
        action: { type: 'string', required: true, enum: ['scan', 'lint', 'convert'], description: 'scan: list .st sources. lint: read-only SCL preflight. convert: build the XML.' },
        inputs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute .st/.scl/.db/.udt file or directory paths (lint and convert).',
        },
        path: { type: 'string', description: 'Single file or directory, an alternative to inputs.' },
        text: { type: 'string', description: 'lint: inline SCL source text (alternative to inputs/path).' },
        output: { type: 'string', description: 'Output XML path; defaults to <source>.sysmac.xml or <source>.plcopen.xml beside the first input.' },
        outputFormat: { // ✅ 已将 format 改为 outputFormat
          type: 'string',
          enum: ['iec61131-10', 'plcopen'],
          description:
            'Output format. iec61131-10: Sysmac Studio import (OMRON Smc namespace). ' +
            'plcopen: PLCopen TC6 2.01, readable by vendor-neutral PLC tooling and analyzers.',
        },
        name: { type: 'string', description: 'Project name recorded in the XML header.' },
        onlyFb: { type: 'boolean', description: 'Emit only data types and function blocks, skipping programs.' },
      },
      output: toolOutput('Structured JSON result.'),
      execute: async (args) => {
        const action = String(args?.action ?? '')
        if (action === 'scan') {
          const inventory = this.store.inventory(true)
          const sources = inventory.projects.filter((project) => project.kind === 'st')
          return toolResult(true, `Found ${sources.length} .st source file(s) under the scanned roots.`, { roots: inventory.roots, sources })
        }
        if (action === 'lint') {
          const candidates = Array.isArray(args?.inputs) && args.inputs.length > 0 ? args.inputs : args?.path ? [args.path] : []
          const files = []
          const visit = (item) => {
            if (files.length >= 200) return
            const absolute = resolve(String(item))
            if (!existsSync(absolute)) throw new Error(`Input does not exist: ${absolute}`)
            const info = statSync(absolute)
            if (info.isDirectory()) {
              for (const entry of readdirSync(absolute, { withFileTypes: true })) {
                if (entry.isFile() && /\.(scl|st|db|udt)$/i.test(entry.name)) visit(join(absolute, entry.name))
              }
            } else if (info.isFile()) files.push(absolute)
          }
          for (const candidate of candidates) visit(candidate)
          const reports = []
          if (typeof args?.text === 'string') reports.push(lintScl(args.text, { name: '<inline>' }))
          for (const file of files) reports.push(lintScl(readFileSync(file, 'utf8'), { name: file }))
          if (reports.length === 0) throw new Error('lint needs text, inputs or path.')
          const errors = reports.reduce((total, report) => total + report.summary.errors, 0)
          const warnings = reports.reduce((total, report) => total + report.summary.warnings, 0)
          return toolResult(
            errors === 0,
            `SCL preflight: ${reports.length} source(s), ${errors} error(s), ${warnings} warning(s).${errors > 0 ? ' Fix errors before TIA import.' : ''}`,
            { reports, summary: { sources: reports.length, errors, warnings } },
          )
        }
        if (action === 'convert') {
          const inputs = Array.isArray(args?.inputs) && args.inputs.length > 0 ? args.inputs : args?.path ? [args.path] : []
          const format = args?.outputFormat === 'plcopen' ? 'plcopen' : 'iec61131-10' // ✅ 对应的读取逻辑也改为了 args?.outputFormat
          const result = await convertSt({
            inputs,
            output: args?.output,
            name: args?.name,
            format,
            onlyFb: args?.onlyFb === true,
          })
          if (!result.ok) throw new Error(`${result.error ?? 'Conversion failed'}${result.stderr ? `\n${result.stderr}` : ''}`)
          const label = format === 'plcopen' ? 'PLCopen TC6 XML' : 'IEC 61131-10 XML'
          const stages = [
            stage('write', 'passed', `${result.bytes} bytes written`),
            stage('readback', 'unverified', 'convert did not parse the generated XML back'),
            stage('compile', 'not_run', 'the Python converter is not a PLC vendor compiler'),
          ]
          const audit = auditWrite({
            tool: 'plc_st',
            action: 'convert',
            target: result.output,
            stages,
            outcome: 'committed',
            summary: `Wrote ${result.output} (${label})`,
          })
          return toolResult(
            true,
            `Wrote ${result.output} (${result.bytes} bytes, ${label}): ${result.dataTypes} data type(s), ${result.functionBlocks} function block(s), ${result.programs} program(s) from ${result.sources.length} source(s).`,
            { ...result, stages, outcome: 'committed', audit },
          )
        }
        throw new Error(`Unknown action: ${action}`)
      },
    }
  }

  #tiaTool() {
    return {
      name: 'plc_tia',
      description:
        'Drive Siemens TIA Portal through the official Openness API from Windows PowerShell: CREATE a new .ap<version> project ' +
        '(optionally with a PLC device and SCL sources), list devices/blocks and PLC types, import SCL external sources and compile ' +
        'the generated blocks, compile the PLC software, export blocks as XML, READ the PLC tag tables (names, addresses, types, comments), ' +
        'READ block interfaces and DB members (readBlocks: input/output/inout/static/temp/constant members with type, start value and comment), ' +
        'DELETE blocks (deleteBlocks: clean up a failed or superseded generated block), ' +
        'or build an SCL OB together with a global DB as Simatic ML XML and import it (createOb: an SCL external source cannot create an OB). ' +
        'action "plan" validates and writes the Openness command file without starting TIA Portal and returns a planId; action "run" executes it. ' +
        'Write operations (create/importScl/importBlocks/createInstanceDb/compileBlock/compileUi/deleteBlocks/compile) require that planId: ' +
        'run refuses PLAN_STALE when the project, source or block files changed since the preview, and PLAN_MISMATCH when the arguments differ. ' +
        'Writes are never retried automatically; an ambiguous result is reported as OUTCOME_UNKNOWN and audited. ' +
        'Compile results carry the block, line and the compiler text when TIA provides it, so errors can be fixed directly. ' +
        'SCL external sources are always imported from UTF-8 BOM copies because TIA reads BOM-less files as ANSI (Chinese tag names would be mojibake); autoFix additionally strips trailing // comments that make TIA skip a block. ' +
        'This machine has V16 and V18 installed, and V16 is the default when no version is given. Requires TIA Portal, the Openness option, ' +
        'and the "Siemens TIA Openness" Windows group.',
      parameters: {
        action: { type: 'string', required: true, enum: ['plan', 'run'], description: 'plan: validate and show the command, returning a planId. run: execute it; writes require planId.' },
        planId: { type: 'string', description: 'run: id returned by action "plan"; required for write operations and checked for PLAN_STALE/PLAN_MISMATCH.' },
        operation: {
          type: 'string',
          required: true,
          enum: ['create', 'list', 'compile', 'importScl', 'exportBlocks', 'importBlocks', 'createInstanceDb', 'compileBlock', 'createOb', 'compileUi', 'listTags', 'readBlocks', 'deleteBlocks'],
          description: 'Openness operation to perform.',
        },
        projectPath: {
          type: 'string',
          description: 'TIA project path, such as D:\\Projects\\Line1.ap16. The .ap<version> suffix may be omitted when version is given. For "create" the target must not exist yet.',
        },
        version: {
          type: 'string',
          enum: ['V16', 'V18'],
          description:
            'TIA version for the project when projectPath has no .ap<version> suffix. Defaults to agentplc.tiaDefaultVersion (V16 on this machine). ' +
            'The suffix always wins when the path already carries one.',
        },
        projectName: { type: 'string', description: 'Operation "create": project name (defaults to the projectPath file name).' },
        deviceName: { type: 'string', description: 'PLC device name; defaults to PLC_1 for create and the first PLC for other operations.' },
        deviceOrderNumber: {
          type: 'string',
          description:
            'Operation "create": CPU order number for the device, such as "OrderNumber:6ES7 214-1AG40-0XB0/V4.4". ' +
            'Defaults to an S7-1200 CPU 1214C DC/DC/DC V4.4; use your own CPU order number for real hardware.',
        },
        sourceFiles: { type: 'array', items: { type: 'string' }, description: 'SCL external source files (.scl/.db/.udt) for operation "importScl".' },
        blockPaths: { type: 'array', items: { type: 'string' }, description: 'Block paths such as "Program blocks/FB_Main" for exportBlocks/deleteBlocks; for readBlocks, optional block names to read (all blocks when omitted); for createInstanceDb, blockPaths[0] is the source FB name.' },
        limit: { type: 'number', description: 'Operation "readBlocks": maximum blocks returned (default 30, max 100).' },
        obName: { type: 'string', description: 'Operation "createOb": SCL OB name.' },
        obCode: { type: 'string', description: 'Operation "createOb": SCL body for the OB.' },
        obNumber: { type: 'number', description: 'Operation "createOb": OB number (default 123).' },
        dbName: { type: 'string', description: 'Operation createOb: global DB name. Operation createInstanceDb: instance DB name (default FB_StarDelta_DB).' },
        dbNumber: { type: 'number', description: 'Operation createOb: DB number (default 124). Operation createInstanceDb: DB number (default 124).' },
        dbMembers: {
          type: 'array',
          description: 'Operation "createOb": global DB members (e.g. timer instance and state variables).',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Member name.' },
              dataType: { type: 'string', description: 'Data type such as Bool, Int, TON_TIME.' },
            },
          },
        },
        outputDir: { type: 'string', description: 'Directory for exported XML; defaults beside the project.' },
        autoFix: {
          type: 'boolean',
          description:
            'Operation importScl/create: strip trailing // comments from code lines in the temporary import copies (default false). ' +
            'Copies are always written as UTF-8 BOM (TIA reads BOM-less files as ANSI, which breaks Chinese tag names); full-line comments and Chinese identifiers are fine. ' +
            'The original files are not modified, and the result reports the comment count and any blocks the importer skipped.',
        },
        mode: { type: 'string', enum: ['withoutUi', 'withUi'], description: 'Open TIA Portal silently (default) or with its user interface.' },
        saveProject: { type: 'boolean', description: 'Save the project after the operation (default true).' },
      },
      output: toolOutput('Structured JSON result.'),
      execute: async (args) => {
        const environment = await this.env()
        const projectPathHasVersion = /\.ap\d{2}$/i.test(String(args?.projectPath ?? ''))
        const defaultVersion = typeof this.config.tiaDefaultVersion === 'string' ? this.config.tiaDefaultVersion : 'V16'
        const plan = {
          action: args?.operation,
          projectPath: args?.projectPath,
          projectName: args?.projectName,
          deviceName: args?.deviceName,
          deviceOrderNumber: args?.deviceOrderNumber,
          sourceFiles: args?.sourceFiles,
          blockPaths: args?.blockPaths,
          limit: args?.limit,
          outputDir: args?.outputDir,
          dbName: args?.dbName,
          dbNumber: args?.dbNumber,
          mode: args?.operation === 'compileUi' ? 'withUi' : args?.mode,
          saveProject: args?.saveProject,
          version: args?.version ?? (projectPathHasVersion ? undefined : defaultVersion),
          versionSource: args?.version === undefined && !projectPathHasVersion ? 'config' : 'argument',
        }
        // The preview and run must describe exactly the same request, including source text and OB code.
        const requestPayload = {
          operation: args?.operation,
          projectPath: args?.projectPath,
          projectName: args?.projectName,
          deviceName: args?.deviceName,
          deviceOrderNumber: args?.deviceOrderNumber,
          sourceFiles: args?.sourceFiles,
          blockPaths: args?.blockPaths,
          limit: args?.limit,
          outputDir: args?.outputDir,
          obName: args?.obName,
          obCode: args?.obCode,
          obNumber: args?.obNumber,
          dbName: args?.dbName,
          dbNumber: args?.dbNumber,
          dbMembers: args?.dbMembers,
          mode: args?.mode,
          saveProject: args?.saveProject,
          version: args?.version,
          autoFix: args?.autoFix === true,
        }
        const tiaWriteOperations = new Set(['create', 'compile', 'importScl', 'importBlocks', 'createInstanceDb', 'compileBlock', 'compileUi', 'deleteBlocks'])
        if (args?.operation === 'createOb') {
          if (!args?.obName) throw new Error('operation "createOb" requires obName.')
          const { buildSclObXml, buildGlobalDbXml } = await import('./tia-block-xml.js')
          const { mkdtempSync, writeFileSync } = await import('node:fs')
          const { tmpdir } = await import('node:os')
          const { join } = await import('node:path')
          const directory = mkdtempSync(join(tmpdir(), 'agentplc-ob-'))
          const files = []
          if (args?.dbName) {
            const dbFile = join(directory, `${args.dbName}.xml`)
            writeFileSync(
              dbFile,
              buildGlobalDbXml({
                name: args.dbName,
                number: args.dbNumber ?? (700 + (Date.now() % 200)),
                members: Array.isArray(args.dbMembers) ? args.dbMembers : [],
              }),
              'utf8',
            )
            files.push(dbFile)
          }
          const obFile = join(directory, `${args.obName}.xml`)
          writeFileSync(obFile, buildSclObXml({ name: args.obName, number: args.obNumber ?? (600 + (Date.now() % 200)), code: args.obCode ?? '' }), 'utf8')
          files.push(obFile)
          plan.action = 'importBlocks'
          plan.blockPaths = files
        }
        if (String(args?.action) === 'plan') {
          const prepared = planTia(plan, environment)
          if (prepared.ok) {
            const targets = [
              prepared.command.projectPath,
              prepared.command.projectPath && existsSync(prepared.command.projectPath)
                ? dirname(prepared.command.projectPath)
                : undefined,
              ...(Array.isArray(prepared.command.sourceFiles) ? prepared.command.sourceFiles : []),
              ...(plan.action === 'importBlocks' && args?.operation !== 'createOb' ? prepared.command.blockPaths : []),
            ].filter(Boolean)
            const planRecord = createPlan({ tool: 'plc_tia', action: plan.action, targets, payload: requestPayload })
            prepared.planId = planRecord.id
            prepared.plan = describePlan(planRecord)
          }
          const summary = prepared.ok
            ? `Plan ready (${plan.action}, planId ${prepared.planId}): ${prepared.readiness.readinessText} Openness API ${prepared.readiness.assemblyVersion ?? 'unknown'}; command written to ${prepared.commandFile}. TIA Portal was not started. ` +
              `Pass this planId to run.${prepared.warnings.length > 0 ? ` Warnings: ${prepared.warnings.join(' ')}` : ''}${prepared.enablement ? ` To enable automation: ${prepared.enablement.command} (elevated), then sign out and back in.` : ''}`
            : `Plan rejected: ${prepared.errors.join(' ')}`
          return toolResult(prepared.ok, summary, prepared)
        }
        if (tiaWriteOperations.has(plan.action)) {
          if (!args?.planId) {
            throw new Error(
              `Write operation "${plan.action}" requires planId from action "plan". ` +
                'Create the preview first, then call run with the returned planId.',
            )
          }
          const check = verifyPlan(args.planId, { payload: requestPayload })
          if (!check.ok) {
            auditWrite({
              tool: 'plc_tia',
              action: plan.action,
              target: plan.projectPath,
              planId: args.planId,
              stages: [],
              outcome: 'stale',
              summary: `${check.code}: ${check.error}`,
            })
            return toolResult(false, `${check.code}: ${check.error}`, {
              ok: false,
              code: check.code,
              error: check.error,
              changed: check.changed,
              planId: args.planId,
            })
          }
        }
        // Always import SCL from UTF-8 BOM copies: TIA reads BOM-less files as ANSI, which
        // turns Chinese tag names into mojibake and fails the import. autoFix additionally
        // strips trailing // comments (the other silent-skip cause).
        let sclPrep
        if ((plan.action === 'importScl' || plan.action === 'create') && Array.isArray(plan.sourceFiles) && plan.sourceFiles.length > 0) {
          const { prepareSclSources } = await import('./scl-autofix.js')
          try {
            sclPrep = prepareSclSources({ files: plan.sourceFiles, stripComments: args?.autoFix === true })
            plan.sourceFiles = sclPrep.files
          } catch (error) {
            plan.autoFixError = error instanceof Error ? error.message : String(error)
          }
        }
        const result = await runTia(plan, environment)
        const state = result.result?.data?.state ?? result.result?.state
        const created = result.result?.data?.path
        const data = result.result?.data ?? {}
        if (sclPrep) {
          const generated = (Array.isArray(data.generated) ? data.generated : []).map((block) => String(block?.name ?? '').toLowerCase())
          data.autoFix = {
            comments: sclPrep.comments,
            encodingFixed: sclPrep.encodingFixed,
            skipped: sclPrep.declaredBlocks.filter((name) => !generated.includes(String(name).toLowerCase())),
          }
          try {
            const { rmSync } = await import('node:fs')
            rmSync(sclPrep.directory, { recursive: true, force: true })
          } catch {
            // Temp copies are disposable.
          }
        }
        // readBlocks exports each block to Simatic ML; parse the interface out of that XML.
        if (result.ok && plan.action === 'readBlocks' && Array.isArray(data.blocks)) {
          await finalizeReadBlocks(data)
        }
        const blockNames = Array.isArray(data.generated) ? data.generated.map((block) => block.name).join(', ') : ''
        const deviceNames = Array.isArray(data.devices) ? data.devices.map((device) => device.name).join(', ') : ''
        const messageCount = Array.isArray(data.messages) ? data.messages.length : 0
        const errorCount = typeof data.errorCount === 'number' ? data.errorCount : null
        const warningCount = typeof data.warningCount === 'number' ? data.warningCount : null
        // Messages are a tree: block nodes carry the block name, leaf nodes carry the offending
        // line and the real text ("Tag \"DB_SD\".Main not defined."). Skip empty block nodes when
        // a message with text is available.
        const meaningfulMessages = Array.isArray(data.messages)
          ? data.messages.filter((message) => (message?.text ?? message?.description ?? message?.message ?? '') !== '')
          : []
        const sourceMessages = meaningfulMessages.length > 0 ? meaningfulMessages : Array.isArray(data.messages) ? data.messages : []
        const messageText = sourceMessages
          .slice(0, 3)
          .map((message) => {
            const text = message?.text ?? message?.description ?? message?.message
            const state = message?.state ?? ''
            const block = message?.block ?? ''
            const path = message?.path ?? ''
            const line = /^\d+$/.test(String(path)) ? path : ''
            const where = block ? ` [${block}${line ? ` line ${line}` : ''}]` : path ? ` [${path}]` : ''
            if (text) return `${state}: ${text}${where}`
            const label = [state, path].filter(Boolean).join(' · ')
            return label || JSON.stringify(message).slice(0, 240)
          })
          .join('; ')
        const baseNote = messageText ? ` ${messageText}` : messageCount > 0 ? ` (${messageCount} compiler message(s))` : ''
        const countNote = errorCount !== null || warningCount !== null ? ` [${errorCount ?? '?'} error(s), ${warningCount ?? '?'} warning(s)]` : ''
        const compileNote = `${baseNote}${countNote}`
        // validatePlan warnings (non-ASCII SCL names, defaulted CPU/version) must survive a direct run too.
        const planWarnings = Array.isArray(result.warnings) ? result.warnings : []
        const warningNote = planWarnings.length > 0 ? ` Warnings: ${planWarnings.slice(0, 2).join(' ')}` : ''
        const summary = result.ok
          ? plan.action === 'create'
            ? `Created ${created}${deviceNames ? ` with device(s) ${deviceNames}` : ''}${blockNames ? `, generated ${blockNames}` : ''}${state ? `, compile ${state}` : ''}${compileNote}.`
            : plan.action === 'list'
              ? `Listed ${Array.isArray(data.devices) ? data.devices.length : 0} device(s)${deviceNames ? `: ${deviceNames}` : ''}${Array.isArray(data.devices) && data.devices[0]?.plc?.blocks ? `; blocks: ${data.devices[0].plc.blocks.map((block) => block.name).join(', ')}` : ''}.`
            : plan.action === 'listTags'
              ? `Read ${Array.isArray(data.tables) ? data.tables.length : 0} tag table(s), ${Array.isArray(data.tables) ? data.tables.reduce((total, table) => total + (Array.isArray(table.tags) ? table.tags.length : 0), 0) : 0} tag(s).`
              : plan.action === 'readBlocks'
                ? `Read ${data.returned ?? (Array.isArray(data.blocks) ? data.blocks.length : 0)} of ${data.total ?? '?'} block(s): ${(data.blocks ?? [])
                    .slice(0, 5)
                    .map((block) => {
                      const counts = (block.sections ?? [])
                        .filter((section) => section.members.length > 0)
                        .map((section) => `${section.name} ${section.members.length}`)
                        .join('/')
                      const error = block.interfaceError ? ' (interface unreadable)' : ''
                      return `${block.name} (${blockKind(block.kind || block.type)}${counts ? `: ${counts}` : ''})${error}`
                    })
                    .join(', ')}${data.truncated ? ' — raise limit to see more' : ''}.`
                : plan.action === 'deleteBlocks'
                  ? `Deleted ${Array.isArray(data.deleted) ? data.deleted.join(', ') : 'block(s)'}${state ? `, compile ${state}` : ''}${compileNote}.`
              : plan.action === 'importBlocks'
              ? `Imported ${Array.isArray(data.imported) ? data.imported.join(', ') : 'block(s)'}${state ? `, compile ${state}` : ''}${compileNote}.`
              : `${plan.action} finished${state ? ` with state ${state}` : ''}${blockNames ? `; generated ${blockNames}` : ''}${data.exported ? `; ${data.exported.length} block(s) exported` : ''}${compileNote}.`
          : `${plan.action} failed: ${(result.errors ?? []).join(' ') || result.result?.error || result.stderr || 'unknown error'}${result.enablement ? ` To enable automation: ${result.enablement.command} (elevated), then sign out and back in.` : ''}`
        const sclNote = data.autoFix
          ? (() => {
              const parts = []
              if (data.autoFix.encodingFixed > 0) parts.push(`imported from UTF-8 BOM copies (${data.autoFix.encodingFixed} source(s) had no BOM)`)
              if (data.autoFix.comments > 0) parts.push(`removed ${data.autoFix.comments} trailing // comment(s)`)
              if (data.autoFix.skipped.length > 0) parts.push(`blocks the importer skipped: ${data.autoFix.skipped.join(', ')}`)
              return parts.length > 0 ? ` SCL: ${parts.join('; ')}.` : ''
            })()
          : plan.autoFixError
            ? ` autoFix failed: ${plan.autoFixError}.`
            : ''
        const fullSummary = result.ok ? `${summary}${warningNote}${sclNote}` : summary
        let writeProtocol
        if (tiaWriteOperations.has(plan.action)) {
          const compileStatus =
            errorCount !== null
              ? errorCount === 0
                ? 'passed'
                : 'failed'
              : state
                ? /success|ok/i.test(String(state))
                  ? 'passed'
                  : 'failed'
                : 'not_run'
          const readbackReported = Array.isArray(data.generated) || Array.isArray(data.imported) || Boolean(created)
          const stages = [
            stage(
              'write',
              result.ok ? 'passed' : result.outcome === 'unknown' ? 'unknown' : 'failed',
              result.ok ? blockNames || created || 'Openness reported success' : (result.errors ?? []).join(' ') || result.result?.error || 'write failed',
            ),
            stage(
              'readback',
              readbackReported ? 'unverified' : 'not_run',
              readbackReported ? 'Openness returned generated/imported names; run readBlocks/exportBlocks to verify the stored project' : 'not performed',
            ),
            stage('compile', compileStatus, errorCount !== null ? `${errorCount} error(s), ${warningCount ?? '?'} warning(s)` : state ? `state ${state}` : 'not run'),
            stage('save', plan.saveProject === false ? 'not_run' : result.ok ? 'passed' : 'not_run', plan.saveProject === false ? 'saveProject=false' : 'Openness reported success'),
          ]
          const outcome = result.outcome === 'unknown' ? 'unknown' : result.ok ? 'committed' : 'failed'
          const audit = auditWrite({
            tool: 'plc_tia',
            action: plan.action,
            target: created ?? plan.projectPath,
            planId: args?.planId ?? null,
            stages,
            outcome,
            summary: fullSummary.slice(0, 500),
            errors: result.errors ?? undefined,
          })
          writeProtocol = { outcome, stages, audit, planId: args?.planId ?? null }
        }
        return toolResult(result.ok, fullSummary + (result.outcome === 'unknown' ? ' OUTCOME_UNKNOWN: the write result is ambiguous; do not retry automatically.' : ''), {
          ok: result.ok,
          command: result.command,
          durationMs: result.durationMs,
          exitCode: result.exitCode,
          result: result.result,
          stdout: result.stdout,
          stderr: result.stderr,
          errors: result.errors,
          warnings: planWarnings,
          ...(writeProtocol ?? {}),
        })
      },
    }
  }

  #ioTool() {
    return {
      name: 'plc_io',
      description:
        'Read the IO picture of one project in one normalized table: every variable or PLC tag whose address is classified as ' +
        '"input", "output", "io" (an IO area whose direction is not in the address, such as CIO), "memory" (D/W/H/A/E/%M) or ' +
        '"internal" (no address). OMRON .smc2 projects are parsed offline and fast; Siemens TIA Portal projects are read through ' +
        'Openness, which starts TIA in the background and takes about 40 seconds. Read-only: this tool never assigns an IO address ' +
        'or a task and never modifies the project. Use it before writing a program so generated code references the real names and ' +
        'addresses that already exist, instead of inventing new ones.',
      parameters: {
        path: { type: 'string', required: true, description: 'Absolute .smc2 file or TIA project path (folder or .ap16/.ap18 file).' },
        direction: {
          type: 'string',
          enum: ['input', 'output', 'io', 'memory', 'internal'],
          description: 'Only return rows with this direction. Omit to get every row.',
        },
        query: { type: 'string', description: 'Case-insensitive filter over name, address, data type, comment, table name and area.' },
        limit: { type: 'number', description: 'Maximum rows returned (default 200, max 2000). The counts always describe the whole project; filter by direction or query on large projects.' },
      },
      output: toolOutput('JSON: platform, project, controller, counts, table list and the filtered rows.'),
      execute: async (args) => {
        const result = await this.ioInventory(args?.path)
        if (!result.ok) throw new Error(result.error)
        const inventory = result.inventory
        const filtered = filterInventory(inventory, {
          direction: args?.direction,
          query: args?.query,
          limit: args?.limit,
        })
        const counts = inventory.counts
        const data = {
          platform: inventory.platform,
          project: inventory.project,
          controller: inventory.controller,
          path: inventory.path,
          counts,
          tables: inventory.tables,
          total: filtered.total,
          returned: filtered.returned,
          rows: filtered.rows,
        }
        const platformLabel = inventory.platform === 'omron' ? 'OMRON' : inventory.platform === 'siemens' ? 'Siemens' : inventory.platform
        const filterNote = filtered.total === counts.total ? '' : `; showing ${filtered.returned} of ${filtered.total} matching row(s)`
        const summary = `${inventory.project || 'project'} (${platformLabel}): ${describeInventory(inventory)}${filterNote}.`
        return toolResult(true, summary, data)
      },
    }
  }

  dispose() {
    this.store = undefined
  }
}

export { describeTia }
