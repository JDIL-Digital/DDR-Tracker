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
import { getGmailClient, getMessageFull } from './gmail-auth.js'
import { getServerClient } from './supabase-server.js'
import { collectAttachments, headerValue, stripReplyPrefix } from './ddr-match.js'
import { parseDDMLU } from './extract-ddmlu.js'
// Reuse the rig extractor's env loader + tolerant inner-quote JSON repair so a stray
// inch-mark " inside an AI reason string can't break the derived-hours parse.
import { loadEnvLocal, repairInnerQuotes } from './extract-ddr.js'
import { runWithLogging } from './lib/run-logger.js'

// The 11 assets (asset prefix of a contract name must be one of these).
const ASSETS = ['AHMD', 'MHSN', 'CMBY', 'ANK', 'RJY', 'KRK', 'TRP', 'AGR', 'BKR', 'DIL', 'OIL INDIA']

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

// Classify a Gmail message as a DD/MLU report. Pure (static asset check only; the
// dd_contracts check is a DB call done later). -> matched | flagged | excluded.
export function classifyDdmlu(data) {
  const payload = data.payload
  const subject = headerValue(payload, 'Subject')
  const atts = collectAttachments(payload)
  const xlsx = atts.filter((a) => /\.xlsx?$/i.test(a.filename))
  const base = { id: data.id, subject }

  const meta = parseDdmluSubject(subject)
  if (!meta) return { ...base, status: 'excluded', reason: 'subject is not a DD/MLU "…_IADC DPR_DD Report_DD/MM/YYYY"' }
  if (!xlsx.length) return { ...base, status: 'excluded', reason: 'DD/MLU subject but no .xls/.xlsx attachment' }
  if (!ASSETS.includes(meta.asset)) {
    return { ...base, status: 'flagged', reason: `asset prefix "${meta.asset}" not one of the 11 assets`, ...meta, xlsx }
  }
  return { ...base, status: 'matched', ...meta, xlsx }
}

// ---------------------------------------------------------------------------
// Save: override the contract header with authoritative metadata, upsert dd_reports.
// ---------------------------------------------------------------------------
async function upsertDdmluReport(supabase, { contract, meta, sourceFile }) {
  // Authoritative override of the parsed header (contract/set/date come from the
  // email; well/rig confirmed from the filename when available).
  const h = contract.header
  h.contractName = meta.contractName
  h.setType = meta.setType
  h.report_date = meta.reportDate
  h.asset = meta.asset
  if (meta.well) h.well = meta.well
  if (meta.rig) h.rig = meta.rig

  // Keep `data` as the clean dashboard contract; stash parser flags in raw_extract.
  const { _flags, ...cleanContract } = contract
  const row = {
    contract_name: meta.contractName,
    set_type: meta.setType,
    report_date: meta.reportDate,
    asset: meta.asset,
    report_no: h.reportNo != null ? String(h.reportNo) : null,
    well: meta.well || h.well || null,
    rig: meta.rig || h.rig || null,
    field: h.field || null,
    job_no: h.jobNo || null,
    client: h.client || null,
    data: cleanContract,
    source_file: sourceFile || null,
    extraction_status: 'ok',
    raw_extract: { flags: _flags || [] },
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

// Validate the contract name against dd_contracts. Returns { ok, asset } or { ok:false, reason }.
async function validateContract(supabase, contractName, assetFromSubject) {
  const { data, error } = await supabase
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
  if (!data) return { ok: false, reason: `contract "${contractName}" not in dd_contracts` }
  if (!ASSETS.includes(assetFromSubject)) return { ok: false, reason: `asset "${assetFromSubject}" not recognized` }
  return { ok: true, asset: data.asset }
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
    const r = await gmail.users.messages.list({ userId: 'me', q, maxResults: 100, pageToken })
    for (const m of r.data.messages || []) ids.push(m.id)
    pageToken = r.data.nextPageToken
    pages++
  } while (pageToken && pages < 20)
  return ids
}

// ---------------------------------------------------------------------------
// LOCAL test path: extract a file on disk + upsert with CLI-supplied metadata.
// ---------------------------------------------------------------------------
async function runLocalFile(args) {
  const val = (flag) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : null }
  const file = val('--file')
  const contractName = val('--contract')
  const setArg = val('--set')
  const dateArg = val('--date')
  const doSave = args.includes('--save')

  if (!file || !contractName || !setArg || !dateArg) {
    throw new Error('Local mode needs: --file <xlsx> --contract <name> --set "Main Set|Split Set" --date DD/MM/YYYY [--save]')
  }
  const setType = /split/i.test(setArg) ? 'Split Set' : 'Main Set'
  const dm = String(dateArg).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (!dm) throw new Error(`--date must be DD/MM/YYYY, got "${dateArg}"`)
  const reportDate = dmyToISO(dm[1], dm[2], dm[3])
  if (!reportDate) throw new Error(`--date out of range: "${dateArg}"`)
  const asset = contractName.split('_')[0].trim()

  // Filename may carry setType/well/rig; use it only to augment (local sample won't match).
  const fromName = parseDdmluFilename(path.basename(file))
  const meta = {
    contractName,
    setType,
    reportDate,
    asset,
    well: fromName?.well || null,
    rig: fromName?.rig || null,
  }

  console.log('DD/MLU ingest — LOCAL FILE mode')
  console.log(`Mode    : ${doSave ? 'SAVE (upsert dd_reports)' : 'DRY RUN (extract only)'}`)
  console.log(`File    : ${file}`)
  console.log(`Metadata: contract=${contractName}  set=${setType}  date=${reportDate}  asset=${asset}\n`)

  const contract = parseDDMLU(path.resolve(file))
  console.log(`Extracted: well=${contract.header.well}  rig=${contract.header.rig}  reportNo=${contract.header.reportNo}  activities=${contract.activity.length}  flags=${(contract._flags || []).length}`)

  // Second, failure-isolated step: AI-derived tool hours (attached to contract.data).
  await attachDerivedToolHours(contract, `${contractName}/${setType}/${reportDate}`)

  if (!doSave) {
    console.log('\n----- derived_tool_hours (AI cross-check) -----')
    console.log(contract.derived_tool_hours ? JSON.stringify(contract.derived_tool_hours, null, 2) : '(none — derivation unavailable)')
    console.log('\nDRY RUN — not written. Add --save to upsert into dd_reports.')
    return { emailsFound: 0, reportsSaved: 0, failedItems: [], details: { localFile: true, saved: false } }
  }

  const supabase = getServerClient()
  const check = await validateContract(supabase, contractName, asset)
  if (!check.ok) throw new Error(`metadata validation failed — ${check.reason} (not saved)`)

  const saved = await upsertDdmluReport(supabase, { contract, meta, sourceFile: path.basename(file) })
  console.log(`\n✅ UPSERTED dd_reports row id=${saved.id}`)
  console.log(`   ${saved.contract_name} / ${saved.set_type} / ${saved.report_date} — well ${saved.well}, rig ${saved.rig}, report_no ${saved.report_no}`)
  return { emailsFound: 1, reportsSaved: 1, failedItems: [], details: { localFile: true, saved: true, id: saved.id } }
}

// ---------------------------------------------------------------------------
// GMAIL path.
// ---------------------------------------------------------------------------
async function runGmail(args) {
  const doSave = args.includes('--save')
  const daysIdx = args.indexOf('--days')
  const days = daysIdx !== -1 ? parseInt(args[daysIdx + 1], 10) || 7 : 7
  const query = `newer_than:${days}d has:attachment (filename:xlsx OR filename:xls) (subject:"IADC DPR" OR subject:"DD Report")`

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
    const label = `${c.contractName} / ${c.setType} / ${c.reportDate}`

    if (processed.has(c.id)) { skippedProcessed.push(`${label} — "${truncate(c.subject, 40)}"`); continue }

    // Pick the .xlsx: prefer one whose filename parses as a DD/MLU filename, else the first.
    const att = c.xlsx.find((a) => parseDdmluFilename(a.filename)) || c.xlsx[0]

    if (!doSave) {
      results.push({ label, action: `would INGEST — pick "${att.filename}" + extract + upsert` })
      continue
    }

    let tmpDir
    try {
      // Validate the contract BEFORE any download (cheap, fail-safe).
      const check = await validateContract(supabase, c.contractName, c.asset)
      if (!check.ok) {
        needsReview.push({ label, reason: check.reason })
        itemFailures.push({ rig: c.contractName, date: c.reportDate, message_id: c.id, reason: check.reason })
        continue
      }

      const dl = await gmail.users.messages.attachments.get({ userId: 'me', messageId: c.id, id: att.attachmentId })
      const buf = Buffer.from(dl.data.data, 'base64url')

      tmpDir = mkdtempSync(path.join(tmpdir(), 'ddmlu-'))
      const tmpFile = path.join(tmpDir, safeName(att.filename))
      writeFileSync(tmpFile, buf)

      const contract = parseDDMLU(tmpFile)
      // Second, failure-isolated step: AI-derived tool hours (never blocks the upsert).
      await attachDerivedToolHours(contract, label)
      const fromName = parseDdmluFilename(att.filename)
      const meta = {
        contractName: c.contractName,
        setType: c.setType,
        reportDate: c.reportDate,
        asset: c.asset,
        well: fromName?.well || null,
        rig: fromName?.rig || null,
      }
      const saved = await upsertDdmluReport(supabase, { contract, meta, sourceFile: att.filename })
      results.push({ label, action: `UPSERTED dd_reports id=${saved.id} — well ${saved.well}, rig ${saved.rig}` })
      reportsSaved++
      await markProcessed(supabase, c.id, c.reportDate)
    } catch (e) {
      needsReview.push({ label, reason: truncate(e.message, 100) })
      itemFailures.push({ rig: c.contractName, date: c.reportDate, message_id: c.id, reason: truncate(e.message, 120) })
    } finally {
      if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ } }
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
// CLI
// ---------------------------------------------------------------------------
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  const doSave = args.includes('--save')
  if (args.includes('--backfill-derived')) {
    // Manual maintenance op — no run_log heartbeat.
    runBackfillDerived(args).catch((err) => { console.error('\nERROR:', err.message); process.exitCode = 1 })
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
