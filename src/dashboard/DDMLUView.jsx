// DDMLUView — placeholder for the Directional Drilling / Mud Logging Unit tab.
//
// No data or logic yet (a later step wires the real content, and access gating is
// handled separately once the access list is decided). Uses the shared theme-aware
// .wrap / .panel / .soon-badge styles so it matches the other tabs in light + dark.
export default function DDMLUView() {
  return (
    <div className="wrap">
      <div className="panel soon-panel">
        <h3>DD/MLU — Directional Drilling / Mud Logging Unit</h3>
        <p className="psub">Directional drilling and mud-logging data for the fleet.</p>
        <span className="soon-badge">Coming soon</span>
      </div>
    </div>
  )
}
