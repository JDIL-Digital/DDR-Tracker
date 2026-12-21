// DD/MLU tab — Directional Drilling / Mud Logging Unit report view.
//
// Four tabs: Overview · Equipment Usage & Sets · Drill Depth & Meterage ·
// Operating & Circulating Hours. Built to the transcribed mockups.
//
// ALL values come from loadDDMLUReport() (the DB seam in ddmlu.js) — no component
// hardcodes a report value. Theme-aware via the shared --card/--border/--green/etc
// tokens; no access gating yet.
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { loadDDMLUReportsByFilters, ASSET_OPTIONS, CONTRACT_OPTIONS, SET_OPTIONS, toolHours, loadDerivedTrend } from './ddmlu'
import { fmt1, fmtInt, prettyDate, pctNum, DASH } from './format'
import { LoadError } from './LoadState'
import Expandable from './Expandable'

const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'equipment', label: 'Equipment Usage & Sets' },
  { key: 'depth', label: 'Drill Depth & Meterage' },
  { key: 'hours', label: 'Operating & Circulating Hours' },
  { key: 'intel', label: 'DD Intelligence' },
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

// Default date range: the trailing 60 days (inclusive). Keeps the first view light while
// still covering a normal reporting window; the user widens/narrows via the calendars.
function isoDaysAgo(n) { const d = new Date(); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10) }
const todayISO = () => new Date().toISOString().slice(0, 10)

export default function DDMLUView() {
  const [tab, setTab] = useState('overview')
  const [rows, setRows] = useState([]) // reports matching Asset+Contract+Set in range
  const [selId, setSelId] = useState(null) // which row's detail is shown
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState(null)
  const [reloadKey, setReloadKey] = useState(0)

  // FIXED-list filters + date range (no DB round-trip for the option lists).
  const [asset, setAsset] = useState(ASSET_OPTIONS[0])
  const [contractType, setContractType] = useState(CONTRACT_OPTIONS[0])
  const [setLabel, setSetLabel] = useState(SET_OPTIONS[0])
  const [fromDate, setFromDate] = useState(isoDaysAgo(60))
  const [toDate, setToDate] = useState(todayISO())
  const [slot, setSlot] = useState(null) // top-bar portal target

  // Changing any filter refetches the list (and re-defaults the selected row below).
  const onAsset = (a) => setAsset(a)
  const onContract = (c) => setContractType(c)
  const onSet = (s) => setSetLabel(s)
  const onFrom = (d) => setFromDate(d)
  const onTo = (d) => setToDate(d)

  useEffect(() => { setSlot(document.getElementById('topbar-slot')) }, [])

  // Load every report matching Asset + Contract + Set within the date range (across
  // rigs/wells). Default the detail selection to the first (newest) row.
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setErr(null)
    loadDDMLUReportsByFilters({ asset, contractType, setLabel, fromDate: fromDate || null, toDate: toDate || null })
      .then((list) => { if (cancelled) return; setRows(list); setSelId((prev) => (list.some((r) => r.id === prev) ? prev : list[0]?.id || null)); setLoading(false) })
      .catch((e) => { if (cancelled) return; setErr(e.message); setLoading(false) })
    return () => { cancelled = true }
  }, [asset, contractType, setLabel, fromDate, toDate, reloadKey])

  const selectedRow = useMemo(() => rows.find((r) => r.id === selId) || null, [rows, selId])
  const report = selectedRow?.report || null
  const selection = { asset, contract: contractType, set: setLabel, date: selectedRow?.report_date || '' }

  const selectorBar = slot && createPortal(
    <SelectorBar
      asset={asset} contractType={contractType} setLabel={setLabel}
      fromDate={fromDate} toDate={toDate}
      onAsset={onAsset} onContract={onContract} onSet={onSet} onFrom={onFrom} onTo={onTo}
    />,
    slot,
  )

  if (err) return <>{selectorBar}<div className="wrap"><LoadError message={err} onRetry={() => setReloadKey((k) => k + 1)} /></div></>
  if (loading) return <>{selectorBar}<div className="wrap"><div className="state">Loading DD/MLU reports…</div></div></>

  return (
    <div className="wrap ddmlu">
      {selectorBar}
      <ResultsList rows={rows} selId={selId} onSelect={setSelId} filter={{ asset, contractType, setLabel, fromDate, toDate }} />

      {!report ? (
        <EmptyState asset={asset} contractType={contractType} setLabel={setLabel} fromDate={fromDate} toDate={toDate} count={rows.length} />
      ) : (
        <>
          <HeaderStrip h={report.header} sel={selection} />
          <div className="ddmlu-tabs" role="tablist">
            {TABS.map((t) => (
              <button key={t.key} role="tab" aria-selected={tab === t.key} className={`ddmlu-tab ${tab === t.key ? 'on' : ''}`} onClick={() => setTab(t.key)}>
                {t.label}
              </button>
            ))}
          </div>
          {tab === 'overview' && <Overview r={report} />}
          {tab === 'equipment' && <EquipmentTab r={report} />}
          {tab === 'depth' && <DepthTab r={report} />}
          {tab === 'hours' && <HoursTab r={report} />}
          {tab === 'intel' && <IntelTab r={report} contract={selectedRow.contract_name} set={selectedRow.set_type} />}
        </>
      )}
    </div>
  )
}

// The filtered results: every report matching Asset + Contract + Set within the range,
// across rigs/wells. Each row shows rig · well · date · DPR#; clicking loads its detail.
function ResultsList({ rows, selId, onSelect, filter }) {
  return (
    <div className="panel ddmlu-results">
      <div className="ddmlu-ph">
        <div>
          <h3>Reports</h3>
          <div className="psub">{filter.asset} · {filter.contractType} · {filter.setLabel} · {prettyDate(filter.fromDate)} → {prettyDate(filter.toDate)}</div>
        </div>
        <span className="ddmlu-count">{rows.length} report{rows.length === 1 ? '' : 's'}</span>
      </div>
      {rows.length === 0 ? (
        <div className="ddmlu-empty">No reports match this selection.</div>
      ) : (
        <div className="ddmlu-scroll">
          <table className="ddmlu-table ddmlu-resulttable">
            <thead><tr><th>Date</th><th>Rig</th><th>Well</th><th className="num">DPR #</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className={`ddmlu-resultrow${r.id === selId ? ' on' : ''}`} onClick={() => onSelect(r.id)}>
                  <td>{prettyDate(r.report_date)}</td>
                  <td>{txt(r.rig)}</td>
                  <td>{txt(r.well)}</td>
                  <td className="num mono">{r.report_no ?? DASH}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// Empty state when no reports match the fixed-list + date-range selection.
function EmptyState({ asset, contractType, setLabel, fromDate, toDate, count }) {
  const msg = count === 0
    ? `No reports for ${asset} · ${contractType} · ${setLabel} between ${prettyDate(fromDate)} and ${prettyDate(toDate)}.`
    : 'Select a report above to view its detail.'
  return <div className="panel"><div className="ddmlu-empty">{msg}</div></div>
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

// Fixed-list report filter, portaled into the top bar beside the search (only while the
// DD/MLU view is mounted). Asset (11) · Contract (4) · Set (10) · date RANGE (from → to).
function SelectorBar({ asset, contractType, setLabel, fromDate, toDate, onAsset, onContract, onSet, onFrom, onTo }) {
  return (
    <div className="ddmlu-selbar" role="group" aria-label="DD/MLU report filter">
      <label className="ddmlu-sel">
        <span>Asset</span>
        <select value={asset} onChange={(e) => onAsset(e.target.value)}>
          {ASSET_OPTIONS.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
      </label>
      <label className="ddmlu-sel">
        <span>Contract</span>
        <select value={contractType} onChange={(e) => onContract(e.target.value)}>
          {CONTRACT_OPTIONS.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
      </label>
      <label className="ddmlu-sel">
        <span>Set</span>
        <select value={setLabel} onChange={(e) => onSet(e.target.value)}>
          {SET_OPTIONS.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </label>
      <label className="ddmlu-sel ddmlu-sel-date">
        <span>From</span>
        <input type="date" value={fromDate} max={toDate || undefined} onChange={(e) => onFrom(e.target.value)} />
      </label>
      <label className="ddmlu-sel ddmlu-sel-date">
        <span>To</span>
        <input type="date" value={toDate} min={fromDate || undefined} onChange={(e) => onTo(e.target.value)} />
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

// Small SVG WELL-PROFILE chart: measured depth (m, Y increasing DOWNWARD — shallowest at top,
// deepest at bottom) vs inclination (°, X — 0 at left, rising right). Each survey station is
// plotted at (inclination, depth); the planned-max reference is a dashed VERTICAL line at that
// inclination value. Theme-aware (strokes use tokens).
function InclinationChart({ surveys, plannedMax }) {
  const pts = (surveys || []).filter((s) => s.md != null && s.inc != null)
  if (pts.length === 0) return <div className="ddmlu-chart-empty">No survey data to plot.</div>

  const W = 320, H = 190, padL = 44, padR = 12, padT = 16, padB = 28
  const mds = pts.map((p) => p.md)
  const incs = pts.map((p) => p.inc)
  const maxInc = Math.max(plannedMax ?? 0, ...incs)
  const incMax = Math.ceil((maxInc + 1) / 2) * 2 // headroom on inclination (X), even number
  const minMd = Math.min(...mds), maxMd = Math.max(...mds)
  const spanMd = maxMd - minMd || 1
  const x = (inc) => padL + (inc / incMax) * (W - padL - padR) // 0° at left, rising right
  const y = (md) => padT + ((md - minMd) / spanMd) * (H - padT - padB) // shallowest top → deepest bottom

  const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.inc).toFixed(1)},${y(p.md).toFixed(1)}`).join(' ')
  const planX = plannedMax != null ? x(plannedMax) : null
  const planAnchor = planX != null && planX > padL + (W - padL - padR) * 0.6 ? 'end' : 'start'
  const xTicks = [0, incMax / 2, incMax]
  const yTicks = [minMd, Math.round((minMd + maxMd) / 2), maxMd]

  return (
    <div className="ddmlu-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Measured depth versus inclination">
        {yTicks.map((t) => (
          <g key={`y${t}`}>
            <line x1={padL} y1={y(t)} x2={W - padR} y2={y(t)} stroke="var(--border)" strokeWidth="1" />
            <text x={padL - 6} y={y(t) + 3} textAnchor="end" className="ddmlu-axis-lbl">{Math.round(t)}</text>
          </g>
        ))}
        {xTicks.map((t) => (
          <text key={`x${t}`} x={x(t)} y={H - padB + 16} textAnchor="middle" className="ddmlu-axis-lbl">{t}</text>
        ))}
        {planX != null && (
          <>
            <line x1={planX} y1={padT} x2={planX} y2={H - padB} stroke="var(--amber)" strokeWidth="1.5" strokeDasharray="4 3" />
            <text x={planAnchor === 'end' ? planX - 4 : planX + 4} y={padT + 9} textAnchor={planAnchor} className="ddmlu-axis-lbl plan">Plan Max {fmt1(plannedMax)}°</text>
          </>
        )}
        <path d={line} fill="none" stroke="var(--green)" strokeWidth="2" strokeLinejoin="round" />
        {pts.map((p, i) => (
          <circle key={i} cx={x(p.inc)} cy={y(p.md)} r="3.5" fill="var(--green)" />
        ))}
        <text x={2} y={10} className="ddmlu-axis-lbl">MD (m)</text>
        <text x={W - padR} y={H - 2} textAnchor="end" className="ddmlu-axis-lbl">Inc (deg)</text>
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
// Small "AI" badge (derived, not billing). Theme tokens only — no new colors.
function AiBadge({ title }) {
  return <span className="ddmlu-ai-badge" title={title || 'AI-derived cross-check — not a billing figure'}>AI</span>
}

// One tool's Operating / Standby cells for the matrix: crew value if the crew filled it
// (authoritative, plain); else the AI-derived value with an "AI" badge + hover; else —.
function ToolHourCells({ th, summary }) {
  if (th.crew) {
    return (
      <>
        <td className="num mono">{fmt1(th.crew.operating)}</td>
        <td className="num mono">{fmt1(th.crew.standby)}</td>
        <td className="num mono">{fmt1(th.crew.zero)}</td>
      </>
    )
  }
  if (th.derived) {
    const hint = summary ? `${summary}` : 'AI-derived cross-check — not a billing figure'
    return (
      <>
        <td className="num mono" title={hint}>{fmt1(th.derived.operating)} <AiBadge title={hint} /></td>
        <td className="num mono" title={hint}>{fmt1(th.derived.standby)} <AiBadge title={hint} /></td>
        <td className="num mono">{DASH}</td>
      </>
    )
  }
  return (<><td className="num mono">{DASH}</td><td className="num mono">{DASH}</td><td className="num mono">{DASH}</td></>)
}

function HoursTab({ r }) {
  const { hours: ho, header: h } = r
  const active = String(ho.operatingYN || '').toUpperCase() === 'Y'
  const totalBrt = (ho.mwdBrtHrs ?? 0) + (ho.sdmmBrtHrs ?? 0) + (ho.jarBrtHrs ?? 0)
  const derived = r.derived_tool_hours || null
  const rows = [
    { svc: 'MWD', th: toolHours(r, 'mwd') },
    { svc: 'SDMM', th: toolHours(r, 'sdmm') },
    { svc: 'JAR', th: toolHours(r, 'jar') },
  ]
  const anyDerivedShown = rows.some((row) => !row.th.crew && row.th.derived)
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
          sub={`Exact values from DPR #${h.reportNo ?? DASH} Hours & Circulation Hrs blocks`}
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
          <div className="psub">
            DPR #{h.reportNo ?? DASH} bottom summary matrix (MWD, SDMM, JAR)
            {anyDerivedShown && <> · <AiBadge /> = AI-derived where the crew left it blank</>}
          </div>
          <div className="ddmlu-scroll">
            <table className="ddmlu-table">
              <thead>
                <tr><th>Service</th><th className="num">Operating</th><th className="num">Standby</th><th className="num">Zero</th></tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.svc}>
                    <td><b>{row.svc}</b></td>
                    <ToolHourCells th={row.th} summary={derived?.summary} />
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

      {/* AI-derived per-block cross-check — ALWAYS shown when a derivation exists, even
          when crew values are present (a discrepancy check). Never a billing figure. */}
      {derived && <DerivedBlockPanel derived={derived} />}
    </>
  )
}

// The AI block-by-block classification table (start-end · hours · location · state ·
// reason). Shared by the Hours tab cross-check and the DD Intelligence tab.
function BlockTable({ blocks = [] }) {
  if (blocks.length === 0) return <div className="ddmlu-empty">No classified blocks.</div>
  return (
    <div className="ddmlu-scroll">
      <table className="ddmlu-table">
        <thead>
          <tr><th>Start</th><th>End</th><th className="num">Hours</th><th>Location</th><th>State</th><th>Reason</th></tr>
        </thead>
        <tbody>
          {blocks.map((b, i) => (
            <tr key={i}>
              <td className="mono">{txt(b.start)}</td>
              <td className="mono">{txt(b.end)}</td>
              <td className="num mono">{fmt1(b.hours)}</td>
              <td>{b.location === 'brt' ? 'BRT (in hole)' : b.location === 'art' ? 'ART (surface)' : txt(b.location)}</td>
              <td>{txt(b.state)}</td>
              <td>{txt(b.reason)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// Hours-tab cross-check panel: the block table under an "AI-derived cross-check" header.
function DerivedBlockPanel({ derived, title = 'AI-derived cross-check — not a billing figure' }) {
  return (
    <div className="panel ddmlu-ai-panel">
      <div className="ddmlu-ph">
        <div>
          <h3>{title} <AiBadge /></h3>
          <div className="psub">
            Operation log classified by tool location (BRT/ART) and billing state.
            Standby vs zero is a contract-terms call.
            {derived.block_total != null && <> · re-summed {fmt1(derived.block_total)} h{derived.consistent ? '' : ' ⚠ (not ~24h)'}</>}
          </div>
        </div>
      </div>
      <BlockTable blocks={derived?.blocks || []} />
    </div>
  )
}

// A "Downhole events" line: any true flag rendered as an alert chip, plus flags.note.
function DownholeEvents({ flags }) {
  const events = []
  if (flags?.lost_in_hole) events.push('Lost-in-hole')
  if (flags?.stuck_pipe) events.push('Stuck pipe')
  if (flags?.fishing) events.push('Fishing')
  if (flags?.jarring) events.push('Jarring')
  return (
    <div className="ddmlu-downhole">
      <span className="ddmlu-downhole-h">Downhole events:</span>{' '}
      {events.length === 0
        ? <span className="ddmlu-ok">Clear</span>
        : events.map((e) => <span key={e} className="ddmlu-alert-chip">{e}</span>)}
      {has(flags?.note) && <span className="ddmlu-downhole-note"> — {flags.note}</span>}
    </div>
  )
}

// Reusable multi-series per-day line trend (reuses the Depth-vs-Days / DowntimeTrend
// interaction pattern: responsive SVG, ENLARGED-ONLY cursor tooltip showing the day's
// value(s) + AI summary, click-to-enlarge via <Expandable>). Theme tokens only.
function TrendChart({ title, subtitle, points, series, loading, unit = 'h', yMaxFixed, yStep = 4, enlarged }) {
  const pts = points || []
  const n = pts.length
  const [tip, setTip] = useState(null)
  const wrapRef = useRef(null)
  const posFrom = (e) => {
    const r = wrapRef.current?.getBoundingClientRect()
    if (!r) return { x: 12, y: 12 }
    const TW = 260, TH = 150
    const cx = Number.isFinite(e.clientX) ? e.clientX : r.left + 48
    const cy = Number.isFinite(e.clientY) ? e.clientY : r.top + 48
    let x = cx - r.left + 14
    let y = cy - r.top + 14
    if (x + TW > r.width) x = (cx - r.left) - TW - 14
    if (y + TH > r.height) y = r.height - TH - 6
    return { x: Math.max(4, x), y: Math.max(4, y) }
  }
  const showTip = (payload) => (e) => { if (enlarged) setTip({ ...payload, ...posFrom(e) }) }
  const moveTip = (e) => { if (enlarged) setTip((t) => (t ? { ...t, ...posFrom(e) } : t)) }
  const hideTip = () => setTip(null)
  const hoverProps = (payload) => (enlarged
    ? { onMouseEnter: showTip(payload), onMouseMove: moveTip, onMouseLeave: hideTip, onClick: showTip(payload), onFocus: showTip(payload), onBlur: hideTip, tabIndex: 0, style: { cursor: 'pointer' } }
    : {})

  const yMax = useMemo(() => {
    if (yMaxFixed != null) return yMaxFixed
    let max = 0
    for (const p of (points || [])) for (const s of series) max = Math.max(max, Number(p[s.key]) || 0)
    return Math.max(Math.ceil(max / yStep) * yStep, yStep)
  }, [points, series, yMaxFixed, yStep])

  const W = 720, H = 300, P = { l: 46, r: 16, t: 16, b: 40 }
  const denom = Math.max(n - 1, 1)
  const x = (i) => P.l + (i / denom) * (W - P.l - P.r)
  const y = (v) => (H - P.b) - ((Number(v) || 0) / yMax) * (H - P.t - P.b)
  const yticks = 4
  const step = Math.max(1, Math.ceil(n / 6))

  return (
    <div className="panel accent ddmlu-ai-panel" style={{ '--k': series[0]?.color || 'var(--green)' }}>
      <div className="sec-h" style={{ margin: '0 0 2px' }}><h3>{title} <AiBadge /></h3></div>
      <div className="psub">{subtitle}</div>
      {loading ? (
        <div className="ddmlu-empty">Loading trend…</div>
      ) : n === 0 ? (
        <div className="npt-empty">Waiting for AI-derived data across reports.</div>
      ) : (
        <>
          <div className="scatter-wrap dvd-chart-wrap" ref={wrapRef}>
            <svg viewBox={`0 0 ${W} ${H}`} className="scatter" preserveAspectRatio="xMidYMid meet">
              {Array.from({ length: yticks + 1 }).map((_, i) => {
                const v = (yMax * i) / yticks
                const yy = y(v)
                return (
                  <g key={`y${i}`}>
                    <line x1={P.l} y1={yy} x2={W - P.r} y2={yy} className="grid" />
                    <text x={P.l - 8} y={yy + 3} className="tick" textAnchor="end">{Math.round(v)}</text>
                  </g>
                )
              })}
              <line x1={P.l} y1={P.t} x2={P.l} y2={H - P.b} className="axis" />
              <line x1={P.l} y1={H - P.b} x2={W - P.r} y2={H - P.b} className="axis" />
              {pts.map((p, i) => (i % step === 0 || i === n - 1) ? (
                <text key={`x${i}`} x={x(i)} y={H - P.b + 16} className="tick" textAnchor="middle">{prettyDate(p.date).replace(/ \d{4}$/, '')}</text>
              ) : null)}
              {series.map((s) => {
                const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${x(i).toFixed(1)},${y(p[s.key]).toFixed(1)}`).join(' ')
                return <g key={s.key}>
                  {n > 1 && <path d={linePath} fill="none" stroke={s.color} strokeWidth="2" />}
                  {pts.map((p, i) => (
                    <circle key={`${s.key}${i}`} cx={x(i)} cy={y(p[s.key])} r="3.2" fill={s.color} stroke="var(--card)" strokeWidth="1"
                      {...hoverProps({ date: p.date, summary: p.summary, values: series.map((ss) => ({ label: ss.label, val: p[ss.key], color: ss.color })) })} />
                  ))}
                </g>
              })}
              <text x={14} y={(P.t + H - P.b) / 2} className="axlbl" transform={`rotate(-90 14 ${(P.t + H - P.b) / 2})`} textAnchor="middle">{unit === '%' ? 'Utilisation %' : 'Hours'}</text>
            </svg>
            {enlarged && tip && (
              <div className="dvd-tip" style={{ left: tip.x, top: tip.y }} role="tooltip">
                <div className="tip-h">{prettyDate(tip.date)}</div>
                <div className="tip-meta">
                  {tip.values.map((v) => (
                    <span key={v.label} style={{ marginRight: 8 }}><i className="ldot" style={{ background: v.color }} /> {v.label}: <b>{fmt1(v.val)}{unit === '%' ? '%' : ''}</b></span>
                  ))}
                </div>
                <div className="tip-reason">{has(tip.summary) ? tip.summary : '(no summary)'}</div>
              </div>
            )}
          </div>
          <div className="ilt-legend depth-legend">
            {series.map((s) => <span key={s.key}><i className="ldot" style={{ background: s.color }} />{s.label}</span>)}
          </div>
        </>
      )}
    </div>
  )
}

// NEW TAB: DD Intelligence — everything here is AI-derived from data.derived_tool_hours.
function IntelTab({ r, contract, set }) {
  const d = r.derived_tool_hours || null
  const [trend, setTrend] = useState(null)
  const [trendErr, setTrendErr] = useState(null)

  useEffect(() => {
    let cancelled = false
    setTrend(null)
    setTrendErr(null)
    loadDerivedTrend(contract, set)
      .then((t) => { if (!cancelled) setTrend(t) })
      .catch((e) => { if (!cancelled) setTrendErr(e.message) })
    return () => { cancelled = true }
  }, [contract, set])

  const cyc = d?.mwd || null // all tools share the cycle by default → MWD = shared rollup
  const util = cyc ? Math.round((cyc.operating / 24) * 100) : null
  const flags = d?.flags || null
  const downhole = (() => {
    if (!flags) return { label: DASH, alert: false }
    if (flags.lost_in_hole) return { label: 'Lost-in-hole', alert: true }
    if (flags.stuck_pipe) return { label: 'Stuck', alert: true }
    if (flags.fishing) return { label: 'Fishing', alert: true }
    if (flags.jarring) return { label: 'Jarring', alert: true }
    return { label: 'Clear', alert: false }
  })()

  const loadingTrend = trend == null && !trendErr

  return (
    <>
      <div className="ddmlu-ai-tabnote">AI Interpretation — cross-check, not a billing figure <AiBadge /></div>

      {!d ? (
        <div className="panel"><div className="ddmlu-empty">No AI derivation stored for this report (the derivation step is skipped on any API/parse failure).</div></div>
      ) : (
        <>
          {/* 4a — KPI tiles (selected report), each AI-badged. */}
          <div className="ddmlu-kpis">
            <Tile k="var(--amber)" label={<>BRT Hrs <AiBadge /></>} value={fmt1(cyc?.brt)} unit="hrs" size="sm" sub="Below rotary table (in hole)" />
            <Tile k="var(--blue)" label={<>ART Hrs <AiBadge /></>} value={fmt1(cyc?.art)} unit="hrs" size="sm" sub="Above rotary table (surface)" />
            <Tile k="var(--green)" label={<>Operating Hrs <AiBadge /></>} value={fmt1(cyc?.operating)} unit="hrs" size="sm" />
            <Tile k="var(--text)" label={<>Standby Hrs <AiBadge /></>} value={fmt1(cyc?.standby)} unit="hrs" size="sm" />
            <Tile k="var(--green)" label={<>Utilisation <AiBadge /></>} value={util == null ? DASH : pctNum(util)} unit="%" size="sm" sub="operating / 24h" />
            <Tile k={downhole.alert ? 'var(--red-solid)' : 'var(--green)'} label={<>Downhole Status <AiBadge /></>}
              value={downhole.alert ? <span className="ddmlu-alert">{downhole.label}</span> : downhole.label} size="sm"
              sub={has(flags?.note) ? flags.note : (downhole.alert ? '' : 'No downhole events')} />
          </div>

          {/* 4b — per-day trend charts over all reports of this contract+set. */}
          <div className="ddmlu-trend-grid">
            <Expandable>
              <TrendChart title="Operating vs Standby (per day)" subtitle={`AI-derived · ${contract} / ${set}`} points={trend} loading={loadingTrend}
                series={[{ key: 'operating', label: 'Operating', color: 'var(--green)' }, { key: 'standby', label: 'Standby', color: 'var(--amber)' }]} />
            </Expandable>
            <Expandable>
              <TrendChart title="BRT vs ART (per day)" subtitle={`AI-derived · ${contract} / ${set}`} points={trend} loading={loadingTrend}
                series={[{ key: 'brt', label: 'BRT (in hole)', color: 'var(--blue)' }, { key: 'art', label: 'ART (surface)', color: 'var(--dim)' }]} />
            </Expandable>
            <Expandable>
              <TrendChart title="Utilisation % (per day)" subtitle={`operating / 24h · ${contract} / ${set}`} points={trend} loading={loadingTrend}
                series={[{ key: 'utilisation', label: 'Utilisation', color: 'var(--green)' }]} unit="%" yMaxFixed={100} yStep={25} />
            </Expandable>
          </div>

          {/* 4c — AI interpretation: summary → per-block table → downhole events. */}
          <div className="panel ddmlu-ai-panel">
            <div className="ddmlu-ph">
              <div>
                <h3>AI Interpretation <AiBadge /></h3>
                <div className="psub">Standby vs zero is a contract-terms call.{d.block_total != null && <> · re-summed {fmt1(d.block_total)} h{d.consistent ? '' : ' ⚠ (not ~24h)'}</>}</div>
              </div>
            </div>
            <div className="ddmlu-ai-summary">{has(d.summary) ? d.summary : <span className="ddmlu-nr">— no summary</span>}</div>
            <BlockTable blocks={d.blocks || []} />
            <DownholeEvents flags={flags} />
          </div>
        </>
      )}
    </>
  )
}
