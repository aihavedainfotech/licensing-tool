import { useEffect, useState } from 'react'
import type { ReactNode, FormEvent } from 'react'
import { Lock, Loader2, LogOut, ShieldCheck, AlertCircle } from 'lucide-react'
import { apiUrl, clearSessionTokens, getSessionToken, onUnauthorized, setSessionTokens } from '../config/api'

interface AuthUser {
  username: string
  role: string
}

export default function AuthGate({ children }: { children: ReactNode }) {
  const [checking, setChecking] = useState(true)
  const [authRequired, setAuthRequired] = useState(false)
  const [authenticated, setAuthenticated] = useState(false)
  const [user, setUser] = useState<AuthUser | null>(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const checkSession = async () => {
    setChecking(true)
    setError(null)
    try {
      const res = await fetch(apiUrl('/api/auth/me'))
      const data = await res.json().catch(() => ({}))
      if (res.status === 503) {
        setAuthRequired(true)
        setAuthenticated(false)
        setError(data.error || 'Backend authentication is not configured.')
        return
      }
      setAuthRequired(Boolean(data.authRequired))
      if (data.authenticated) {
        setAuthenticated(true)
        setUser(data.user || null)
        if (data.proofToken) {
          setSessionTokens(getSessionToken(), data.proofToken)
        }
      } else {
        clearSessionTokens()
        setAuthenticated(false)
        setUser(null)
      }
    } catch {
      setError('Could not reach backend authentication endpoint.')
      setAuthRequired(true)
      setAuthenticated(false)
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    onUnauthorized(() => {
      setAuthenticated(false)
      setUser(null)
      setAuthRequired(true)
      setError('Your session has expired. Please sign in again.')
    })
    checkSession()
    return () => onUnauthorized(null)
  }, [])

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault()
    setSubmitting(true)
    setError(null)
    try {
      const res = await fetch(apiUrl('/api/auth/login'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username.trim(), password }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.authenticated || !data.token) {
        setError(data.error || 'Invalid username or password.')
        return
      }
      setSessionTokens(data.token, data.proofToken || null)
      setAuthenticated(true)
      setUser(data.user || null)
      setPassword('')
    } catch {
      setError('Network error while signing in. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleLogout = async () => {
    try {
      await fetch(apiUrl('/api/auth/logout'), { method: 'POST' })
    } catch { /* ignore */ }
    clearSessionTokens()
    setAuthenticated(false)
    setUser(null)
  }

  if (checking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-slate-200">
        <div className="flex items-center gap-2 text-sm">
          <Loader2 size={18} className="animate-spin text-blue-400" />
          <span>Verifying session…</span>
        </div>
      </div>
    )
  }

  if (authRequired && !authenticated) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 px-4">
        <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/95 p-8 shadow-2xl">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-10 h-10 rounded-xl bg-blue-600/20 border border-blue-500/40 flex items-center justify-center">
              <ShieldCheck className="text-blue-400" size={20} />
            </div>
            <div>
              <h1 className="text-lg font-bold text-white">Oracle Licensing Optimizer</h1>
              <p className="text-xs text-slate-400">Sign in to access analysis &amp; remediation</p>
            </div>
          </div>

          {error && (
            <div className="mb-4 p-3 rounded-xl border border-red-700/70 bg-red-950/60 text-red-200 text-xs flex items-start gap-2">
              <AlertCircle size={15} className="shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                Username
              </label>
              <input
                type="text"
                autoComplete="username"
                required
                value={username}
                onChange={e => setUsername(e.target.value)}
                placeholder="admin"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                Password
              </label>
              <input
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder="••••••••••••"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full flex items-center justify-center gap-2 rounded-xl bg-blue-600 hover:bg-blue-500 px-4 py-2.5 text-sm font-bold text-white transition disabled:opacity-50 cursor-pointer"
            >
              {submitting ? <Loader2 size={16} className="animate-spin" /> : <Lock size={15} />}
              {submitting ? 'Signing in…' : 'Sign In'}
            </button>
          </form>
        </div>
      </div>
    )
  }

  return (
    <>
      {children}
      {authRequired && authenticated && (
        <div className="fixed bottom-3 right-3 z-40 flex items-center gap-2 rounded-full border border-slate-300/80 bg-white/95 px-3 py-1.5 text-[11px] text-slate-700 shadow-md backdrop-blur">
          <span className="font-semibold">{user?.username || 'admin'}</span>
          <button
            type="button"
            onClick={handleLogout}
            className="flex items-center gap-1 rounded-full bg-slate-100 hover:bg-slate-200 px-2 py-0.5 font-semibold text-slate-700 cursor-pointer"
            title="Sign out"
          >
            <LogOut size={11} /> Sign out
          </button>
        </div>
      )}
    </>
  )
}
