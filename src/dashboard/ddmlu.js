// DD/MLU (Directional Drilling / Mud Logging Unit) data layer.
//
// DB-BACKED. Reads come through the front-end (publishable-key) client with the
// authenticated session; RLS (is_approved()) already allows approved users to read
// dd_contracts / dd_reports (migration 0034). Every DD/MLU component reads from
// loadDDMLUReport()'s return value — components never hardcode values — so this file
// is the single seam between the DB and the UI.
//
// DATA CONTRACT (loadDDMLUReport resolves to this shape, or null when no report):
//   header       { client, well, rig, field, jobNo, contractName, setType, reportNo,
//                  reportCycleFrom, reportCycleTo, operatingYN, asset, report_date }
//   depth        { md, sectionTD, holeSize, cumMeterage, depthStart, depthEnd, meterage,
//                  drillingHrs, cumDrillingHrs }
//   inclination  { maxInc, plannedMaxInc, azm, dls }
//   surveys[]    { sd, inc, azm, tvd, md, dls }
//   activity[]   { from, to, summary }
//   currentOperation (string)
//   mudPumps     { mp1Make, mp2Make, pumpType, liner, holeSize, sectionTD, cementPlugBump }
//   personnel    { jindalDD[], jindalMWD[], ongcReps[] }
//   equipment    { sdmmSet, mwdSet, mwdBrt, mwdArt, sdmmBrt, sdmmArt, jarBrt, jarArt,
//                  mwdSetsAvailableNote,
//                  brtArt[]  { tool, brt, art, date, hrs24 },
//                  inventory { sdmm[]{size,serial,qty}, stabilizers[]{size,qty},
//                              mwdJar[]{tool,serials,qty}, subsXover[]{item,qty} } }
//   hours        { operatingYN, standbyYN, gammaYN, mwdBrtHrs, sdmmBrtHrs, jarBrtHrs, circHrs,
//                  cumCirculation, shutdownTime, shutdownNote,
//                  opStandbyZero { mwd{op,standby,zero}, sdmm{...}, jar{...} },
//                  cycleContext (string) }
//
// A field with no value in the source is `null` (components render an honest "—" /
// "— not reported"), never an invented number. The DB `data` jsonb is produced by
// scripts/extract-ddmlu.js and stored by scripts/ingest-ddmlu.js.

import { supabase } from '../lib/supabaseClient'

function requireClient() {
  if (!supabase) throw new Error('Supabase is not configured (check .env.local VITE_ vars).')
  return supabase
}

// ---------------------------------------------------------------------------
// FIXED taxonomies (standardized from 2026-12-18). The selectors render these
// directly — no DB round-trip — and filter reports by the stored
// asset / data.header.contract_type / set_type (= set_label).
// ---------------------------------------------------------------------------
export const ASSET_OPTIONS = ['AHMD', 'MHSN', 'CMBY', 'ANK', 'KKL-AGR', 'TRP', 'BKR', 'DIL', 'OIL INDIA', 'AGR', 'SIL']
export const CONTRACT_OPTIONS = ['GEM', 'GEM-C', 'VDA', 'VDA-C']
// Set 1..5 × Main/Split = 10 fixed labels (the stored set_type / set_label).
export const SET_OPTIONS = [1, 2, 3, 4, 5].flatMap((n) => ['Main', 'Split'].map((v) => `Set ${n} ${v}`))

// Legacy helper kept for compatibility (old cascade selector); unused by the new view.
const DDMLU_SETS = ['Main Set', 'Split Set']
export function getDDMLUSets() { return [...DDMLU_SETS] }

// Merge a dd_reports row (columns + data jsonb) into the loader's report shape: the
// authoritative columns win over whatever is embedded in the jsonb. Shared by the
// single-report loader and the filtered-list loader.
function mergeReportRow(row) {
  if (!row || !row.data) return null
  const report = row.data
  report.header = {
    ...report.header,
    asset: row.asset,
    well: row.well,
    rig: row.rig,
    field: row.field,
    jobNo: row.job_no,
    client: row.client,
    reportNo: row.report_no,
    report_date: row.report_date,
    contractName: row.contract_name,
    setType: row.set_type,
    contract_type: row.data?.header?.contract_type ?? null,
    set_label: row.data?.header?.set_label ?? row.set_type,
  }
  return report
}

// Load ALL reports matching Asset + Contract-type + Set-label within a date range
// (inclusive), across rigs/wells — the new DD/MLU filtered view. Each item carries the
// row identity (contract_name/set_type/date → a stable `id`), the quick-list columns
// (rig/well/date/report_no), and the full merged report for the detail tabs. Newest first.
// Any filter left falsy is simply not applied.
export async function loadDDMLUReportsByFilters({ asset, contractType, setLabel, fromDate, toDate }) {
  const sb = requireClient()
  let q = sb
    .from('dd_reports')
    .select('contract_name, set_type, report_date, asset, well, rig, field, job_no, client, report_no, data')
    .order('report_date', { ascending: false })
  if (asset) q = q.eq('asset', asset)
  if (contractType) q = q.eq('data->header->>contract_type', contractType)
  if (setLabel) q = q.eq('set_type', setLabel)
  if (fromDate) q = q.gte('report_date', fromDate)
  if (toDate) q = q.lte('report_date', toDate)
  const { data, error } = await q
  if (error) throw new Error(error.message)
  return (data || []).map((row) => ({
    id: `${row.contract_name}|${row.set_type}|${row.report_date}`,
    contract_name: row.contract_name,
    set_type: row.set_type,
    report_date: row.report_date,
    asset: row.asset,
    well: row.well,
    rig: row.rig,
    report_no: row.report_no,
    report: mergeReportRow(row),
  }))
}

// Distinct assets that have at least one contract, ordered. (dd_contracts only holds
// assets with active contracts, so assets with none simply don't appear.)
export async function getDDMLUAssets() {
  const sb = requireClient()
  const { data, error } = await sb.from('dd_contracts').select('asset').order('asset', { ascending: true })
  if (error) throw new Error(error.message)
  return [...new Set((data || []).map((r) => r.asset))]
}

// Contract names for an asset (the FULL subject-line Contract Name is the value),
// ordered. Empty array = no active contracts for that asset.
export async function getContractsForAsset(asset) {
  if (!asset) return []
  const sb = requireClient()
  const { data, error } = await sb
    .from('dd_contracts')
    .select('contract_name')
    .eq('asset', asset)
    .order('contract_name', { ascending: true })
  if (error) throw new Error(error.message)
  return (data || []).map((r) => r.contract_name)
}

// Distinct report_dates that actually have a report for (contract, set), newest first.
// Drives the Date picker; the caller defaults to the most recent. Empty = no reports.
export async function getAvailableDates(contract, set) {
  if (!contract || !set) return []
  const sb = requireClient()
  const { data, error } = await sb
    .from('dd_reports')
    .select('report_date')
    .eq('contract_name', contract)
    .eq('set_type', set)
    .order('report_date', { ascending: false })
  if (error) throw new Error(error.message)
  return [...new Set((data || []).map((r) => r.report_date))]
}

// Load ONE DD/MLU report for (contract, set, date). Returns the stored `data` jsonb
// (the DATA CONTRACT shape) with its header merged over the authoritative column
// values, or null when no row exists for the selection.
export async function loadDDMLUReport(contract, set, date) {
  if (!contract || !set || !date) return null
  const sb = requireClient()
  const { data, error } = await sb
    .from('dd_reports')
    .select('asset, well, rig, field, job_no, client, report_no, report_date, data')
    .eq('contract_name', contract)
    .eq('set_type', set)
    .eq('report_date', date)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!data || !data.data) return null

  const report = data.data
  // Authoritative header columns win over whatever is embedded in the jsonb.
  report.header = {
    ...report.header,
    asset: data.asset,
    well: data.well,
    rig: data.rig,
    field: data.field,
    jobNo: data.job_no,
    client: data.client,
    reportNo: data.report_no,
    report_date: data.report_date,
    contractName: contract,
    setType: set,
  }
  // report.derived_tool_hours (AI cross-check) passes through untouched when present.
  return report
}

// Per-tool hours for the "Operating & Circulating Hours" tab:
//   crew    = the authoritative crew-entered value, or null when the crew left the matrix
//             blank (the whole op/standby/zero row is 0 — the extractor coerces blank → 0).
//   derived = the AI-derived value, or null when no derivation was stored.
// Derived NEVER overwrites crew; the two live in separate namespaces.
export function toolHours(report, tool) {
  const key = String(tool || '').toLowerCase()
  const osz = report?.hours?.opStandbyZero?.[key] || null
  const crewFilled = osz && ((Number(osz.op) || 0) + (Number(osz.standby) || 0) + (Number(osz.zero) || 0)) > 0
  const crew = crewFilled
    ? { operating: Number(osz.op) || 0, standby: Number(osz.standby) || 0, zero: Number(osz.zero) || 0 }
    : null
  const d = report?.derived_tool_hours?.[key] || null
  const derived = d
    ? { brt: d.brt ?? null, art: d.art ?? null, operating: d.operating ?? null, standby: d.standby ?? null }
    : null
  return { crew, derived }
}

// Per-date AI-derived series for the DD Intelligence trend charts, over ALL reports of a
// contract+set (ascending). Each point carries the cycle-level (shared, = the MWD default
// rollup) brt/art/operating/standby + utilisation% + the day's summary + flags. Dates with
// no stored derivation are omitted (the chart shows an honest "waiting for data" state when
// none exist). NOTE: reads each report's `data` jsonb; fine at per-contract report volumes.
export async function loadDerivedTrend(contract, set) {
  if (!contract || !set) return []
  const sb = requireClient()
  const { data, error } = await sb
    .from('dd_reports')
    .select('report_date, data')
    .eq('contract_name', contract)
    .eq('set_type', set)
    .order('report_date', { ascending: true })
  if (error) throw new Error(error.message)
  const out = []
  for (const row of data || []) {
    const d = row.data?.derived_tool_hours
    if (!d) continue
    const t = d.mwd || {} // all tools share the cycle by default → MWD = shared rollup
    const operating = Number(t.operating) || 0
    const standby = Number(t.standby) || 0
    const brt = Number(t.brt) || 0
    const art = Number(t.art) || 0
    out.push({
      date: row.report_date,
      operating, standby, brt, art,
      utilisation: Math.round((operating / 24) * 100),
      summary: d.summary || '',
      flags: d.flags || null,
      consistent: d.consistent !== false,
    })
  }
  return out
}
