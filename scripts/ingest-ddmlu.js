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
import { getGmailClient, getMessageFull } from './gmail-auth.js'
import { getServerClient } from './supabase-server.js'
import { collectAttachments, headerValue, stripReplyPrefix } from './ddr-match.js'
import { parseDDMLU } from './extract-ddmlu.js'
import { runWithLogging } from './lib/run-logger.js'

// The 11 assets (asset prefix of a contract name must be one of these).
const ASSETS = ['AHMD', 'MHSN', 'CMBY', 'ANK', 'RJY', 'KRK', 'TRP', 'AGR', 'BKR', 'DIL', 'OIL INDIA']

const safeName = (n) => String(n || 'file.xlsx').replace(/[^a-zA-Z0-9._-]/g, '_')
function truncate(s, n) { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s }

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

  if (!doSave) {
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
// CLI
// ---------------------------------------------------------------------------
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  const doSave = args.includes('--save')
  if (args.includes('--file')) {
    // Local manual test — no run_log heartbeat (that's for scheduled Gmail runs).
    runLocalFile(args).catch((err) => { console.error('\nERROR:', err.message); process.exitCode = 1 })
  } else {
    runWithLogging('ingest-ddmlu', () => runGmail(args), { log: doSave }).catch((err) => {
      console.error('\nERROR:', err.message)
      process.exitCode = 1
    })
  }
}
