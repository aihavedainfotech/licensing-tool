/**
 * Centralized backend API configuration & session-authenticated fetch helper.
 *
 * - Reads `import.meta.env.VITE_API_URL` (e.g. `https://licensing-tool.onrender.com`).
 * - Falls back to `http://localhost:3001` ONLY in development (`import.meta.env.DEV`).
 * - Never embeds any permanent secret (`API_AUTH_TOKEN`, admin password, etc.).
 * - Uses short-lived opaque session tokens obtained via `POST /api/auth/login`.
 */

const SESSION_TOKEN_KEY = 'lt_session_token'
const PROOF_TOKEN_KEY = 'lt_proof_token'

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

export function resolveApiBaseUrl(): string {
  const configured = normalizeBaseUrl(String(import.meta.env.VITE_API_URL || ''))
  if (configured) {
    if (!/^https?:\/\//i.test(configured)) {
      throw new Error(
        `Invalid VITE_API_URL "${configured}". Must start with http:// or https://.`
      )
    }
    return configured
  }

  if (import.meta.env.DEV) {
    return 'http://localhost:3001'
  }

  throw new Error(
    'Missing VITE_API_URL environment variable for production build. ' +
    'Set VITE_API_URL to your deployed backend URL (e.g. https://licensing-tool.onrender.com) and rebuild.'
  )
}

export const API_BASE_URL: string = resolveApiBaseUrl()

let memorySessionToken: string | null = null
let memoryProofToken: string | null = null
let unauthorizedListener: (() => void) | null = null
let fetchInterceptorInstalled = false

export function setSessionTokens(sessionToken: string | null, proofToken: string | null = null): void {
  memorySessionToken = sessionToken
  memoryProofToken = proofToken
  try {
    if (sessionToken) sessionStorage.setItem(SESSION_TOKEN_KEY, sessionToken)
    else sessionStorage.removeItem(SESSION_TOKEN_KEY)
    if (proofToken) sessionStorage.setItem(PROOF_TOKEN_KEY, proofToken)
    else sessionStorage.removeItem(PROOF_TOKEN_KEY)
  } catch { /* ignore storage errors */ }
}

export function getSessionToken(): string | null {
  if (memorySessionToken) return memorySessionToken
  try {
    const stored = sessionStorage.getItem(SESSION_TOKEN_KEY)
    if (stored) {
      memorySessionToken = stored
      return stored
    }
  } catch { /* ignore */ }
  return null
}

export function getProofToken(): string | null {
  if (memoryProofToken) return memoryProofToken
  try {
    const stored = sessionStorage.getItem(PROOF_TOKEN_KEY)
    if (stored) {
      memoryProofToken = stored
      return stored
    }
  } catch { /* ignore */ }
  return null
}

export function clearSessionTokens(): void {
  setSessionTokens(null, null)
}

export function onUnauthorized(listener: (() => void) | null): void {
  unauthorizedListener = listener
}

/** Builds a full backend API URL from a leading-slash path (e.g. `/api/health`). */
export function apiUrl(path: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`
  return `${API_BASE_URL}${cleanPath}`
}

/**
 * Builds a full URL for backend-served proof screenshots.
 * Appends a short-lived HMAC proof-only token (`?pt=...`) so `<img>` and new-tab links
 * authenticate reliably across separate Render origins even if 3rd-party cookies are blocked.
 */
export function proofAssetUrl(assetPath: string): string {
  const raw = String(assetPath || '').trim()
  if (!raw) return ''
  const full = /^https?:\/\//i.test(raw) ? raw : apiUrl(raw)
  const pt = getProofToken()
  if (!pt || !full.startsWith(API_BASE_URL)) return full
  const sep = full.includes('?') ? '&' : '?'
  return `${full}${sep}pt=${encodeURIComponent(pt)}`
}

/**
 * Installs a narrowly scoped `window.fetch` wrapper that attaches the session
 * Bearer token and `credentials: 'include'` EXCLUSIVELY to requests targeting `API_BASE_URL`.
 * Never leaks tokens to third-party/external URLs.
 */
export function installAuthenticatedFetch(): void {
  if (fetchInterceptorInstalled || typeof window === 'undefined') return
  fetchInterceptorInstalled = true
  const nativeFetch = window.fetch.bind(window)

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const reqUrl = typeof input === 'string'
      ? input
      : (input instanceof URL ? input.toString() : input.url)
    const isBackendCall = reqUrl === API_BASE_URL || reqUrl.startsWith(`${API_BASE_URL}/`)
    if (!isBackendCall) {
      return nativeFetch(input, init)
    }

    const token = getSessionToken()
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined))
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`)
    }

    const resp = await nativeFetch(input, {
      ...init,
      headers,
      credentials: 'include',
    })

    const isAuthEndpoint = reqUrl.includes('/api/auth/login') || reqUrl.includes('/api/auth/me') || reqUrl.includes('/api/auth/logout')
    if (resp.status === 401 && !isAuthEndpoint) {
      clearSessionTokens()
      if (unauthorizedListener) unauthorizedListener()
    }
    return resp
  }
}
