import { AgentPlcService } from './lib/service.js'

/** Loader row id for this bundle. */
export const name = 'agentplc'

/** The tool registry is the only hard dependency; the routes appear only in web compositions. */
export const inject = ['tools']

/**
 * The conversation protocol that makes the panel's promise real: read, propose, wait for
 * approval, write, compile, fix, report. Registered as a prompt section when the host
 * exposes one, so it applies to every session in this profile rather than living in a README.
 */
const WORKFLOW_PROTOCOL = `## PLC 工程台 (AgentPLC)

When the user brings a PLC programming task (OMRON Sysmac Studio, Siemens TIA Portal, or Schneider Machine Expert - Basic M221), work in this order:

1. Read before writing. Use plc_sysmac overview/variables/pou (or plc_tia list/listTags, or plc_schneider read) and plc_io to learn the real controller, POUs, variables and addresses. Never invent a variable, address or block that already exists.
2. Propose, then wait. Reply with the approach, the POUs to add or change, the global variables (name/type/comment) and what you will leave to the user. Do not call a write action (plc_sysmac create, plc_tia create/importScl/createOb/importBlocks, plc_schneider write) until the user explicitly approves. After approval use the preview: plc_sysmac create preview:true, plc_schneider write preview:true, or plc_tia action=plan; pass the returned planId to the actual write.
3. Write ST (Sysmac) or SCL (TIA; Chinese identifiers are fine, but avoid trailing // comments on code lines — TIA may report Success and skip such a block, and autoFix can strip them). Before a TIA import run plc_st action=lint on the SCL; then call plc_tia action=plan and pass the returned planId to the write run. PLAN_STALE / PLAN_MISMATCH means re-read the target and create a new preview. For Schneider M221 write rung JSON and let plc_schneider turn it into IL. Function-block instances such as TON stay in the POU-local VAR; every global a program uses gets a VAR_EXTERNAL mirror in that program. Leave IO addresses and task assignment to the user unless they ask otherwise.
4. Compile and fix it yourself. Use create with compile:true or the compile action, read the real compiler messages, fix the code, and repeat until there are no errors. Warnings are usually acceptable; report the final error and warning counts. Schneider has no automated compile here: the offline write/read-back is verified by plc_schneider, and the project must be compiled in Machine Expert - Basic.
5. Report what changed, the file paths, and what the user still must do (IO assignment, task assignment, opening the project, downloading). Read results with write stage fields; use plc_audit to verify the hash chain. An OUTCOME_UNKNOWN write must not be retried automatically: inspect the project and ask the user before repeating it.
6. Apply the plc-skill design rules: keep alarm trigger / latch / reset separate, and make reset permissive explicit; an interlock must be evaluated on every scan, so it also belongs in the running/Started condition, not only in the start permissive; a timer's Q is a level, so take its rising edge (R_TRIG) or use a latch before counting or alarming; keep one clear writer per critical output; expose set/reset explicitly instead of hiding it in self-referential latches; program interlocks are not a substitute for the machine's hardware safety circuit. Use plc_sysmac action=review to inspect an existing ST project before proposing changes.
7. Stay offline. Never download, go online, or write a live PLC; edit and compile project copies only. Leave IO addresses and task assignment to the user. Generated logic is a draft: it must be reviewed and tested in a simulator before it reaches equipment, and safety functions stay in independent hardware.
8. EPLAN Electric P8 is a separate documentation/electrical-CAD source. Use plc_eplan status to see the running instance, open a .elk project when asked, and exportPdf for hand-off documents; run other EPLAN actions only when the user asks, and never assume a project path.
9. HMI hand-off: use plc_hmi points to create an EasyBuilder Pro point-table draft (Sysmac eight-column TXT or Siemens S7 CSV). For live EasyBuilder Pro work, use plc_hmi service (start:true to launch the configured EBPro AI Studio service), windows, canvas, tools and read-only call; the local service and EBPro must be running. With the native bridge built, canvas works while EBPro is in the background. HMI write tools are gated: first use action=plan with tool+arguments, show the read-only plan (canvas baseline and validation warnings) and wait for explicit approval, then use action=apply with the planId. Never call a write tool through action=call; PLAN_STALE/PLAN_MISMATCH means re-read and re-plan, and an unverified apply is OUTCOME_UNKNOWN—do not retry it automatically. Verify the device/driver and addresses in EasyBuilder Pro; this never downloads to an HMI and never talks to a live PLC.

Never claim a compile succeeded without a tool result that says so.`

export function apply(ctx, config = {}) {
  const service = new AgentPlcService(ctx, config ?? {})

  // Tools and routes: register each capability against the scope that owns it, so a
  // webServer (or tools registry) that appears later still gets its registrations.
  ctx.effect(() => service.registerTools(ctx.tools), 'agentplc/tools')

  const mountRoutes = (scope) => {
    const webServer = scope.webServer ?? scope.get?.('webServer')
    if (!webServer) return
    scope.effect(() => service.registerRoutes(webServer), 'agentplc/routes')
  }
  const mountPrompt = (scope) => {
    const systemPrompt = scope.systemPrompt ?? scope.get?.('systemPrompt')
    if (!systemPrompt || typeof systemPrompt.section !== 'function') return
    scope.effect(
      () =>
        systemPrompt.section({
          name: 'agentplc/workflow',
          order: 900,
          text: WORKFLOW_PROTOCOL,
        }),
      'agentplc/prompt',
    )
  }
  if (typeof ctx.inject === 'function') {
    // Deferred binding: runs as soon as the service exists, and again if it is replaced.
    ctx.inject(['webServer'], mountRoutes)
    ctx.inject(['systemPrompt'], mountPrompt)
  } else {
    mountRoutes(ctx)
    mountPrompt(ctx)
  }
}
