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

// Asset spelling variants -> canonical.
const ASSET_ALIAS = {
  MSHN: 'MHSN', KKLAGR: 'KKL-AGR', 'KKL AGR': 'KKL-AGR', 'KKL_AGR': 'KKL-AGR',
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

// "SET-3 MAIN" / "Set 3 Split" / "3 Main" -> { set_number (1..5), set_variant, set_label }.
export function parseSet(raw) {
  if (!raw) return { set_number: null, set_variant: null, set_label: null }
  const s = String(raw).toUpperCase()
  const num = (s.match(/(?:SET[\s_-]*)?0*([1-5])\b/) || [])[1]
  const set_variant = /SPLIT/.test(s) ? 'Split' : /MAIN/.test(s) ? 'Main' : null
  const set_number = num ? Number(num) : null
  const set_label = set_number && set_variant ? `Set ${set_number} ${set_variant}` : null
  return { set_number, set_variant, set_label }
}

// Build the classification block from loosely-typed inputs (subject OR cell-derived).
// Returns { asset, contract_type, set_number, set_variant, set_label } (null where unknown).
export function classify({ asset, contractToken, setRaw }) {
  const a = normalizeAsset(asset)
  const { set_number, set_variant, set_label } = parseSet(setRaw)
  return { asset: a, contract_type: contractType(contractToken, a), set_number, set_variant, set_label }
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
export function parseDdmluSubjectTaxonomy(subject) {
  const parts = String(subject || '').split('_').map((p) => p.trim()).filter((p) => p !== '')
  if (parts.length < 6) return null
  const dprIdx = parts.findIndex((p) => /^dpr$/i.test(p))
  if (dprIdx < 3) return null // need asset, contract, set before DPR
  const dateIdx = parts.findIndex((p, i) => i > dprIdx && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(p))
  if (dateIdx === -1 || dateIdx <= dprIdx + 1) return null // need well (+ rig) before the date
  const asset_raw = parts[0]
  const contract_raw = parts[1]
  const set_raw = parts.slice(2, dprIdx).join(' ')
  const well = parts[dprIdx + 1]
  const rig = parts.slice(dprIdx + 2, dateIdx).join('_') || null
  const report_date = dmyToISO(parts[dateIdx])
  return { asset_raw, contract_raw, set_raw, well, rig, report_date, ...classify({ asset: asset_raw, contractToken: contract_raw, setRaw: set_raw }) }
}
