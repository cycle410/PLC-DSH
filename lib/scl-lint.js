/**
 * Heuristic, read-only SCL/ST preflight for TIA Portal imports.
 *
 * The checks target known silent-failure classes, not a full IEC 61131-3 parser:
 *  - trailing // comments on code lines (TIA can report Success and skip the block)
 *  - timer/edge/counter instances declared in VAR_TEMP (reinitialised every scan)
 *  - unbalanced IF/CASE/FOR/WHILE/REPEAT/VAR/POU blocks
 *  - CASE without ELSE / duplicate CASE labels
 *  - repeated simple assignments inside one block (review warning, not a compile error)
 */

const INSTANCE_TYPES = new Set([
  'TON',
  'TOF',
  'TP',
  'TONR',
  'R_TRIG',
  'F_TRIG',
  'CTU',
  'CTD',
  'CTUD',
  'CTU_INT',
  'CTD_INT',
  'CTUD_INT',
  'CTU_DINT',
  'CTD_DINT',
  'CTUD_DINT',
  'RS',
  'SR',
])

const KEYWORDS_WITH_END = [
  ['IF', 'END_IF'],
  ['CASE', 'END_CASE'],
  ['FOR', 'END_FOR'],
  ['WHILE', 'END_WHILE'],
  ['REPEAT', 'END_REPEAT'],
  ['FUNCTION_BLOCK', 'END_FUNCTION_BLOCK'],
  ['FUNCTION', 'END_FUNCTION'],
  ['PROGRAM', 'END_PROGRAM'],
  ['ORGANIZATION_BLOCK', 'END_ORGANIZATION_BLOCK'],
  ['DATA_BLOCK', 'END_DATA_BLOCK'],
  ['TYPE', 'END_TYPE'],
  ['STRUCT', 'END_STRUCT'],
  ['REGION', 'END_REGION'],
]

const VAR_OPENERS = ['VAR', 'VAR_INPUT', 'VAR_OUTPUT', 'VAR_IN_OUT', 'VAR_TEMP', 'VAR_STAT', 'VAR_CONSTANT', 'VAR_DB', 'VAR_GLOBAL']

/** Remove comments and string literals while preserving newlines and column offsets. */
function stripCommentsAndStrings(text) {
  let output = ''
  let inBlockComment = false
  let inString = false
  for (let index = 0; index < text.length; index += 1) {
    const current = text[index]
    const next = text[index + 1]
    if (inBlockComment) {
      if (current === '*' && next === ')') {
        inBlockComment = false
        output += '  '
        index += 1
      } else {
        output += current === '\n' ? '\n' : ' '
      }
      continue
    }
    if (inString) {
      if (current === '$' && next !== undefined) {
        output += '  '
        index += 1
      } else if (current === "'") {
        inString = false
        output += ' '
      } else {
        output += current === '\n' ? '\n' : ' '
      }
      continue
    }
    if (current === '/' && next === '*') {
      inBlockComment = true
      output += '  '
      index += 1
      continue
    }
    if (current === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') {
        output += ' '
        index += 1
      }
      if (index < text.length) output += '\n'
      continue
    }
    if (current === "'") {
      inString = true
      output += ' '
      continue
    }
    output += current
  }
  return output
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length
}

function tokensByLine(clean) {
  return clean.split('\n').map((line) => {
    const tokens = []
    const pattern = /!?\b[A-Za-z_][A-Za-z0-9_]*\b/g
    let match
    while ((match = pattern.exec(line)) !== null) tokens.push({ value: match[0].toUpperCase(), index: match.index })
    return tokens
  })
}

function findCodeLines(text) {
  const clean = stripCommentsAndStrings(text)
  return clean.split('\n')
}

function findTrailingComments(text) {
  const findings = []
  let inBlockComment = false
  let inString = false
  const lines = text.split('\n')
  for (const [index, line] of lines.entries()) {
    let codeBefore = ''
    let commentAt = -1
    for (let char = 0; char < line.length; char += 1) {
      const current = line[char]
      const next = line[char + 1]
      if (inBlockComment) {
        if (current === '*' && next === ')') {
          inBlockComment = false
          char += 1
        }
        continue
      }
      if (inString) {
        if (current === '$' && next !== undefined) char += 1
        else if (current === "'") inString = false
        continue
      }
      if (current === '/' && next === '*') {
        inBlockComment = true
        char += 1
        continue
      }
      if (current === '/' && next === '/') {
        commentAt = char
        break
      }
      if (current === "'") inString = true
      if (!/\s/.test(current)) codeBefore += current
    }
    if (commentAt > 0 && codeBefore !== '') {
      findings.push({
        code: 'TIA_TRAILING_COMMENT',
        severity: 'error',
        line: index + 1,
        message: '代码行尾有 // 注释：TIA 可能报 Success 却跳过整个块。把注释放到单独一行，或用 autoFix:true。',
        sample: line.trim().slice(0, 160),
      })
    }
  }
  return findings
}

function parseTempDeclarations(text) {
  const declarations = []
  const lines = findCodeLines(text)
  let inTemp = false
  let sectionStart = 0
  for (const [index, line] of lines.entries()) {
    const upper = line.toUpperCase()
    if (/\bVAR_TEMP\b/.test(upper)) {
      inTemp = true
      sectionStart = index + 1
      continue
    }
    if (inTemp && /\bEND_VAR\b/.test(upper)) {
      inTemp = false
      continue
    }
    if (!inTemp) continue
    const declaration = line.replace(/;.*$/, '')
    const colon = declaration.indexOf(':')
    if (colon < 0) continue
    const names = declaration
      .slice(0, colon)
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
    const remainder = declaration.slice(colon + 1)
    const typeMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)/.exec(remainder)
    if (!typeMatch) continue
    const type = typeMatch[1].split('.').pop().toUpperCase()
    if (!INSTANCE_TYPES.has(type)) continue
    declarations.push({ line: index + 1, names, type, sectionStart })
  }
  return declarations
}

function parseCaseLabels(text) {
  const findings = []
  const lines = findCodeLines(text)
  const stack = []
  for (const [index, line] of lines.entries()) {
    const upper = line.toUpperCase()
    if (/\bCASE\b/.test(upper)) stack.push({ line: index + 1, labels: [], labelsSeen: false })
    if (stack.length > 0) {
      const current = stack[stack.length - 1]
      const label = /^\s*([0-9]+|[-+]?[A-Za-z_][A-Za-z0-9_.]*|'[^']*')\s*:\s*(?:$|[^=])/.exec(line)
      if (label && !upper.includes('CASE')) {
        current.labels.push({ label: label[1], line: index + 1 })
        current.labelsSeen = true
      }
      if (/\bELSE\b/.test(upper)) current.hasElse = true
    }
    if (/\bEND_CASE\b/.test(upper) && stack.length > 0) {
      const finished = stack.pop()
      if (!finished.hasElse) {
        findings.push({
          code: 'SCL_CASE_WITHOUT_ELSE',
          severity: 'warning',
          line: finished.line,
          message: 'CASE 没有 ELSE 分支：未覆盖的取值将不执行任何动作，确认是否符合状态机设计。',
        })
      }
      const seen = new Map()
      for (const label of finished.labels) {
        const key = label.label.toUpperCase()
        if (seen.has(key)) {
          findings.push({
            code: 'SCL_DUPLICATE_CASE_LABEL',
            severity: 'error',
            line: label.line,
            message: `CASE 标签 ${label.label} 重复（首次在第 ${seen.get(key)} 行）。`,
          })
        } else seen.set(key, label.line)
      }
    }
  }
  return findings
}

function checkBalancedBlocks(text) {
  const findings = []
  const clean = stripCommentsAndStrings(text)
  const tokens = []
  const pattern = /!?\b[A-Za-z_][A-Za-z0-9_]*\b/g
  let match
  while ((match = pattern.exec(clean)) !== null) tokens.push({ value: match[0].toUpperCase(), index: match.index })

  const stack = []
  for (const token of tokens) {
    const opener = KEYWORDS_WITH_END.find(([start]) => start === token.value)
    if (opener && !VAR_OPENERS.includes(token.value)) {
      stack.push({ value: token.value, index: token.index })
      continue
    }
    if (VAR_OPENERS.includes(token.value)) {
      stack.push({ value: token.value, index: token.index })
      continue
    }
    if (token.value === 'END_VAR' || token.value.startsWith('END_')) {
      const expectedTypes = token.value === 'END_VAR' ? VAR_OPENERS : [KEYWORDS_WITH_END.find(([, end]) => end === token.value)?.[0]]
      // A nested block may close while an outer block is still open; only pop when it matches the top.
      const top = stack[stack.length - 1]
      if (top && expectedTypes.includes(top.value)) {
        stack.pop()
      } else {
        findings.push({
          code: 'SCL_UNBALANCED_END',
          severity: 'error',
          line: lineOf(clean, token.index),
          message: `${token.value} 没有匹配的起始块（当前栈顶：${top?.value ?? '空'}）。`,
        })
      }
    }
  }
  for (const unclosed of stack) {
    findings.push({
      code: 'SCL_UNCLOSED_BLOCK',
      severity: 'error',
      line: lineOf(clean, unclosed.index),
      message: `${unclosed.value} 没有关闭，缺少对应的 END 关键字。`,
    })
  }
  return findings
}

function checkRepeatedAssignments(text) {
  const findings = []
  const lines = findCodeLines(text)
  let inDeclarations = 0
  let controlDepth = 0
  const writes = new Map()
  for (const [index, line] of lines.entries()) {
    const upper = line.toUpperCase()
    if (VAR_OPENERS.some((keyword) => new RegExp(`\\b${keyword}\\b`).test(upper))) inDeclarations += 1
    if (/\bEND_VAR\b/.test(upper) && inDeclarations > 0) {
      inDeclarations -= 1
      continue
    }
    if (inDeclarations > 0) continue
    const opens = (upper.match(/\b(?:IF|CASE|FOR|WHILE|REPEAT)\b/g) ?? []).length
    const closes = (upper.match(/\bEND_(?:IF|CASE|FOR|WHILE|REPEAT)\b/g) ?? []).length
    const match = /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*:=/.exec(line)
    // Assignments in conditional branches are commonly intentional (if/else). Only
    // flag repeated top-level writes, which usually means multiple writers in one scan.
    if (match && controlDepth === 0) {
      const name = match[1]
      if (!writes.has(name)) writes.set(name, [])
      writes.get(name).push(index + 1)
    }
    controlDepth = Math.max(0, controlDepth + opens - closes)
  }
  for (const [name, linesWritten] of writes) {
    if (linesWritten.length > 1) {
      findings.push({
        code: 'SCL_REPEATED_ASSIGNMENT',
        severity: 'warning',
        line: linesWritten[0],
        message: `${name} 在同一个块内被赋值 ${linesWritten.length} 次（第 ${linesWritten.join('、')} 行）；确认是否只有一个写者、是否存在被后续赋值覆盖的中间状态。`,
      })
    }
  }
  return findings
}

/** Run the heuristic SCL/ST preflight on one source string. */
export function lintScl(text, options = {}) {
  const source = String(text ?? '')
  const findings = [
    ...findTrailingComments(source),
    ...parseTempDeclarations(source).map((declaration) => ({
      code: 'SCL_TEMP_INSTANCE',
      severity: 'error',
      line: declaration.line,
      message: `VAR_TEMP 中的 ${declaration.type} 实例 ${declaration.names.join(', ')} 会在每个扫描周期重新初始化，计时/边沿/计数不会保持；改放到静态 VAR 或实例 DB。`,
    })),
    ...checkBalancedBlocks(source),
    ...parseCaseLabels(source),
    ...checkRepeatedAssignments(source),
  ].sort((left, right) => (left.line ?? 0) - (right.line ?? 0))
  const errors = findings.filter((finding) => finding.severity === 'error').length
  const warnings = findings.filter((finding) => finding.severity === 'warning').length
  return {
    ok: errors === 0,
    file: options.name,
    findings,
    summary: { errors, warnings, total: findings.length },
    limitation: 'Heuristic preflight; it does not replace a TIA Portal compile and cannot prove electrical/safety correctness.',
  }
}
