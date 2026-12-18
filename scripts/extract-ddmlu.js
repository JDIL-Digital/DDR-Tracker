#!/usr/bin/env node
/**
 * extract-ddmlu.js — DD/MLU (Directional Drilling / Mud Logging Unit) daily-report extractor.
 *
 * MULTI-SHEET: real workbooks carry ONE SHEET PER DAY, named by date. parseDDMLU() iterates
 * EVERY sheet and returns an ARRAY of per-sheet report objects (one dated report each); a
 * single-day file yields one. The array also carries a `.skipped` property for non-report
 * sheets (cover/plan/engineering tabs). Sheet names may be DD-MM-YYYY or DD.MM.YYYY (trailing
 * spaces / "(n)" suffixes tolerated); the Date cell is the fallback.
 *
 * TWO TEMPLATE REVISIONS (auto-detected per sheet):
 *   - Rev A — "SDMM/MWD DAILY REPORT" with the title in C1 (AMBK/GNDIL and the KJ/DIL variant).
 *             Activity log in F/G/H; hours block has Operating(Y/N)/BRT-Hrs/op-standby-zero.
 *   - Rev B — the JDIL-MSHN family (SBOK/LNCV/CW#07/LNMF): title in I1, Contract No in I6, and a
 *             shifted identity grid (DATE B7, JOB B8, CLIENT H7, WELL H8, KIT/SET B9, AREA H9,
 *             REPORT NO B10, RIG H10). Activity log in J/K/L; hours = a per-tool
 *             BRT/CIRC/RUN-HRS matrix (MWD col C/D, SDMM F/G, JAR J/K).
 *
 * To be robust across both (and the KJ/DIL variant), IDENTITY is read LABEL-ANCHORED — find the
 * label text, read the first non-empty cell to its right — not from fixed addresses. Activity &
 * hours columns are chosen by content (the "RIG ACTIVITY" header column; which hours labels exist).
 *
 * CONTRACT IDENTITY: there is no clean contract id in the subject or cells, so contract_name is
 * keyed on (asset + rig) — e.g. "MHSN_GTC-200-1". The raw ONGC contract string is kept as
 * contractRaw and the well as a field. Asset is derived from the Job# token (with MSHN→MHSN) or
 * the Area (SOBHASAN/LINCH/LANWA→MHSN, …). Values absent from a sheet are null/0 honestly.
 *
 * CLI:  node scripts/extract-ddmlu.js <file.xlsx>  -> per-sheet identity summary + full array.
 * NOT wired to the DB or dashboard — parse + print only.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import XLSX from 'xlsx'
import { ASSETS, classify } from './ddmlu-taxonomy.js'

// Job#/area spelling variants -> canonical asset code (for the older cell-derived path;
// the standardized subject carries the asset directly). ASSETS is the shared taxonomy list.
const ASSET_ALIAS = { MSHN: 'MHSN' }
const AREA_ASSET = {
  SOBHASAN: 'MHSN', LINCH: 'MHSN', LANWA: 'MHSN', MEHSANA: 'MHSN',
  ANKLESHWAR: 'ANK', AHMEDABAD: 'AHMD', CAMBAY: 'CMBY', KARJISAN: 'DIL', KARJAN: 'DIL',
}
const COLS = 'ABCDEFGHIJKLMNOPQR'

// ---------------------------------------------------------------------------
// Cell helpers
// ---------------------------------------------------------------------------
function raw(ws, addr) { const c = ws[addr]; return c && c.v !== undefined && c.v !== null ? c.v : null }
function str(ws, addr) { const v = raw(ws, addr); if (v === null) return null; const s = String(v).trim(); return s === '' ? null : s }
function num(ws, addr) {
  const v = raw(ws, addr)
  if (v === null || v === '') return null
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[^0-9.+-]/g, ''))
  return Number.isFinite(n) ? n : null
}
function timeStr(ws, addr) {
  const c = ws[addr]
  if (!c) return null
  let w = c.w
  if (!w && c.v instanceof Date) w = `${c.v.getUTCHours()}:${String(c.v.getUTCMinutes()).padStart(2, '0')}`
  if (!w) return null
  const m = String(w).match(/(\d{1,2}):(\d{2})/)
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null
}
function durHrs(from, to) {
  if (!from || !to) return 0
  const [fh, fm] = from.split(':').map(Number)
  const [th, tm] = to.split(':').map(Number)
  let mins = th * 60 + tm - (fh * 60 + fm)
  if (mins < 0) mins += 24 * 60
  return Math.round((mins / 60) * 100) / 100
}
function toTitle(s) { return s ? s.trim().toLowerCase().replace(/\b\w/g, (ch) => ch.toUpperCase()) : s }
function cleanPerson(s) { return s ? toTitle(String(s).trim().replace(/^mr\.?\s*/i, '')) : s }

// ---------------------------------------------------------------------------
// Label-anchored helpers
// ---------------------------------------------------------------------------
// First row (1-based) in [r0,r1] where a cell in any of `cols` matches `re`. null if none.
function labelRow(ws, cols, re, r0 = 1, r1 = 160) {
  for (let r = r0; r <= r1; r++) for (const c of cols) { const v = ws[c + r]?.v; if (v != null && re.test(String(v))) return r }
  return null
}
// Address of the value cell: find the label (in labelCols) matching `re`, then the first non-empty
// cell to its RIGHT on the same row within `maxRight` columns. Returns the A1 address or null.
function anchorAddr(ws, re, { labelCols = ['A', 'B', 'C', 'D', 'E', 'F', 'G'], r0 = 1, r1 = 13, maxRight = 9 } = {}) {
  for (let r = r0; r <= r1; r++) {
    for (const lc of labelCols) {
      const v = ws[lc + r]?.v
      if (v != null && re.test(String(v))) {
        const li = COLS.indexOf(lc)
        for (let k = 1; k <= maxRight && li + k < COLS.length; k++) {
          const cc = COLS[li + k]
          const cv = ws[cc + r]
          if (cv && cv.v !== undefined && cv.v !== null && String(cv.v).trim() !== '') return cc + r
        }
        return null
      }
    }
  }
  return null
}
const aStr = (ws, re, opts) => { const a = anchorAddr(ws, re, opts); return a ? str(ws, a) : null }
const aNum = (ws, re, opts) => { const a = anchorAddr(ws, re, opts); return a ? num(ws, a) : null }

// The full text of the first cell (in cols, rows r0..r1) that CONTAINS `re` (label+value share a cell).
function cellContaining(ws, re, { cols = COLS.split(''), r0 = 1, r1 = 13 } = {}) {
  for (let r = r0; r <= r1; r++) for (const c of cols) { const v = ws[c + r]?.v; if (v != null && re.test(String(v))) return String(v) }
  return null
}

// Report DATE from a sheet name: DD-MM-YYYY or DD.MM.YYYY (trailing spaces / "(n)" suffix ok) -> ISO.
function sheetDateFromName(name) {
  const m = String(name).trim().match(/^(\d{2})[-.](\d{2})[-.](\d{4})\b/)
  if (!m) return null
  return `${m[3]}-${m[2]}-${m[1]}`
}
// A date cell -> ISO (handles a real Date, or loose text like "13 December 2026", "15-Dec-2026").
function cellDateISO(ws, addr) {
  const c = ws[addr]
  if (!c) return null
  if (c.v instanceof Date) { const d = c.v; return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}` }
  const s = str(ws, addr)
  if (!s) return null
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  const months = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }
  let m = s.match(/^(\d{1,2})[\s\-/]+([A-Za-z]{3,})[\s\-/]+(\d{4})/) // 13 December 2026 / 15-Dec-2026
  if (m && months[m[2].slice(0, 3).toLowerCase()]) return `${m[3]}-${String(months[m[2].slice(0, 3).toLowerCase()]).padStart(2, '0')}-${m[1].padStart(2, '0')}`
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})/) // 13/12/2026
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
  return null
}

function assetFromJobNo(jobNo) {
  if (!jobNo) return null
  for (const t of String(jobNo).toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean)) {
    if (ASSETS.includes(t)) return t
    if (ASSET_ALIAS[t]) return ASSET_ALIAS[t]
  }
  return null
}
const assetFromArea = (area) => (area ? AREA_ASSET[String(area).trim().toUpperCase()] || null : null)

// SDMM/MWD SET or KIT cell -> canonical set. Marked Main/Split win; a bare/"SET-NN" number
// normalizes to "Set N" (crews number sets without a Main/Split marker); else keep the raw token.
function setTypeFrom(rawSet) {
  if (!rawSet) return null
  const s = String(rawSet).toUpperCase()
  if (/SPLIT/.test(s)) return 'Split Set'
  if (/MAIN/.test(s)) return 'Main Set'
  const m = s.match(/(?:SET[-\s]*)?0*(\d+)/)
  if (m) return `Set ${m[1]}`
  return String(rawSet).trim() || null
}
// Strip a "Contract No./Number:" prefix and a trailing " Dated/Dtd <date>" from an ONGC contract string.
function cleanContractRaw(s) {
  if (!s) return null
  let out = String(s).replace(/^\s*contract\s*(number|no\.?)\s*[-:]?\s*/i, '')
  out = out.replace(/\s+(dated|dtd\.?|dt\.?)\b.*$/i, '').trim()
  return out || null
}
const normRig = (r) => (r ? String(r).trim().replace(/\s+/g, ' ') : null)

// ---------------------------------------------------------------------------
// Per-sheet parser — one dated DD/MLU report from one worksheet.
// ---------------------------------------------------------------------------
function parseSheet(ws, meta) {
  const { sheetName, reportDate, dateSource } = meta
  const flags = []
  const flag = (field, why) => flags.push({ field, why })

  // Revision: Rev B has the title in I1 / "Contract No" in I6.
  const revB = /daily\s*report/i.test(str(ws, 'I1') || '') || /contract/i.test(str(ws, 'I6') || '')
  const rev = revB ? 'B' : 'A'

  // --- IDENTITY (label-anchored; revision-independent) --------------------
  const client = aStr(ws, /client/i, { labelCols: ['E', 'F'] })
  const well = aStr(ws, /well\s*name|^well$/i, { labelCols: ['E', 'F'] })
  const fieldArea = aStr(ws, /^field$|^area$/i, { labelCols: ['E', 'F'] })
  const rig = normRig(aStr(ws, /rig\s*name/i, { labelCols: ['E', 'F'] }))
  const jobNo = aStr(ws, /job\s*#|job\s*no/i, { labelCols: ['A'] })
  const reportNo = aNum(ws, /report\s*no/i, { labelCols: ['A'] })
  const setRaw = aStr(ws, /sdmm\s*set|^\s*kit\b/i, { labelCols: ['A', 'K', 'N'] })
  const setType = setTypeFrom(setRaw)
  const contractNumberRaw = cellContaining(ws, /contract\s*n[o.]/i)
  const contractRaw = cleanContractRaw(contractNumberRaw)

  const rawAsset = assetFromJobNo(jobNo) || assetFromArea(fieldArea)
  // CLASSIFICATION (cell-derived, best-effort — the standardized subject overrides this on
  // the Gmail path). asset normalized to the 11-asset taxonomy; contract_type from the
  // contract cell token (+ the ANK/KKL-AGR overrides); set_number/variant/label from the set cell.
  const cls = classify({ asset: rawAsset, contractToken: contractRaw || contractNumberRaw, setRaw })
  const asset = cls.asset
  const contractName = asset && rig ? `${asset}_${rig}` : null

  const cycleRaw = str(ws, revB ? 'I4' : 'C3') || cellContaining(ws, /report\s*cycle\s*from/i)
  let reportCycleFrom = null, reportCycleTo = null
  if (cycleRaw) { const m = cycleRaw.match(/FROM\s+(.+?)\s+HRS\s+TO\s+(.+?)\s+HRS/i); if (m) { reportCycleFrom = m[1].trim(); reportCycleTo = m[2].trim() } }

  const header = {
    client, well, rig, field: fieldArea, jobNo, asset,
    contractName, // keyed on asset_rig (the dd_reports / dd_contracts key)
    contractRaw, // the raw ONGC contract string from the sheet
    contractNumberRaw,
    // classification taxonomy (cell-derived; source marks where it came from)
    contract_type: cls.contract_type,
    set_number: cls.set_number,
    set_variant: cls.set_variant,
    set_label: cls.set_label,
    classification_source: cls.set_defaulted ? 'cells+default-set' : 'cells',
    setType, setRaw,
    reportNo, reportCycleFrom, reportCycleTo,
    report_date: reportDate,
  }
  if (!asset) flag('header.asset', `no asset from Job# "${jobNo}" or area "${fieldArea}"`)
  if (!rig) flag('header.rig', 'no "Rig Name" value found')
  if (!setType) flag('header.setType', 'no SDMM SET / KIT value')

  // --- ACTIVITY (anchored on the "RIG ACTIVITY" header column) ------------
  // Rev A: text col H, times F/G. Rev B: text col L, times J/K. Generic: text = header col.
  const actHdrRow = labelRow(ws, COLS.split(''), /rig\s*activity/i, 16, 30)
  let actTextCol = revB ? 'L' : 'H'
  if (actHdrRow) { for (const c of COLS.split('')) { const v = ws[c + actHdrRow]?.v; if (v != null && /rig\s*activity/i.test(String(v))) { actTextCol = c; break } } }
  const tci = COLS.indexOf(actTextCol)
  const fromCol = COLS[tci - 2], toCol = COLS[tci - 1]
  const actStart = (actHdrRow || (revB ? 24 : 20)) + 1
  const endAnchor = labelRow(ws, COLS.split(''), /bha\s*making\s*time|tool\s*in\s*hole|current\s*operation|depth\s*hrs|directional\s*bha\s*making/i, actStart, actStart + 60)
  const actLast = endAnchor ? endAnchor - 1 : actStart + 22
  const activity = []
  for (let r = actStart; r <= actLast; r++) {
    const fromLbl = str(ws, fromCol + r)
    if (fromLbl && /^from$/i.test(fromLbl)) continue
    const summary = str(ws, actTextCol + r)
    if (!summary) continue
    activity.push({ from: timeStr(ws, fromCol + r), to: timeStr(ws, toCol + r), summary })
  }
  const curOpRow = labelRow(ws, ['F', 'G'], /current\s*operation/i, actStart, actStart + 60)
  const currentOperation = curOpRow ? str(ws, (revB ? 'L' : 'H') + curOpRow) : null

  // --- DEPTH + HOURS (revision-specific, label-anchored) ------------------
  let depth, hours, brtArt
  if (revB) {
    depth = {
      md: aNum(ws, /^end:?$/i, { labelCols: ['A'], r0: 40, r1: 90 }),
      depthStart: aNum(ws, /^start:?$/i, { labelCols: ['A'], r0: 40, r1: 90 }),
      depthEnd: aNum(ws, /^end:?$/i, { labelCols: ['A'], r0: 40, r1: 90 }),
      meterage: aNum(ws, /^meters:?$/i, { labelCols: ['A'], r0: 40, r1: 90 }),
      drillingHrs: aNum(ws, /^drill\s*hrs/i, { labelCols: ['A'], r0: 40, r1: 90 }),
      cumDrillingHrs: aNum(ws, /^cum\s*drill/i, { labelCols: ['A'], r0: 40, r1: 90 }),
      cumMeterage: null, holeSize: aStr(ws, /hole\s*size/i, { labelCols: ['A'], r1: 25 }), sectionTD: null,
    }
    const o = { r0: 55, r1: 90 }
    hours = {
      operatingYN: null, standbyYN: null, gammaYN: null,
      mwdBrtHrs: aNum(ws, /^brt:?$/i, { labelCols: ['C'], ...o }),
      sdmmBrtHrs: aNum(ws, /^brt:?$/i, { labelCols: ['F'], ...o }),
      jarBrtHrs: aNum(ws, /^brt:?$/i, { labelCols: ['J'], ...o }),
      circHrs: aNum(ws, /^circ$/i, { labelCols: ['C'], ...o }),
      cumCirculation: aNum(ws, /^cum\s*circ/i, { labelCols: ['C'], ...o }) || 0,
      runHrs: aNum(ws, /^run\s*hrs/i, { labelCols: ['C'], ...o }),
      shutdownTime: 0,
      shutdownNote: `No equipment shutdowns${reportNo != null ? ' in DPR #' + reportNo : ''}`,
      opStandbyZero: { mwd: { op: 0, standby: 0, zero: 0 }, sdmm: { op: 0, standby: 0, zero: 0 }, jar: { op: 0, standby: 0, zero: 0 } },
      cycleContext: null,
    }
    flag('hours.opStandbyZero', 'Rev B has no op/standby/zero matrix — all 0 (AI derivation provides the cross-check)')
    const mkTool = (tool, re) => { const r = labelRow(ws, ['L'], re, 55, 90); return { tool, brt: null, art: null, date: reportDate, hrs24: 0, brtAt: r ? str(ws, 'N' + r) : null } }
    brtArt = [mkTool('MWD', /^mwd$/i), mkTool('SDMM', /^sdmm$/i), mkTool('JAR', /^d-?jar$|^jar$/i)]
  } else {
    const near = 20
    depth = {
      md: aNum(ws, /end\s*depth/i, { labelCols: ['K'], r0: near, r1: 80 }),
      depthStart: aNum(ws, /depth\s*start/i, { labelCols: ['K'], r0: near, r1: 80 }),
      depthEnd: aNum(ws, /end\s*depth/i, { labelCols: ['K'], r0: near, r1: 80 }),
      meterage: aNum(ws, /meterage/i, { labelCols: ['K'], r0: near, r1: 80 }),
      cumMeterage: aNum(ws, /cum\.?\s*mtg/i, { labelCols: ['K'], r0: near, r1: 80 }),
      drillingHrs: aNum(ws, /^drilling\s*hrs/i, { labelCols: ['K'], r0: near, r1: 80 }),
      cumDrillingHrs: aNum(ws, /cum\.?\s*drilling/i, { labelCols: ['K'], r0: near, r1: 80 }),
      holeSize: str(ws, 'B14'), sectionTD: num(ws, 'B15'),
    }
    const shutdown = aNum(ws, /equipment\s*shutdown\s*time/i, { labelCols: ['A', 'K'], r0: near, r1: 110 })
    hours = {
      operatingYN: aStr(ws, /operating\s*\(y\/n\)/i, { labelCols: ['K'], r0: near, r1: 90 }),
      standbyYN: aStr(ws, /standby\s*\(y\/n\)/i, { labelCols: ['K'], r0: near, r1: 90 }),
      gammaYN: aStr(ws, /gamma\s*\(y\/n\)/i, { labelCols: ['K'], r0: near, r1: 90 }),
      mwdBrtHrs: aNum(ws, /mwd\s*brt\s*hrs/i, { labelCols: ['K'], r0: near, r1: 90 }),
      sdmmBrtHrs: aNum(ws, /sdmm\s*brt\s*hrs/i, { labelCols: ['K'], r0: near, r1: 90 }),
      jarBrtHrs: aNum(ws, /jar\s*brt\s*hrs/i, { labelCols: ['K'], r0: near, r1: 90 }),
      circHrs: aNum(ws, /circ\.?\s*hrs/i, { labelCols: ['K'], r0: near, r1: 90 }),
      cumCirculation: 0,
      shutdownTime: shutdown != null ? shutdown : 0,
      shutdownNote: shutdown == null || shutdown === 0 ? `No equipment shutdowns${reportNo != null ? ' in DPR #' + reportNo : ''}` : null,
      opStandbyZero: { mwd: oszRow(ws, 'MWD'), sdmm: oszRow(ws, 'SDMM'), jar: oszRow(ws, 'JAR') },
      cycleContext: null,
    }
    const toolRow = (t) => labelRow(ws, ['H'], new RegExp(`^${t}$`, 'i'), 45, 70)
    const brtVal = (r) => (r ? timeStr(ws, 'K' + r) || timeStr(ws, 'L' + r) : null)
    brtArt = ['MWD', 'SDMM', 'JAR'].map((tool) => { const br = toolRow(tool); const brt = brtVal(br); const art = brtVal(br ? br + 1 : null); return { tool, brt, art, date: reportDate, hrs24: durHrs(brt, art) } })
  }

  // --- SURVEYS (anchored on the TVD/MD/DLS header; best-effort) -----------
  const surveyHeader = labelRow(ws, ['E'], /^tvd/i, actStart, actStart + 50)
  const surveys = []
  if (surveyHeader) {
    for (let r = surveyHeader + 1; r <= surveyHeader + 6; r++) {
      const sd = num(ws, 'B' + r), inc = num(ws, 'C' + r)
      if (sd === null && inc === null) continue
      surveys.push({ sd, inc, azm: num(ws, 'D' + r), tvd: num(ws, 'E' + r), md: num(ws, 'F' + r), dls: num(ws, 'G' + r) })
    }
  }
  const lastSurvey = surveys.length ? surveys[surveys.length - 1] : null
  const inclination = { maxInc: lastSurvey?.inc ?? null, plannedMaxInc: aNum(ws, /max.*(angle|inc)/i, { labelCols: ['A'], r1: 20 }), azm: lastSurvey?.azm ?? null, dls: lastSurvey?.dls ?? null }

  const mudPumps = {
    mp1Make: aStr(ws, /pump\s*make/i, { labelCols: ['I'], r0: 12, r1: 20 }) || str(ws, 'I14'),
    mp2Make: null, pumpType: null, liner: null,
    holeSize: depth.holeSize, sectionTD: depth.sectionTD, cementPlugBump: null,
  }
  const personnel = {
    jindalDD: [aStr(ws, /^\s*dd-?1/i, { labelCols: ['G', 'H', 'I'], r0: 9, r1: 14 }), aStr(ws, /^\s*dd-?2/i, { labelCols: ['G', 'H', 'I'], r0: 9, r1: 14 })].filter(Boolean).map(cleanPerson),
    jindalMWD: [aStr(ws, /^mwd-?1/i, { labelCols: ['J', 'K', 'L', 'M'], r0: 9, r1: 14 }), aStr(ws, /^mwd-?2/i, { labelCols: ['J', 'K', 'L', 'M'], r0: 9, r1: 14 })].filter(Boolean).map(cleanPerson),
    ongcReps: [],
  }

  const equipment = {
    sdmmSet: setRaw, mwdSet: setRaw,
    mwdBrt: brtArt[0].brt, mwdArt: brtArt[0].art, sdmmBrt: brtArt[1].brt, sdmmArt: brtArt[1].art, jarBrt: brtArt[2].brt, jarArt: brtArt[2].art,
    mwdSetsAvailableNote: null, brtArt, inventory: { sdmm: [], stabilizers: [], mwdJar: [], subsXover: [] },
  }
  flag('equipment.inventory', 'tool inventory not extracted across revisions — honest empty')

  return { _sheet: { name: sheetName, dateSource }, _rev: rev, header, depth, inclination, surveys, activity, currentOperation, mudPumps, personnel, equipment, hours, _flags: flags }
}

// Rev A Operating/Standby/Zero matrix row for a tool (bottom summary). All-zero when blank/absent.
function oszRow(ws, tool) {
  const r = labelRow(ws, ['A', 'B', 'C'], new RegExp(`^${tool}$`, 'i'), 100, 160)
  if (!r) return { op: 0, standby: 0, zero: 0 }
  return { op: num(ws, 'D' + r) || 0, standby: num(ws, 'F' + r) || 0, zero: num(ws, 'G' + r) || 0 }
}

// ---------------------------------------------------------------------------
// Workbook parser — iterate every sheet, return an ARRAY of per-sheet reports.
// `.skipped` on the array = [{ sheet, why }] for non-report sheets.
// ---------------------------------------------------------------------------
export function parseDDMLU(xlsxPath) {
  const wb = XLSX.read(readFileSync(xlsxPath), { type: 'buffer', cellDates: true })
  const reports = []
  const skipped = []
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name]
    if (!ws) { skipped.push({ sheet: name, why: 'empty worksheet' }); continue }
    const dateFromName = sheetDateFromName(name)
    // A sheet counts as a report only if it has a daily-report marker (title / Date label).
    const looksReport = /daily\s*report|directional\s*dril/i.test((str(ws, 'C1') || '') + ' ' + (str(ws, 'I1') || '')) || !!labelRow(ws, ['A'], /^date\b/i, 1, 12)
    const dateAddr = anchorAddr(ws, /^date\b/i, { labelCols: ['A'], r1: 12 })
    const dateFromCell = looksReport && dateAddr ? cellDateISO(ws, dateAddr) : null
    const reportDate = dateFromName || (dateFromCell && /^\d{4}-\d{2}-\d{2}$/.test(dateFromCell) ? dateFromCell : null)
    if (!reportDate || !looksReport) { skipped.push({ sheet: name, why: dateFromName ? 'date-named but no report markers (plan/engineering sheet)' : 'not a dated report sheet' }); continue }
    reports.push(parseSheet(ws, { sheetName: name, reportDate, dateSource: dateFromName ? 'sheet-name' : 'date-cell' }))
  }
  reports.skipped = skipped
  return reports
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = process.argv[2]
  if (!file) { console.error('Usage: node scripts/extract-ddmlu.js <path-to-ddmlu.xlsx>'); process.exit(1) }
  let reports
  try { reports = parseDDMLU(path.resolve(file)) } catch (err) { console.error('extract-ddmlu failed:', err.message); process.exit(1) }

  process.stderr.write(`\n=== ${reports.length} sheet-report(s)${reports.skipped?.length ? `, ${reports.skipped.length} skipped` : ''} ===\n`)
  for (const r of reports) {
    const h = r.header
    process.stderr.write(`  [${r._rev}] ${String(r._sheet.name).trim().padEnd(14)} date=${h.report_date}  #${h.reportNo ?? '—'}  asset=${h.asset ?? '—'}  rig=${h.rig ?? '—'}  well=${h.well ?? '—'}  set=${h.setType ?? '—'}  contract=${h.contractName ?? '—'}\n`)
  }
  for (const s of reports.skipped || []) process.stderr.write(`  (skipped) ${JSON.stringify(s.sheet)} — ${s.why}\n`)
  const dates = reports.map((r) => r.header.report_date).filter(Boolean).sort()
  if (dates.length) process.stderr.write(`\nlatest report_date = ${dates[dates.length - 1]}  (${reports.length} reports)\n`)

  process.stdout.write(JSON.stringify(reports.map((r) => { const o = { ...r }; delete o._flags; return o }), null, 2) + '\n')
}
