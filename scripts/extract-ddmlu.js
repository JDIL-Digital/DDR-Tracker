#!/usr/bin/env node
/**
 * extract-ddmlu.js — DD/MLU (Directional Drilling / Mud Logging Unit) daily-report extractor.
 *
 * Reads a single rig's "SDMM/MWD DAILY REPORT" Excel file (a flat ~118x12 grid on Sheet1)
 * and returns the exact data-contract object the dashboard expects — the same shape as the
 * MOCK_REPORT in src/dashboard/ddmlu.js (header, depth, inclination, surveys[], activity[],
 * currentOperation, mudPumps, personnel, equipment{brtArt[], inventory{...}}, hours{...}).
 *
 * This is a DETERMINISTIC cell-map extractor (no AI): the DD/MLU form is a fixed template,
 * so fields are read from known cells. Cell addresses are 1-based Excel refs (see CELL MAP
 * comments inline). Values absent from the sheet are returned as null / 0 honestly — never
 * invented. Fields with no source cell in the template (contractName, setType, and a few
 * narrative/notes fields) are null and listed in the returned `_flags` (printed to stderr by
 * the CLI); the authoritative contract/set come from the ingest email + selector later.
 *
 * CLI:  node scripts/extract-ddmlu.js data/ddmlu-samples/DDR_MWD.xlsx
 *       -> prints the parsed contract JSON to stdout, and any low-confidence flags to stderr.
 *
 * NOT wired to the DB or dashboard — parse + print only.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import XLSX from 'xlsx'

// ---------------------------------------------------------------------------
// Cell helpers (all take the worksheet + an A1 address)
// ---------------------------------------------------------------------------
function raw(ws, addr) {
  const c = ws[addr]
  return c && c.v !== undefined && c.v !== null ? c.v : null
}
function str(ws, addr) {
  const v = raw(ws, addr)
  if (v === null) return null
  const s = String(v).trim()
  return s === '' ? null : s
}
function num(ws, addr) {
  const v = raw(ws, addr)
  if (v === null || v === '') return null
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[^0-9.+-]/g, ''))
  return Number.isFinite(n) ? n : null
}
// Excel time cells render as "7:00"; normalize to zero-padded "HH:MM". Prefer the
// formatted text (.w) because cellDates turns a time into a 1899-12-31 Date.
function timeStr(ws, addr) {
  const c = ws[addr]
  if (!c) return null
  let w = c.w
  if (!w && c.v instanceof Date) {
    w = `${c.v.getUTCHours()}:${String(c.v.getUTCMinutes()).padStart(2, '0')}`
  }
  if (!w) return null
  const m = String(w).match(/(\d{1,2}):(\d{2})/)
  if (!m) return null
  return `${m[1].padStart(2, '0')}:${m[2]}`
}
// Report date cell is a real date → ISO yyyy-mm-dd (cell is midnight UTC).
function dateISO(ws, addr) {
  const c = ws[addr]
  if (!c) return null
  if (c.v instanceof Date) {
    const d = c.v
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  }
  const s = str(ws, addr)
  return s // fall back to whatever text is there
}

// Minutes between two "HH:MM" strings, wrapping once past midnight; null if either missing.
function durHrs(from, to) {
  if (!from || !to) return 0
  const [fh, fm] = from.split(':').map(Number)
  const [th, tm] = to.split(':').map(Number)
  let mins = th * 60 + tm - (fh * 60 + fm)
  if (mins < 0) mins += 24 * 60
  return Math.round((mins / 60) * 100) / 100
}

function toTitle(s) {
  if (!s) return s
  return s
    .trim()
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
}

// Clean a personnel name: drop a leading "MR."/"MR " honorific, then Title Case.
// e.g. "MR. DILIP KUMAR" -> "Dilip Kumar", "VIVEK PRADEEPAN A" -> "Vivek Pradeepan A".
function cleanPerson(s) {
  if (!s) return s
  return toTitle(String(s).trim().replace(/^mr\.?\s+/i, ''))
}

// Parse '8"(S/N- 7186-2391130-2391126)' -> { size:'8"', serial:'7186-2391130-2391126' }
function parseSizeSerial(s) {
  if (!s) return { size: null, serial: null }
  const m = s.match(/^(.*?)\(\s*S\s*\/\s*N[-:\s]*(.+?)\)\s*$/i)
  if (m) return { size: m[1].trim(), serial: m[2].trim() }
  return { size: s.trim(), serial: null }
}
// Strip a leading 'S/N-' from a serial line.
function cleanSerial(s) {
  if (!s) return null
  return s.replace(/^S\s*\/\s*N[-:\s]*/i, '').trim() || null
}

// ---------------------------------------------------------------------------
// Main parser
// ---------------------------------------------------------------------------
export function parseDDMLU(xlsxPath) {
  // Buffer-based read (ESM import doesn't wire fs into XLSX.readFile) — matches extract-ddr.js.
  const wb = XLSX.read(readFileSync(xlsxPath), { type: 'buffer', cellDates: true })
  const ws = wb.Sheets[wb.SheetNames[0]]
  if (!ws) throw new Error(`No sheet found in ${xlsxPath}`)

  const flags = []
  const flag = (field, why) => flags.push({ field, why })

  // --- HEADER -------------------------------------------------------------
  const reportDate = dateISO(ws, 'C5') // C5 report date
  const cycleRaw = str(ws, 'C3') // "(REPORT CYCLE FROM <from> HRS TO <to> HRS)"
  let reportCycleFrom = null
  let reportCycleTo = null
  if (cycleRaw) {
    const m = cycleRaw.match(/FROM\s+(.+?)\s+HRS\s+TO\s+(.+?)\s+HRS/i)
    if (m) {
      reportCycleFrom = m[1].trim()
      reportCycleTo = m[2].trim()
    } else {
      flag('header.reportCycleFrom/To', `could not parse report-cycle text: "${cycleRaw}"`)
    }
  }
  const operatingYN = str(ws, 'L64') // hours block Operating (Y/N)

  const header = {
    client: str(ws, 'I5'), // C: ONGC
    well: str(ws, 'I6'),
    rig: str(ws, 'I8'),
    field: str(ws, 'I7'),
    jobNo: str(ws, 'C7'),
    contractName: null, // authoritative value comes from the ingest email (see C4 raw below)
    setType: null, // comes from the email / report selector, not the sheet
    reportNo: num(ws, 'C6'),
    reportCycleFrom,
    reportCycleTo,
    operatingYN,
    // Extra metadata the spec asks us to capture (not shown on the mock dashboard directly):
    report_date: reportDate,
    contractNumberRaw: str(ws, 'C4'),
  }
  if (!header.contractName) flag('header.contractName', 'not in the sheet — set from the ingest email later')
  if (!header.setType) flag('header.setType', 'not in the sheet — set from the email/selector (SDMM/MWD set name = "' + (str(ws, 'L5') || '') + '")')

  // --- SURVEYS (rows 50,51,52) -------------------------------------------
  // B=sd C=inc D=azm E=tvd F=md G=dls
  const surveys = []
  for (let r = 50; r <= 52; r++) {
    const sd = num(ws, 'B' + r)
    const inc = num(ws, 'C' + r)
    if (sd === null && inc === null) continue
    surveys.push({
      sd,
      inc,
      azm: num(ws, 'D' + r),
      tvd: num(ws, 'E' + r),
      md: num(ws, 'F' + r),
      dls: num(ws, 'G' + r),
    })
  }
  const lastSurvey = surveys.length ? surveys[surveys.length - 1] : null

  // --- DRILL DEPTH (K label / L value, rows 57-62) -----------------------
  const depthStart = num(ws, 'L57')
  const depthEnd = num(ws, 'L58')
  const depth = {
    md: depthEnd, // no dedicated "current MD" cell — use end depth (= last survey MD here)
    sectionTD: num(ws, 'B15'),
    holeSize: str(ws, 'B14'),
    cumMeterage: num(ws, 'L60'),
    depthStart,
    depthEnd,
    meterage: num(ws, 'L59'),
    drillingHrs: num(ws, 'L61'),
    cumDrillingHrs: num(ws, 'L62'),
  }
  flag('depth.md', 'no dedicated cell; derived from End depth (L58) — equals last survey MD here')

  // --- INCLINATION (max/azm/dls from last survey; planned from B16) ------
  const inclination = {
    maxInc: lastSurvey ? lastSurvey.inc : null,
    plannedMaxInc: num(ws, 'B16'),
    azm: lastSurvey ? lastSurvey.azm : null,
    dls: lastSurvey ? lastSurvey.dls : null,
  }

  // --- RIG ACTIVITY LOG (rows 21-35; F=from G=to H=text) -----------------
  // Continuous log: some rows carry only a from- or to-boundary, some are
  // continuation lines with text but no time. Keep every row that has text.
  const activity = []
  for (let r = 21; r <= 35; r++) {
    const summary = str(ws, 'H' + r)
    if (!summary) continue
    activity.push({ from: timeStr(ws, 'F' + r), to: timeStr(ws, 'G' + r), summary })
  }

  const currentOperation = str(ws, 'H47')

  // --- MUD PUMPS ---------------------------------------------------------
  const mudPumps = {
    mp1Make: str(ws, 'I14'),
    mp2Make: str(ws, 'J14'),
    pumpType: str(ws, 'I15'),
    liner: str(ws, 'I16'),
    holeSize: depth.holeSize,
    sectionTD: depth.sectionTD,
    cementPlugBump: null, // no dedicated cell in the template (appears only in free-text activity)
  }
  flag('mudPumps.cementPlugBump', 'no dedicated cell; present only inside free-text activity rows')

  // --- PERSONNEL ---------------------------------------------------------
  const personnel = {
    jindalDD: [str(ws, 'H10'), str(ws, 'H11')].filter(Boolean).map(cleanPerson),
    jindalMWD: [str(ws, 'K10'), str(ws, 'K11')].filter(Boolean).map(cleanPerson),
    ongcReps: [str(ws, 'B10'), str(ws, 'B11'), str(ws, 'E10'), str(ws, 'E11')].filter(Boolean).map(cleanPerson),
  }

  // --- EQUIPMENT: BRT/ART (labels J50..J55; values to the right in K/L) --
  // MWD BRT=row50 ART=row51, SDMM BRT=52 ART=53, JAR BRT=54 ART=55.
  // Value column: prefer K, else L. Empty -> null, hrs24 -> 0.
  const brtVal = (r) => timeStr(ws, 'K' + r) || timeStr(ws, 'L' + r)
  const tools = [
    { tool: 'MWD', brtRow: 50, artRow: 51 },
    { tool: 'SDMM', brtRow: 52, artRow: 53 },
    { tool: 'JAR', brtRow: 54, artRow: 55 },
  ]
  const brtArt = tools.map((t) => {
    const brt = brtVal(t.brtRow)
    const art = brtVal(t.artRow)
    return { tool: t.tool, brt, art, date: reportDate, hrs24: durHrs(brt, art) }
  })

  // --- INVENTORY ---------------------------------------------------------
  // sdmm: A58/A59 (8" group, qty B58), A61/A62 (6 3/4" group, qty B61)
  const sdmmGroups = {}
  for (const r of [58, 59, 60, 61, 62]) {
    const a = str(ws, 'A' + r)
    if (!a) continue
    const { size, serial } = parseSizeSerial(a)
    const key = size || `row${r}`
    if (!sdmmGroups[key]) sdmmGroups[key] = { size, serials: [], qty: null }
    if (serial) sdmmGroups[key].serials.push(serial)
    const q = num(ws, 'B' + r)
    if (q !== null && sdmmGroups[key].qty === null) sdmmGroups[key].qty = q
  }
  const sdmm = Object.values(sdmmGroups).map((g) => ({
    size: g.size,
    serial: g.serials.length ? 'S/N ' + g.serials.join(', ') : null,
    qty: g.qty !== null ? g.qty : g.serials.length,
  }))

  // stabilizers: C58..C63 sizes, D58..D63 qty. Listed individually (the template
  // has no grouping marker; grouping into display rows would be an arbitrary guess).
  const stabilizers = []
  for (let r = 58; r <= 63; r++) {
    const size = str(ws, 'C' + r)
    if (!size) continue
    stabilizers.push({ size, qty: num(ws, 'D' + r) })
  }

  // mwdJar: MWD tools (E label / G qty / E serials on the next 2 rows) + the D-JAR.
  const mwdTools = [
    { nameRow: 74, serialRows: [75, 76] },
    { nameRow: 78, serialRows: [79, 80] },
    { nameRow: 82, serialRows: [83, 84] },
    { nameRow: 86, serialRows: [87, 88] },
  ]
  const mwdJar = mwdTools
    .map((t) => {
      const name = str(ws, 'E' + t.nameRow)
      if (!name) return null
      const serials = t.serialRows.map((r) => cleanSerial(str(ws, 'E' + r))).filter(Boolean)
      return { tool: toTitle(name), serials: serials.join(', '), qty: num(ws, 'G' + t.nameRow) }
    })
    .filter(Boolean)
  // JAR: H73 label '6 1/2" D-JAR SERIAL NO.'; H74/H75 carry 'size(S/N-...)'; qty I74.
  const jarSerials = [74, 75]
    .map((r) => {
      const h = str(ws, 'H' + r)
      if (!h) return null
      const m = h.match(/\(\s*S\s*\/\s*N[-:\s]*(.+?)\)/i)
      return m ? m[1].trim() : null
    })
    .filter(Boolean)
  const jarLabel = (str(ws, 'H73') || '6 1/2" D-JAR').replace(/serial\s*no\.?/i, '').trim()
  if (jarSerials.length || num(ws, 'I74') !== null) {
    mwdJar.push({ tool: jarLabel, serials: jarSerials.join(', '), qty: num(ws, 'I74') })
  }

  // subsXover: build "label: size(qty) · size(qty)" with qty = sum.
  const buildSub = (label, rows, sizeCol, qtyCol) => {
    const parts = []
    let sum = 0
    for (const r of rows) {
      const s = str(ws, sizeCol + r)
      if (!s) continue
      const q = num(ws, qtyCol + r) || 0
      parts.push(`${s.trim()}(${q})`)
      sum += q
    }
    if (!parts.length) return null
    return { item: `${label}: ${parts.join(' · ')}`, qty: sum }
  }
  const subsXover = [
    buildSub('Monels (NMDC)', [74, 75], 'A', 'B'),
    buildSub('UBHO Subs', [74, 75], 'C', 'D'),
    buildSub('Float Subs', [73, 74], 'K', 'L'),
    buildSub('X-Over', [81, 82, 83, 84], 'K', 'L'),
    buildSub('Lifting Subs', [89, 90, 91], 'K', 'L'),
  ].filter(Boolean)

  const equipment = {
    sdmmSet: str(ws, 'L5'),
    mwdSet: str(ws, 'L6'),
    mwdBrt: brtArt[0].brt,
    mwdArt: brtArt[0].art,
    sdmmBrt: brtArt[1].brt,
    sdmmArt: brtArt[1].art,
    jarBrt: brtArt[2].brt,
    jarArt: brtArt[2].art,
    mwdSetsAvailableNote: null, // no dedicated cell in the template
    brtArt,
    inventory: { sdmm, stabilizers, mwdJar, subsXover },
  }
  flag('equipment.mwdSetsAvailableNote', 'no dedicated cell in the template')
  if (brtArt.every((b) => !b.brt && !b.art))
    flag('equipment.brtArt', 'all BRT/ART value cells (K/L rows 50-55) empty in this report → null/0 for every tool')

  // --- HOURS -------------------------------------------------------------
  const shutdownTime = num(ws, 'B99') // "Rig Equipment Shutdown Time :" value cell (empty here)
  const reportNoForNote = header.reportNo
  const hours = {
    operatingYN: str(ws, 'L64'),
    standbyYN: str(ws, 'L65'),
    gammaYN: str(ws, 'L66'),
    mwdBrtHrs: num(ws, 'L67'),
    sdmmBrtHrs: num(ws, 'L68'),
    jarBrtHrs: num(ws, 'L69'),
    circHrs: num(ws, 'L70'),
    cumCirculation: 0, // no filled value cell near the Circulation block (see flag below)
    shutdownTime: shutdownTime !== null ? shutdownTime : 0,
    shutdownNote:
      shutdownTime === null || shutdownTime === 0
        ? `No equipment shutdowns${reportNoForNote != null ? ' in DPR #' + reportNoForNote : ''}`
        : null,
    opStandbyZero: {
      mwd: { op: num(ws, 'D110') || 0, standby: num(ws, 'F110') || 0, zero: num(ws, 'G110') || 0 },
      sdmm: { op: num(ws, 'D114') || 0, standby: num(ws, 'F114') || 0, zero: num(ws, 'G114') || 0 },
      jar: { op: num(ws, 'D117') || 0, standby: num(ws, 'F117') || 0, zero: num(ws, 'G117') || 0 },
    },
    cycleContext: null, // narrative summary — not a sheet field
  }
  flag('hours.cumCirculation', 'no filled value cell near the Circulation block (H56/J57) → defaulted to 0')
  if (hours.shutdownTime === 0) flag('hours.shutdownTime', 'no value after "Rig Equipment Shutdown Time" (A99) → 0; shutdownNote generated')
  flag('hours.cycleContext', 'narrative summary — not a sheet field; left null (the mock value was hand-written)')
  if (['D110', 'F110', 'G110', 'D114', 'F114', 'G114', 'D117', 'F117', 'G117'].every((a) => num(ws, a) === null))
    flag('hours.opStandbyZero', 'operating/standby/zero matrix cells (D/F/G rows 110/114/117) empty → all 0')

  const report = {
    header,
    depth,
    inclination,
    surveys,
    activity,
    currentOperation,
    mudPumps,
    personnel,
    equipment,
    hours,
    _flags: flags,
  }
  return report
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = process.argv[2]
  if (!file) {
    console.error('Usage: node scripts/extract-ddmlu.js <path-to-ddmlu.xlsx>')
    process.exit(1)
  }
  let report
  try {
    report = parseDDMLU(path.resolve(file))
  } catch (err) {
    console.error('extract-ddmlu failed:', err.message)
    process.exit(1)
  }
  const flags = report._flags
  const out = { ...report }
  delete out._flags
  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
  if (flags.length) {
    process.stderr.write(`\n--- ${flags.length} low-confidence / unmapped field(s) ---\n`)
    for (const f of flags) process.stderr.write(`  • ${f.field}: ${f.why}\n`)
  }
}
