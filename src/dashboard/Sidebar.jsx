import { useAuth } from '../auth/AuthProvider'

// Two-letter initials from a display name (falls back to the email local-part).
function initialsOf(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return '—'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

// Build provenance, inlined at build time by vite.config.js `define`.
const COMMIT_SHA = typeof __COMMIT_SHA__ !== 'undefined' ? __COMMIT_SHA__ : 'unknown'
const COMMIT_SHORT = typeof __COMMIT_SHORT__ !== 'undefined' ? __COMMIT_SHORT__ : 'unknown'
const BUILD_TIME = typeof __BUILD_TIME__ !== 'undefined' ? __BUILD_TIME__ : ''
const COMMIT_URL = COMMIT_SHA !== 'unknown'
  ? `https://github.com/JDIL-Digital/DDR-Tracker/commit/${COMMIT_SHA}`
  : null

// Small always-visible "which commit is live" stamp. Short SHA links to the
// exact GitHub commit; hover shows the full SHA + build timestamp.
function BuildStamp() {
  const title = `commit ${COMMIT_SHA}${BUILD_TIME ? ` · built ${BUILD_TIME}` : ''}`
  return (
    <div className="build-stamp" title={title}>
      <span>build</span>
      {COMMIT_URL ? (
        <a href={COMMIT_URL} target="_blank" rel="noreferrer" className="mono">{COMMIT_SHORT}</a>
      ) : (
        <span className="mono">{COMMIT_SHORT}</span>
      )}
    </div>
  )
}

// Sidebar — brand, nav, user. The nav items switch the active page; the user
// block shows the signed-in Google account and a sign-out action.
export default function Sidebar({ active = 'fleet', onNavigate = () => {} }) {
  const { user, signOut } = useAuth()
  const meta = user?.user_metadata || {}
  const email = user?.email || ''
  const fullName = meta.full_name || meta.name || email.split('@')[0] || 'Signed in'
  const initials = initialsOf(meta.full_name || meta.name || email)

  const nav = (view) => (e) => {
    e.preventDefault()
    onNavigate(view)
  }
  return (
    <aside className="side">
      <div className="brand">
        {/* Logo plate: fixed white backing so the official Jindal logo (an
            opaque JPG on white) renders cleanly in both dark and light modes.
            The logo image itself is unaltered. */}
        <div className="logo-plate">
          <img className="logo-img" src="/Jindal%20Logo.jpg" alt="Jindal Drilling &amp; Industries Ltd." />
        </div>
        <div className="app-name wordmark">JDIL ORBIT</div>
      </div>
      <nav className="nav">
        <a className={active === 'fleet' ? 'on' : ''} href="#" onClick={nav('fleet')}>
          <svg viewBox="0 0 24 24"><path d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" /></svg>
          Fleet
        </a>
        <a className={active === 'analytics' ? 'on' : ''} href="#" onClick={nav('analytics')}>
          <svg viewBox="0 0 24 24"><path d="M3 3v18h18M18.7 8l-5.1 5.2-2.8-2.8L7 14.3" /></svg>
          Analytics
        </a>
        <a className={active === 'reports' ? 'on' : ''} href="#" onClick={nav('reports')}>
          <svg viewBox="0 0 24 24"><path d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.6L19 8.4V19a2 2 0 01-2 2z" /></svg>
          Reports
        </a>
        <a className={active === 'maintenance' ? 'on' : ''} href="#" onClick={nav('maintenance')}>
          <svg viewBox="0 0 24 24"><path d="M14.7 6.3a4 4 0 00-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 005.4-5.4l-2.6 2.6-2.4-.6-.6-2.4 2.6-2.6z" /></svg>
          Maintenance
        </a>
        <a className={active === 'opex' ? 'on' : ''} href="#" onClick={nav('opex')}>
          <svg viewBox="0 0 24 24"><path d="M21 8V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2h14a2 2 0 002-2v-1" /><path d="M21 8h-5a2 2 0 000 4h5a1 1 0 001-1V9a1 1 0 00-1-1z" /></svg>
          OPEX
        </a>
        <a className={active === 'ddmlu' ? 'on' : ''} href="#" onClick={nav('ddmlu')}>
          <svg viewBox="0 0 24 24"><path d="M12 2v20M5 7l7-5 7 5M5 7v10l7 5 7-5V7M5 12l7 4 7-4" /></svg>
          DD/MLU
        </a>
        <a className={active === 'settings' ? 'on' : ''} href="#" onClick={nav('settings')}>
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-2.82 1.17V21a2 2 0 11-4 0v-.09A1.65 1.65 0 007 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06A1.65 1.65 0 004.6 15H4.5a2 2 0 110-4h.09A1.65 1.65 0 006 8.6l-.06-.06a2 2 0 112.83-2.83l.06.06A1.65 1.65 0 0011 4.6V4.5a2 2 0 114 0v.09a1.65 1.65 0 001.17 2.82l.06-.06a2 2 0 112.83 2.83l-.06.06A1.65 1.65 0 0019.4 9H21a2 2 0 110 4h-.09z" /></svg>
          Settings
        </a>
      </nav>
      <div className="user">
        <div className="av">{initials}</div>
        <div className="u-info">
          <div className="nm" title={fullName}>{fullName}</div>
          <div className="rl" title={email}>{email}</div>
        </div>
        <button
          type="button"
          className="signout"
          onClick={signOut}
          aria-label="Sign out"
          title="Sign out"
        >
          <svg viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" /></svg>
        </button>
      </div>
      <BuildStamp />
    </aside>
  )
}
