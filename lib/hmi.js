/**
 * Bridge PLC tag tables to Weintek EasyBuilder Pro point tables.
 *
 * Formats follow the MIT-licensed ebpro-ai-studio importer:
 *  - OMRON NJ/NX: Sysmac Studio eight-column tab TXT
 *      HOST NAME DATATYPE ADDRESS COMMENT TAGLINK RW POU
 *  - Siemens: six-column CSV (设备,名称,地址,类型,注释,来源) for S7 absolute tags.
 *
 * The generated files are import candidates. They do not prove that the HMI
 * driver, device name or address mapping matches the actual EasyBuilder project.
 */

const SYSMAC_SCALAR_TYPES = new Set([
  'BOOL',
  'BYTE',
  'SINT',
  'INT',
  'UINT',
  'WORD',
  'DINT',
  'UDINT',
  'DWORD',
  'REAL',
  'TIME',
])

const TIA_SCALAR_TYPES = new Set(['BOOL', 'BYTE', 'SINT', 'INT', 'UINT', 'WORD', 'DINT', 'UDINT', 'DWORD', 'REAL', 'TIME'])

function scalarType(value, accepted) {
  const type = String(value ?? '').trim().toUpperCase()
  if (!type || type.includes('[')) return null
  return accepted.has(type) ? type : null
}

function csvCell(value) {
  const text = String(value ?? '')
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function sysmacPointTable(inventory, options = {}) {
  const host = String(options.device ?? '').trim()
  const lines = [['HOST', 'NAME', 'DATATYPE', 'ADDRESS', 'COMMENT', 'TAGLINK', 'RW', 'POU'].join('\t')]
  const skipped = []
  let skippedCount = 0
  let rows = 0
  const seen = new Set()
  for (const item of inventory?.items ?? []) {
    const name = String(item.name ?? '').trim()
    const type = scalarType(item.dataType, SYSMAC_SCALAR_TYPES)
    if (!['GLOBAL', 'VAR_GLOBAL'].includes(String(item.scope ?? '').toUpperCase())) {
      // Local program/POU variables shadow globals and are not the HMI tag namespace.
      skippedCount += 1
      if (skipped.length < 50) skipped.push({ name, reason: 'local variable (not in the global HMI namespace)' })
      continue
    }
    if (!name || !type || seen.has(name)) {
      skippedCount += 1
      if (skipped.length < 50) skipped.push({ name, reason: !name ? 'empty name' : !type ? `unsupported or array type ${item.dataType || '(empty)'}` : 'duplicate name' })
      continue
    }
    seen.add(name)
    lines.push(
      [
        host,
        name,
        type,
        String(item.address ?? '').trim(),
        String(item.comment ?? '').replace(/[\t\r\n]+/g, ' '),
        String(item.networkPublish ?? ''),
        item.readOnly === true ? 'R' : 'RW',
        String(item.pou ?? ''),
      ]
        .map((value) => String(value).replace(/[\t\r\n]+/g, ' '))
        .join('\t'),
    )
    rows += 1
  }
  return {
    format: 'sysmac-txt',
    text: `\uFEFF${lines.join('\r\n')}\r\n`,
    rows,
    skipped,
    skippedCount,
    note: 'Sysmac eight-column TXT: global variables only; verify the host name and network-published/tag-link columns in EasyBuilder Pro before binding.',
  }
}

export function tiaPointTable(inventory, options = {}) {
  const device = String(options.device ?? inventory?.project ?? 'PLC_1').trim() || 'PLC_1'
  const lines = [['设备', '名称', '地址', '类型', '注释', '来源'].map(csvCell).join(',')]
  const skipped = []
  let skippedCount = 0
  let rows = 0
  const seen = new Set()
  for (const item of inventory?.items ?? []) {
    const name = String(item.name ?? '').trim()
    const type = scalarType(item.dataType, TIA_SCALAR_TYPES)
    const address = String(item.address ?? '').trim().replace(/^%/, '')
    if (!name || !type || !address || /^DB\d+\.DBX/i.test(address) || seen.has(name)) {
      skippedCount += 1
      if (skipped.length < 50) skipped.push({
        name,
        reason: !address ? 'no address' : !type ? `unsupported type ${item.dataType || '(empty)'}` : seen.has(name) ? 'duplicate name' : 'DB bit address needs manual mapping',
      })
      continue
    }
    seen.add(name)
    lines.push([device, name, address, type, String(item.comment ?? ''), item.table ?? ''].map(csvCell).join(','))
    rows += 1
  }
  return {
    format: 's7-csv',
    text: `\uFEFF${lines.join('\r\n')}\r\n`,
    rows,
    skipped,
    skippedCount,
    note: 'S7 absolute CSV: unique names only; choose the matching EasyBuilder device/driver during import; DB bit addresses are intentionally skipped.',
  }
}
