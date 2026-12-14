// DD/MLU tab — Directional Drilling / Mud Logging Unit report view.
//
// Four tabs: Overview · Equipment Usage & Sets · Drill Depth & Meterage ·
// Operating & Circulating Hours. Built to the transcribed mockups.
//
// ALL values come from loadDDMLUReport() (the DB seam in ddmlu.js) — no component
// hardcodes a report value. Theme-aware via the shared --card/--border/--green/etc
// tokens; no access gating yet.
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { loadDDMLUReport, getDDMLUAssets, getContractsForAsset, getDDMLUSets, getAvailableDates } from './ddmlu'
import { fmt1, fmtInt, prettyDate, DASH } from './format'
import { LoadError } from './LoadState'

const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'equipment', label: 'Equipment Usage & Sets' },
  { key: 'depth', label: 'Drill Depth & Meterage' },
  { key: 'hours', label: 'Operating & Circulating Hours' },
]

// Honest placeholder for a genuinely-absent value (never a fabricated number).
const NR = <span className="ddmlu-nr">— not reported</span>
const has = (v) => v != null && String(v).trim() !== ''
const txt = (v) => (has(v) ? v : DASH)
// Duration in hours between two HH:MM stamps, wrapping past midnight. null if unparseable.
function durHrs(from, to) {
  const m = (t) => { const x = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); return x ? (+x[1]) * 60 + (+x[2]) : null }
  const a = m(from), b = m(to)
  if (a == null || b == null) return null
  let d = b - a
  if (d < 0) d += 1440
  return d / 60
}
const dateOnly = (s) => String(s || '').split(' ')[0] || DASH
// Display label for a contract: the portion after the asset prefix ("AHMD_GEMC-1" →
// "GEMC-1") for readability. The full name stays the option value.
const shortContract = (c) => { const i = String(c).indexOf('_'); return i >= 0 ? String(c).slice(i + 1) : String(c) }

export default function DDMLUView() {
  const [tab, setTab] = useState('overview')
  const [report, setReport] = useState(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState(null)
  const [reloadKey, setReloadKey] = useState(0)

  // Report selector (Asset → Contract → Set → Date). Option lists are DB-backed and
  // loaded via effects; the selection defaults to first asset → its first contract →
  // Main Set → most recent available date.
  const [assets, setAssets] = useState([])
  const [contracts, setContracts] = useState([])
  const [dates, setDates] = useState([])
  const [asset, setAsset] = useState('')
  const [contract, setContract] = useState('')
  const [set, setSet] = useState('Main Set')
  const [date, setDate] = useState('')
  const [slot, setSlot] = useState(null) // top-bar portal target

  const sets = useMemo(() => getDDMLUSets(), [])

  // Cascade reset handlers: changing Asset clears Contract/Date (the effects refill
  // them → first contract, Main Set, most-recent date). Changing Contract/Set clears
  // Date (→ most recent for the new selection).
  const onAsset = (a) => { setAsset(a); setContract(''); setDate(''); setSet('Main Set') }
  const onContract = (c) => { setContract(c); setSet('Main Set'); setDate('') }
  const onSet = (s) => { setSet(s); setDate('') }
  const onDate = (d) => setDate(d)

  // Resolve the top-bar slot after mount so the selector bar can be portaled beside
  // the search bar (same pattern the Fleet header strip uses).
  useEffect(() => { setSlot(document.getElementById('topbar-slot')) }, [])

  // 1) Load the asset list once; default to the first asset.
  useEffect(() => {
    let cancelled = false
    getDDMLUAssets()
      .then((a) => { if (cancelled) return; setAssets(a); setAsset((prev) => prev || a[0] || '') })
      .catch((e) => { if (!cancelled) setErr(e.message) })
    return () => { cancelled = true }
  }, [reloadKey])

  // 2) Load contracts for the selected asset; default to the first contract.
  useEffect(() => {
    if (!asset) { setContracts([]); setContract(''); return }
    let cancelled = false
    getContractsForAsset(asset)
      .then((list) => { if (cancelled) return; setContracts(list); setContract(list[0] || '') })
      .catch((e) => { if (!cancelled) setErr(e.message) })
    return () => { cancelled = true }
  }, [asset, reloadKey])

  // 3) Load the available dates for contract+set; default to the most recent.
  useEffect(() => {
    if (!contract) { setDates([]); setDate(''); return }
    let cancelled = false
    getAvailableDates(contract, set)
      .then((ds) => { if (cancelled) return; setDates(ds); setDate(ds[0] || '') })
      .catch((e) => { if (!cancelled) setErr(e.message) })
    return () => { cancelled = true }
  }, [contract, set, reloadKey])

  // 4) Load the report for the full selection. Null (no row) → empty state.
  useEffect(() => {
    if (!contract || !date) { setReport(null); setLoading(false); return }
    let cancelled = false
    setLoading(true)
    setErr(null)
    loadDDMLUReport(contract, set, date)
      .then((r) => { if (cancelled) return; setReport(r); setLoading(false) })
      .catch((e) => { if (cancelled) return; setErr(e.message); setLoading(false) })
    return () => { cancelled = true }
  }, [contract, set, date, reloadKey])

  const selection = { asset, contract, set, date }

  const selectorBar = slot && createPortal(
    <SelectorBar
      asset={asset} assets={assets}
      contract={contract} contracts={contracts}
      set={set} sets={sets}
      date={date} dates={dates}
      onAsset={onAsset} onContract={onContract} onSet={onSet} onDate={onDate}
    />,
    slot,
  )

  if (err) return <>{selectorBar}<div className="wrap"><LoadError message={err} onRetry={() => setReloadKey((k) => k + 1)} /></div></>
  if (loading) return <>{selectorBar}<div className="wrap"><div className="state">Loading DD/MLU report…</div></div></>
  if (!report) return <>{selectorBar}<div className="wrap ddmlu"><EmptyState asset={asset} contract={contract} set={set} date={date} contracts={contracts} dates={dates} /></div></>

  return (
    <div className="wrap ddmlu">
      {selectorBar}
      <HeaderStrip h={report.header} sel={selection} />

      <div className="ddmlu-tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.key}
            role="tab"
            aria-selected={tab === t.key}
            className={`ddmlu-tab ${tab === t.key ? 'on' : ''}`}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'overview' && <Overview r={report} />}
      {tab === 'equipment' && <EquipmentTab r={report} />}
      {tab === 'depth' && <DepthTab r={report} />}
      {tab === 'hours' && <HoursTab r={report} />}
    </div>
  )
}

// Clean empty state shown when the selection resolves to no report — distinguishes
// "asset has no contracts", "contract/set has no reports", and "no report on this date".
function EmptyState({ asset, contract, set, date, contracts, dates }) {
  let msg
  if (!contract || contracts.length === 0) msg = `No active contracts for ${asset || 'this asset'}.`
  else if (!date || dates.length === 0) msg = `No reports for ${contract} / ${set}.`
  else msg = `No report for ${contract} / ${set} on ${prettyDate(date)}.`
  return (
    <div className="panel">
      <div className="ddmlu-empty">{msg}</div>
    </div>
  )
}

// Dark header strip: well · asset · rig · client · field · job no, + an Operating/Standby
// badge and a sub-line (DPR#, contract, set, date, report cycle). The asset/contract/set/
// date reflect the current top-bar selection; the rest come from the loaded report.
function HeaderStrip({ h, sel = {} }) {
  const operating = String(h.operatingYN || '').toUpperCase() === 'Y'
  const contractLabel = has(sel.contract) ? sel.contract : DASH // full contract name, or — when the asset has none
  const setLabel = sel.set || h.setType
  return (
    <div className="ddmlu-strip">
      <div className="ddmlu-strip-main">
        <span className="ds-well">{txt(h.well)}</span>
        <span className="ds-sep">·</span>
        <span className="ds-item">ASSET <b>{txt(sel.asset)}</b></span>
        <span className="ds-sep">·</span>
        <span className="ds-item">RIG <b>{txt(h.rig)}</b></span>
        <span className="ds-sep">·</span>
        <span className="ds-item">CLIENT <b>{txt(h.client)}</b></span>
        <span className="ds-sep">·</span>
        <span className="ds-item">FIELD <b>{txt(h.field)}</b></span>
        <span className="ds-sep">·</span>
        <span className="ds-item">JOB <b>{txt(h.jobNo)}</b></span>
        <span className={`ds-badge ${operating ? 'op' : 'sb'}`}>{operating ? 'OPERATING' : 'STANDBY'}</span>
      </div>
      <div className="ddmlu-strip-sub">
        <span>DPR #<b>{h.reportNo ?? DASH}</b></span>
        <span className="ds-sep">·</span>
        <span>CONTRACT <b>{contractLabel}</b></span>
        <span className="ds-sep">·</span>
        <span>SET <b>{txt(setLabel)}</b></span>
        <span className="ds-sep">·</span>
        <span>DATE <b>{sel.date ? prettyDate(sel.date) : DASH}</b></span>
        <span className="ds-sep">·</span>
        <span>CYCLE <b>{txt(h.reportCycleFrom)}</b> → <b>{txt(h.reportCycleTo)}</b></span>
      </div>
    </div>
  )
}

// Cascading report selector, portaled into the top bar beside the search (only while the
// DD/MLU view is mounted). Asset → Contract → Set → Date.
function SelectorBar({ asset, assets, contract, contracts, set, sets, date, dates, onAsset, onContract, onSet, onDate }) {
  return (
    <div className="ddmlu-selbar" role="group" aria-label="DD/MLU report selector">
      <label className="ddmlu-sel">
        <span>Asset</span>
        <select value={asset} onChange={(e) => onAsset(e.target.value)}>
          {assets.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
      </label>
      <label className="ddmlu-sel">
        <span>Contract</span>
        <select
          value={contracts.length === 0 ? '' : contract}
          onChange={(e) => onContract(e.target.value)}
          disabled={contracts.length === 0}
        >
          {contracts.length === 0
            ? <option value="">No active contracts</option>
            : contracts.map((c) => <option key={c} value={c}>{shortContract(c)}</option>)}
        </select>
      </label>
      <label className="ddmlu-sel">
        <span>Set</span>
        <select value={set} onChange={(e) => onSet(e.target.value)}>
          {sets.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </label>
      <label className="ddmlu-sel">
        <span>Date</span>
        <select
          value={dates.length === 0 ? '' : date}
          onChange={(e) => onDate(e.target.value)}
          disabled={dates.length === 0}
        >
          {dates.length === 0
            ? <option value="">No reports</option>
            : dates.map((d) => <option key={d} value={d}>{prettyDate(d)}</option>)}
        </select>
      </label>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

// KPI tile. `value` is a formatted node/string; `unit` renders small after it.
// `pill` = rounded badge; `side` = muted inline tag (pushed right). `size="sm"` for a
// long text value; `tone="green"` tints the number.
function Tile({ k = 'var(--green)', label, value, unit, pill, side, sub, size, tone }) {
  return (
    <div className="ddmlu-kpi" style={{ '--k': k }}>
      <div className="dk-label">{label}</div>
      <div className="dk-main">
        <div className={`dk-num${size === 'sm' ? ' sm' : ''}${tone ? ' ' + tone : ''}`}>
          {value}{unit && <small> {unit}</small>}
        </div>
        {side && <span className="dk-side">{side}</span>}
        {pill && <span className="dk-pill">{pill}</span>}
      </div>
      {sub && <div className="dk-foot">{sub}</div>}
    </div>
  )
}

// Two-column field table: FIELD | VALUE, with an optional per-row green highlight.
function FieldTable({ title, sub, cols = ['Field', 'Value'], rows }) {
  return (
    <div className="panel">
      <h3>{title}</h3>
      {sub && <div className="psub">{sub}</div>}
      <div className="ddmlu-scroll">
        <table className="ddmlu-table">
          <thead><tr><th>{cols[0]}</th><th className="num">{cols[1]}</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.field}>
                <td>{r.field}</td>
                <td className={`num mono${r.green ? ' ddmlu-val-green' : ''}`}>{r.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// Directional-survey panel: table (SD/INC/AZM/TVD/MD/DLS) + the inclination-build chart.
function SurveyPanel({ title, sub, surveys, inc }) {
  return (
    <div className="panel">
      <div className="ddmlu-ph">
        <div>
          <h3>{title}</h3>
          <div className="psub">{sub}</div>
        </div>
      </div>
      <div className="ddmlu-surv-grid">
        <div className="ddmlu-scroll">
          <table className="ddmlu-table">
            <thead>
              <tr>
                <th className="num">SD (m)</th>
                <th className="num">Inc (°)</th>
                <th className="num">AZM (°)</th>
                <th className="num">TVD (m)</th>
                <th className="num">MD (m)</th>
                <th className="num">DLS (°/30m)</th>
              </tr>
            </thead>
            <tbody>
              {(!surveys || surveys.length === 0) ? (
                <tr><td colSpan={6} className="ddmlu-empty">No surveys for this cycle.</td></tr>
              ) : surveys.map((s, i) => (
                <tr key={i}>
                  <td className="num mono">{fmtInt(s.sd)}</td>
                  <td className="num mono">{fmt1(s.inc)}</td>
                  <td className="num mono">{fmt1(s.azm)}</td>
                  <td className="num mono">{fmt1(s.tvd)}</td>
                  <td className="num mono">{fmtInt(s.md)}</td>
                  <td className="num mono">{fmt1(s.dls)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <InclinationChart surveys={surveys} plannedMax={inc?.plannedMaxInc} />
      </div>
    </div>
  )
}

// Small SVG line chart: inclination (°, Y) vs measured depth (m, X) across the survey
// stations, with a dashed planned-max reference line. Theme-aware (strokes use tokens).
function InclinationChart({ surveys, plannedMax }) {
  const pts = (surveys || []).filter((s) => s.md != null && s.inc != null)
  if (pts.length === 0) return <div className="ddmlu-chart-empty">No survey data to plot.</div>

  const W = 320, H = 190, padL = 38, padR = 12, padT = 14, padB = 28
  const mds = pts.map((p) => p.md)
  const incs = pts.map((p) => p.inc)
  const maxInc = Math.max(plannedMax ?? 0, ...incs)
  const minMd = Math.min(...mds), maxMd = Math.max(...mds)
  const yMax = Math.ceil((maxInc + 1) / 2) * 2 // headroom, even number
  const spanMd = maxMd - minMd || 1
  const x = (md) => padL + ((md - minMd) / spanMd) * (W - padL - padR)
  const y = (v) => padT + (1 - v / yMax) * (H - padT - padB)

  const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.md).toFixed(1)},${y(p.inc).toFixed(1)}`).join(' ')
  const planY = plannedMax != null ? y(plannedMax) : null
  const yTicks = [0, yMax / 2, yMax]
  const xTicks = [minMd, Math.round((minMd + maxMd) / 2), maxMd]

  return (
    <div className="ddmlu-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Inclination versus measured depth">
        {yTicks.map((t) => (
          <g key={`y${t}`}>
            <line x1={padL} y1={y(t)} x2={W - padR} y2={y(t)} stroke="var(--border)" strokeWidth="1" />
            <text x={padL - 6} y={y(t) + 3} textAnchor="end" className="ddmlu-axis-lbl">{t}</text>
          </g>
        ))}
        {xTicks.map((t) => (
          <text key={`x${t}`} x={x(t)} y={H - padB + 16} textAnchor="middle" className="ddmlu-axis-lbl">{t}</text>
        ))}
        {planY != null && (
          <>
            <line x1={padL} y1={planY} x2={W - padR} y2={planY} stroke="var(--amber)" strokeWidth="1.5" strokeDasharray="4 3" />
            <text x={W - padR} y={planY - 4} textAnchor="end" className="ddmlu-axis-lbl plan">Plan Max {fmt1(plannedMax)}°</text>
          </>
        )}
        <path d={line} fill="none" stroke="var(--green)" strokeWidth="2" strokeLinejoin="round" />
        {pts.map((p, i) => (
          <circle key={i} cx={x(p.md)} cy={y(p.inc)} r="3.5" fill="var(--green)" />
        ))}
        <text x={2} y={10} className="ddmlu-axis-lbl">Inc °</text>
        <text x={W - padR} y={H - 2} textAnchor="end" className="ddmlu-axis-lbl">MD (m)</text>
      </svg>
    </div>
  )
}

// ---------------------------------------------------------------------------
// TAB 1 — Overview
// ---------------------------------------------------------------------------
function Overview({ r }) {
  const { depth, inclination: inc, hours } = r
  const pct = depth.sectionTD > 0 && depth.md != null ? Math.round((depth.md / depth.sectionTD) * 100) : null
  return (
    <>
      <div className="ddmlu-kpis">
        <Tile k="var(--green)" label="Measured Depth (MD)" value={fmtInt(depth.md)} unit="m"
          pill={pct != null ? `${pct}% of TD` : null}
          sub={<>Section TD <b>{fmtInt(depth.sectionTD)} m</b> · Hole <b>{txt(depth.holeSize)}</b></>} />
        <Tile k="var(--blue)" label="Max Inclination" value={fmt1(inc.maxInc)} unit="°"
          side={<>Azm {fmt1(inc.azm)}°</>}
          sub={<>Planned Max <b>{fmt1(inc.plannedMaxInc)}°</b> · DLS <b>{fmt1(inc.dls)} °/30m</b></>} />
        <Tile k="var(--amber)" label="Cumulative Meterage" value={fmtInt(depth.cumMeterage)} unit="m"
          side={<>24h: {fmtInt(depth.meterage)} m</>}
          sub={<>Depth Start/End <b>{fmtInt(depth.depthEnd)} m</b> · Drilling <b>{fmt1(depth.drillingHrs)} hrs</b></>} />
        <Tile k="var(--text)" label="24H Tool BRT / Circ Hrs" value={fmt1(hours.circHrs)} unit="hrs"
          pill="Casing & BOP"
          sub={<>Standby: <b>{txt(hours.standbyYN)}</b> · Gamma: <b>{txt(hours.gammaYN)}</b> · Shutdown: <b>{fmt1(hours.shutdownTime)} hrs</b></>} />
      </div>

      <div className="ddmlu-ov-grid">
        <ActivityLog rows={r.activity} />
        <div className="ddmlu-ov-right">
          <MudPumps mp={r.mudPumps} />
          <Personnel p={r.personnel} />
        </div>
      </div>

      <SurveyPanel
        title="Directional Surveys (Last 24 Hrs)"
        sub={`${(r.surveys || []).length} Stations Recorded · Plan Max ${fmt1(inc.plannedMaxInc)}°`}
        surveys={r.surveys}
        inc={inc}
      />

      <BrtArtPanel eq={r.equipment} />

      <div className="ddmlu-split">
        <FieldTable
          title="Drill Depth & Cumulative Meterage"
          cols={['Metric', 'Value']}
          rows={[
            { field: 'Depth Start (m)', value: fmtInt(depth.depthStart) },
            { field: 'End Depth (m)', value: fmtInt(depth.depthEnd) },
            { field: 'Meterage (m)', value: fmtInt(depth.meterage) },
            { field: 'Cum. Meterage (m)', value: fmtInt(depth.cumMeterage), green: true },
            { field: 'Drilling Hrs', value: fmt1(depth.drillingHrs) },
            { field: 'Cum. Drilling Hrs', value: fmt1(depth.cumDrillingHrs) },
          ]}
        />
        <FieldTable
          title="Operating Hours & Circulating Breakdown"
          cols={['Parameter', 'Status / Hrs']}
          rows={[
            { field: 'Operating (Y/N)', value: <span className="ddmlu-ypill">{txt(hours.operatingYN)}</span> },
            { field: 'Standby (Y/N)', value: txt(hours.standbyYN) },
            { field: 'GAMMA (Y/N)', value: txt(hours.gammaYN) },
            { field: 'MWD BRT Hrs', value: fmt1(hours.mwdBrtHrs) },
            { field: 'SDMM BRT Hrs', value: fmt1(hours.sdmmBrtHrs) },
            { field: 'JAR BRT Hrs', value: fmt1(hours.jarBrtHrs) },
            { field: 'Circulation Hrs', value: fmt1(hours.circHrs) },
          ]}
        />
      </div>

      <InventoryPanel inv={r.equipment.inventory} rig={r.header.rig} />
    </>
  )
}

function ActivityLog({ rows }) {
  return (
    <div className="panel">
      <h3>24-Hour Rig Activity Log</h3>
      <div className="psub">Chronological operations for the report cycle (07:00 → 07:00).</div>
      {!rows || rows.length === 0 ? (
        <div className="ddmlu-empty">No activity logged for this cycle.</div>
      ) : (
        <div className="ddmlu-scroll">
          <table className="ddmlu-table">
            <thead>
              <tr>
                <th className="ddmlu-time">Time</th>
                <th className="num">Hrs</th>
                <th>Operation Summary</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a, i) => {
                const h = durHrs(a.from, a.to)
                return (
                  <tr key={i}>
                    <td className="ddmlu-time mono">{a.from || DASH}–{a.to || DASH}</td>
                    <td className="num mono">{h == null ? DASH : fmt1(h)}</td>
                    <td className="ddmlu-act">{has(a.summary) ? a.summary : NR}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function MudPumps({ mp }) {
  const combine = (a, b) => (has(a) || has(b) ? `${has(a) ? a : DASH} · ${has(b) ? b : DASH}` : null)
  const rows = [
    ['Mud Pump #1', mp.mp1Make],
    ['Mud Pump #2', mp.mp2Make],
    ['Pump Type / Liner', combine(mp.pumpType, mp.liner)],
    ['Hole Size / Section TD', combine(mp.holeSize, mp.sectionTD != null ? `${fmtInt(mp.sectionTD)} m` : null)],
    ['Cement Plug Bump', mp.cementPlugBump],
  ]
  return (
    <div className="panel">
      <h3>Mud Pumps & Hole Spec</h3>
      <dl className="ddmlu-spec">
        {rows.map(([k, v]) => (
          <div className="ddmlu-spec-row" key={k}>
            <dt>{k}</dt>
            <dd>{has(v) ? v : <span className="ddmlu-nr">— not reported</span>}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

function Personnel({ p }) {
  const groups = [
    { title: 'Jindal DD', people: p.jindalDD, cls: 'g-dd' },
    { title: 'Jindal MWD', people: p.jindalMWD, cls: 'g-mwd' },
    { title: 'ONGC', people: p.ongcReps, cls: 'g-ongc' },
  ]
  return (
    <div className="panel">
      <h3>On-Site Personnel</h3>
      <div className="ddmlu-people">
        {groups.map((g) => (
          <div className={`ddmlu-pgroup ${g.cls}`} key={g.title}>
            <div className="ddmlu-pgroup-h">{g.title}</div>
            {(!g.people || g.people.length === 0) ? (
              <div className="ddmlu-empty sm">— none listed</div>
            ) : (
              <ul className="ddmlu-plist">
                {g.people.map((name, i) => <li key={i}>{name}</li>)}
              </ul>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// TAB 2 — Equipment Usage & Sets
// ---------------------------------------------------------------------------
function EquipmentTab({ r }) {
  const { header: h, equipment: eq, hours } = r
  const totalBrt = (hours.mwdBrtHrs ?? 0) + (hours.sdmmBrtHrs ?? 0) + (hours.jarBrtHrs ?? 0)
  return (
    <>
      <div className="ddmlu-kpis ddmlu-kpis-3">
        <Tile k="var(--green)" label="Assigned SDMM Set" value={txt(eq.sdmmSet)} size="sm"
          sub={`DPR #${h.reportNo ?? DASH} · Rig ${txt(h.rig)} · Well ${txt(h.well)}`} />
        <Tile k="var(--blue)" label="Assigned MWD Set" value={txt(eq.mwdSet)} size="sm"
          sub={txt(eq.mwdSetsAvailableNote)} />
        <Tile k="var(--text)" label="DPR Total 24H BRT Hours" value={fmt1(totalBrt)} unit="hrs"
          sub={`MWD:${fmt1(hours.mwdBrtHrs ?? 0)} · SDMM:${fmt1(hours.sdmmBrtHrs ?? 0)} · JAR:${fmt1(hours.jarBrtHrs ?? 0)} (Casing & BOP Ops)`} />
      </div>

      <BrtArtPanel eq={eq} />
      <InventoryPanel inv={eq.inventory} rig={h.rig} />
    </>
  )
}

// Reusable BRT/ART tracking panel (used on both the Overview and Equipment tabs).
function BrtArtPanel({ eq }) {
  return (
    <div className="panel">
      <h3>Equipment Usage Details &amp; Set Tracking (BRT / ART)</h3>
      <div className="psub">Automatic 24 Hours calculation from BRT (Below Rotary Table) and ART (Above Rotary Table)</div>
      <div className="ddmlu-scroll">
        <table className="ddmlu-table">
          <thead>
            <tr>
              <th>Equipment</th>
              <th>BRT</th>
              <th>ART</th>
              <th>Date</th>
              <th className="num">24 Hours</th>
            </tr>
          </thead>
          <tbody>
            {(eq.brtArt || []).map((row, i) => (
              <tr key={i}>
                <td><b>{txt(row.tool)}</b></td>
                <td className="mono">{has(row.brt) ? row.brt : '--:--'}</td>
                <td className="mono">{has(row.art) ? row.art : '--:--'}</td>
                <td className="mono">{has(row.date) ? row.date : DASH}</td>
                <td className={`num mono${(row.hrs24 ?? 0) > 0 ? ' ddmlu-val-green' : ''}`}>{fmt1(row.hrs24 ?? 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// Reusable serial-tracked inventory panel with a three-tab toggle (used on both the
// Overview and Equipment tabs, reading one source: equipment.inventory).
const INV_TABS = [
  { key: 'sdmm', label: 'SDMM & Stabilizers' },
  { key: 'mwdjar', label: 'MWD & JAR' },
  { key: 'subs', label: 'Subs & Crossovers' },
]
function InventoryPanel({ inv = {}, rig }) {
  const [t, setT] = useState('sdmm')
  return (
    <div className="panel">
      <div className="ddmlu-ph">
        <div>
          <h3>Equipment &amp; Tool Inventory</h3>
          <div className="psub">Serial-tracked SDMM, MWD, JAR, and handling sub inventory on Rig {txt(rig)}</div>
        </div>
        <div className="ddmlu-seg" role="tablist" aria-label="Inventory category">
          {INV_TABS.map((x) => (
            <button key={x.key} role="tab" aria-selected={t === x.key}
              className={`ddmlu-seg-btn ${t === x.key ? 'on' : ''}`} onClick={() => setT(x.key)}>
              {x.label}
            </button>
          ))}
        </div>
      </div>

      {t === 'sdmm' && (
        <div className="ddmlu-split">
          <div className="ddmlu-scroll">
            <table className="ddmlu-table">
              <thead><tr><th>SDMM Size &amp; Serial No.</th><th className="num">Qty</th></tr></thead>
              <tbody>
                {(inv.sdmm || []).map((row, i) => (
                  <tr key={i}>
                    <td className="ddmlu-cat"><b>{txt(row.size)}</b> <span className="ddmlu-dim">{txt(row.serial)}</span></td>
                    <td className="num mono">{row.qty ?? DASH}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="ddmlu-scroll">
            <table className="ddmlu-table">
              <thead><tr><th>Stabilizer Size</th><th className="num">Qty</th></tr></thead>
              <tbody>
                {(inv.stabilizers || []).map((row, i) => (
                  <tr key={i}>
                    <td className="ddmlu-cat">{txt(row.size)}</td>
                    <td className="num mono">{row.qty ?? DASH}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {t === 'mwdjar' && (
        <div className="ddmlu-scroll">
          <table className="ddmlu-table">
            <thead><tr><th>Tool</th><th>Serial Numbers</th><th className="num">Qty</th></tr></thead>
            <tbody>
              {(inv.mwdJar || []).map((row, i) => (
                <tr key={i}>
                  <td><b>{txt(row.tool)}</b></td>
                  <td className="mono ddmlu-serials">{txt(row.serials)}</td>
                  <td className="num mono">{row.qty ?? DASH}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {t === 'subs' && (
        <div className="ddmlu-scroll">
          <table className="ddmlu-table">
            <thead><tr><th>Item</th><th className="num">Qty</th></tr></thead>
            <tbody>
              {(inv.subsXover || []).map((row, i) => (
                <tr key={i}>
                  <td className="ddmlu-cat">{txt(row.item)}</td>
                  <td className="num mono">{row.qty ?? DASH}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// TAB 3 — Drill Depth & Meterage
// ---------------------------------------------------------------------------
function DepthTab({ r }) {
  const { depth: d, inclination: inc } = r
  const pct = d.sectionTD > 0 && d.md != null ? Math.round((d.md / d.sectionTD) * 100) : null
  return (
    <>
      <div className="ddmlu-kpis">
        <Tile k="var(--green)" label="Depth Start / End" value={fmtInt(d.depthEnd)} unit="m"
          sub={<>Start <b>{fmtInt(d.depthStart)} m</b> · End <b>{fmtInt(d.depthEnd)} m</b></>} />
        <Tile k="var(--amber)" label="Cumulative Meterage" value={fmtInt(d.cumMeterage)} unit="m"
          side={<>24h: {fmtInt(d.meterage)} m</>}
          sub={<>Section TD <b>{fmtInt(d.sectionTD)} m</b>{pct != null ? ` (${pct}% Reached)` : ''}</>} />
        <Tile k="var(--blue)" label="Drilling Hours (24H / Cum.)" value={fmt1(d.drillingHrs)} unit="hrs"
          sub={<>Drilling Hrs <b>{fmt1(d.drillingHrs)}</b> · Cum Drilling Hrs <b>{fmt1(d.cumDrillingHrs)}</b></>} />
        <Tile k="var(--text)" label="Hole Size & Plan Inc" value={txt(d.holeSize)} size="sm"
          sub={<>Max Plan Inc <b>{fmt1(inc.plannedMaxInc)}°</b> · Actual <b>{fmt1(inc.maxInc)}°</b></>} />
      </div>

      <div className="ddmlu-split">
        <FieldTable
          title="Drill Depth & Cumulative Meterage"
          cols={['DPR Field', 'Value']}
          rows={[
            { field: 'Depth start (m)', value: fmtInt(d.depthStart) },
            { field: 'End depth (m)', value: fmtInt(d.depthEnd) },
            { field: 'Meterage (m)', value: fmtInt(d.meterage) },
            { field: 'Cum. Mtg. (m)', value: fmtInt(d.cumMeterage), green: true },
            { field: 'Drilling Hrs', value: fmt1(d.drillingHrs) },
            { field: 'Cum. Drilling Hrs', value: fmt1(d.cumDrillingHrs) },
          ]}
        />
        <SurveyPanel
          title="Survey Depth & Inclination Profile"
          sub={`Last ${(r.surveys || []).length} Surveys within 24 Hrs · Max Plan Inc ${fmt1(inc.plannedMaxInc)}°`}
          surveys={r.surveys}
          inc={inc}
        />
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------
// TAB 4 — Operating & Circulating Hours
// ---------------------------------------------------------------------------
function HoursTab({ r }) {
  const { hours: ho, header: h } = r
  const active = String(ho.operatingYN || '').toUpperCase() === 'Y'
  const totalBrt = (ho.mwdBrtHrs ?? 0) + (ho.sdmmBrtHrs ?? 0) + (ho.jarBrtHrs ?? 0)
  const osz = ho.opStandbyZero || {}
  const oszRows = [
    { svc: 'MWD', ...(osz.mwd || {}) },
    { svc: 'SDMM', ...(osz.sdmm || {}) },
    { svc: 'JAR', ...(osz.jar || {}) },
  ]
  return (
    <>
      <div className="ddmlu-kpis">
        <Tile k="var(--green)" label="Operating Status" value={active ? 'Active' : 'Standby'} size="sm" tone={active ? 'green' : null}
          sub={<>Standby: <b>{txt(ho.standbyYN)}</b> · GAMMA: <b>{txt(ho.gammaYN)}</b></>} />
        <Tile k="var(--blue)" label="Circulation Hours" value={fmt1(ho.circHrs)} unit="hrs"
          sub={<>Cum. Circulation: <b>{fmt1(ho.cumCirculation)} hrs</b></>} />
        <Tile k="var(--amber)" label="Tool BRT Hours (24H)" value={fmt1(totalBrt)} unit="hrs"
          sub={`MWD:${fmt1(ho.mwdBrtHrs ?? 0)} · SDMM:${fmt1(ho.sdmmBrtHrs ?? 0)} · JAR:${fmt1(ho.jarBrtHrs ?? 0)}`} />
        <Tile k="var(--text)" label="Rig Shutdown Time" value={fmt1(ho.shutdownTime)} unit="hrs"
          sub={txt(ho.shutdownNote)} />
      </div>

      <div className="ddmlu-split">
        <FieldTable
          title="Operating Hours & Circulating Breakdown"
          sub="Exact values from DPR #8 Hours & Circulation Hrs blocks"
          cols={['Parameter', `DPR #${h.reportNo ?? DASH} Value`]}
          rows={[
            { field: 'Operating Y/N', value: txt(ho.operatingYN) },
            { field: 'Standby Y/N', value: txt(ho.standbyYN) },
            { field: 'GAMMA Y/N', value: txt(ho.gammaYN) },
            { field: 'MWD BRT Hrs', value: fmt1(ho.mwdBrtHrs) },
            { field: 'SDMM BRT Hrs', value: fmt1(ho.sdmmBrtHrs) },
            { field: 'JAR BRT Hrs', value: fmt1(ho.jarBrtHrs) },
            { field: 'Circ Hrs', value: fmt1(ho.circHrs) },
          ]}
        />
        <div className="panel">
          <h3>Tool Operating / Standby / Zero Summary</h3>
          <div className="psub">DPR #{h.reportNo ?? DASH} bottom summary matrix (MWD, SDMM, JAR)</div>
          <div className="ddmlu-scroll">
            <table className="ddmlu-table">
              <thead>
                <tr><th>Service</th><th className="num">Operating</th><th className="num">Standby</th><th className="num">Zero</th></tr>
              </thead>
              <tbody>
                {oszRows.map((row) => (
                  <tr key={row.svc}>
                    <td><b>{row.svc}</b></td>
                    <td className="num mono">{fmt1(row.op)}</td>
                    <td className="num mono">{fmt1(row.standby)}</td>
                    <td className="num mono">{fmt1(row.zero)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="ddmlu-context">
            <div className="ddmlu-context-h">Cycle Context ({dateOnly(h.reportCycleFrom)} – {dateOnly(h.reportCycleTo)})</div>
            <div className="ddmlu-context-body">{has(ho.cycleContext) ? ho.cycleContext : <span className="ddmlu-nr">— not reported</span>}</div>
          </div>
        </div>
      </div>
    </>
  )
}
