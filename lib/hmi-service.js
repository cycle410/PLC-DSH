import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentPlcDataDir, auditLogPath, planStoreDir, sha256, stableStringify } from './audit.js'

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const HEADLESS_LAUNCHER = join(PLUGIN_ROOT, 'python', 'weintek_service.py')

/** Canonical AI Studio REST routes (ebpro-ai-studio, MIT). Query=true uses GET query args. */
export const HMI_TOOL_ROUTES = {
  get_ebpro_environment: ['GET', '/api/status', true],
  select_ebpro_instance: ['POST', '/api/editor/select', false],
  list_project_windows: ['GET', '/api/windows', false],
  switch_project_window: ['POST', '/api/windows/switch', false],
  create_project_window: ['POST', '/api/windows/create', false],
  get_window_properties: ['GET', '/api/windows/properties', true],
  update_window_properties: ['POST', '/api/windows/properties', false],
  read_active_canvas: ['GET', '/api/canvas', true],
  save_project: ['POST', '/api/project/save', false],
  capture_simulation_preview: ['POST', '/api/project/simulation-preview', false],
  clear_active_canvas: ['POST', '/api/canvas/clear', false],
  plan_hmi_change: ['POST', '/api/changes/plan', false],
  apply_hmi_change: ['POST', '/api/changes/apply', false],
  plan_batch_update: ['POST', '/api/changes/batch/plan', false],
  apply_batch_update: ['POST', '/api/changes/batch/apply', false],
  get_batch_update_status: ['POST', '/api/changes/batch/status', false],
  list_asset_library: ['GET', '/api/library', true],
  place_library_item: ['POST', '/api/library/place', false],
  save_clipboard_to_library: ['POST', '/api/library/save-clipboard', false],
  import_plc_tags: ['POST', '/api/tags/import', false],
  inspect_plc_bindings: ['POST', '/api/tags/inspect-plc', false],
  preview_s7_bindings: ['POST', '/api/tags/preview-s7', false],
  plan_s7_rebind: ['POST', '/api/tags/plan-s7-rebind', false],
  generate_project_from_tags: ['POST', '/api/tags/generate-project', false],
  configure_data_sampling: ['POST', '/api/data-sampling/import', false],
  configure_event_alarms: ['POST', '/api/alarms/import', false],
  read_label_library: ['GET', '/api/label-library', false],
  configure_label_library: ['POST', '/api/label-library', false],
  upsert_ebpro_macro: ['POST', '/api/macros/upsert', false],
  detect_reference_elements: ['POST', '/api/assets/detect', false],
  split_reference_image: ['POST', '/api/assets/split', false],
  validate_hmi_layout: ['POST', '/api/layout/validate', false],
  generate_hmi_layout: ['POST', '/api/generate', false],
  import_picture_assets_batch: ['POST', '/api/assets/import', false],
  query_ebpro_docs: ['GET', '/api/docs', true],
}

/** Tools that modify the EBPro project or local HMI state. */
export const HMI_WRITE_TOOLS = new Set([
  'generate_hmi_layout',
  'generate_project_from_tags',
  'clear_active_canvas',
  'apply_hmi_change',
  'apply_batch_update',
  'save_project',
  'capture_simulation_preview',
  'create_project_window',
  'update_window_properties',
  'switch_project_window',
  'import_plc_tags',
  'place_library_item',
  'save_clipboard_to_library',
  'configure_data_sampling',
  'configure_event_alarms',
  'configure_label_library',
  'upsert_ebpro_macro',
  'import_picture_assets_batch',
  'split_reference_image',
])

const DEFAULT_CANDIDATE_ROOTS = [
  join(process.cwd(), 'ebpro-ai-studio'),
  join(homedir(), 'ebpro-ai-studio'),
  'D:\\tools\\ebpro-ai-studio',
  join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Maii Studio'),
]

export function hmiConfigPath() {
  return join(agentPlcDataDir(), 'hmi.json')
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

function readApiKey(path) {
  try {
    const value = readFileSync(path, 'utf8').trim()
    return value || null
  } catch {
    return null
  }
}

function discoverRoot(configured) {
  const candidates = [
    configured,
    process.env.AGENTPLC_HMI_ROOT,
    ...DEFAULT_CANDIDATE_ROOTS,
    'D:\\Downloads\\WeChatMsg\\.agentplc-research\\mcp-refs\\ebpro-ai-studio-main\\ebpro-ai-studio-main',
  ].filter(Boolean)
  return candidates.find((root) => existsSync(join(root, 'main.py'))) ?? null
}

function discoverPython(configured, root) {
  const candidates = [
    configured,
    process.env.AGENTPLC_HMI_PYTHON,
    root ? join(root, '.venv', 'Scripts', 'python.exe') : null,
    'D:\\Downloads\\WeChatMsg\\tools\\maii-venv\\Scripts\\python.exe',
    'python.exe',
  ].filter(Boolean)
  return candidates.find((candidate) => !candidate.includes('\\') || existsSync(candidate)) ?? 'python.exe'
}

/** Resolve the AI Studio source/service configuration without starting anything. */
export function resolveHmiService(config = {}) {
  const file = readJson(hmiConfigPath())
  const section = config?.hmiService ?? {}
  const root = discoverRoot(section.root ?? file.root)
  const python = discoverPython(section.python ?? file.python, root)
  const url = String(process.env.AGENTPLC_HMI_URL ?? section.url ?? file.url ?? 'http://127.0.0.1:18888').replace(/\/+$/, '')
  const apiKeyPath =
    process.env.AGENTPLC_HMI_KEY_FILE ??
    section.apiKeyPath ??
    file.apiKeyPath ??
    (root ? join(root, '.local', 'api_key.txt') : null)
  return {
    root,
    python,
    url,
    apiKeyPath,
    apiKey: process.env.AGENTPLC_HMI_KEY ?? file.apiKey ?? readApiKey(apiKeyPath),
    source: file.root || section.root ? 'config' : 'auto',
  }
}

export function describeHmiService(service) {
  return {
    url: service.url,
    root: service.root,
    python: service.python,
    apiKeyConfigured: Boolean(service.apiKey || (service.apiKeyPath && readApiKey(service.apiKeyPath))),
    source: service.source,
    service: 'EBPro AI Studio (MIT) REST/MCP',
  }
}

async function request(service, path, options = {}) {
  const apiKey = service.apiKey ?? readApiKey(service.apiKeyPath)
  if (!apiKey) return { ok: false, code: 'HMI_API_KEY_MISSING', error: `API key not found at ${service.apiKeyPath ?? '(not configured)'}.` }
  const headers = { 'X-API-Key': apiKey, ...(options.headers ?? {}) }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 120000)
  try {
    const response = await fetch(`${service.url}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    })
    const text = await response.text()
    let body
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = { raw: text.slice(0, 2000) }
    }
    if (!response.ok) {
      return { ok: false, code: 'HMI_SERVICE_HTTP_ERROR', status: response.status, error: body?.detail?.message ?? body?.detail ?? body?.error ?? text.slice(0, 500), body }
    }
    return { ok: true, status: response.status, body }
  } catch (error) {
    const aborted = error?.name === 'AbortError'
    return { ok: false, code: aborted ? 'HMI_SERVICE_TIMEOUT' : 'HMI_SERVICE_UNAVAILABLE', error: aborted ? 'The HMI service request timed out.' : error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/** GET /api/status without starting the service. */
export async function getHmiServiceStatus(service, options = {}) {
  const result = await request(service, '/api/status?include_capabilities=false', { timeoutMs: options.timeoutMs ?? 15000 })
  if (!result.ok) return { ok: false, running: false, code: result.code, error: result.error, ...describeHmiService(service) }
  return { ok: true, running: true, ...describeHmiService(service), status: result.body }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Start the MIT EBPro AI Studio service if it is not already listening. */
export async function ensureHmiService(service, options = {}) {
  const current = await getHmiServiceStatus(service, { timeoutMs: 4000 })
  if (current.ok) return current
  if (options.start !== true) {
    return { ok: false, running: false, code: 'HMI_SERVICE_NOT_RUNNING', error: `EBPro AI Studio service is not answering at ${service.url}. Run plc_hmi action=service start:true (or start AI Studio yourself).`, ...describeHmiService(service) }
  }
  if (!service.root || !existsSync(join(service.root, 'main.py'))) {
    return { ok: false, running: false, code: 'HMI_SERVICE_NOT_INSTALLED', error: 'EBPro AI Studio source/installation not found. Set AGENTPLC_HMI_ROOT or create %APPDATA%\\dsh-agentplc\\hmi.json with {"root": ..., "python": ...}.', ...describeHmiService(service) }
  }
  const port = new URL(service.url).port || '18888'
  const headless = existsSync(HEADLESS_LAUNCHER) && process.env.AGENTPLC_HMI_HEADLESS !== '0'
  const command = headless
    ? [service.python, [HEADLESS_LAUNCHER, '--root', service.root, '--port', port]]
    : [service.python, ['main.py', '--service-autostart']]
  const child = spawn(command[0], command[1], {
    cwd: service.root,
    env: { ...process.env, MAII_PACKAGE_ROOT: service.root, MAII_PORT: port },
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  const deadline = Date.now() + (options.timeoutMs ?? 45000)
  while (Date.now() < deadline) {
    await wait(1000)
    const next = await getHmiServiceStatus(service, { timeoutMs: 3000 })
    if (next.ok) return next
  }
  return { ok: false, running: false, code: 'HMI_SERVICE_START_TIMEOUT', error: 'AI Studio did not become ready in time. Check its window/logs.', ...describeHmiService(service) }
}

function queryString(args) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(args ?? {})) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      if (value.length === 0) params.append(key, '')
      for (const item of value) params.append(key, String(item))
    } else if (typeof value === 'object') {
      params.append(key, JSON.stringify(value))
    } else {
      params.append(key, String(value))
    }
  }
  return params.toString()
}

let editorTarget = null

function withEditorTarget(result) {
  if (result?.body?.editor_target) editorTarget = result.body.editor_target
  return result
}

/** Call one canonical AI Studio tool through its authenticated local REST route. */
export async function callHmiTool(service, tool, args = {}, options = {}) {
  const route = HMI_TOOL_ROUTES[tool]
  if (!route) return { ok: false, code: 'HMI_TOOL_UNKNOWN', error: `Unknown Weintek tool "${tool}". Use action "tools" to list routes.` }
  const [method, path, queryMode] = route
  const input = { ...(args && typeof args === 'object' ? args : {}) }
  if (tool === 'get_ebpro_environment' && input.include_capabilities === undefined) input.include_capabilities = false
  const url = queryMode && Object.keys(input).length > 0 ? `${path}?${queryString(input)}` : path
  const headers = editorTarget ? { 'X-Maii-Editor-Target': editorTarget } : {}
  const result = method === 'GET'
    ? await request(service, url, { headers, timeoutMs: options.timeoutMs })
    : await request(service, url, { method: 'POST', body: input, headers, timeoutMs: options.timeoutMs })
  return withEditorTarget({ ...result, tool })
}

/** Pick the only EBPro window when the service has no selection yet. */
export async function ensureHmiInstanceSelected(service) {
  if (editorTarget) return { ok: true, selected: true }
  const status = await getHmiServiceStatus(service, { timeoutMs: 8000 })
  if (!status.ok) return status
  const instances = Array.isArray(status.status?.instances) ? status.status.instances : []
  if (status.status?.selected_instance) return { ok: true, selected: true }
  if (instances.length !== 1) return { ok: instances.length > 0, ambiguous: instances.length > 1, error: instances.length > 1 ? 'Several EBPro windows are open; call select_ebpro_instance first.' : 'No EBPro project window is open.' }
  const selected = await callHmiTool(service, 'select_ebpro_instance', { hwnd: instances[0].hwnd }, { timeoutMs: 30000 })
  return { ok: selected.ok, selected: selected.ok, result: selected }
}

/**
 * Stable fingerprint of the active EBPro canvas. HMI write plans are bound to
 * this snapshot so a different page/project or edited canvas returns PLAN_STALE.
 */
export async function hmiCanvasBaseline(service) {
  const selected = await ensureHmiInstanceSelected(service)
  if (!selected.ok) return { ok: false, code: selected.code ?? 'HMI_INSTANCE_NOT_SELECTED', error: selected.error ?? 'No EBPro project window is selected.' }
  const read = await callHmiTool(service, 'read_active_canvas', {}, { timeoutMs: 120000 })
  if (!read.ok) return { ok: false, code: read.code ?? 'HMI_CANVAS_READ_FAILED', error: read.error ?? 'Could not read the active canvas.' }
  const body = read.body ?? {}
  const widgets = Array.isArray(body.widgets) ? body.widgets : []
  return {
    ok: true,
    baseline: {
      project: body.project ?? null,
      window_no: body.window_no ?? null,
      window_name: body.window_name ?? null,
      scope: body.scope ?? null,
      mode: body.mode ?? null,
      count: body.count ?? widgets.length,
      object_count: body.object_count ?? widgets.length,
      widgetCount: widgets.length,
      widgetsHash: sha256(stableStringify(widgets)),
    },
    result: read,
  }
}

/** Read-only validation of a generate_hmi_layout request. */
export async function hmiPlanPreflight(service, tool, args, baseline) {
  if (tool !== 'generate_hmi_layout') return { ok: true }
  const validationArgs = { ...(args && typeof args === 'object' ? args : {}), prepare: false }
  delete validationArgs.background
  delete validationArgs.stop_task_id
  if (validationArgs.window_no == null && baseline?.window_no != null) validationArgs.window_no = baseline.window_no
  const validation = await callHmiTool(service, 'validate_hmi_layout', validationArgs, { timeoutMs: 180000 })
  if (!validation.ok) return { ok: false, code: validation.code ?? 'HMI_PLAN_PREFLIGHT_FAILED', error: validation.error ?? 'Layout preflight failed.', validation }
  if (validation.body?.ok === false) {
    return { ok: false, code: 'HMI_PLAN_PREFLIGHT_FAILED', error: 'Layout preflight found errors; fix them before applying.', validation }
  }
  return { ok: true, validation: validation.body }
}

export function describeAuditPaths() {
  return { auditLog: auditLogPath(), plans: planStoreDir(), config: hmiConfigPath() }
}
