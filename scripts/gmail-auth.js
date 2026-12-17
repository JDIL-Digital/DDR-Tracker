// scripts/gmail-auth.js
//
// HEADLESS Gmail auth for the background pipeline. Builds an OAuth2 client from a
// PRE-GENERATED refresh token + the app's client_id/client_secret and lets
// googleapis auto-refresh access tokens on demand — NO browser, NO loopback
// server, NO google-token.json.
//
// Config resolution (env / Replit Secrets first, local files as dev fallback):
//   refresh token : GMAIL_REFRESH_TOKEN  ->  gmail-refresh-token.json (git-ignored)
//   client id/sec : GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET  ->  google-credentials.json
//
// On Replit (headless), set GMAIL_REFRESH_TOKEN (already done) and, if
// google-credentials.json isn't present there, also GMAIL_CLIENT_ID +
// GMAIL_CLIENT_SECRET. Locally, the git-ignored files cover both.
//
// Scope is gmail.readonly (the refresh token was minted read-only). This module
// does not itself request scopes — it reuses whatever the refresh token carries.

import { readFileSync, existsSync } from 'node:fs'
import { google } from 'googleapis'

const CRED_PATH = 'google-credentials.json'
const TOKEN_FILE = 'gmail-refresh-token.json'

// Minimal .env.local loader so local dev can also supply GMAIL_* via .env.local.
// Only fills vars that aren't already set (Replit Secrets / real env win).
function loadEnvLocal() {
  if (process.env.GMAIL_REFRESH_TOKEN && process.env.GMAIL_CLIENT_ID && process.env.GMAIL_CLIENT_SECRET) return
  try {
    const text = readFileSync('.env.local', 'utf8')
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq === -1) continue
      const key = line.slice(0, eq).trim()
      const val = line.slice(eq + 1).trim()
      if (!(key in process.env)) process.env[key] = val
    }
  } catch { /* no .env.local — fine */ }
}

// client_id / client_secret: env first, then the Desktop-client JSON (dev).
function resolveClientCreds() {
  let id = process.env.GMAIL_CLIENT_ID
  let secret = process.env.GMAIL_CLIENT_SECRET
  if ((!id || !secret) && existsSync(CRED_PATH)) {
    const cred = JSON.parse(readFileSync(CRED_PATH, 'utf8'))
    const conf = cred.installed || cred.web || {}
    id = id || conf.client_id
    secret = secret || conf.client_secret
  }
  if (!id || !secret) {
    throw new Error('Missing OAuth client id/secret. Set GMAIL_CLIENT_ID + GMAIL_CLIENT_SECRET (Replit Secrets) or provide google-credentials.json.')
  }
  return { id, secret }
}

// refresh token: env first, then the git-ignored local file (dev).
function resolveRefreshToken() {
  let rt = process.env.GMAIL_REFRESH_TOKEN
  if (!rt && existsSync(TOKEN_FILE)) {
    try { rt = JSON.parse(readFileSync(TOKEN_FILE, 'utf8')).refresh_token } catch { /* ignore */ }
  }
  if (!rt) {
    throw new Error(`Missing GMAIL_REFRESH_TOKEN (env / Replit Secrets) and no ${TOKEN_FILE} for dev. Run: node scripts/gmail-generate-refresh-token.js`)
  }
  return rt
}

// An authenticated OAuth2 client. googleapis auto-exchanges the refresh token for
// fresh access tokens as requests are made — no interactive step.
export function getGmailAuth() {
  loadEnvLocal()
  const { id, secret } = resolveClientCreds()
  const refresh_token = resolveRefreshToken()
  const client = new google.auth.OAuth2(id, secret) // no redirect_uri needed for refresh-token grants
  client.setCredentials({ refresh_token })
  return client
}

// A ready-to-use Gmail API client (headless).
export function getGmailClient() {
  return google.gmail({ version: 'v1', auth: getGmailAuth() })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Is this error a Gmail rate-limit or a transient (5xx) one worth retrying?
// Covers HTTP 429, reason rateLimitExceeded / userRateLimitExceeded, 5xx /
// backendError / internalError, and a caller-set `err.retryable` flag. A real
// error (401 / 403-notRate / 404 / malformed request) returns false — never retried.
export function isGmailRetryable(err) {
  if (!err) return false
  if (err.retryable === true) return true
  const status = Number(err.code ?? err.status ?? err.response?.status)
  if (status === 429) return true
  if (status >= 500 && status <= 599) return true
  const reasons = [
    ...(Array.isArray(err.errors) ? err.errors : []),
    ...(Array.isArray(err.response?.data?.error?.errors) ? err.response.data.error.errors : []),
  ].map((e) => String(e?.reason || ''))
  if (reasons.some((r) => /rateLimitExceeded|userRateLimitExceeded|backendError|internalError/i.test(r))) return true
  const msg = String(err.message || '')
  if (/rate limit|quota exceeded|user rate limit|units per minute|too many requests|\b429\b/i.test(msg)) return true
  return false
}

// Run a Gmail API call with EXPONENTIAL BACKOFF + FULL JITTER, retrying ONLY
// rate-limit / transient errors (per isGmailRetryable). Full jitter: each wait is
// random(0, min(cap, base * 2^attempt)). After maxAttempts (or on a non-retryable
// error) it rethrows the REAL error so the caller can surface it. Shared by the
// ddmlu / dmr / ddr pipelines so all three ride out the per-minute quota.
export async function withGmailRetry(fn, { base = 1000, cap = 32000, maxAttempts = 6, label = 'gmail' } = {}) {
  let lastErr
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn()
    } catch (e) {
      lastErr = e
      if (!isGmailRetryable(e) || attempt === maxAttempts - 1) throw e
      const wait = Math.floor(Math.random() * Math.min(cap, base * 2 ** attempt)) // full jitter
      console.warn(`[gmail-retry] ${label}: rate-limited/transient (attempt ${attempt + 1}/${maxAttempts}), backing off ${wait}ms — ${String(e.message || e).slice(0, 120)}`)
      await sleep(wait)
    }
  }
  throw lastErr
}

// Fetch ONE message (format:full) via withGmailRetry. Treats BOTH a rate-limit/5xx
// error AND a degraded/empty response (no payload) as retryable — the simulated
// inbox intermittently returns payload-less responses under bulk sequential scans,
// which silently produced "0 matched". Rethrows the real error after all attempts
// so the caller can COUNT the failure (never silently drop a message).
export async function getMessageFull(gmail, id) {
  return withGmailRetry(async () => {
    const msg = await gmail.users.messages.get({ userId: 'me', id, format: 'full' })
    if (!msg?.data?.payload) { const e = new Error('empty/degraded response (no payload)'); e.retryable = true; throw e }
    return msg
  }, { label: `messages.get(${id})` })
}
