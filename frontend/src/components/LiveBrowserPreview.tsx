import { useEffect, useRef, useState } from 'react'
import { Eye, Lock, Maximize2, Minimize2, Monitor, Loader2, X, ExternalLink } from 'lucide-react'
import { apiUrl, proofAssetUrl } from '../config/api'

interface LiveBrowserPreviewProps {
  jobId: string | null
  isRunning: boolean
  status: string
  browserMode?: string
  fallbackScreenshot?: string | null
  onClose?: () => void
}

const POLL_INTERVAL_MS = 2000

const TERMINAL_STATUSES = new Set([
  'COMPLETED',
  'FAILED',
  'PARTIAL',
  'MANUAL_REVIEW',
  'PENDING_CREATION',
  'ROLE_NOT_FOUND',
  'APPROVAL_REQUIRED',
])

export default function LiveBrowserPreview({
  jobId,
  isRunning,
  status,
  browserMode,
  fallbackScreenshot,
  onClose,
}: LiveBrowserPreviewProps) {
  const [frameUrl, setFrameUrl] = useState<string | null>(null)
  const [lastUpdated, setLastUpdated] = useState<string | null>(null)
  const [previewUrlLabel, setPreviewUrlLabel] = useState<string>('')
  const [maskedMessage, setMaskedMessage] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string>('Waiting for live Oracle browser session...')
  const [frameCount, setFrameCount] = useState<number>(0)
  const [stopped, setStopped] = useState<boolean>(false)
  const [viewMode, setViewMode] = useState<'normal' | 'minimized' | 'maximized'>('normal')
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false)
  const [authError, setAuthError] = useState<string | null>(null)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const objectUrlRef = useRef<string | null>(null)
  const isEnded = !isRunning && TERMINAL_STATUSES.has(String(status || '').toUpperCase())

  const revokeObjectUrl = () => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current)
      objectUrlRef.current = null
    }
  }

  // Track native browser fullscreen changes (e.g. Esc key)
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement && document.fullscreenElement === containerRef.current))
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [])

  // Reset preview state when a brand-new job starts
  useEffect(() => {
    revokeObjectUrl()
    setFrameUrl(null)
    setLastUpdated(null)
    setPreviewUrlLabel('')
    setMaskedMessage(null)
    setAuthError(null)
    setFrameCount(0)
    setStopped(false)
    setStatusMessage('Waiting for live Oracle browser session...')
  }, [jobId])

  // Stop immediately when execution reaches a terminal status
  useEffect(() => {
    if (isEnded) {
      setStopped(true)
      setMaskedMessage(null)
      setStatusMessage('Execution ended — live updates stopped.')
    }
  }, [isEnded])

  // Poll live masked JPEG frames every 2 seconds while job is active
  useEffect(() => {
    if (!jobId || isEnded || stopped) return

    let cancelled = false
    let timerId: number | null = null
    let inFlight = false
    const abortCtrl = new AbortController()

    const fetchFrame = async () => {
      if (cancelled || inFlight) return
      inFlight = true
      try {
        const res = await fetch(apiUrl(`/api/remediation/oracle-live-preview/${encodeURIComponent(jobId)}`), {
          method: 'GET',
          cache: 'no-store',
          signal: abortCtrl.signal,
        })
        if (cancelled) return

        if (res.status === 401 || res.status === 403) {
          setAuthError('Unauthorized to view live browser preview. Please sign in again.')
          setStopped(true)
          return
        }

        const ct = String(res.headers.get('content-type') || '').toLowerCase()
        if (res.ok && ct.startsWith('image/')) {
          const blob = await res.blob()
          if (cancelled) return
          const nextUrl = URL.createObjectURL(blob)
          const prev = objectUrlRef.current
          objectUrlRef.current = nextUrl
          if (prev) URL.revokeObjectURL(prev)
          setFrameUrl(nextUrl)
          setMaskedMessage(null)
          setAuthError(null)
          const ts = res.headers.get('x-preview-timestamp')
          const pUrl = res.headers.get('x-preview-url') || ''
          setLastUpdated(ts ? new Date(ts).toLocaleTimeString() : new Date().toLocaleTimeString())
          setPreviewUrlLabel(pUrl)
          setFrameCount(c => c + 1)
          setStatusMessage('Live preview active')
        } else {
          const data = await res.json().catch(() => ({}))
          if (cancelled) return
          if (data?.ended) {
            setStopped(true)
            setMaskedMessage(null)
            setStatusMessage(data.message || 'Execution ended — live updates stopped.')
            return
          }
          if (data?.masked || data?.status === 'MASKED') {
            revokeObjectUrl()
            setFrameUrl(null)
            setMaskedMessage(data.message || 'Authentication screen masked for security.')
            setPreviewUrlLabel(data.url || '')
            setLastUpdated(new Date().toLocaleTimeString())
          } else if (data?.message) {
            setStatusMessage(data.message)
          }
        }
      } catch (err: unknown) {
        if (cancelled) return
        if (err instanceof DOMException && err.name === 'AbortError') return
        setStatusMessage('Reconnecting live preview...')
      } finally {
        inFlight = false
        if (!cancelled && !stopped && !isEnded) {
          timerId = window.setTimeout(fetchFrame, POLL_INTERVAL_MS)
        }
      }
    }

    void fetchFrame()

    return () => {
      cancelled = true
      abortCtrl.abort()
      if (timerId !== null) window.clearTimeout(timerId)
    }
  }, [jobId, isEnded, stopped])

  // Revoke object URL on unmount
  useEffect(() => {
    return () => { revokeObjectUrl() }
  }, [])

  const toggleFullscreen = async () => {
    const el = containerRef.current
    if (!el) return
    try {
      if (document.fullscreenElement === el) {
        await document.exitFullscreen()
      } else if (typeof el.requestFullscreen === 'function') {
        await el.requestFullscreen()
      } else {
        setViewMode(m => (m === 'maximized' ? 'normal' : 'maximized'))
      }
    } catch {
      setViewMode(m => (m === 'maximized' ? 'normal' : 'maximized'))
    }
  }

  const displaySrc = frameUrl || (stopped && fallbackScreenshot ? proofAssetUrl(fallbackScreenshot) : null)
  const isLive = Boolean(jobId && !stopped && !isEnded && !authError)

  const wrapperClass = isFullscreen
    ? 'fixed inset-0 z-[100] bg-slate-950 flex flex-col'
    : viewMode === 'maximized'
    ? 'fixed inset-4 z-[90] bg-slate-950 border border-indigo-500/80 rounded-xl shadow-2xl flex flex-col overflow-hidden'
    : 'rounded-xl border border-indigo-500/60 bg-slate-950 overflow-hidden shadow-lg'

  return (
    <div ref={containerRef} className={wrapperClass}>
      {/* Header Toolbar */}
      <div className="px-3 py-2 bg-slate-900 border-b border-slate-700/80 flex items-center justify-between gap-2 text-[11px] font-sans">
        <div className="flex items-center gap-2 min-w-0">
          <Monitor size={14} className="text-indigo-400 shrink-0" />
          <span className="font-bold text-white shrink-0">Live Browser Preview</span>
          {isLive ? (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 text-[9px] font-bold uppercase tracking-wider shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              Live · 2s
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-slate-700/80 text-slate-300 border border-slate-600 text-[9px] font-bold uppercase tracking-wider shrink-0">
              Stopped
            </span>
          )}
          {browserMode && (
            <span className="hidden sm:inline text-[9px] font-mono text-indigo-300 px-1.5 py-0.5 rounded bg-indigo-950/70 border border-indigo-800/70 shrink-0">
              {browserMode}
            </span>
          )}
          {lastUpdated && (
            <span className="hidden md:inline text-[10px] font-mono text-slate-400 truncate">
              Updated {lastUpdated}{frameCount > 0 ? ` · #${frameCount}` : ''}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setViewMode(m => (m === 'minimized' ? 'normal' : 'minimized'))}
            title={viewMode === 'minimized' ? 'Expand preview' : 'Minimize preview'}
            className="p-1 rounded hover:bg-slate-800 text-slate-300 hover:text-white transition-colors"
          >
            <Minimize2 size={13} />
          </button>
          <button
            type="button"
            onClick={() => setViewMode(m => (m === 'maximized' ? 'normal' : 'maximized'))}
            title={viewMode === 'maximized' ? 'Restore size' : 'Maximize preview'}
            className="p-1 rounded hover:bg-slate-800 text-slate-300 hover:text-white transition-colors"
          >
            <Maximize2 size={13} />
          </button>
          <button
            type="button"
            onClick={() => { void toggleFullscreen() }}
            title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen preview'}
            className="p-1 rounded hover:bg-slate-800 text-slate-300 hover:text-white transition-colors"
          >
            <ExternalLink size={13} />
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="Close preview panel"
              className="p-1 rounded hover:bg-red-900/60 text-slate-300 hover:text-red-200 transition-colors"
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Viewport */}
      {viewMode !== 'minimized' && (
        <div className={`relative bg-black flex items-center justify-center ${
          isFullscreen || viewMode === 'maximized' ? 'flex-1 min-h-0' : 'h-64 sm:h-72'
        }`}>
          {authError ? (
            <div className="text-center px-4 text-xs text-red-300 space-y-1">
              <Lock size={20} className="mx-auto text-red-400" />
              <p className="font-semibold">{authError}</p>
            </div>
          ) : maskedMessage ? (
            <div className="text-center px-6 py-4 rounded-xl bg-slate-900/90 border border-amber-500/40 text-amber-200 space-y-2 max-w-md">
              <Lock size={22} className="mx-auto text-amber-400" />
              <p className="text-xs font-bold">Sensitive Screen Masked</p>
              <p className="text-[11px] text-amber-100/80">{maskedMessage}</p>
              <p className="text-[10px] text-slate-400">Preview resumes automatically once Oracle Security Console loads.</p>
            </div>
          ) : displaySrc ? (
            <>
              <img
                src={displaySrc}
                alt="Live Oracle browser preview"
                className="w-full h-full object-contain select-none"
              />
              {previewUrlLabel && (
                <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between gap-2 pointer-events-none">
                  <span className="px-2 py-0.5 rounded bg-black/75 border border-slate-700/80 text-[9px] font-mono text-slate-300 truncate max-w-[80%]">
                    {previewUrlLabel}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-black/75 border border-emerald-700/60 text-[9px] font-mono text-emerald-300 shrink-0 flex items-center gap-1">
                    <Eye size={10} /> Masked
                  </span>
                </div>
              )}
            </>
          ) : (
            <div className="text-center px-4 text-xs text-slate-400 space-y-2">
              {isLive ? (
                <Loader2 size={20} className="mx-auto animate-spin text-indigo-400" />
              ) : (
                <Monitor size={20} className="mx-auto text-slate-500" />
              )}
              <p>{statusMessage}</p>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
