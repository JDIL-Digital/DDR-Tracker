// scripts/ddmlu-taxonomy.js
//
// Pure DD/MLU classification taxonomy — fixed asset / contract-type / set lists,
// normalizers, and the standardized-subject parser. NO node or browser imports, so it
// can be reused by the extractor, the ingest classifier, the backfill, and tests. The
// dashboard keeps its own copies of the fixed display lists (it needs no parsing logic).
//
// STANDARDIZED SUBJECT (from 2026-12-18), underscore-delimited, case-insensitive:
//   ASSET_CONTRACT_SET_DPR_WELL_RIG_DATE
//   e.g. AHMD_VDA_SET-3 MAIN_DPR_WNHO_SS-1500-02_17/12/2026
// Anchor on the literal "DPR" token + the trailing DD/MM/YYYY date (well/rig may carry
// hyphens / #). Older emails fall back to cell-derived identity (handled by the caller).

// The 11 canonical assets.
export const ASSETS = ['AHMD', 'MHSN', 'CMBY', 'ANK', 'KKL-AGR', 'TRP', 'BKR', 'DIL', 'OIL INDIA', 'AGR', 'SIL']
// The 4 canonical contract types.
export const CONTRACT_TYPES = ['GEM', 'GEM-C', 'VDA', 'VDA-C']
export const SET_VARIANTS = ['Main', 'Split']
// 10 fixed set labels: Set 1..5 × Main/Split.
export const SET_LABELS = [1, 2, 3, 4, 5].flatMap((n) => SET_VARIANTS.map((v) => `Set ${n} ${v}`))

// Asset spelling variants -> canonical. Crews write "KKL" for the KKL-AGR asset (which the
// contractType() override then maps to VDA-C).
const ASSET_ALIAS = {
  MSHN: 'MHSN', KKL: 'KKL-AGR', KKLAGR: 'KKL-AGR', 'KKL AGR': 'KKL-AGR', 'KKL_AGR': 'KKL-AGR',
  OILINDIA: 'OIL INDIA', 'OIL-INDIA': 'OIL INDIA', 'OIL_INDIA': 'OIL INDIA',
}

// Any loose asset string -> one of ASSETS, or null.
export function normalizeAsset(raw) {
  if (!raw) return null
  const s = String(raw).trim().toUpperCase().replace(/\s+/g, ' ')
  if (ASSETS.includes(s)) return s
  if (ASSET_ALIAS[s]) return ASSET_ALIAS[s]
  const dashed = s.replace(/[_\s]+/g, '-') // "KKL AGR"/"KKL_AGR" -> "KKL-AGR"
  if (ASSETS.includes(dashed)) return dashed
  if (ASSET_ALIAS[dashed]) return ASSET_ALIAS[dashed]
  return null
}

// contract token -> GEM | GEM-C | VDA | VDA-C. ASSET OVERRIDES ALWAYS WIN:
// ANK -> GEM-C, KKL-AGR -> VDA-C. GEMC/GEM-C -> GEM-C; VDA/CORP or VDA-C -> VDA-C;
// plain GEM -> GEM; plain VDA -> VDA; else null.
export function contractType(token, asset) {
  const a = normalizeAsset(asset)
  if (a === 'ANK') return 'GEM-C'
  if (a === 'KKL-AGR') return 'VDA-C'
  const s = String(token || '').toUpperCase()
  if (/GEM[\s_-]*C\b|GEMC/.test(s)) return 'GEM-C'
  if (/VDA[\s_-]*C\b|VDA[\s_/-]*CORP|\bCORP\b/.test(s)) return 'VDA-C'
  if (/GEM/.test(s)) return 'GEM'
  if (/VDA/.test(s)) return 'VDA'
  return null
}

// "SET-3 MAIN" / "Set 3 Split" / "3 Main" / "REGULAR MAIN SET" / "MAIN"
// -> { set_number (1..5), set_variant, set_label, set_defaulted }.
// Crews don't always write a number or a variant. When the field has ANY text we still emit a
// valid label: variant defaults to Main, number defaults to 1, and set_defaulted flags that we
// filled in a missing piece (callers surface that in classification_source). A truly empty
// field stays null — we never fabricate a set for a report that named none.
export function parseSet(raw) {
  const s = String(raw || '').trim().toUpperCase()
  if (!s) return { set_number: null, set_variant: null, set_label: null, set_defaulted: false }
  const numMatch = s.match(/(?:SET[\s_-]*)?0*([1-5])\b/)
  const hasNum = !!numMatch
  const hasVariant = /SPLIT/.test(s) || /MAIN/.test(s)
  const set_variant = /SPLIT/.test(s) ? 'Split' : 'Main' // default Main when no variant token
  const set_number = hasNum ? Number(numMatch[1]) : 1 // default Set 1 when no 1-5 digit
  const set_defaulted = !hasNum || !hasVariant
  return { set_number, set_variant, set_label: `Set ${set_number} ${set_variant}`, set_defaulted }
}

// Build the classification block from loosely-typed inputs (subject OR cell-derived).
// Returns { asset, contract_type, set_number, set_variant, set_label, set_defaulted }
// (null where unknown; set_defaulted true when the set number/variant was filled in).
export function classify({ asset, contractToken, setRaw }) {
  const a = normalizeAsset(asset)
  const set = parseSet(setRaw)
  return { asset: a, contract_type: contractType(contractToken, a), set_number: set.set_number, set_variant: set.set_variant, set_label: set.set_label, set_defaulted: set.set_defaulted }
}

// DD/MM/YYYY -> ISO (day-first), or null.
function dmyToISO(s) {
  const m = String(s || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (!m) return null
  const d = +m[1], mo = +m[2], y = +m[3]
  if (!(d >= 1 && d <= 31) || !(mo >= 1 && mo <= 12) || y < 1900) return null
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

// Parse the standardized subject. Returns { asset_raw, contract_raw, set_raw, well, rig,
// report_date, asset, contract_type, set_number, set_variant, set_label } or null if the
// shape doesn't match (older/non-standard subjects → caller uses the cell-derived path).
// The ANCHOR segment(s) that separate the ASSET_CONTRACT_SET prefix from the WELL_RIG_DATE
// tail. Crews use different combinations: "_DPR_DD Report_", "_DPR_" only, or "_DD REPORT_"
// only (no DPR). We anchor on whichever appears and skip any run of them.
const ANCHOR_TOKEN = /^(?:dpr|iadc\s*dpr|dd\s*report)$/i

export function parseDdmluSubjectTaxonomy(subject) {
  // Strip trailing/leading spaces AND stray punctuation per field — crews sometimes end the
  // subject with "." (e.g. "..._17/12/2026."), which otherwise breaks the date match -> NULL.
  const parts = String(subject || '').split('_').map((p) => p.trim().replace(/^[.\s]+|[.\s]+$/g, '')).filter((p) => p !== '')
  if (parts.length < 5) return null // asset, contract, set, >=1 anchor, date (well/rig optional)
  const anchorStart = parts.findIndex((p) => ANCHOR_TOKEN.test(p))
  if (anchorStart < 3) return null // need asset, contract, set before the anchor
  // Skip a run of anchor tokens ("DPR", then an optional "DD Report") to reach the well.
  let wellIdx = anchorStart
  while (wellIdx < parts.length && ANCHOR_TOKEN.test(parts[wellIdx])) wellIdx++
  const dateIdx = parts.findIndex((p, i) => i >= wellIdx && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(p))
  if (dateIdx === -1) return null
  const asset_raw = parts[0]
  const contract_raw = parts[1]
  const set_raw = parts.slice(2, anchorStart).join(' ')
  const well = wellIdx < dateIdx ? parts[wellIdx] : null
  const rig = wellIdx < dateIdx ? parts.slice(wellIdx + 1, dateIdx).join('_') || null : null
  const report_date = dmyToISO(parts[dateIdx])
  return { asset_raw, contract_raw, set_raw, well, rig, report_date, ...classify({ asset: asset_raw, contractToken: contract_raw, setRaw: set_raw }) }
}

// Is a subject CONFORMING — does it yield a valid asset (∈ ASSETS) + valid contract_type
// (∈ CONTRACT_TYPES) + a parseable set (set_label)? Non-conforming subjects (e.g.
// "KRK_CAUVERY_..." — KRK isn't an asset, CAUVERY isn't a contract) are not ours to ingest
// and the caller EXCLUDES them silently. Returns { conforming, missing:[...], taxonomy }.
export function subjectConformance(subject) {
  const t = parseDdmluSubjectTaxonomy(subject)
  if (!t) return { conforming: false, missing: ['asset', 'contract_type', 'set'], taxonomy: null }
  const missing = []
  if (!t.asset) missing.push('asset')
  if (!t.contract_type) missing.push('contract_type')
  if (!t.set_label) missing.push('set')
  return { conforming: missing.length === 0, missing, taxonomy: t }
}
