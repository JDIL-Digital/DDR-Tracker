// scripts/ingest-ddmlu.js
//
// DD/MLU (Directional Drilling / Mud Logging Unit) auto-ingest — mirrors
// ingest-ddr.js:
//   find DD/MLU emails -> pick the .xlsx -> download -> parseDDMLU ->
//   override the contract header with the AUTHORITATIVE subject/filename metadata
//   -> UPSERT into dd_reports on (contract_name, set_type, report_date) via the
//   service_role client (bypasses RLS).
//
// Idempotency:
//   * DURABLE marker: processed_emails (message_id, kind='ddmlu') in the DB —
//     checked BEFORE any download, so already-processed emails cost nothing.
//   * CORRECTNESS backstop: dd_reports unique (contract_name, set_type,
//     report_date) — the upsert replaces in place, so a re-send never double-counts.
//
// Email naming conventions (authoritative source of truth for contract/set/date):
//   Subject : "<Contract Name>_<Main Set|Split Set>_IADC DPR_DD Report_DD/MM/YYYY"
//             (DATE IS DD/MM/YYYY — day first, not US). <Contract Name> itself can
//             contain underscores (e.g. AHMD_GEMC-1), so we anchor on the fixed
//             "_IADC DPR_DD Report_" segment + the trailing date, not on splitting.
//   Filename: "<Main Set|Split Set>_<Well Name>_<Rig Name>.xlsx" (confirms/augments
//             the subject with well + rig).
//
// Validation (fail-safe, never save silently on a bad match):
//   * asset prefix (first token of the contract name) must be one of the 11 assets.
//   * contract name must exist in dd_contracts (also enforced by the FK).
//   A failure FLAGS the email for review instead of saving.
//
// SAFE BY DEFAULT: dry run (report only). Flags:
//   node scripts/ingest-ddmlu.js                      # Gmail dry run
//   node scripts/ingest-ddmlu.js --save               # Gmail: extract + upsert
//   node scripts/ingest-ddmlu.js --save --days 14
//   # LOCAL test path (skips Gmail — extract a file on disk + upsert given metadata):
//   node scripts/ingest-ddmlu.js --file data/ddmlu-samples/DDR_MWD.xlsx \
//        --contract AHMD_GEMC-1 --set "Main Set" --date 09/12/2026 --save
//
// Server-side: getGmailClient() (refresh token) + Supabase SECRET key. Never the browser.

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import Anthropic from '@anthropic-ai/sdk'
import { getGmailClient, getMessageFull, withGmailRetry } from './gmail-auth.js'
import { getServerClient } from './supabase-server.js'
import { collectAttachments, headerValue, stripReplyPrefix } from './ddr-match.js'
import { parseDDMLU } from './extract-ddmlu.js'
import { ASSETS, classify, parseDdmluSubjectTaxonomy, subjectConformance, normalizeAsset } from './ddmlu-taxonomy.js'
// Reuse the rig extractor's env loader + tolerant inner-quote JSON repair so a stray
// inch-mark " inside an AI reason string can't break the derived-hours parse.
import { loadEnvLocal, repairInnerQuotes } from './extract-ddr.js'
import { runWithLogging } from './lib/run-logger.js'

const safeName = (n) => String(n || 'file.xlsx').replace(/[^a-zA-Z0-9._-]/g, '_')
function truncate(s, n) { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s }

// ===========================================================================
// AI-DERIVED TOOL HOURS (STEP 1) — a SECOND, failure-isolated step.
//
// Classifies the 24h cycle's operation log into per-block location (brt/art) +
// billing state (operating/standby) and rolls it up per tool (MWD/SDMM/JAR). This
// is a MANAGEMENT CROSS-CHECK, never a billing figure. It NEVER touches the
// deterministic cell-map parse and NEVER overwrites crew-entered hours — the result
// lives in its own namespace, report.derived_tool_hours. Any failure here (API down,
// bad JSON, timeout) is caught by the CALLER so the core ingest still upserts.
// ===========================================================================
const DERIVE_MODEL = 'claude-haiku-4-5'

const TOOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    brt: { type: 'number' }, art: { type: 'number' },
    operating: { type: 'number' }, standby: { type: 'number' },
  },
  required: ['brt', 'art', 'operating', 'standby'],
}
const DERIVE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    blocks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          start: { type: 'string' }, end: { type: 'string' }, hours: { type: 'number' },
          location: { type: 'string', enum: ['brt', 'art'] },
          state: { type: 'string', enum: ['operating', 'standby'] },
          reason: { type: 'string' },
        },
        required: ['start', 'end', 'hours', 'location', 'state', 'reason'],
      },
    },
    mwd: TOOL_SCHEMA, sdmm: TOOL_SCHEMA, jar: TOOL_SCHEMA,
    flags: {
      type: 'object',
      additionalProperties: false,
      properties: {
        lost_in_hole: { type: 'boolean' }, fishing: { type: 'boolean' },
        stuck_pipe: { type: 'boolean' }, jarring: { type: 'boolean' }, note: { type: 'string' },
      },
      required: ['lost_in_hole', 'fishing', 'stuck_pipe', 'jarring', 'note'],
    },
    summary: { type: 'string' },
  },
  required: ['blocks', 'mwd', 'sdmm', 'jar', 'flags', 'summary'],
}

const DERIVE_SYSTEM =
  'You are a senior directional-drilling (DD/MWD) engineer. Classify each time block of a ' +
  '24-hour offshore DPR by: (a) tool LOCATION - brt (BHA below rotary table / in hole) vs art ' +
  '(at surface); and (b) billing STATE - OPERATING (drilling, sliding/orienting, surveying, ' +
  'reaming, tripping the BHA in/out of hole, circulating while drilling) vs STANDBY (running ' +
  'casing, cementing, WOC, BOP/wellhead nipple-up, rig repair, waiting - tool on location but ' +
  'not working). Do NOT output \'zero\'; standby-vs-zero is a contract call. Operating can only ' +
  'occur while brt. Default: all three tools (MWD, SDMM, JAR) share the BHA location/state; ' +
  'override a single tool only when the log names a tool-specific event (e.g. a jarring event ' +
  '-> JAR operating). Per tool: brt = operating + in-hole standby; art = surface time; ' +
  'brt+art ~= 24. Return ONLY the JSON object.'

function buildDerivePrompt(report) {
  const h = report.header || {}
  const lines = (report.activity || []).map((a) => {
    const from = a.from || '??:??'
    const to = a.to || '??:??'
    return `${from}-${to}  ${a.summary || ''}`.trim()
  })
  const ctx = [
    `Rig: ${h.rig || '?'}  Well: ${h.well || '?'}  Report date: ${h.report_date || '?'}  DPR #${h.reportNo ?? '?'}`,
    `Current operation: ${report.currentOperation || '(none)'}`,
  ].join('\n')
  return (
    `${ctx}\n\n` +
    `24-hour operation-summary activity log (HH:MM-HH:MM  summary; "??:??" = a boundary the ` +
    `crew left blank, infer it from the surrounding blocks so the cycle covers ~24h):\n` +
    lines.map((l) => `  ${l}`).join('\n') +
    `\n\nReturn the JSON object per the schema: per-block location/state/reason, per-tool ` +
    `(mwd/sdmm/jar) brt/art/operating/standby rollups, downhole-event flags, and a one-line summary.`
  )
}

// Tolerant parse: direct → inner-quote repair → throw (caller isolates the failure).
function parseDerivedJson(text) {
  const raw = typeof text === 'string' ? text : ''
  try {
    return JSON.parse(raw)
  } catch {
    const { fixed, repaired } = repairInnerQuotes(raw)
    if (repaired) console.warn('[ddmlu-derive] derived JSON needed inner-quote repair (model emitted an unescaped ")')
    return JSON.parse(fixed) // may throw → caller catches
  }
}

const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10

// Re-sum hours from the AI's own blocks and reconcile per-tool totals against them.
// The block sum is the source of truth: a tool keeps its AI deviation ONLY when it is
// internally consistent AND justified by a tool-specific downhole flag (jarring → JAR);
// otherwise it is recomputed to the shared block totals. Keeps it self-consistent/auditable.
function reconcileDerived(ai) {
  const blocks = Array.isArray(ai.blocks) ? ai.blocks : []
  const sumWhere = (pred) => r1(blocks.reduce((s, b) => s + (pred(b) ? (Number(b.hours) || 0) : 0), 0))
  const shared = {
    brt: sumWhere((b) => b.location === 'brt'),
    art: sumWhere((b) => b.location === 'art'),
    operating: sumWhere((b) => b.state === 'operating'),
    standby: sumWhere((b) => b.state === 'standby'),
  }
  const blockTotal = r1(blocks.reduce((s, b) => s + (Number(b.hours) || 0), 0))
  const flags = ai.flags || {}
  const anyDownholeFlag = !!(flags.jarring || flags.stuck_pipe || flags.fishing || flags.lost_in_hole)

  const selfConsistent = (t) =>
    t && Math.abs((Number(t.operating) || 0) + (Number(t.standby) || 0) - blockTotal) <= 0.5 &&
    Math.abs((Number(t.brt) || 0) + (Number(t.art) || 0) - blockTotal) <= 0.5 &&
    (Number(t.operating) || 0) <= (Number(t.brt) || 0) + 0.01

  const reconcileTool = (t, canOverride) => {
    if (selfConsistent(t)) {
      const matchesShared = Math.abs((Number(t.operating) || 0) - shared.operating) <= 0.5 &&
        Math.abs((Number(t.brt) || 0) - shared.brt) <= 0.5
      // Keep a justified, self-consistent per-tool override (e.g. JAR during jarring).
      if (!matchesShared && canOverride && anyDownholeFlag) {
        return { brt: r1(t.brt), art: r1(t.art), operating: r1(t.operating), standby: r1(t.standby) }
      }
    }
    return { ...shared } // trust the block sum
  }

  return {
    mwd: reconcileTool(ai.mwd, false),
    sdmm: reconcileTool(ai.sdmm, false),
    jar: reconcileTool(ai.jar, true),
    blockTotal,
    consistent: Math.abs(blockTotal - 24) <= 0.5,
  }
}

// ONE Claude call → classify the cycle. Returns the derived_tool_hours object to nest
// under report.data. Throws on any failure (the caller try/catches and proceeds without it).
async function deriveToolHours(report) {
  loadEnvLocal()
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not found in .env.local')
  if (!report || !Array.isArray(report.activity) || report.activity.length === 0) {
    throw new Error('no activity log to derive from')
  }

  const client = new Anthropic({ apiKey })
  const resp = await client.messages.create({
    model: DERIVE_MODEL,
    max_tokens: 4000,
    temperature: 0,
    system: DERIVE_SYSTEM,
    messages: [{ role: 'user', content: buildDerivePrompt(report) }],
    output_config: { format: { type: 'json_schema', schema: DERIVE_SCHEMA } },
  })
  const text = resp.content.find((b) => b.type === 'text')?.text
  if (!text) throw new Error('no text block in derive response')
  const ai = parseDerivedJson(text)

  const rec = reconcileDerived(ai)
  if (rec.blockTotal < 1) throw new Error('derived blocks sum to ~0h — unusable')

  return {
    blocks: Array.isArray(ai.blocks) ? ai.blocks : [],
    mwd: rec.mwd,
    sdmm: rec.sdmm,
    jar: rec.jar,
    flags: ai.flags || { lost_in_hole: false, fishing: false, stuck_pipe: false, jarring: false, note: '' },
    summary: ai.summary || '',
    block_total: rec.blockTotal, // re-summed from blocks (should be ~24)
    consistent: rec.consistent, // |block_total - 24| <= 0.5
    model: DERIVE_MODEL,
    derived_at: new Date().toISOString(),
    source: 'ai',
  }
}

// Attach derived hours to a parsed report, failure-isolated. Logs a warning and leaves
// report.derived_tool_hours absent on ANY error — the core ingest must never be blocked.
async function attachDerivedToolHours(report, label) {
  try {
    report.derived_tool_hours = await deriveToolHours(report)
    const d = report.derived_tool_hours
    console.log(`[ddmlu-derive] ${label}: ${d.blocks.length} blocks, ${d.block_total}h total${d.consistent ? '' : ' (⚠ not ~24h)'} — "${truncate(d.summary, 70)}"`)
  } catch (e) {
    console.warn(`[ddmlu-derive] ${label}: derivation skipped (${truncate(e.message, 90)}) — upserting WITHOUT derived_tool_hours`)
  }
  return report
}

// ---------------------------------------------------------------------------
// Parsers (pure)
// ---------------------------------------------------------------------------

// DD/MM/YYYY -> ISO yyyy-mm-dd (day-first). Returns null if out of range / malformed.
export function dmyToISO(dd, mm, yyyy) {
  const d = +dd, m = +mm, y = +yyyy
  if (!(d >= 1 && d <= 31) || !(m >= 1 && m <= 12) || !(y >= 1900)) return null
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

// Subject: "<Contract Name>_<Main Set|Split Set>_IADC DPR_DD Report_DD/MM/YYYY".
// Contract Name may contain underscores, so anchor on the fixed middle + trailing date.
// -> { contractName, setType, reportDate (ISO), asset } or null.
export function parseDdmluSubject(subject) {
  const s = stripReplyPrefix(subject)
  const m = s.match(/^(.+?)_(Main Set|Split Set)_IADC\s*DPR_DD\s*Report_(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/i)
  if (!m) return null
  const contractName = m[1].trim()
  const setType = /split/i.test(m[2]) ? 'Split Set' : 'Main Set'
  const reportDate = dmyToISO(m[3], m[4], m[5])
  if (!reportDate) return null
  const asset = contractName.split('_')[0].trim()
  return { contractName, setType, reportDate, asset }
}

// Filename: "<Main Set|Split Set>_<Well Name>_<Rig Name>.xlsx" -> { setType, well, rig } or null.
export function parseDdmluFilename(filename) {
  const base = String(filename || '').replace(/\.xlsx?$/i, '')
  const parts = base.split('_')
  if (parts.length >= 3 && /^(main|split)\s*set$/i.test(parts[0].trim())) {
    const setType = /split/i.test(parts[0]) ? 'Split Set' : 'Main Set'
    return { setType, well: parts[1].trim(), rig: parts.slice(2).join('_').trim() }
  }
  return null
}

// DD/MLU subject anchors (real subjects vary; identity now comes from the CELLS, not here).
// Boundaries are start/end OR _ \s - & : — NOT \b: "_" is a regex word char, so \b never
// fires on the standardized underscore-delimited "..._DPR_DD Report_..." subjects (which is
// exactly why today's reports were silently excluded). Accepts IADC DPR, bare DPR, DD REPORT,
// SDMM-MWD, DD/MLU. A leading boundary char before DPR means "MDPR"/"EDPR" (drilling) do NOT match.
// Bare DPR must touch an underscore (_DPR or DPR_) — the standardized format is always
// "..._DPR_..." — so space-only "HSE DPR DATED" (a different daily report) is NOT a match,
// while "MDPR"/"EDPR" (drilling, no underscore before DPR) stay out too.
const DDMLU_SUBJECT_ANCHOR = /(?:^|[_\s&:-])(?:IADC\s*DPR|DD\s*REPORT|SDMM\s*\/?\s*MWD|DD\s*\/\s*MLU)(?:[_\s&:.-]|$)|_DPR|DPR_/i

// Gmail PREFILTER: every xls/xlsx-attachment email from the FIXED start date on; DD/MLU
// filtering happens in CODE via DDMLU_SUBJECT_ANCHOR + conformance. The subject can't be a
// server-side filter — Gmail's subject phrase-match does NOT fire on the underscore-delimited
// "..._DPR_DD Report_..." format, so a subject:"DD Report" filter silently drops the reports.
// FIXED start (no rolling window): Gmail `after:` is EXCLUSIVE, so after:2026/12/18 == on/after
// 2026-12-19 — the day the crews went fully standardized. Nothing before Dec 19 is scanned.
const DDMLU_SINCE = '2026/12/18'
const ddmluGmailQuery = () => `after:${DDMLU_SINCE} has:attachment (filename:xlsx OR filename:xls)`

// Classify a Gmail message as a DD/MLU report by a LOOSE anchor: a DD/MLU subject anchor
// + an .xls/.xlsx attachment. Identity (contract/set/date/asset/well/rig) is read from the
// workbook CELLS after download and validated against dd_contracts there — NOT from the
// subject/filename (real filenames vary, e.g. "DPR_GNDIL__E-1400-05.xlsx"). -> matched | excluded.
export function classifyDdmlu(data) {
  const payload = data.payload
  const subject = headerValue(payload, 'Subject') || ''
  const atts = collectAttachments(payload)
  const xlsx = atts.filter((a) => /\.xlsx?$/i.test(a.filename))
  const base = { id: data.id, subject }

  const cleanSubject = stripReplyPrefix(subject)
  if (!DDMLU_SUBJECT_ANCHOR.test(cleanSubject)) {
    return { ...base, status: 'excluded', reason: 'subject has no DD/MLU anchor (IADC DPR / DD Report / SDMM-MWD)' }
  }
  if (!xlsx.length) return { ...base, status: 'excluded', reason: 'DD/MLU subject but no .xls/.xlsx attachment' }
  // CONFORMANCE: a DD/MLU subject must yield a valid asset + contract-type + set, else it's not
  // ours to ingest (e.g. KRK_CAUVERY_... — KRK isn't an asset, CAUVERY isn't a contract). Treat
  // non-conforming like HSE/DMR/DDR: EXCLUDE silently — never a failure, never an alert, never a
  // download. (Conforming is a subject property, so it's decided here, before any attachment fetch.)
  const conf = subjectConformance(cleanSubject)
  if (!conf.conforming) {
    return { ...base, status: 'excluded', reason: `non-conforming subject — missing ${conf.missing.join(' / ')} (not a standard DD/MLU DPR)` }
  }
  return { ...base, status: 'matched', xlsx, conformance: conf.taxonomy }
}

// ---------------------------------------------------------------------------
// Save: upsert one dd_reports row from a parsed sheet-report (CELL-DRIVEN identity).
// Idempotent on (contract_name, set_type, report_date). Derived hours (if attached) and
// parser flags ride along in data / raw_extract.
// ---------------------------------------------------------------------------
async function upsertDdmluReport(supabase, { report, sourceFile }) {
  const h = report.header
  // `data` = the clean dashboard contract (keeps derived_tool_hours if attached);
  // parser flags + sheet provenance go in raw_extract.
  const { _flags, _sheet, ...cleanContract } = report
  const row = {
    // set_type is keyed on the taxonomy set_label ("Set 3 Main") when classified, so the
    // dashboard Set filter and the (contract_name, set_type, date) uniqueness both use it;
    // falls back to the legacy cell set only for older/unclassified workbooks.
    contract_name: h.contractName,
    set_type: h.set_label || h.setType,
    report_date: h.report_date,
    asset: h.asset,
    report_no: h.reportNo != null ? String(h.reportNo) : null,
    well: h.well || null,
    rig: h.rig || null,
    field: h.field || null,
    job_no: h.jobNo || null,
    client: h.client || null,
    data: cleanContract,
    source_file: sourceFile || null,
    extraction_status: 'ok',
    raw_extract: { flags: _flags || [], sheet: _sheet || null },
  }

  const { data: saved, error } = await supabase
    .from('dd_reports')
    .upsert(row, { onConflict: 'contract_name,set_type,report_date' })
    .select()
    .single()
  if (error) {
    if (/relation .*dd_reports.* does not exist|could not find the table|schema cache/i.test(error.message)) {
      throw new Error('dd_reports table not found — apply migration 0034_dd_mlu_schema.sql in the DDR-Tracker Supabase project first.')
    }
    throw new Error(`dd_reports upsert failed: ${error.message}`)
  }
  return saved
}

// Ensure the (asset, contract_name) row exists in dd_contracts, AUTO-SEEDING it if missing
// (contract_name is now keyed on asset_rig, so a new rig self-registers its contract on first
// ingest). Returns { asset, seeded }. Only a genuinely unknown asset code is rejected.
async function ensureContract(supabase, asset, contractName) {
  // Normalize defensively (e.g. a cell variant "KKL"/"MSHN") so a conforming email's valid
  // combo always auto-seeds rather than tripping "not a recognized asset".
  const a = normalizeAsset(asset) || asset
  if (!ASSETS.includes(a)) return { ok: false, reason: `asset "${asset}" not a recognized asset code` }
  asset = a
  const { data: existing, error } = await supabase
    .from('dd_contracts')
    .select('contract_name, asset')
    .eq('contract_name', contractName)
    .maybeSingle()
  if (error) {
    if (/relation .*dd_contracts.* does not exist|could not find the table|schema cache/i.test(error.message)) {
      throw new Error('dd_contracts table not found — apply migration 0034_dd_mlu_schema.sql in the DDR-Tracker Supabase project first.')
    }
    throw new Error(`dd_contracts lookup failed: ${error.message}`)
  }
  if (existing) return { ok: true, asset: existing.asset, seeded: false }
  const { error: insErr } = await supabase
    .from('dd_contracts')
    .upsert({ asset, contract_name: contractName }, { onConflict: 'contract_name', ignoreDuplicates: true })
  if (insErr) throw new Error(`dd_contracts auto-seed failed: ${insErr.message}`)
  return { ok: true, asset, seeded: true }
}

// Apply the AUTHORITATIVE standardized-subject classification to every sheet-report of a
// workbook (the subject carries asset/contract/set for the whole file; each sheet keeps its
// own date/report_no). well/rig stay cell-driven, but the subject's well/rig fill in when the
// cells leave them blank — so a conforming email can always key its contract (asset_rig) and
// SAVE. Older/non-standard subjects don't parse → reports keep their cell-derived classification.
// Returns the parsed subject taxonomy, or null.
function applySubjectClassification(reports, subject) {
  const sub = parseDdmluSubjectTaxonomy(stripReplyPrefix(subject))
  if (!sub || !sub.asset) return null
  for (const report of reports) {
    const h = report.header
    h.asset = sub.asset
    h.contract_type = sub.contract_type
    h.set_number = sub.set_number
    h.set_variant = sub.set_variant
    h.set_label = sub.set_label
    h.classification_source = sub.set_defaulted ? 'subject+default-set' : 'subject'
    if (!h.well && sub.well) h.well = sub.well // subject well/rig only as a fallback
    if (!h.rig && sub.rig) h.rig = sub.rig
    h.contractName = h.asset && h.rig ? `${h.asset}_${h.rig}` : h.contractName
  }
  return sub
}

// ---------------------------------------------------------------------------
// Ingest a parsed workbook's sheet-reports (CELL-DRIVEN). For each sheet: check cell
// identity is complete, validate (contract, asset) against dd_contracts — FLAG (never
// silently drop) if unseeded — then run the failure-isolated derivation and UPSERT one
// row per (contract_name, set_type, report_date). Shared by the local + Gmail paths.
// Returns { saved, results:[{label,action}], flaggedSheets:[{label,reason}] }.
// ---------------------------------------------------------------------------
async function ingestReports(supabase, reports, { sourceFile, doSave }) {
  const results = []
  const flaggedSheets = []
  let saved = 0

  for (const report of reports) {
    const h = report.header
    const label = `${h.contractName ?? '—'} / ${h.setType ?? '—'} / ${h.report_date}`

    // Flag ONLY when there's no parseable asset or rig (the two that key the contract). A missing
    // report_date can't key a row either, but parseDDMLU only emits dated sheets, so that's belt-and-braces.
    const missing = []
    if (!h.asset) missing.push('asset')
    if (!h.rig) missing.push('rig')
    if (!h.report_date) missing.push('date')
    if (missing.length) { flaggedSheets.push({ label, reason: `no parseable ${missing.join(' / ')}` }); continue }

    if (!doSave) {
      results.push({ label, action: `would auto-seed (if new) + upsert (well ${h.well ?? '—'}, rig ${h.rig ?? '—'}, #${h.reportNo ?? '—'})` })
      continue
    }

    let check
    try { check = await ensureContract(supabase, h.asset, h.contractName) }
    catch (e) { flaggedSheets.push({ label, reason: truncate(e.message, 100) }); continue }
    if (!check.ok) { flaggedSheets.push({ label, reason: check.reason }); continue }

    // Failure-isolated derivation (never blocks the upsert), then persist.
    await attachDerivedToolHours(report, label)
    try {
      const row = await upsertDdmluReport(supabase, { report, sourceFile })
      results.push({ label, action: `UPSERTED id=${row.id} — well ${row.well}, rig ${row.rig}, #${row.report_no}${check.seeded ? ' [auto-seeded contract]' : ''}` })
      saved++
    } catch (e) {
      flaggedSheets.push({ label, reason: truncate(e.message, 100) })
    }
  }
  return { saved, results, flaggedSheets }
}

// --- Idempotency marker (kind='ddmlu') -------------------------------------
async function loadProcessed(supabase, ids) {
  if (!ids.length) return new Set()
  const { data, error } = await supabase.from('processed_emails').select('message_id').in('message_id', ids)
  if (error) {
    if (/relation .*processed_emails.* does not exist|could not find the table/i.test(error.message)) {
      throw new Error('processed_emails table not found — apply migration 0016_processed_emails.sql first.')
    }
    throw new Error(`load processed_emails failed: ${error.message}`)
  }
  return new Set((data || []).map((r) => r.message_id))
}
async function markProcessed(supabase, id, reportDate) {
  // DD/MLU rigs (e.g. CW-3) are not in the rigs table, so rig_id stays null.
  const { error } = await supabase.from('processed_emails')
    .upsert({ message_id: id, kind: 'ddmlu', rig_id: null, report_date: reportDate }, { onConflict: 'message_id' })
  if (error) throw new Error(`mark processed failed: ${error.message}`)
}

async function listAll(gmail, q) {
  const ids = []
  let pageToken
  let pages = 0
  do {
    const r = await withGmailRetry(
      () => gmail.users.messages.list({ userId: 'me', q, maxResults: 100, pageToken }),
      { label: 'messages.list' })
    for (const m of r.data.messages || []) ids.push(m.id)
    pageToken = r.data.nextPageToken
    pages++
  } while (pageToken && pages < 20)
  return ids
}

// --- Attachment selection: pick the actual daily DPR, not an engineering/plan workbook ------
// A DD/MLU email can carry several .xlsx: the real daily DPR (sheets named by date) alongside a
// plan/engineering workbook (WELL PLAN / surveys / per-BHA runs, often multi-MB). We NEVER want
// to download+parse those giant workbooks (wasteful, and the most likely thing to OOM/ENOSPC on a
// constrained scheduled container). So: rank candidates best-first (DPR-named + smaller first;
// plan-named or >1.5 MB pushed last / skipped), then parse ONE AT A TIME and STOP at the first
// workbook that yields >=1 date-named report sheet — the plan workbook is never fetched.
const PLAN_NAME_RE = /well\s*plan|\bsurvey|projection|hydraulic|_bha|\bplan\b|\bplot\b|dd[_\s-]*reports?\b/i
const MAX_DPR_BYTES = 1.5 * 1024 * 1024 // daily DPRs are well under this; plan workbooks blow past it
const fmtKB = (n) => (n == null ? '?KB' : `${Math.round(Number(n) / 1024)}KB`)

function filenameDprScore(fn) {
  let s = 0
  if (/dpr/i.test(fn)) s += 3 // "DPR" anywhere (e.g. DPR_LNCV, LNMF_DPR); no plan workbook carries it
  if (PLAN_NAME_RE.test(fn)) s -= 4
  return s
}

// Order candidates: non-skip before skip; then DPR-named first; then smallest first.
// `skip` = an obvious plan workbook (by name) or oversized (> MAX_DPR_BYTES).
function rankDprCandidates(xlsxList) {
  return xlsxList
    .map((att) => {
      const size = Number(att.size) || 0
      const isPlan = PLAN_NAME_RE.test(att.filename)
      const tooBig = size > MAX_DPR_BYTES
      return { att, size, isPlan, tooBig, skip: isPlan || tooBig, dprNamed: /dpr/i.test(att.filename) }
    })
    .sort((x, y) =>
      (x.skip === y.skip ? 0 : x.skip ? 1 : -1) ||
      (y.dprNamed === x.dprNamed ? 0 : y.dprNamed ? 1 : -1) ||
      (x.size - y.size))
}

// Download + parse candidates ONE AT A TIME (best-first), stopping at the first that yields a
// dated report. Returns { best, errors, tried, skipped }:
//   best    = { att, reports, tmpDir, tmpFile } | null   (caller owns & must rm best.tmpDir)
//   errors  = [{ filename, size, error }]   per-candidate download/write/parse failures (REAL message)
//   tried   = [{ filename, size, reports }] candidates we actually fetched+parsed
//   skipped = [{ filename, size, why }]     candidates never fetched (plan/oversized, or after a hit)
async function selectDprXlsx(gmail, messageId, xlsxList) {
  const ranked = rankDprCandidates(xlsxList)
  const nonSkip = ranked.filter((c) => !c.skip)
  // Try real-DPR candidates first; only fall back to skip-worthy ones if NONE are left.
  const order = nonSkip.length ? [...nonSkip, ...ranked.filter((c) => c.skip)] : ranked

  let best = null
  const errors = []
  const tried = []
  const skipped = []
  for (const c of order) {
    const { att } = c
    // Once we have a hit, don't fetch anything else (this is where the 3 MB plan gets skipped).
    if (best) { skipped.push({ filename: att.filename, size: c.size, why: 'already have a dated-report workbook' }); continue }

    let tmpDir
    try {
      const dl = await withGmailRetry(
        () => gmail.users.messages.attachments.get({ userId: 'me', messageId, id: att.attachmentId }),
        { label: `attachments.get(${safeName(att.filename)})` })
      const b64 = dl?.data?.data
      if (b64 == null) throw new Error('Gmail attachments.get returned no data')
      let buf = Buffer.from(b64, 'base64url')
      tmpDir = mkdtempSync(path.join(tmpdir(), 'ddmlu-'))
      const tmpFile = path.join(tmpDir, safeName(att.filename))
      writeFileSync(tmpFile, buf)
      buf = null // release the decoded buffer before parsing / next candidate (never hold several in RAM)
      const reports = parseDDMLU(tmpFile)
      tried.push({ filename: att.filename, size: c.size, reports: reports.length })
      if (reports.length >= 1) {
        best = { att, reports, tmpDir, tmpFile }
      } else {
        rmSync(tmpDir, { recursive: true, force: true }) // 0 dated sheets (e.g. a plan) — discard, keep looking
      }
    } catch (e) {
      // Surface the REAL cause (ENOSPC / OOM / timeout / parse error), never swallow it.
      errors.push({ filename: att.filename, size: c.size, error: e && e.message ? e.message : String(e) })
      if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ } }
    }
  }
  return { best, errors, tried, skipped }
}

// ---------------------------------------------------------------------------
// READ-ONLY diagnostic: run the finder + attachment selection against the live inbox and
// print, per email, which xlsx were skipped (plan/oversized), which were fetched+parsed, and
// any real download/parse errors — WITHOUT touching Supabase or saving. For diagnosing the
// deployed scheduler: `node scripts/ingest-ddmlu.js --debug-select` (fixed window from DDMLU_SINCE).
// ---------------------------------------------------------------------------
async function runDebugSelect() {
  const query = ddmluGmailQuery()
  console.log('DD/MLU — DEBUG attachment selection (READ-ONLY: Gmail read + local parse; no DB, no save)')
  console.log(`Query   : ${query}\n`)

  const gmail = getGmailClient()
  const ids = await listAll(gmail, query)
  console.log(`Candidates: ${ids.length}\n`)
  let n = 0
  for (const id of ids) {
    let msg
    try { msg = await getMessageFull(gmail, id) } catch (e) { console.log(`  getMessageFull ${id} FAILED: ${e.message}`); continue }
    const c = classifyDdmlu(msg.data)
    // Non-conforming / no-anchor / no-attachment -> SKIPPED silently (no alert, no download).
    if (c.status !== 'matched') { console.log(`(SKIPPED/${c.status}) ${truncate(c.subject, 64)} — ${c.reason}`); continue }
    n++
    const t = c.conformance
    console.log(`[${n}] CONFORMING → WOULD SAVE  ${truncate(c.subject, 72)}`)
    console.log(`    classify: asset=${t.asset}  contract_type=${t.contract_type}  set=${t.set_label}  well=${t.well ?? '—'}  rig=${t.rig ?? '—'}`)
    console.log(`    attachments: ${c.xlsx.map((a) => `"${a.filename}" (${fmtKB(a.size)})`).join(', ')}`)
    const sel = await selectDprXlsx(gmail, c.id, c.xlsx)
    for (const tr of sel.tried) console.log(`    fetched+parsed "${tr.filename}" (${fmtKB(tr.size)}) -> ${tr.reports} dated report(s)`)
    for (const s of sel.skipped) console.log(`    NOT fetched    "${s.filename}" (${fmtKB(s.size)}) — ${s.why}`)
    for (const e of sel.errors) console.log(`    ❌ ERROR on    "${e.filename}" (${fmtKB(e.size)}) — ${e.error}  [GENUINE ERROR → would alert]`)
    console.log(sel.best ? `    => PICKED "${sel.best.att.filename}" (${sel.best.reports.length} reports) → auto-seed contract + upsert\n` : `    => NO DPR SELECTED [GENUINE ERROR → would alert]\n`)
    if (sel.best?.tmpDir) { try { rmSync(sel.best.tmpDir, { recursive: true, force: true }) } catch { /* ignore */ } }
  }
  console.log(`Done — ${n} conforming email(s) would save; the rest skipped silently (read-only).`)
  return { emailsFound: n, reportsSaved: 0, failedItems: [], details: { debugSelect: true } }
}

// ---------------------------------------------------------------------------
// LOCAL test path: extract a file on disk + upsert with CLI-supplied metadata.
// ---------------------------------------------------------------------------
async function runLocalFile(args) {
  const val = (flag) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : null }
  const file = val('--file')
  const doSave = args.includes('--save')
  if (!file) throw new Error('Local mode needs: --file <xlsx> [--save]  (identity is read from the cells — no --contract/--set/--date)')

  console.log('DD/MLU ingest — LOCAL FILE mode (multi-sheet, cell-driven identity)')
  console.log(`Mode    : ${doSave ? 'SAVE (validate + upsert per sheet)' : 'DRY RUN (parse only — no DB, no AI)'}`)
  console.log(`File    : ${file}\n`)

  const reports = parseDDMLU(path.resolve(file))
  console.log(`Parsed  : ${reports.length} sheet-report(s)${reports.skipped?.length ? `, ${reports.skipped.length} skipped` : ''}\n`)
  for (const r of reports) {
    const h = r.header
    console.log(`  ${String(r._sheet.name).trim().padEnd(12)} date=${h.report_date}  #${h.reportNo ?? '—'}  contract=${h.contractName ?? '—'}  set=${h.setType ?? '—'}  well=${h.well ?? '—'}  rig=${h.rig ?? '—'}  asset=${h.asset ?? '—'}`)
  }
  for (const s of reports.skipped || []) console.log(`  (skipped) ${JSON.stringify(s.sheet)} — ${s.why}`)
  const dates = reports.map((r) => r.header.report_date).filter(Boolean).sort()
  if (dates.length) console.log(`\n  latest report_date = ${dates[dates.length - 1]}  (${reports.length} reports)`)

  const supabase = doSave ? getServerClient() : null
  const { saved, results, flaggedSheets } = await ingestReports(supabase, reports, { sourceFile: path.basename(file), doSave })

  if (!doSave) {
    console.log(`\nDRY RUN — not written. ${results.length} sheet(s) would auto-seed (if new) + upsert; add --save to persist.`)
    return { emailsFound: 0, reportsSaved: 0, failedItems: [], details: { localFile: true, saved: false, sheets: reports.length } }
  }
  console.log(`\n===== SAVED: ${results.length} =====`)
  for (const r of results) console.log(`  • ${r.label} — ${r.action}`)
  if (!results.length) console.log('  (none)')
  if (flaggedSheets.length) {
    console.log(`\n===== FLAGGED — not seeded in dd_contracts / not saved: ${flaggedSheets.length} =====`)
    for (const f of flaggedSheets) console.log(`  ! ${f.label} — ${f.reason}`)
  }
  return {
    emailsFound: reports.length,
    reportsSaved: saved,
    failedItems: flaggedSheets.map((f) => ({ reason: f.reason })),
    details: { localFile: true, saved: true, sheets: reports.length, savedCount: saved, flagged: flaggedSheets.length },
  }
}

// ---------------------------------------------------------------------------
// GMAIL path.
// ---------------------------------------------------------------------------
async function runGmail(args) {
  const doSave = args.includes('--save')
  const query = ddmluGmailQuery()

  console.log('DD/MLU auto-ingest')
  console.log(`Mode    : ${doSave ? 'SAVE (extract + upsert dd_reports)' : 'DRY RUN (report only)'}`)
  console.log(`Query   : ${query}`)
  console.log(`Marker  : processed_emails (kind='ddmlu')\n`)

  const gmail = getGmailClient()
  const supabase = getServerClient()

  const candidateIds = await listAll(gmail, query)

  const matched = []
  const flagged = []
  let excludedCount = 0
  let fetchFailed = 0
  const fetchFailures = []
  for (const id of candidateIds) {
    let msg
    try { msg = await getMessageFull(gmail, id) }
    catch (e) { fetchFailed++; fetchFailures.push(`${id}: ${e.message}`); continue }
    const c = classifyDdmlu(msg.data)
    if (c.status === 'matched') matched.push(c)
    else if (c.status === 'flagged') flagged.push(c)
    else excludedCount++
  }
  const accounted = matched.length + flagged.length + excludedCount + fetchFailed
  const scanHealthy = accounted === candidateIds.length && fetchFailed === 0

  const processed = await loadProcessed(supabase, matched.map((m) => m.id))
  console.log(`Found   : ${matched.length} matched DD/MLU, ${flagged.length} flagged, ${excludedCount} excluded, ${candidateIds.length} scanned\n`)

  const results = []
  let reportsSaved = 0
  const itemFailures = []
  const skippedProcessed = []
  const needsReview = [...flagged.map((f) => ({ label: truncate(f.subject, 55), reason: f.reason }))]

  for (const c of matched) {
    const label = truncate(c.subject, 55)

    if (processed.has(c.id)) { skippedProcessed.push(`"${label}"`); continue }

    if (!doSave) {
      // Content-blind preview: show the filename-preferred candidate (the real pick is content-verified on --save).
      const previews = [...c.xlsx].sort((a, b) => filenameDprScore(b.filename) - filenameDprScore(a.filename))
      const note = c.xlsx.length > 1 ? `  (of ${c.xlsx.length} xlsx; others: ${previews.slice(1).map((a) => a.filename).join(', ')})` : ''
      results.push({ label, action: `would INGEST — "${previews[0].filename}" → parse sheets + auto-seed + upsert${note}` })
      continue
    }

    let selected
    try {
      // Multiple .xlsx possible: pick the real daily DPR (date-named sheets) over any plan workbook,
      // parsing best-first and stopping at the first hit (the giant plan workbook is never fetched).
      selected = await selectDprXlsx(gmail, c.id, c.xlsx)
      if (!selected.best) {
        // SURFACE the real cause (ENOSPC/OOM/timeout/parse error) rather than a generic line.
        const errDetail = selected.errors.length
          ? selected.errors.map((e) => `"${e.filename}" (${fmtKB(e.size)}): ${e.error}`).join(' | ')
          : `${selected.tried.length} xlsx parsed but none had date-named report sheets (${selected.tried.map((t) => `"${t.filename}"=${t.reports}`).join(', ')}) — likely a plan-only email`
        const why = selected.errors.length ? `DPR download/parse FAILED — ${errDetail}` : errDetail
        needsReview.push({ label, reason: why })
        itemFailures.push({ rig: label, date: null, message_id: c.id, reason: truncate(why, 220) })
        if (selected.best?.tmpDir) { try { rmSync(selected.best.tmpDir, { recursive: true, force: true }) } catch { /* ignore */ } }
        continue
      }
      // Any per-candidate errors we recovered from (tried one, it failed, a later one worked) still get logged.
      for (const e of selected.errors) needsReview.push({ label: `${label} → "${e.filename}"`, reason: `candidate error (recovered): ${e.error}` })
      const att = selected.best.att
      const reports = selected.best.reports
      if (c.xlsx.length > 1) console.log(`  [ddmlu] ${label}: picked "${att.filename}" (${reports.length} dated sheets); skipped ${selected.skipped.map((s) => `"${s.filename}"`).join(', ') || 'none'}`)

      // AUTHORITATIVE: override every sheet's classification from the standardized subject
      // (asset/contract/set), when it parses; else the cell-derived classification stands.
      const sub = applySubjectClassification(reports, c.subject)
      if (sub) console.log(`  [ddmlu] ${label}: subject classification → asset ${sub.asset}, ${sub.contract_type}, ${sub.set_label}`)

      // Multi-sheet: one dated report per sheet; cell-driven identity + auto-seed + upsert.
      const { saved, results: perSheet, flaggedSheets } = await ingestReports(supabase, reports, { sourceFile: att.filename, doSave: true })
      for (const r of perSheet) results.push({ label: `${label} → ${r.label}`, action: r.action })
      for (const f of flaggedSheets) needsReview.push({ label: `${label} → ${f.label}`, reason: f.reason })
      for (const s of reports.skipped || []) needsReview.push({ label: `${label} → sheet ${JSON.stringify(s.sheet)}`, reason: s.why })
      reportsSaved += saved

      // Mark the email processed once at least one sheet persisted (upsert is idempotent on
      // re-send). A conforming email that saves 0 is a GENUINE processing problem (unparseable
      // cells, upsert error) — alert with the ACTUAL flag reasons, not a guessed "not seeded"
      // (contracts auto-seed for valid combos now). Left unmarked so a transient issue retries.
      if (saved > 0) await markProcessed(supabase, c.id, reports.find((r) => r.header.report_date)?.header.report_date || null)
      else {
        const why = flaggedSheets.length
          ? `0 of ${reports.length} sheet(s) saved — ${flaggedSheets.map((f) => f.reason).join('; ')}`
          : `0 of ${reports.length} sheet(s) saved (no parseable report sheets)`
        itemFailures.push({ rig: label, date: null, message_id: c.id, reason: truncate(why, 220) })
      }
    } catch (e) {
      needsReview.push({ label, reason: truncate(e.message, 100) })
      itemFailures.push({ rig: label, date: null, message_id: c.id, reason: truncate(e.message, 120) })
    } finally {
      if (selected?.best?.tmpDir) { try { rmSync(selected.best.tmpDir, { recursive: true, force: true }) } catch { /* ignore */ } }
    }
  }

  // --- Summary ---
  console.log(`===== RESULTS: ${results.length} =====`)
  for (const r of results) console.log(`  • ${r.label} — ${r.action}`)
  if (!results.length) console.log('  (none)')

  console.log(`\n===== SKIPPED — already processed (kind='ddmlu'): ${skippedProcessed.length} =====`)
  for (const s of skippedProcessed) console.log(`  = ${s}`)
  if (!skippedProcessed.length) console.log('  (none)')

  if (needsReview.length) {
    console.log(`\n===== FLAGGED / needs_review — NOT ingested: ${needsReview.length} =====`)
    for (const f of needsReview) console.log(`  ! ${f.label} — ${f.reason}`)
  }

  console.log(`\n===== SCAN HEALTH =====`)
  console.log(`  accounted ${accounted}/${candidateIds.length} (matched ${matched.length} + flagged ${flagged.length} + excluded ${excludedCount} + fetch-failed ${fetchFailed})`)
  if (!scanHealthy) {
    console.error(`  ❌ DEGRADED SCAN: ${fetchFailed} message(s) could not be fetched after retries; results may be INCOMPLETE.`)
    for (const f of fetchFailures.slice(0, 20)) console.error(`     - ${f}`)
    process.exitCode = 1
  } else {
    console.log('  ✅ healthy — every scanned message accounted for, no fetch failures.')
  }

  console.log(doSave ? '\nSAVE run complete.' : '\nDRY RUN — nothing written. Add --save to extract + upsert.')

  return {
    emailsFound: matched.length,
    reportsSaved,
    scanHealthy,
    failedItems: itemFailures,
    details: { matched: matched.length, flagged: flagged.length, excluded: excludedCount, scanned: candidateIds.length, fetchFailed, reportsSaved, itemFailures: itemFailures.length },
  }
}

// ---------------------------------------------------------------------------
// BACKFILL: re-derive tool hours on EXISTING dd_reports from their stored activity
// log, updating only data.derived_tool_hours (no re-parse). Idempotent. Optional
// filters: --contract <name>, --from <ISO>, --to <ISO>. Dry-run unless --save.
// ---------------------------------------------------------------------------
async function runBackfillDerived(args) {
  const val = (flag) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : null }
  const contractFilter = val('--contract')
  const fromDate = val('--from')
  const toDate = val('--to')
  const doSave = args.includes('--save')

  console.log('DD/MLU — BACKFILL derived_tool_hours')
  console.log(`Mode    : ${doSave ? 'SAVE (update data.derived_tool_hours)' : 'DRY RUN (derive + report only)'}`)
  const filters = [contractFilter && `contract=${contractFilter}`, fromDate && `from=${fromDate}`, toDate && `to=${toDate}`].filter(Boolean).join('  ') || '(all rows)'
  console.log(`Filter  : ${filters}\n`)

  const supabase = getServerClient()
  let q = supabase.from('dd_reports').select('id, contract_name, set_type, report_date, data').order('report_date', { ascending: true })
  if (contractFilter) q = q.eq('contract_name', contractFilter)
  if (fromDate) q = q.gte('report_date', fromDate)
  if (toDate) q = q.lte('report_date', toDate)
  const { data: rows, error } = await q
  if (error) throw new Error(`load dd_reports failed: ${error.message}`)

  let updated = 0
  let skipped = 0
  const failures = []
  for (const row of rows || []) {
    const label = `${row.contract_name}/${row.set_type}/${row.report_date}`
    const report = row.data
    if (!report || !Array.isArray(report.activity) || report.activity.length === 0) {
      skipped++; console.log(`  = ${label} — no activity log, skipped`); continue
    }
    let derived
    try { derived = await deriveToolHours(report) }
    catch (e) { failures.push({ rig: label, reason: e.message }); console.warn(`  ! ${label} — derive failed: ${truncate(e.message, 80)}`); continue }
    if (!doSave) { updated++; console.log(`  • ${label} — would set derived (${derived.block_total}h${derived.consistent ? '' : ' ⚠'}) "${truncate(derived.summary, 60)}"`); continue }
    const newData = { ...report, derived_tool_hours: derived }
    const { error: upErr } = await supabase.from('dd_reports').update({ data: newData }).eq('id', row.id)
    if (upErr) { failures.push({ rig: label, reason: upErr.message }); console.warn(`  ! ${label} — update failed: ${truncate(upErr.message, 80)}`); continue }
    updated++; console.log(`  ✅ ${label} — derived set (${derived.block_total}h${derived.consistent ? '' : ' ⚠'})`)
  }
  console.log(`\n${doSave ? 'Updated' : 'Would update'}: ${updated}  |  Skipped (no log): ${skipped}  |  Failed: ${failures.length}`)
  console.log(doSave ? 'BACKFILL complete.' : 'DRY RUN — nothing written. Add --save to persist.')
  return { emailsFound: rows?.length || 0, reportsSaved: doSave ? updated : 0, failedItems: failures, details: { backfill: true, updated, skipped, failed: failures.length } }
}

// ---------------------------------------------------------------------------
// BACKFILL: re-classify existing dd_reports from their STORED data (cell-derived asset /
// contract / set) into the fixed taxonomy — writes data.header.{asset, contract_type,
// set_number, set_variant, set_label, classification_source:'backfill'} and realigns the
// set_type column to the set_label. Idempotent. Dry-run unless --save. Optional filters:
// --contract <name>, --from <ISO>, --to <ISO>.  (Do not run until the crews' format is live.)
// ---------------------------------------------------------------------------
async function runBackfillClassify(args) {
  const val = (flag) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : null }
  const contractFilter = val('--contract'), fromDate = val('--from'), toDate = val('--to')
  const doSave = args.includes('--save')

  console.log('DD/MLU — BACKFILL classification (asset / contract_type / set taxonomy)')
  console.log(`Mode    : ${doSave ? 'SAVE (update data + set_type)' : 'DRY RUN (classify + report only)'}`)
  console.log(`Filter  : ${[contractFilter && `contract=${contractFilter}`, fromDate && `from=${fromDate}`, toDate && `to=${toDate}`].filter(Boolean).join('  ') || '(all rows)'}\n`)

  const supabase = getServerClient()
  let q = supabase.from('dd_reports').select('id, contract_name, set_type, report_date, asset, data').order('report_date', { ascending: true })
  if (contractFilter) q = q.eq('contract_name', contractFilter)
  if (fromDate) q = q.gte('report_date', fromDate)
  if (toDate) q = q.lte('report_date', toDate)
  const { data: rows, error } = await q
  if (error) throw new Error(`load dd_reports failed: ${error.message}`)

  let updated = 0, unchanged = 0
  const failures = []
  for (const row of rows || []) {
    const label = `${row.contract_name}/${row.set_type}/${row.report_date}`
    const h = row.data?.header || {}
    // Re-derive from stored cell values (no subject stored on the row).
    const cls = classify({
      asset: h.asset || row.asset,
      contractToken: h.contractRaw || h.contractNumberRaw || row.contract_name,
      setRaw: h.setRaw || h.set_label || row.set_type,
    })
    const newSetType = cls.set_label || row.set_type
    const summary = `asset ${cls.asset ?? '—'}, ${cls.contract_type ?? '—'}, ${cls.set_label ?? '—'}`
    if (!doSave) { updated++; console.log(`  • ${label} — would set ${summary}${newSetType !== row.set_type ? `  (set_type → "${newSetType}")` : ''}`); continue }
    const newData = { ...row.data, header: { ...h, asset: cls.asset || h.asset, contract_type: cls.contract_type, set_number: cls.set_number, set_variant: cls.set_variant, set_label: cls.set_label, classification_source: cls.set_defaulted ? 'backfill+default-set' : 'backfill' } }
    const patch = { data: newData, set_type: newSetType }
    if (cls.asset) patch.asset = cls.asset
    const { error: upErr } = await supabase.from('dd_reports').update(patch).eq('id', row.id)
    if (upErr) { failures.push({ rig: label, reason: upErr.message }); console.warn(`  ! ${label} — update failed: ${truncate(upErr.message, 90)}`); continue }
    updated++; console.log(`  ✅ ${label} — ${summary}`)
  }
  console.log(`\n${doSave ? 'Updated' : 'Would update'}: ${updated}  |  Unchanged: ${unchanged}  |  Failed: ${failures.length}`)
  console.log(doSave ? 'BACKFILL complete.' : 'DRY RUN — nothing written. Add --save to persist.')
  return { emailsFound: rows?.length || 0, reportsSaved: doSave ? updated : 0, failedItems: failures, details: { backfillClassify: true, updated, failed: failures.length } }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  const doSave = args.includes('--save')
  if (args.includes('--debug-select')) {
    // READ-ONLY attachment-selection diagnostic — no DB, no save, no run_log.
    runDebugSelect().catch((err) => { console.error('\nERROR:', err.message); process.exitCode = 1 })
  } else if (args.includes('--backfill-derived')) {
    // Manual maintenance op — no run_log heartbeat.
    runBackfillDerived(args).catch((err) => { console.error('\nERROR:', err.message); process.exitCode = 1 })
  } else if (args.includes('--backfill-classify')) {
    // Manual maintenance op — no run_log heartbeat.
    runBackfillClassify(args).catch((err) => { console.error('\nERROR:', err.message); process.exitCode = 1 })
  } else if (args.includes('--file')) {
    // Local manual test — no run_log heartbeat (that's for scheduled Gmail runs).
    runLocalFile(args).catch((err) => { console.error('\nERROR:', err.message); process.exitCode = 1 })
  } else {
    runWithLogging('ingest-ddmlu', () => runGmail(args), { log: doSave }).catch((err) => {
      console.error('\nERROR:', err.message)
      process.exitCode = 1
    })
  }
}
