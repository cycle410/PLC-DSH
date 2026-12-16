import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Isolate the user-level audit/plan store before importing the modules.
process.env.APPDATA = mkdtempSync(join(tmpdir(), 'agentplc-protocol-'))
process.env.USERPROFILE = process.env.APPDATA

const { appendAudit, readAudit, verifyAuditChain, auditLogPath } = await import('../lib/audit.js')
const { createPlan, verifyPlan, fingerprintPath } = await import('../lib/plans.js')
const { lintScl } = await import('../lib/scl-lint.js')
const { sysmacPointTable, tiaPointTable } = await import('../lib/hmi.js')
const { AgentPlcService } = await import('../lib/service.js')

let failures = 0
function check(label, condition, detail = '') {
  if (condition) console.log(`PASS ${label}${detail ? ` — ${detail}` : ''}`)
  else {
    failures += 1
    console.error(`FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

const lintSource = `
FUNCTION_BLOCK FB_Test
VAR_TEMP
  tDelay : TON;
  xEdge : R_TRIG;
END_VAR
IF xStart THEN
  xLamp := TRUE; // trailing comment
  xCount := xCount + 1;
  xCount := xCount + 1;
CASE nStep OF
  1: xVal := 1;
  1: xVal := 2;
END_CASE
END_FUNCTION_BLOCK
`
const lint = lintScl(lintSource, { name: 'test.scl' })
const codes = new Set(lint.findings.map((finding) => finding.code))
check('lint finds trailing comments', codes.has('TIA_TRAILING_COMMENT'))
check('lint finds TEMP instances', codes.has('SCL_TEMP_INSTANCE') && lint.findings.filter((f) => f.code === 'SCL_TEMP_INSTANCE').length === 2)
check('lint finds duplicate CASE label', codes.has('SCL_DUPLICATE_CASE_LABEL'))
const lintTop = lintScl('PROGRAM P_Top\nxTop := 1;\nxTop := 2;\nEND_PROGRAM\n', { name: 'top.scl' })
check('lint finds repeated top-level assignment', lintTop.findings.some((finding) => finding.code === 'SCL_REPEATED_ASSIGNMENT'))
const lintBranch = lintScl('PROGRAM P_Branch\nIF x THEN\n  xOut := 1;\nELSE\n  xOut := 2;\nEND_IF;\nEND_PROGRAM\n', { name: 'branch.scl' })
check('lint does not flag if/else branches', !lintBranch.findings.some((finding) => finding.code === 'SCL_REPEATED_ASSIGNMENT'))
check('lint finds missing END_IF', codes.has('SCL_UNCLOSED_BLOCK'), `findings: ${[...codes].join(', ')}`)

const work = join(process.env.APPDATA, 'work')
mkdirSync(work, { recursive: true })
const target = join(work, 'project.smc2')
writeFileSync(target, 'v1', 'utf8')
const plan = createPlan({ tool: 'test', action: 'write', targets: [target], payload: { value: 1 } })
const fresh = verifyPlan(plan.id, { payload: { value: 1 } })
check('plan verifies while target unchanged', fresh.ok === true)
const mismatch = verifyPlan(plan.id, { payload: { value: 2 } })
check('plan rejects payload change', mismatch.code === 'PLAN_MISMATCH')
writeFileSync(target, 'v2', 'utf8')
const stale = verifyPlan(plan.id, { payload: { value: 1 } })
check('plan detects target change', stale.code === 'PLAN_STALE')
const beforeFingerprint = fingerprintPath(target)
check('fingerprint is sha256 content', /^[0-9a-f]{64}$/.test(beforeFingerprint.sha256 ?? ''))

appendAudit({ tool: 'test', action: 'write', target, stages: [], outcome: 'committed' })
appendAudit({ tool: 'test', action: 'write', target, stages: [], outcome: 'committed' })
const audit = readAudit({ limit: 10 })
check('audit chain verifies', audit.verification.ok === true && audit.total === 2)
const lines = readFileSync(auditLogPath(), 'utf8').trim().split(/\r?\n/)
const tampered = JSON.parse(lines[0])
tampered.outcome = 'failed'
writeFileSync(auditLogPath(), `${JSON.stringify(tampered)}\n${lines[1]}\n`, 'utf8')
check('audit detects tampering', verifyAuditChain().ok === false)
writeFileSync(auditLogPath(), `${lines.join('\n')}\n`, 'utf8')
check('audit chain restores after test tamper', verifyAuditChain().ok === true)

const tools = []
const examplesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples')
const service = new AgentPlcService(
  {
    get: () => undefined,
    effect: (callback) => callback(),
    tools: { register: () => () => {} },
    webServer: null,
  },
  { projectRoots: [examplesDir, work] },
)
service.registerTools({ register: (definition) => { tools.push(definition); return () => {} } })
const lintTool = tools.find((tool) => tool.name === 'plc_st')
const lintResult = await lintTool.execute({ action: 'lint', text: lintSource })
const lintData = typeof lintResult.data === 'string' ? JSON.parse(lintResult.data) : lintResult.data
check('plc_st lint action works', lintResult.ok === false && lintData.summary?.errors > 0)
const auditTool = tools.find((tool) => tool.name === 'plc_audit')
const auditResult = await auditTool.execute({ action: 'list' })
check('plc_audit tool is registered', Boolean(auditTool) && auditResult.ok === true)
const tiaTool = tools.find((tool) => tool.name === 'plc_tia')
let requiresPlan = false
try {
  await tiaTool.execute({ action: 'run', operation: 'compile', projectPath: join(work, 'missing.ap16') })
} catch (error) {
  requiresPlan = /requires planId/.test(error instanceof Error ? error.message : String(error))
}
check('plc_tia write without planId is refused', requiresPlan)
const hmiTool = tools.find((tool) => tool.name === 'plc_hmi')
check('plc_hmi tool is registered', Boolean(hmiTool))
const sysmacTable = sysmacPointTable(
  { items: [{ name: 'Start', scope: 'VAR_GLOBAL', dataType: 'BOOL', address: '%IX0', comment: 'start button', networkPublish: 'PublicationOnly', readOnly: false, pou: 'PRG_Main' }] },
  { device: 'PLC_1' },
)
check('Sysmac point table has eight columns', sysmacTable.rows === 1 && sysmacTable.text.includes('HOST\tNAME\tDATATYPE\tADDRESS\tCOMMENT\tTAGLINK\tRW\tPOU'))
const tiaTable = tiaPointTable(
  { project: 'Line1', items: [{ name: 'Start', dataType: 'BOOL', address: '%I0.0', comment: 'start', table: 'PLC tags' }] },
  { device: 'PLC_1' },
)
check('TIA point table uses S7 absolute CSV', tiaTable.rows === 1 && tiaTable.text.includes('PLC_1,Start,I0.0,BOOL,start,PLC tags'))
const sysmacTool = tools.find((tool) => tool.name === 'plc_sysmac')
const createdPath = join(work, 'tool-create.smc2')
const createArgs = {
  action: 'create',
  template: join(examplesDir, 'AgentPLC_Demo.smc2'),
  output: createdPath,
  projectName: 'ToolTest',
  variablesMode: 'replace',
  variables: [{ name: 'Start', dataType: 'BOOL', comment: 'start' }],
  pous: [{ name: 'PRG_ToolTest', stText: 'RETURN;' }],
  overwrite: true,
}
const preview = await sysmacTool.execute({ ...createArgs, preview: true })
const previewData = typeof preview.data === 'string' ? JSON.parse(preview.data) : preview.data
check('plc_sysmac create preview returns a planId', preview.ok === true && Boolean(previewData.planId) && !existsSync(createdPath))
let refusedCreate = false
try {
  await sysmacTool.execute(createArgs)
} catch (error) {
  refusedCreate = /requires a planId|preview:true/i.test(error instanceof Error ? error.message : String(error))
}
check('plc_sysmac create without planId is refused', refusedCreate)
const created = await sysmacTool.execute({ ...createArgs, planId: previewData.planId })
const createdData = typeof created.data === 'string' ? JSON.parse(created.data) : created.data
check('plc_sysmac create reports stages and audit', created.ok === true && createdData.stages?.some((entry) => entry.name === 'write') && Boolean(createdData.audit?.hash))
const auditAfter = await auditTool.execute({ action: 'list', limit: 100 })
const auditData = typeof auditAfter.data === 'string' ? JSON.parse(auditAfter.data) : auditAfter.data
check('plc_sysmac create is in the audit log', auditAfter.ok === true && auditData.entries.some((entry) => entry.tool === 'plc_sysmac' && entry.target === createdPath))
const pointsResult = await hmiTool.execute({
  action: 'points',
  path: createdPath,
  outputFormat: 'sysmac-txt',
  output: join(work, 'hmi-demo.txt'),
})
const pointsData = typeof pointsResult.data === 'string' ? JSON.parse(pointsResult.data) : pointsResult.data
check('plc_hmi points reports stages and audit', pointsResult.ok === true && pointsData.format === 'sysmac-txt' && pointsData.stages?.some((entry) => entry.name === 'write') && Boolean(pointsData.audit?.hash))
const pluginDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const smbp = join(work, 'preview.smbp')
const templatePath = join(pluginDir, 'python', 'schneider', 'schneider_mcp', 'templates', 'TM221M16R.smbp')
if (existsSync(templatePath)) {
  copyFileSync(templatePath, smbp)
  const before = readFileSync(smbp)
  const schneiderTool = tools.find((tool) => tool.name === 'plc_schneider')
  const rungs = [{ elements: [{ kind: 'NO', args: ['%I0.0'] }, { kind: 'OUT', args: ['%M0'] }] }]
  const schPreview = await schneiderTool.execute({ action: 'write', path: smbp, rungs, preview: true })
  const schPreviewData = typeof schPreview.data === 'string' ? JSON.parse(schPreview.data) : schPreview.data
  check('Schneider preview does not modify the project', schPreview.ok === true && Boolean(schPreviewData.planId) && Buffer.compare(before, readFileSync(smbp)) === 0)
  const schWrite = await schneiderTool.execute({ action: 'write', path: smbp, rungs, planId: schPreviewData.planId })
  const schWriteData = typeof schWrite.data === 'string' ? JSON.parse(schWrite.data) : schWrite.data
  check('Schneider apply reads back and audits', schWrite.ok === true && schWriteData.outcome === 'committed' && Boolean(schWriteData.stages) && Boolean(schWriteData.audit?.hash))
}

let mockCanvasWidgets = [{ type: 'text' }]
let mockGenerateCalls = 0
const mockHmi = createServer((request, response) => {
  request.resume()
  if (request.headers['x-api-key'] !== 'test-hmi-key') {
    response.writeHead(401, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ detail: 'unauthorized' }))
    return
  }
  const url = new URL(request.url, 'http://127.0.0.1')
  let body
  if (url.pathname === '/api/status') {
    body = { ebpro_running: true, active_backends: ['weintek'], instances: [{ hwnd: 1, pid: 1, title: 'mock.emtp', project: 'mock.emtp' }], selected_instance: null, environment_error: null }
  } else if (url.pathname === '/api/editor/select') {
    body = { selected_instance: { hwnd: 1, project: 'mock.emtp' }, editor_target: 'mock-target' }
  } else if (url.pathname === '/api/windows') {
    body = { project: 'mock.emtp', window_no: 10, windows: [{ window_no: 10, name: 'WINDOW_010', is_active: true }] }
  } else if (url.pathname === '/api/canvas') {
    body = { project: 'mock.emtp', window_no: 10, window_name: 'WINDOW_010', scope: 'mock-scope', count: mockCanvasWidgets.length, widgets: mockCanvasWidgets }
  } else if (url.pathname === '/api/layout/validate') {
    body = { ok: true, errors: [], warnings: [] }
  } else if (url.pathname === '/api/generate') {
    mockGenerateCalls += 1
    mockCanvasWidgets = [...mockCanvasWidgets, { type: 'text', x: 1, y: 1 }]
    body = { ok: true, count: 1 }
  } else {
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ detail: 'not found' }))
    return
  }
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
})
await new Promise((resolve) => mockHmi.listen(0, '127.0.0.1', resolve))
process.env.AGENTPLC_HMI_URL = `http://127.0.0.1:${mockHmi.address().port}`
process.env.AGENTPLC_HMI_KEY = 'test-hmi-key'
try {
  const status = await hmiTool.execute({ action: 'status' })
  const statusData = typeof status.data === 'string' ? JSON.parse(status.data) : status.data
  check('plc_hmi reports the local service status', status.ok === true && statusData.service?.running === true)
  const windows = await hmiTool.execute({ action: 'windows' })
  const windowsData = typeof windows.data === 'string' ? JSON.parse(windows.data) : windows.data
  check('plc_hmi lists EBPro windows through the service', windows.ok === true && windowsData.body?.project === 'mock.emtp')
  const canvas = await hmiTool.execute({ action: 'canvas' })
  const canvasData = typeof canvas.data === 'string' ? JSON.parse(canvas.data) : canvas.data
  check('plc_hmi reads the active canvas', canvas.ok === true && canvasData.body?.widgets?.length === 1)
  const called = await hmiTool.execute({ action: 'call', tool: 'get_ebpro_environment', arguments: {} })
  const calledData = typeof called.data === 'string' ? JSON.parse(called.data) : called.data
  check('plc_hmi forwards an AI Studio tool call', called.ok === true && calledData.tool === 'get_ebpro_environment')
  const gated = await hmiTool.execute({ action: 'call', tool: 'generate_hmi_layout', arguments: { widgets: [] } })
  const gatedData = typeof gated.data === 'string' ? JSON.parse(gated.data) : gated.data
  check('plc_hmi gates HMI writes behind a preview plan', gated.ok === false && gatedData.code === 'HMI_WRITE_REQUIRES_PLAN')
  const preview = await hmiTool.execute({
    action: 'plan',
    tool: 'generate_hmi_layout',
    arguments: { widgets: [{ type: 'text', x: 1, y: 1, width: 100, height: 30, label: 'x' }], window_no: 10 },
  })
  const previewData = typeof preview.data === 'string' ? JSON.parse(preview.data) : preview.data
  check('plc_hmi creates a read-only HMI preview plan', preview.ok === true && Boolean(previewData.planId) && mockGenerateCalls === 0)
  const applied = await hmiTool.execute({ action: 'apply', planId: previewData.planId })
  const appliedData = typeof applied.data === 'string' ? JSON.parse(applied.data) : applied.data
  check('plc_hmi applies an HMI plan with readback and audit', applied.ok === true && appliedData.outcome === 'committed' && appliedData.readback?.changed === true && Boolean(appliedData.audit?.hash))
  const replay = await hmiTool.execute({ action: 'apply', planId: previewData.planId })
  const replayData = typeof replay.data === 'string' ? JSON.parse(replay.data) : replay.data
  check('plc_hmi refuses to replay a consumed HMI plan', replay.ok === false && replayData.code === 'PLAN_USED' && mockGenerateCalls === 1)
  const secondPreview = await hmiTool.execute({
    action: 'plan',
    tool: 'generate_hmi_layout',
    arguments: { widgets: [{ type: 'text', x: 1, y: 1, width: 100, height: 30, label: 'y' }], window_no: 10 },
  })
  const secondData = typeof secondPreview.data === 'string' ? JSON.parse(secondPreview.data) : secondPreview.data
  mockCanvasWidgets = [...mockCanvasWidgets, { type: 'text', x: 20, y: 20 }]
  const stale = await hmiTool.execute({ action: 'apply', planId: secondData.planId })
  const staleData = typeof stale.data === 'string' ? JSON.parse(stale.data) : stale.data
  check('plc_hmi refuses a stale HMI plan before writing', stale.ok === false && staleData.code === 'PLAN_STALE' && mockGenerateCalls === 1)
} finally {
  await new Promise((resolve) => mockHmi.close(resolve))
  delete process.env.AGENTPLC_HMI_URL
  delete process.env.AGENTPLC_HMI_KEY
}

rmSync(process.env.APPDATA, { recursive: true, force: true })
if (failures > 0) {
  console.error(`\n${failures} write-protocol check(s) failed`)
  process.exit(1)
}
console.log('\nwrite-protocol checks passed')
