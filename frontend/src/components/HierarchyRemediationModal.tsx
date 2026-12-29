import React, { useState, useEffect, useRef } from 'react'
import type { RoleHierarchyRow } from '../types'
import EssentialExecutionSteps, { getDeduplicatedLogs } from './EssentialExecutionSteps'
import { apiUrl, proofAssetUrl } from '../config/api'
import {
  X, Shield, AlertTriangle, CheckCircle2, Check,
  ChevronRight, User, ArrowRight, Terminal,
  RefreshCw, Zap, Loader2, ExternalLink,
  GitBranch, Layers, Info, ChevronDown, ChevronUp, Circle
} from 'lucide-react'

// ─── Types ────────────────────────────────────────────────────────────────────

interface CostlyPrivilegeConfig {
  privilegeName: string
  privilegeCode: string
  freeAlternative: string
  parentServiceName: string
}

interface HierarchyStepAction {
  action: string
  parent?: string
  code?: string
  xxName?: string
  xxCode?: string
  from?: string
  to?: string
  proof?: string
  reason?: string
  grandParent?: string
  replacingService?: string
  withService?: string
  roleName?: string
  roleCode?: string
  privilege?: string
  success?: boolean
  alternate?: string
  targetFound?: boolean
  usersCount?: number
  message?: string
  user?: string
}

interface HierarchyStep {
  step: number
  privilege: string
  freeAlternative: string
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED' | 'SKIPPED' | 'PARTIAL'
  actions: HierarchyStepAction[]
  error?: string
}

interface HierarchyRemediationModalProps {
  isOpen: boolean
  onClose: () => void
  serviceName: string
  targetRoleName: string
  targetRoleCode?: string
  targetRoleType?: string
  hierarchyRows?: RoleHierarchyRow[]
  targetUsername?: string
  costlyPrivileges: CostlyPrivilegeConfig[]
  onApplySimulation?: (data: { savedLicenses: number; employeeName: string }) => void
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const STATUS_COLOR: Record<string, string> = {
  PENDING:    '#94a3b8',
  IN_PROGRESS:'#f59e0b',
  COMPLETED:  '#10b981',
  FAILED:     '#ef4444',
  SKIPPED:    '#6b7280',
  PARTIAL:    '#f97316'
}

function StatusIcon({ status }: { status: string }) {
  if (status === 'IN_PROGRESS') return <Loader2 size={13} className="animate-spin text-amber-500" />
  if (status === 'COMPLETED')   return <CheckCircle2 size={13} className="text-emerald-500" />
  if (status === 'FAILED')      return <AlertTriangle size={13} className="text-red-500" />
  if (status === 'PARTIAL')     return <AlertTriangle size={13} className="text-orange-500" />
  return <Circle size={13} className="text-slate-400" />
}

function ActionBadge({ action }: { action: string }) {
  const labels: Record<string, { color: string; label: string }> = {
    FOUND_PARENT:         { color: '#3b82f6', label: '🔍 Immediate Parent Found' },
    EXPAND_TOWARDS_USERS: { color: '#06b6d4', label: '👥 Expand Toward Users' },
    ROLE_SEARCHED:        { color: '#6366f1', label: '🔎 Role Code Search' },
    COPY_STARTED:         { color: '#8b5cf6', label: '📋 Role Cloned (XX_)' },
    PRIVILEGE_REMOVED:    { color: '#ef4444', label: '🗑 Costly Priv Stripped' },
    ALTERNATE_ADDED:      { color: '#10b981', label: '➕ Free Alt Added' },
    VERIFIED:             { color: '#059669', label: '✅ Verified in Oracle' },
    DIRECT_SWAP:          { color: '#10b981', label: '↔ Direct User Swap' },
    INHERITED:            { color: '#f59e0b', label: '⛓ Inherited → Recurse Parent' },
    MAX_RECURSION:        { color: '#eab308', label: '⚠ Max Depth' },
    CLONED:               { color: '#8b5cf6', label: '📋 XX_ Cloned' },
    GRANDPARENT_CLONED:   { color: '#8b5cf6', label: '📋 Parent Cloned' },
    INHERITED_SWAP:       { color: '#10b981', label: '↔ Inherited Swap' },
    SKIP:                 { color: '#6b7280', label: '⏭ Skipped' }
  }
  const cfg = labels[action] || { color: '#6b7280', label: action }
  return (
    <span
      className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full"
      style={{ background: cfg.color + '18', color: cfg.color, border: `1px solid ${cfg.color}40` }}
    >
      {cfg.label}
    </span>
  )
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function HierarchyRemediationModal({
  isOpen, onClose,
  serviceName, targetRoleName,
  targetRoleCode = '', targetRoleType = '', hierarchyRows = [],
  targetUsername = '',
  costlyPrivileges,
  onApplySimulation
}: HierarchyRemediationModalProps) {

  const [privileges, setPrivileges]       = useState<CostlyPrivilegeConfig[]>(costlyPrivileges)
  const [oracleEnvConfig, setOracleEnvConfig] = useState<{ configured: boolean; host: string | null; username: string | null; readOnlyMode?: boolean; liveModificationsEnabled?: boolean } | null>(null)
  const buildDefaultRoleCode = (origCode?: string, fallbackName?: string) => {
    const rawOriginal = String(origCode || fallbackName || 'ROLE')
      .trim()
      .toUpperCase()
      .replace(/^ORA_/, '')
      .replace(/[^A-Z0-9_]/g, '_')
      .replace(/_+/g, '_')
      .replace(/_+$/, '') || 'ROLE'
    const alreadyXx = rawOriginal.startsWith('XX_')
    const base = rawOriginal.replace(/^XX_/, '').replace(/_+$/, '') || 'ROLE'
    if (alreadyXx) {
      const slug = base.slice(0, 24).replace(/_+$/, '') || 'ROLE'
      return `XX_${slug}_01`.slice(0, 30)
    }
    return `XX_${base}`.slice(0, 30).replace(/_+$/, '')
  }

  const [editableRoleName, setEditableRoleName] = useState(`XX_${targetRoleName}`)
  const [editableRoleCode, setEditableRoleCode] = useState(
    buildDefaultRoleCode(targetRoleCode, targetRoleName)
  )
  const [proposedRoleEdits, setProposedRoleEdits] = useState<Record<string, { newRoleName: string; newRoleCode: string }>>({})
  const [isHeadless, setIsHeadless]       = useState(true)
  const [isRunning, setIsRunning]         = useState(false)
  const [jobStatus, setJobStatus]         = useState('IDLE')
  const [progress, setProgress]           = useState(0)
  const [message, setMessage]             = useState('')
  const [logs, setLogs]                   = useState<string[]>([])
  const [hierarchySteps, setHierarchySteps] = useState<HierarchyStep[]>([])
  const [proofScreenshots, setProofScreenshots] = useState<string[]>([])
  const [rpaError, setRpaError]           = useState<string | null>(null)
  const [, setRpaRoleCodeMap]             = useState<Record<string, string>>({})
  const [, setRpaManualReview] = useState<Array<{ roleCode?: string; employeeLogin?: string; stage?: string; reason?: string }>>([])
  const [rpaCurrentStage, setRpaCurrentStage] = useState<string>('')
  const [rpaAssignmentMode, setRpaAssignmentMode] = useState<string>('')
  const [, setRpaCurrentHierarchy] = useState<string>('')
  const [, setRpaFinalPrivStatus] = useState<Record<string, { status: string; reason?: string }>>({})
  const [rpaUserSyncSummary, setRpaUserSyncSummary] = useState<{
    oldRoleCode?: string
    newRoleCode?: string
    attempted?: number
    resolved?: number
    assigned?: number
    verified?: number
    pending?: number
    failedCount?: number
    revoked?: number
    verifiedRevoked?: number
    mode?: string
    method?: string
    stage?: string
    phase?: string
    batchIndex?: number
    totalBatches?: number
    batchLog?: string[]
    recentAddedUsers?: string[]
    recentRevokedUsers?: string[]
    currentBatchUsers?: string[]
  } | null>(null)
  const [, setRpaUnsupportedBranches] = useState<Array<{ roleCode?: string; roleType?: string; branch?: string; affectedUsers?: number; reason?: string }>>([])
  const [rpaSavingsSummary, setRpaSavingsSummary] = useState<{ previewedLicenseSavings?: number; verifiedPrivilegeClearanceCount?: number; confirmedLicenseSavings?: number; skuEligibilityVerified?: boolean; unresolvedHigherLevelUsers?: number; unresolvedUnsupportedBranchUsers?: number; savingsStatus?: string } | null>(null)
  const [rpaVerifiedRolesCount, setRpaVerifiedRolesCount] = useState<number>(0)
  const [, setRpaJobId] = useState<string | null>(null)
  const [, setRpaCanResume] = useState<boolean>(false)
  const [aggregateImpactApproved, setAggregateImpactApproved] = useState<boolean>(false)
  const [isSimulated, setIsSimulated]     = useState(false)
  const [expandedSteps, setExpandedSteps] = useState<Set<number>>(new Set())
  const [showLogs, setShowLogs]           = useState(true)
  const [hierarchyPlan, setHierarchyPlan] = useState<any>(null)
  const [planError, setPlanError] = useState<string | null>(null)
  const [isPlanApproved, setIsPlanApproved] = useState(false)
  const [isPlanning, setIsPlanning] = useState(false)
  const [addAlternativePrivilege, setAddAlternativePrivilege] = useState<boolean>(true)
  const logsRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    fetch(apiUrl('/api/remediation/oracle-config'))
      .then(res => res.ok ? res.json() : null)
      .then(data => { if (data) setOracleEnvConfig(data) })
      .catch(() => {})
  }, [])

  const requestHierarchyPlan = async (opts?: { verifyWithOracle?: boolean; allowAbstractOverride?: boolean; editsOverride?: Record<string, { newRoleName: string; newRoleCode: string }> }) => {
    setIsPlanning(true)
    setPlanError(null)
    setIsPlanApproved(false)
    try {
      const first = privileges[0]
      const editsToSend = opts?.editsOverride || proposedRoleEdits
      const response = await fetch(apiUrl('/api/remediation/hierarchy/plan'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: hierarchyRows,
          targetRoleName,
          targetRoleCode,
          targetRoleType,
          roleCatalog: hierarchyRows.map(row => ({
            ROLE_ID: row.ROLE_ID,
            ROLE_CODE: row.ROLE_CODE,
            ROLE_NAME: row.ROLE_NAME,
            ROLE_TYPE: row.ROLE_TYPE,
            ROLE_CATEGORY: row.ROLE_CATEGORY,
          })),
          privilegeCode: first?.privilegeCode || first?.privilegeName,
          alternativePrivilege: addAlternativePrivilege ? first?.freeAlternative : '',
          addAlternativePrivilege,
          proposedRoleEdits: editsToSend,
          verifyWithOracle: Boolean(opts?.verifyWithOracle),
          allowAbstractRoles: true,
          allowAggregatePrivilegeRemoval: false,
          maxImmediateParents: 1,
          approvedAssignedRoleCodes: [],
          approvedEmployeeLogins: targetUsername ? [targetUsername] : [],
        })
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not generate hierarchy plan.')
      setHierarchyPlan(result)
      if (Array.isArray(result.proposedRoles)) {
        setProposedRoleEdits(prev => {
          const next = { ...prev }
          for (const pr of result.proposedRoles) {
            if (!next[pr.originalRoleCode]) {
              next[pr.originalRoleCode] = { newRoleName: pr.newRoleName, newRoleCode: pr.newRoleCode }
            }
          }
          return next
        })
      }
    } catch (error: any) {
      setPlanError(error.message || 'Could not generate hierarchy plan.')
    } finally {
      setIsPlanning(false)
    }
  }

  const approveHierarchyPlan = async () => {
    if (!hierarchyPlan?.planId) return
    setPlanError(null)
    try {
      const assignedRoles = [...new Set((hierarchyPlan.selectedPaths || []).map((p: any) => p.assignedRoleCode).filter(Boolean))]
      const aggItems = ((hierarchyPlan.manualReview || []) as any[]).filter((m: any) => m && m.roleType === 'AGGREGATE_PRIVILEGE')
      const aggImpacts = hierarchyPlan.aggregatePrivilegeImpacts || {}
      const allowAgg = aggItems.length > 0 && aggregateImpactApproved
      const approvedAggCodes = allowAgg ? aggItems.map((m: any) => m.roleCode).filter(Boolean) : []
      const aggBindings = allowAgg
        ? aggItems.flatMap((m: any) => {
            const bundled = Array.isArray(m.bundledPrivileges) ? m.bundledPrivileges : (Array.isArray(aggImpacts[m.roleCode]?.bundledPrivileges) ? aggImpacts[m.roleCode].bundledPrivileges : [])
            return (m.discoveredParentRoles || []).map((parentRoleCode: string) => ({
              approved: true,
              parentRoleCode,
              aggregateRoleCode: m.roleCode,
              bundledPrivileges: bundled,
            }))
          })
        : []
      const response = await fetch(apiUrl(`/api/remediation/hierarchy/plan/${hierarchyPlan.planId}/approve`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approved: true,
          addAlternativePrivilege,
          approvedAssignedRoleCodes: assignedRoles,
          approvedEmployeeLogins: targetUsername ? [targetUsername] : [],
          allowAbstractRoles: true,
          allowAggregatePrivilegeRemoval: allowAgg,
          approvedAggregatePrivileges: approvedAggCodes,
          aggregateApprovalBindings: aggBindings,
          proposedRoleEdits,
        })
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Plan approval was rejected.')
      setHierarchyPlan(result)
      setIsPlanApproved(true)
    } catch (error: any) {
      setPlanError(error.message || 'Plan approval was rejected.')
    }
  }

  useEffect(() => {
    if (!isRunning) {
      setPrivileges(costlyPrivileges)
      setEditableRoleName(`XX_${targetRoleName}`)
      setEditableRoleCode(buildDefaultRoleCode(targetRoleCode, targetRoleName))
    }
  }, [costlyPrivileges, targetRoleName, isRunning])

  useEffect(() => {
    if (logsRef.current) logsRef.current.scrollTop = logsRef.current.scrollHeight
  }, [logs])

  useEffect(() => {
    if (isOpen) void requestHierarchyPlan()
  }, [isOpen, targetRoleName, targetRoleCode, targetRoleType, hierarchyRows, privileges])

  if (!isOpen) return null

  const handleLaunch = async () => {
    if (!hierarchyPlan?.planId || !isPlanApproved || hierarchyPlan.status !== 'READY') {
      setRpaError('Approve a validated READY hierarchy plan before launching RPA execution.')
      return
    }
    setIsRunning(true)
    setJobStatus('INITIALIZING')
    setProgress(2)
    setMessage('Connecting to Oracle Fusion Cloud...')
    setRpaError(null)
    setRpaUserSyncSummary(null)
    setRpaRoleCodeMap({})
    setRpaManualReview([])
    setRpaCurrentStage('')
    setRpaAssignmentMode('')
    setRpaCurrentHierarchy('')
    setRpaFinalPrivStatus({})
    setRpaUnsupportedBranches([])
    setRpaSavingsSummary(null)
    setRpaVerifiedRolesCount(0)
    setRpaJobId(null)
    setRpaCanResume(false)
    setProofScreenshots([])
    setHierarchySteps(privileges.map((p, i) => ({
      step: i + 1,
      privilege: p.privilegeName,
      freeAlternative: p.freeAlternative,
      status: 'PENDING',
      actions: []
    })))
    setLogs([
      `[${new Date().toLocaleTimeString()}] Initiating validated bottom-up hierarchy remediation (${hierarchyPlan.planId})...`,
      `[${new Date().toLocaleTimeString()}] Target User: ${targetUsername || '(All approved)'}`,
      `[${new Date().toLocaleTimeString()}] Roles in sequence: ${(hierarchyPlan.proposedRoles || []).map((r: any) => `${r.originalRoleCode} → ${r.newRoleCode}`).join(' | ')}`,
      `[${new Date().toLocaleTimeString()}] Costly Privileges (${privileges.length}): ${privileges.map(p => p.privilegeName).join(', ')}`
    ])

    try {
      const res = await fetch(apiUrl(`/api/remediation/hierarchy/plan/${hierarchyPlan.planId}/execute`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          headless: isHeadless
        })
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to start hierarchy remediation.')
      setRpaJobId(data.jobId || null)

      const pollTimer = setInterval(async () => {
        try {
          const s = await (await fetch(apiUrl(`/api/remediation/oracle-status/${data.jobId}`))).json()
          setJobStatus(s.status || 'RUNNING')
          setProgress(s.progress || 0)
          setMessage(s.message || '')
          if (s.logs)             setLogs(s.logs)
          if (s.hierarchySteps)   setHierarchySteps(s.hierarchySteps)
          if (s.proofScreenshots) setProofScreenshots(s.proofScreenshots)
          if (s.userSyncSummary)  setRpaUserSyncSummary(s.userSyncSummary)
          if (s.roleCodeMap)      setRpaRoleCodeMap(s.roleCodeMap)
          if (Array.isArray(s.manualReview)) setRpaManualReview(s.manualReview)
          if (Array.isArray(s.unsupportedBranches)) setRpaUnsupportedBranches(s.unsupportedBranches)
          if (s.savingsSummary)   setRpaSavingsSummary(s.savingsSummary)
          setRpaCanResume(Boolean(s.canResume))
          if (typeof s.verifiedRolesCount === 'number') setRpaVerifiedRolesCount(s.verifiedRolesCount)
          if (s.currentStage)     setRpaCurrentStage(s.currentStage)
          if (s.assignmentMode)   setRpaAssignmentMode(s.assignmentMode)
          if (s.currentHierarchy) setRpaCurrentHierarchy(s.currentHierarchy)
          if (s.finalPrivilegeVerification) setRpaFinalPrivStatus(s.finalPrivilegeVerification)
          if (['COMPLETED', 'FAILED', 'PARTIAL', 'ROLE_NOT_FOUND', 'MANUAL_REVIEW', 'BLOCKED', 'APPROVAL_REQUIRED', 'SELECTION_REQUIRED', 'PENDING_CREATION'].includes(s.status)) {
            clearInterval(pollTimer)
            setIsRunning(false)
            setJobStatus(s.status)
            if (['FAILED', 'ROLE_NOT_FOUND', 'MANUAL_REVIEW', 'BLOCKED', 'APPROVAL_REQUIRED', 'SELECTION_REQUIRED', 'PENDING_CREATION'].includes(s.status)) setRpaError(s.error || s.message)
          }
        } catch { /* ignore */ }
      }, 1500)
    } catch (err: any) {
      setIsRunning(false)
      setJobStatus('FAILED')
      setRpaError(err.message)
    }
  }

  const toggleStep = (i: number) => {
    setExpandedSteps(prev => {
      const next = new Set(prev)
      if (next.has(i)) {
        next.delete(i)
      } else {
        next.add(i)
      }
      return next
    })
  }

  const isCompleted   = jobStatus === 'COMPLETED'
  const isFailed      = jobStatus === 'FAILED'
  const completedCount = hierarchySteps.filter(s => s.status === 'COMPLETED').length

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-in fade-in duration-200">
      <div
        className="relative w-full max-w-4xl max-h-[96vh] flex flex-col rounded-2xl shadow-2xl overflow-hidden border"
        style={{ background: 'var(--theme-bg-card,#ffffff)', borderColor: 'var(--theme-border,#e2e8f0)', color: 'var(--theme-text-main,#0f172a)' }}
      >
        {/* HEADER */}
        <div className="px-6 py-4 flex items-center justify-between border-b shrink-0"
          style={{ borderColor: 'var(--theme-border)', background: 'linear-gradient(135deg,rgba(139,92,246,0.08),rgba(30,58,138,0.03))' }}>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-violet-600 to-indigo-600 flex items-center justify-center shadow-md">
              <GitBranch size={20} className="text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wider bg-violet-100 text-violet-700">
                  One-Level Immediate-Parent Remediation
                </span>
                <span className="text-[10px] font-semibold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-full border border-indigo-200">
                  {privileges.length} Costly Privilege{privileges.length !== 1 ? 's' : ''} → Free Alternatives
                </span>
              </div>
              <h2 className="text-sm font-bold text-gray-900 mt-0.5">
                Hierarchy-Aware Remediation for <span className="text-violet-700">{targetUsername}</span>
              </h2>
            </div>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors">
            <X size={18} />
          </button>
        </div>

        {/* BODY */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">

          {/* Role chain diagram */}
          <div className="p-4 rounded-xl border bg-slate-50 space-y-2.5">
            <div className="text-[10px] font-bold text-slate-600 uppercase tracking-wider flex items-center gap-2">
              <Layers size={12} /> Oracle Role Inheritance Chain
            </div>
            <div className="flex items-center gap-2 flex-wrap text-[11px] font-semibold">
              {[
                { icon: <User size={11} className="text-violet-500" />, label: targetUsername, border: 'border-violet-200', text: 'text-violet-800' },
                { icon: <Shield size={11} className="text-indigo-500" />, label: targetRoleName, border: 'border-indigo-200', text: 'text-indigo-800' },
                { icon: <Layers size={11} className="text-blue-500" />, label: serviceName, border: 'border-blue-200', text: 'text-blue-800' },
              ].map((item, i, arr) => (
                <React.Fragment key={i}>
                  <div className={`px-3 py-1.5 rounded-lg bg-white border shadow-sm flex items-center gap-1.5 ${item.border} ${item.text}`}>
                    {item.icon} {item.label}
                  </div>
                  {i < arr.length - 1 && <ChevronRight size={14} className="text-slate-300" />}
                </React.Fragment>
              ))}
              <ChevronRight size={14} className="text-slate-300" />
              <div className="px-3 py-1.5 rounded-lg bg-red-50 border border-red-200 text-red-800 flex items-center gap-1.5">
                <AlertTriangle size={11} className="text-red-500" />
                {privileges.length} costly privilege{privileges.length !== 1 ? 's' : ''}
              </div>
            </div>
            <div className="text-[10px] text-slate-500 flex items-start gap-1.5">
              <Info size={11} className="shrink-0 mt-0.5 text-indigo-400" />
              Optimizes the granting role and updates its immediate parent (one level only).
            </div>
          </div>

          {/* Editable Custom Role Name & Code */}
          <div className="p-4 rounded-xl border bg-slate-50 space-y-2.5">
            <div className="text-[10px] font-bold text-slate-600 uppercase tracking-wider flex items-center justify-between">
              <span className="flex items-center gap-2"><Shield size={12} className="text-violet-600" /> Custom Cloned Role Configuration</span>
              <span className={`text-[9px] font-mono font-bold px-2 py-0.5 rounded ${
                editableRoleCode.length > 30 ? 'bg-red-100 text-red-700 border border-red-200' : 'bg-violet-100 text-violet-700 border border-violet-200'
              }`}>
                Code: {editableRoleCode.length}/30 chars
              </span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-[10px] font-bold text-blue-700 block">Custom Role Name (Displayed in Oracle)</label>
                <input
                  type="text"
                  value={editableRoleName}
                  disabled={isRunning}
                  onChange={e => {
                    const val = e.target.value;
                    setEditableRoleName(val);
                  }}
                  placeholder="e.g. XX_Order Entry Specialist"
                  className="w-full text-xs font-semibold p-2 rounded bg-white border border-blue-200 text-blue-950 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:opacity-60"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[10px] font-bold text-indigo-700 block">Custom Role Code (Max 30 chars)</label>
                <input
                  type="text"
                  maxLength={30}
                  value={editableRoleCode}
                  disabled={isRunning}
                  onChange={e => {
                    const val = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
                    setEditableRoleCode(val);
                  }}
                  placeholder="e.g. XX_FOM_ORDER_ENTRY_SPEC"
                  className={`w-full text-xs font-mono font-bold p-2 rounded border focus:outline-none focus:ring-1 disabled:opacity-60 ${
                    editableRoleCode.length > 30 ? 'bg-red-50 border-red-300 text-red-900 focus:ring-red-500' : 'bg-white border-indigo-200 text-indigo-900 focus:ring-indigo-500'
                  }`}
                />
              </div>
            </div>
          </div>

          {/* Editable privilege table */}
          <div className="space-y-2.5">
            <div className="text-[10px] font-bold text-slate-600 uppercase tracking-wider flex items-center gap-2">
              <AlertTriangle size={12} className="text-red-500" /> Privileges to Remediate
            </div>
            {privileges.map((p, i) => (
              <div key={i} className="p-3.5 rounded-xl border grid grid-cols-1 md:grid-cols-3 gap-3"
                style={{ borderColor: 'var(--theme-border)', background: 'var(--theme-bg-hover)' }}>
                <div className="space-y-1">
                  <label className="text-[9px] font-bold text-red-600 uppercase tracking-wider block">Costly Privilege #{i + 1}</label>
                  <input
                    type="text" value={p.privilegeName} disabled={isRunning}
                    onChange={e => setPrivileges(prev => prev.map((x, j) => j === i ? { ...x, privilegeName: e.target.value } : x))}
                    className="w-full text-[11px] font-mono font-bold px-2 py-1.5 rounded bg-red-50 border border-red-200 text-red-900 focus:outline-none focus:ring-1 focus:ring-red-400 disabled:opacity-60"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[9px] font-bold text-blue-600 uppercase tracking-wider block">Immediate Parent Service</label>
                  <input
                    type="text" value={p.parentServiceName} disabled={isRunning}
                    onChange={e => setPrivileges(prev => prev.map((x, j) => j === i ? { ...x, parentServiceName: e.target.value } : x))}
                    className="w-full text-[11px] font-medium px-2 py-1.5 rounded bg-blue-50 border border-blue-200 text-blue-900 focus:outline-none focus:ring-1 focus:ring-blue-400 disabled:opacity-60"
                  />
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-[9px] font-bold text-emerald-700 uppercase tracking-wider block">Free Alternative</label>
                    <label className="flex items-center gap-1.5 cursor-pointer text-[10px] text-emerald-800 font-semibold select-none">
                      <input
                        type="checkbox"
                        checked={addAlternativePrivilege}
                        disabled={isRunning}
                        onChange={e => setAddAlternativePrivilege(e.target.checked)}
                        className="rounded border-emerald-400 text-emerald-600 focus:ring-emerald-500 h-3.5 w-3.5"
                      />
                      <span>Add alternative</span>
                    </label>
                  </div>
                  <input
                    type="text" value={p.freeAlternative} disabled={isRunning || !addAlternativePrivilege}
                    onChange={e => setPrivileges(prev => prev.map((x, j) => j === i ? { ...x, freeAlternative: e.target.value } : x))}
                    placeholder={addAlternativePrivilege ? "Alternative privilege name/code" : "Optional — unselected (strip only)"}
                    className="w-full text-[11px] font-medium px-2 py-1.5 rounded bg-emerald-50 border border-emerald-300 text-emerald-900 focus:outline-none focus:ring-1 focus:ring-emerald-400 disabled:opacity-60"
                  />
                </div>
              </div>
            ))}
          </div>

          {/* Hierarchy plan preview */}
          <section className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-black uppercase tracking-wide text-indigo-950">Hierarchy Remediation Preview</div>
                <div className="text-[11px] text-indigo-800">Original role code: <code className="font-bold">{targetRoleCode || 'Missing exact Oracle role code'}</code></div>
              </div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => void requestHierarchyPlan({ verifyWithOracle: true })} disabled={isPlanning}
                  className="rounded-lg border border-indigo-300 bg-indigo-600 px-3 py-1.5 text-[10px] font-bold text-white hover:bg-indigo-700 disabled:opacity-50">
                  {isPlanning ? 'Verifying…' : 'Verify with Live Oracle'}
                </button>
                <button type="button" onClick={() => void requestHierarchyPlan()} disabled={isPlanning}
                  className="rounded-lg border border-indigo-200 bg-white px-3 py-1.5 text-[10px] font-bold text-indigo-800 disabled:opacity-50">
                  {isPlanning ? 'Building plan…' : 'Refresh plan'}
                </button>
              </div>
            </div>

            {planError && <div className="rounded border border-red-200 bg-red-50 p-2 text-[11px] text-red-800">{planError}</div>}
            {isPlanning && <div className="text-[11px] text-indigo-700">Validating original codes, IDs, paths, role types, assignments, and cycles…</div>}
            {hierarchyPlan && !isPlanning && (
              <>
                <div className="flex items-center gap-2 text-[10px] font-bold">
                  <span className={`rounded px-2 py-1 ${hierarchyPlan.status === 'READY' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'}`}>{hierarchyPlan.status}</span>
                  <span className="text-slate-600">{hierarchyPlan.proposedRoles?.length || 0} roles in bottom-up sequence · {hierarchyPlan.assignmentChanges?.length || 0} assignment candidates</span>
                </div>

                {/* Every Role Involved: Read-Only Source Metadata + Editable XX_ Targets */}
                {Array.isArray(hierarchyPlan.proposedRoles) && hierarchyPlan.proposedRoles.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-[9px] font-black uppercase text-slate-500">All Roles Involved (Bottom-Up Execution Sequence)</div>
                    {hierarchyPlan.proposedRoles.map((pr: any) => {
                      const edit = proposedRoleEdits[pr.originalRoleCode] || { newRoleName: pr.newRoleName, newRoleCode: pr.newRoleCode }
                      const codeTooLong = (edit.newRoleCode || '').length > 30
                      const sameAsOriginal = Boolean(pr.originalRoleCode && (edit.newRoleCode || '').trim().toUpperCase() === String(pr.originalRoleCode).trim().toUpperCase())
                      const codeInvalid = codeTooLong || sameAsOriginal
                      return (
                        <div key={pr.originalRoleCode} className="rounded-lg border bg-white p-3 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
                            <div className="flex items-center gap-2">
                              <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 font-black">Step #{pr.executionSequence || 1}</span>
                              <span className="font-bold text-slate-900">{pr.originalRoleName}</span>
                              <code className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-mono">{pr.originalRoleCode}</code>
                              {pr.originalRoleId && <code className="text-slate-400 font-mono">ID: {pr.originalRoleId}</code>}
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-800 font-bold">{pr.originalRoleType || 'UNKNOWN'}</span>
                              <span className="px-1.5 py-0.5 rounded bg-purple-50 text-purple-800 font-bold">{pr.relationshipType || 'INHERITED'}</span>
                              <span className={`px-1.5 py-0.5 rounded font-bold ${hierarchyPlan.status === 'READY' && !codeInvalid ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
                                {codeInvalid ? 'INVALID_CODE' : hierarchyPlan.status}
                              </span>
                            </div>
                          </div>
                          {(pr.childRoleCodes?.length > 0 || pr.parentRoleCodes?.length > 0) && (
                            <div className="text-[10px] text-slate-600 flex flex-wrap gap-3">
                              {pr.childRoleCodes?.length > 0 && <span>Children: <code className="font-mono">{pr.childRoleCodes.join(', ')}</code></span>}
                              {pr.parentRoleCodes?.length > 0 && <span>Parents: <code className="font-mono">{pr.parentRoleCodes.join(', ')}</code></span>}
                            </div>
                          )}
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                            <div>
                              <label className="text-[9px] font-bold uppercase text-slate-500 block mb-0.5">Proposed New Role Name (Editable)</label>
                              <input
                                type="text"
                                value={edit.newRoleName}
                                disabled={isRunning}
                                onChange={e => {
                                  const val = e.target.value
                                  setIsPlanApproved(false)
                                  setProposedRoleEdits(prev => ({
                                    ...prev,
                                    [pr.originalRoleCode]: { ...edit, newRoleName: val }
                                  }))
                                }}
                                className="w-full text-[11px] font-semibold px-2 py-1.5 rounded border border-slate-300 bg-white text-slate-900"
                              />
                            </div>
                            <div>
                              <div className="flex items-center justify-between mb-0.5">
                                <label className="text-[9px] font-bold uppercase text-slate-500">Proposed New Role Code (Editable)</label>
                                <span className={`text-[9px] font-mono font-bold ${codeTooLong ? 'text-red-600' : 'text-slate-400'}`}>{(edit.newRoleCode || '').length}/30</span>
                              </div>
                              <input
                                type="text"
                                maxLength={30}
                                value={edit.newRoleCode}
                                disabled={isRunning}
                                onChange={e => {
                                  const val = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_')
                                  setIsPlanApproved(false)
                                  setProposedRoleEdits(prev => ({
                                    ...prev,
                                    [pr.originalRoleCode]: { ...edit, newRoleCode: val }
                                  }))
                                }}
                                className={`w-full text-[11px] font-mono font-bold px-2 py-1.5 rounded border ${codeInvalid ? 'border-red-400 bg-red-50 text-red-900' : 'border-slate-300 bg-white text-slate-900'}`}
                              />
                              {sameAsOriginal && (
                                <p className="text-[10px] text-red-600 mt-0.5">Proposed role code must differ from original role code ({pr.originalRoleCode}).</p>
                              )}
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                {(hierarchyPlan.selectedPaths || []).map((path: any, index: number) => {
                  const nodes = new Map((hierarchyPlan.hierarchy?.nodes || []).map((node: any) => [node.roleCode, node]))
                  const proposed = new Map((hierarchyPlan.proposedRoles || []).map((role: any) => [role.originalRoleCode, role]))
                  return <div key={`${path.assignedRoleCode}-${index}`} className="grid gap-2 md:grid-cols-2">
                    <div className="rounded-lg border bg-white p-2.5">
                      <div className="mb-1 text-[9px] font-black uppercase text-slate-500">Original path · privilege owner → assigned role</div>
                      {path.roleCodes.map((code: string, level: number) => {
                        const node: any = nodes.get(code)
                        const isAgg = node?.roleType === 'AGGREGATE_PRIVILEGE'
                        return <div key={code} className="text-[10px] leading-5 text-slate-800 flex items-center gap-1.5 flex-wrap" style={{ paddingLeft: `${level * 12}px` }}>
                          {level > 0 ? '↳ ' : ''}<strong>{node?.roleName || code}</strong> <code className="text-slate-500">{code}</code>
                          {isAgg ? (
                            <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-purple-100 text-purple-800 border border-purple-200">⚡ AGGREGATE PRIVILEGE</span>
                          ) : (
                            <span className="text-slate-400">{node?.roleType || 'UNKNOWN'}</span>
                          )}
                        </div>
                      })}
                    </div>
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-2.5">
                      <div className="mb-1 text-[9px] font-black uppercase text-emerald-800">Proposed optimized path</div>
                      {path.roleCodes.map((code: string, level: number) => {
                        const role: any = proposed.get(code)
                        const node: any = nodes.get(code)
                        const isAgg = node?.roleType === 'AGGREGATE_PRIVILEGE'
                        const edit = proposedRoleEdits[code]
                        return <div key={code} className="text-[10px] leading-5 text-emerald-950" style={{ paddingLeft: `${level * 12}px` }}>
                          {level > 0 ? '↳ ' : ''}
                          {isAgg ? (
                            <span className="text-purple-800 font-semibold italic">↳ Unbundled (Stripped from Parent Hierarchy) [Aggregate Privilege]</span>
                          ) : (
                            <><strong>{edit?.newRoleName || role?.newRoleName || 'Manual review'}</strong> <code>{edit?.newRoleCode || role?.newRoleCode || ''}</code></>
                          )}
                        </div>
                      })}
                    </div>
                  </div>
                })}

                {hierarchyPlan.operations?.length > 0 && <div className="rounded-lg border bg-white p-2.5">
                  <div className="mb-1 text-[9px] font-black uppercase text-slate-500">Bottom-up actions</div>
                  <ol className="list-decimal space-y-0.5 pl-4 text-[10px] text-slate-700">
                    {hierarchyPlan.operations.map((op: any, i: number) => <li key={`${op.operation}-${i}`}>
                      {op.operation === 'COPY_ROLE' ? `Copy ${op.originalRoleName} (${op.originalRoleCode}) → ${op.newRoleName} (${op.newRoleCode})` :
                        op.operation === 'REMOVE_PRIVILEGE' ? `Remove ${op.privilegeCode} from ${op.roleCode}` :
                        op.operation === 'ADD_PRIVILEGE' ? `Add ${op.privilegeCode} to ${op.roleCode}` :
                        op.operation === 'REPLACE_CHILD_ROLE' ? `Replace child ${op.removeChildCode} with ${op.addChildCode} in ${op.parentNewCode}` :
                        op.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT' ? `Replace ${op.originalAssignedRoleCode} with ${op.newAssignedRoleCode} for ${op.employeeLogin}` :
                        `${op.operation} ${op.roleCode || ''}`}
                    </li>)}
                  </ol>
                </div>}

                {hierarchyPlan.validationErrors?.length > 0 && <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5">
                  <div className="text-[9px] font-black uppercase text-amber-900">Validation and manual review</div>
                  <ul className="list-disc pl-4 text-[10px] text-amber-900">{hierarchyPlan.validationErrors.map((error: string, i: number) => <li key={i}>{error}</li>)}</ul>
                </div>}
                {hierarchyPlan.manualReview?.length > 0 && <div className="rounded-lg border border-amber-200 bg-white p-2.5 text-[10px] text-amber-900">
                  {hierarchyPlan.manualReview.map((item: any, i: number) => <div key={i}>{item.roleName || item.roleCode}: {item.reason}</div>)}
                </div>}
              </>
            )}

            <div className="flex flex-wrap items-center gap-2 border-t border-indigo-200 pt-3">
              <button type="button" onClick={() => void approveHierarchyPlan()} disabled={!hierarchyPlan?.planId || (hierarchyPlan?.status !== 'READY' && hierarchyPlan?.status !== 'MANUAL_REVIEW') || isPlanApproved || isPlanning}
                className="rounded-lg bg-indigo-700 px-3 py-2 text-[10px] font-bold text-white disabled:cursor-not-allowed disabled:opacity-40">
                {isPlanApproved ? 'Plan approved for execution' : 'Approve reviewed plan'}
              </button>
              <span className="text-[10px] font-semibold text-slate-700">
                {oracleEnvConfig?.readOnlyMode
                  ? 'REMEDIATION_READ_ONLY=true is active (write operations blocked).'
                  : oracleEnvConfig?.liveModificationsEnabled
                    ? (isPlanApproved ? 'Plan approved — ready for live Oracle execution.' : 'Review and approve the plan before launching live Oracle execution.')
                    : 'Set ORACLE_LIVE_MODIFICATIONS_ENABLED=true in backend/.env to enable live Oracle writes.'}
              </span>
            </div>
          </section>

          {/* Oracle connection & launch */}
          <div className="p-4 rounded-xl border bg-gray-50 flex flex-col md:flex-row md:items-center justify-between gap-4"
            style={{ borderColor: 'var(--theme-border)' }}>
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full ${oracleEnvConfig?.liveModificationsEnabled ? 'bg-emerald-500 animate-pulse' : 'bg-amber-500'}`} />
                <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border ${
                  oracleEnvConfig?.liveModificationsEnabled
                    ? 'text-emerald-900 bg-emerald-100 border-emerald-200'
                    : 'text-amber-900 bg-amber-100 border-amber-200'
                }`}>
                  {oracleEnvConfig?.liveModificationsEnabled ? `Oracle Instance Connected (${oracleEnvConfig.host || '.env'})` : 'Live Oracle execution disabled'}
                </span>
              </div>
              <div className="text-xs text-gray-700">
                {oracleEnvConfig?.liveModificationsEnabled
                  ? `Authenticated as ${oracleEnvConfig.username || 'Oracle Admin'} — executes only approved bottom-up READY plans.`
                  : 'Approve the hierarchy plan and enable ORACLE_LIVE_MODIFICATIONS_ENABLED=true in backend/.env to run.'}
              </div>
            </div>
            <div className="flex items-center gap-3">
              <label className="flex items-center gap-2 cursor-pointer text-xs text-gray-700 bg-white px-3 py-2 rounded-lg border border-gray-200 shadow-sm">
                <input type="checkbox" checked={isHeadless} disabled={isRunning} onChange={e => setIsHeadless(e.target.checked)} className="rounded text-violet-600" />
                Headless mode
              </label>
              <button
                onClick={handleLaunch}
                disabled={isRunning || !isPlanApproved || hierarchyPlan?.status !== 'READY' || oracleEnvConfig?.liveModificationsEnabled === false}
                className="px-5 py-2.5 rounded-xl text-xs font-bold text-white bg-gradient-to-r from-violet-600 to-indigo-600 hover:opacity-95 disabled:bg-slate-400 disabled:from-slate-400 disabled:to-slate-400 disabled:cursor-not-allowed shadow-md flex items-center gap-2"
              >
                <Zap size={15} />
                {isRunning ? 'Executing Plan…' : 'Execute Approved Hierarchy Plan'}
              </button>
            </div>
          </div>

          {/* Live execution console */}
          {jobStatus !== 'IDLE' && (
            <div className="rounded-xl border border-gray-800 overflow-hidden bg-gray-900 shadow-lg">
              {/* status bar */}
              <div className="px-4 py-3 flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <span className={`w-2.5 h-2.5 rounded-full ${isRunning ? 'bg-amber-400 animate-ping' : isCompleted ? 'bg-emerald-400' : 'bg-red-400'}`} />
                  <span className="text-[11px] font-bold text-white uppercase">Execution Status:</span>
                  <span className="text-[11px] text-violet-300">{message || jobStatus}</span>
                </div>
                <span className="text-xs font-bold text-violet-400 font-mono">{progress}%</span>
              </div>
              {/* progress bar */}
              <div className="px-4 pb-3">
                <div className="w-full bg-gray-800 rounded-full h-2 border border-gray-700 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${isCompleted ? 'bg-emerald-500' : isFailed ? 'bg-red-500' : 'bg-gradient-to-r from-violet-500 to-indigo-500'}`}
                    style={{ width: `${progress}%` }}
                  />
                </div>
              </div>

              {/* Steps panel */}
              {hierarchySteps.length > 0 && (
                <div className="px-4 pb-3 space-y-2">
                  <div className="text-[10px] font-bold text-gray-400 uppercase tracking-wider flex items-center gap-1.5">
                    <GitBranch size={11} /> Per-Privilege Remediation Steps
                  </div>
                  {hierarchySteps.map((step, i) => (
                    <div key={i} className="rounded-lg bg-gray-800 border border-gray-700 overflow-hidden">
                      <button
                        onClick={() => toggleStep(i)}
                        className="w-full flex items-center justify-between px-3 py-2 text-left hover:bg-gray-700/50 transition-colors"
                      >
                        <div className="flex items-center gap-2">
                          <StatusIcon status={step.status} />
                          <span className="text-[11px] font-bold text-white truncate max-w-[220px]" title={step.privilege}>
                            #{step.step} {step.privilege}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full"
                            style={{ color: STATUS_COLOR[step.status], background: STATUS_COLOR[step.status] + '22', border: `1px solid ${STATUS_COLOR[step.status]}44` }}>
                            {step.status}
                          </span>
                          {expandedSteps.has(i) ? <ChevronUp size={13} className="text-gray-400" /> : <ChevronDown size={13} className="text-gray-400" />}
                        </div>
                      </button>
                      {expandedSteps.has(i) && (
                        <div className="px-3 pb-3 space-y-2 border-t border-gray-700 pt-2">
                          <div className="text-[10px] text-emerald-400 font-mono">
                            Free Alt: <span className="text-white">{step.freeAlternative}</span>
                          </div>
                          {step.actions.map((act, j) => (
                            <div key={j} className="flex items-start gap-2">
                              <span className="text-gray-600 text-[10px] mt-0.5">›</span>
                              <div className="space-y-0.5">
                                <ActionBadge action={act.action} />
                                {act.parent && (
                                  <div className="text-[10px] text-gray-400 font-mono">
                                    Parent Role: <span className="text-blue-300 font-semibold">{act.parent}</span>
                                    {act.code && <span className="text-gray-500 ml-1">({act.code})</span>}
                                  </div>
                                )}
                                {act.usersCount !== undefined && (
                                  <div className="text-[10px] text-gray-400 font-mono">
                                    Users with Privilege: <span className="text-amber-300 font-semibold">{act.usersCount}</span>
                                    {act.targetFound && <span className="text-emerald-400 ml-1.5">• Target user confirmed</span>}
                                  </div>
                                )}
                                {act.roleName && (
                                  <div className="text-[10px] text-gray-400 font-mono">
                                    Searched Role: <span className="text-indigo-300 font-semibold">{act.roleName}</span>
                                    {act.roleCode && <span className="text-gray-500 ml-1">({act.roleCode})</span>}
                                  </div>
                                )}
                                {act.xxName && (
                                  <div className="text-[10px] text-gray-400 font-mono">
                                    Custom Role: <span className="text-violet-300 font-semibold">{act.xxName}</span>
                                    {act.xxCode && <span className="text-gray-500 ml-1">({act.xxCode})</span>}
                                  </div>
                                )}
                                {act.privilege && (
                                  <div className="text-[10px] text-gray-400 font-mono">
                                    Stripped: <span className="text-red-400">{act.privilege}</span>
                                    {act.success && <span className="text-emerald-400 ml-1">✓</span>}
                                  </div>
                                )}
                                {act.alternate && (
                                  <div className="text-[10px] text-gray-400 font-mono">
                                    Added Alternative: <span className="text-emerald-300 font-semibold">{act.alternate}</span>
                                  </div>
                                )}
                                {act.from && act.to && (
                                  <div className="text-[10px] text-gray-400 font-mono flex items-center gap-1">
                                    <span className="text-red-400">{act.from}</span>
                                    <ArrowRight size={10} className="text-gray-500" />
                                    <span className="text-emerald-400 font-semibold">{act.to}</span>
                                    {act.user && <span className="text-gray-500 ml-1">({act.user})</span>}
                                  </div>
                                )}
                                {act.message && <div className="text-[10px] text-amber-400 font-mono">{act.message}</div>}
                                {act.reason && <div className="text-[10px] text-orange-400 font-mono">Reason: {act.reason}</div>}
                                {act.proof && (
                                  <a href={proofAssetUrl(act.proof)} target="_blank" rel="noopener noreferrer"
                                    className="text-[10px] text-blue-400 hover:text-blue-300 flex items-center gap-1 mt-0.5">
                                    <ExternalLink size={10} /> View Proof Screenshot
                                  </a>
                                )}
                              </div>
                            </div>
                          ))}
                          {step.error && (
                            <div className="text-[10px] text-red-400 font-mono p-1.5 bg-red-950/40 rounded border border-red-800">
                              ✗ {step.error}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* 11 Flow-Aware Execution Steps + compact unresolved employee summary */}
              <div className="mx-4 mb-3">
                <EssentialExecutionSteps
                  status={jobStatus}
                  currentStage={rpaCurrentStage}
                  logs={logs}
                  flowType={
                    (hierarchyPlan?.hierarchy?.nodes || []).some((n: any) => n.roleType === 'AGGREGATE_PRIVILEGE')
                      ? 'AGGREGATE_PRIVILEGE'
                      : (Boolean(hierarchyPlan?.proposedRoles && hierarchyPlan.proposedRoles.length > 1) ? 'HIERARCHY' : 'DIRECT')
                  }
                  progress={progress}
                  hasAlternativePrivilege={Boolean(addAlternativePrivilege && privileges[0]?.freeAlternative)}
                  hasImmediateParent={Boolean(hierarchyPlan?.proposedRoles && hierarchyPlan.proposedRoles.length > 1)}
                  verifiedRolesCount={rpaVerifiedRolesCount}
                  totalRolesCount={hierarchyPlan?.proposedRoles?.length || 0}
                  userSyncAssigned={rpaUserSyncSummary?.assigned ?? 0}
                  noAssignmentsPerformed={Boolean((rpaUserSyncSummary as any)?.noAssignmentsPerformed)}
                  assignmentsSkipped={Boolean((rpaUserSyncSummary as any)?.skipped)}
                  unresolvedEmployeesCount={
                    (rpaSavingsSummary?.unresolvedHigherLevelUsers ?? 0) +
                    (rpaSavingsSummary?.unresolvedUnsupportedBranchUsers ?? 0)
                  }
                  error={rpaError}
                />
                {/* Resume From Checkpoint removed from normal UI — every launch executes fresh. Previous journals remain preserved server-side for audit only. */}
                {Array.isArray(hierarchyPlan?.manualReview) && hierarchyPlan.manualReview.some((m: any) => m?.roleType === 'AGGREGATE_PRIVILEGE') && (
                  <label className="mt-2 flex items-start gap-2 text-[11px] text-amber-900 bg-amber-50 border border-amber-300 p-2 rounded-lg cursor-pointer">
                    <input
                      type="checkbox"
                      checked={aggregateImpactApproved}
                      onChange={(e) => setAggregateImpactApproved(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>I confirm approval to remove the listed aggregate privilege relationship(s) and their bundled permissions.</span>
                  </label>
                )}
                {rpaSavingsSummary && (rpaSavingsSummary.verifiedPrivilegeClearanceCount !== undefined || rpaSavingsSummary.confirmedLicenseSavings !== undefined) && (
                  <div className="mt-2 text-[10px] font-mono text-gray-700 bg-gray-100 border border-gray-300 rounded-lg px-2.5 py-1.5">
                    Privilege Cleared: <strong>{rpaSavingsSummary.verifiedPrivilegeClearanceCount ?? 0}</strong> · Confirmed License Savings: <strong>{rpaSavingsSummary.confirmedLicenseSavings ?? 0}</strong>
                    {!rpaSavingsSummary.skuEligibilityVerified && ' (Unconfirmed — SKU eligibility not verified)'}
                  </div>
                )}
              </div>

              {/* Live User Assignment Panel (Browser Wizard, Browser Security Console, or Bulk SCIM/REST Sync) */}
              {rpaUserSyncSummary && (() => {
                const targetTotal = (rpaUserSyncSummary.resolved && rpaUserSyncSummary.resolved > 0)
                  ? rpaUserSyncSummary.resolved
                  : (rpaUserSyncSummary.attempted ?? 0)
                const assignedCount = rpaUserSyncSummary.assigned ?? 0
                const revokedCount = rpaUserSyncSummary.revoked ?? 0
                const currentUsers = rpaUserSyncSummary.currentBatchUsers || []
                const addedUsers = rpaUserSyncSummary.recentAddedUsers || []
                const revokedUsersList = rpaUserSyncSummary.recentRevokedUsers || []

                return (
                  <div className="mx-4 mb-3 p-3 rounded-lg bg-indigo-950/60 border border-indigo-700/70 text-[11px] font-sans text-indigo-100 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="font-bold text-indigo-300">Live User Assignment:</span>{' '}
                        <span className="font-mono">
                          {rpaUserSyncSummary.oldRoleCode || 'Source'} → {rpaUserSyncSummary.newRoleCode || 'Custom'}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                        <span className="px-2 py-0.5 rounded bg-emerald-900/70 text-emerald-300 border border-emerald-700">
                          Assigned: {assignedCount}/{targetTotal}
                        </span>
                        <span className="px-2 py-0.5 rounded bg-teal-900/70 text-teal-200 border border-teal-700">
                          Verified: {rpaUserSyncSummary.verified ?? 0}/{targetTotal}
                        </span>
                        <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-200 border border-slate-600">
                          Pending: {rpaUserSyncSummary.pending ?? Math.max(0, targetTotal - (rpaUserSyncSummary.verified ?? assignedCount))}
                        </span>
                        {(rpaUserSyncSummary.failedCount ?? 0) > 0 && (
                          <span className="px-2 py-0.5 rounded bg-red-900/70 text-red-200 border border-red-700">
                            Failed: {rpaUserSyncSummary.failedCount}
                          </span>
                        )}
                        <span className="px-2 py-0.5 rounded bg-blue-900/70 text-blue-300 border border-blue-700">
                          Old Role Removed: {rpaUserSyncSummary.verifiedRevoked ?? revokedCount}
                        </span>
                        {(rpaUserSyncSummary.mode || rpaAssignmentMode) && (
                          <span className="px-2 py-0.5 rounded bg-violet-900/70 text-violet-200 border border-violet-600">
                            {(rpaUserSyncSummary.mode || rpaAssignmentMode) === 'BULK_API' ? 'Bulk API + Browser Refresh' : 'Visible Browser Individual'}
                          </span>
                        )}
                        {rpaUserSyncSummary.method && (
                          <span className="px-2 py-0.5 rounded bg-gray-800 text-gray-300 border border-gray-700">
                            {rpaUserSyncSummary.method}
                          </span>
                        )}
                      </div>
                    </div>

                    {targetTotal > 0 && (
                      <div className="w-full bg-indigo-950 rounded-full h-1.5 overflow-hidden border border-indigo-800">
                        <div
                          className="h-full bg-emerald-400 transition-all duration-300"
                          style={{ width: `${Math.min(100, Math.round((assignedCount / Math.max(1, targetTotal)) * 100))}%` }}
                        />
                      </div>
                    )}

                    {currentUsers.length > 0 && (
                      <div className="bg-indigo-950/90 border border-indigo-700/80 rounded p-2 space-y-1">
                        <div className="flex items-center gap-1.5 text-[10px] text-indigo-200 font-semibold">
                          <Loader2 size={11} className="animate-spin text-indigo-300" />
                          Currently processing ({currentUsers.length}):
                        </div>
                        <div className="flex flex-wrap gap-1 max-h-16 overflow-y-auto">
                          {currentUsers.slice(0, 24).map((u, idx) => (
                            <span key={`${u}-${idx}`} className="px-1.5 py-0.5 rounded bg-indigo-900/70 border border-indigo-600/60 text-indigo-100 font-mono text-[10px]">
                              + {u}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {addedUsers.length > 0 && (
                      <div className="bg-black/50 border border-emerald-800/70 rounded p-2 space-y-1">
                        <div className="text-[10px] text-emerald-300 font-semibold flex items-center gap-1">
                          <CheckCircle2 size={11} />
                          Users Added ({assignedCount}/{targetTotal})
                        </div>
                        <div className="flex flex-wrap gap-1 max-h-20 overflow-y-auto">
                          {addedUsers.slice().reverse().map((u, idx) => (
                            <span key={`${u}-${idx}`} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-950/90 border border-emerald-700/70 text-emerald-200 font-mono text-[10px]">
                              <Check size={9} className="text-emerald-400 shrink-0" />
                              {u}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {revokedUsersList.length > 0 && (
                      <div className="bg-black/40 border border-blue-800/60 rounded p-2 space-y-1">
                        <div className="text-[10px] text-blue-300 font-semibold">
                          Old Role Revoked ({revokedCount})
                        </div>
                        <div className="flex flex-wrap gap-1 max-h-16 overflow-y-auto">
                          {revokedUsersList.slice().reverse().map((u, idx) => (
                            <span key={`${u}-${idx}`} className="px-1.5 py-0.5 rounded bg-blue-950/80 border border-blue-700/60 text-blue-200 font-mono text-[10px]">
                              − {u}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {Array.isArray(rpaUserSyncSummary.batchLog) && rpaUserSyncSummary.batchLog.length > 0 && (
                      <div className="bg-black/60 border border-indigo-900/70 rounded p-2 max-h-24 overflow-y-auto font-mono text-[10px] text-cyan-300 space-y-0.5">
                        {rpaUserSyncSummary.batchLog.map((entry, idx) => (
                          <div key={idx}>{entry}</div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })()}

              {/* Raw logs toggle */}
              <div className="px-4 pb-3">
                <button onClick={() => setShowLogs(p => !p)}
                  className="text-[10px] text-gray-400 hover:text-gray-200 flex items-center gap-1 transition-colors">
                  <Terminal size={11} /> {showLogs ? 'Hide' : 'Show'} Console
                  {showLogs ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                </button>
                {showLogs && (
                  <div ref={logsRef}
                    className="mt-2 bg-black/70 p-3 rounded-lg text-[11px] text-emerald-400 font-mono max-h-56 overflow-y-auto space-y-0.5 border border-gray-800">
                    {getDeduplicatedLogs(logs).map((log, i) => (
                      <div key={i} className="flex items-start gap-1.5">
                        <span className="text-gray-600">&gt;</span>
                        <span>{log}</span>
                      </div>
                    ))}
                    {isRunning && (
                      <div className="flex items-center gap-1 text-violet-300 animate-pulse">
                        <span>&gt;</span><span className="inline-block w-2 h-4 bg-violet-400" />
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Proof screenshots */}
              {proofScreenshots.length > 0 && (
                <div className="px-4 pb-4 border-t border-gray-800 pt-3 space-y-2">
                  <div className="text-[10px] font-bold text-emerald-400 uppercase tracking-wider flex items-center gap-1.5">
                    <CheckCircle2 size={11} /> Proof Screenshots ({proofScreenshots.length})
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {proofScreenshots.slice(-4).map((url, i) => (
                      <a key={i} href={proofAssetUrl(url)} target="_blank" rel="noopener noreferrer"
                        className="block rounded-lg overflow-hidden border border-gray-700 hover:border-violet-500 transition-colors">
                        <img src={proofAssetUrl(url)} alt={`Proof ${i + 1}`} className="w-full object-cover max-h-28" />
                      </a>
                    ))}
                  </div>
                </div>
              )}

              {rpaError && (
                <div className="mx-4 mb-4 p-3 rounded-lg bg-red-950/70 border border-red-600 text-red-200 text-xs space-y-1 font-sans">
                  <div className="flex items-center gap-2 font-bold text-red-300">
                    <AlertTriangle size={15} className="text-red-400 shrink-0" />
                    <span>Execution Error</span>
                  </div>
                  <p className="font-mono text-[11px] text-red-200">
                    {rpaError}
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Completed summary */}
          {isCompleted && (
            <div className="p-4 rounded-xl border-2 border-emerald-400 bg-emerald-50/80 space-y-3 animate-in fade-in slide-in-from-top-2 duration-300">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-7 h-7 rounded-full bg-emerald-600 flex items-center justify-center">
                    <CheckCircle2 size={15} className="text-white" />
                  </div>
                  <div>
                    <span className="text-xs font-bold text-emerald-900 block">Hierarchy Remediation Complete</span>
                    <span className="text-[10px] text-emerald-700">{completedCount}/{privileges.length} privileges successfully remediated</span>
                  </div>
                </div>
                <span className="px-3 py-1 bg-emerald-600 text-white text-[10px] font-black rounded-full flex items-center gap-1">
                  <Check size={11} /> EXECUTED
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="p-2.5 bg-white rounded-lg border border-emerald-200">
                  <div className="text-[10px] font-bold text-gray-500 uppercase">Privileges Fixed</div>
                  <div className="text-xl font-black text-emerald-600">{completedCount}</div>
                </div>
                <div className="p-2.5 bg-white rounded-lg border border-emerald-200">
                  <div className="text-[10px] font-bold text-gray-500 uppercase">User Protected</div>
                  <div className="text-sm font-bold text-emerald-700">{targetUsername}</div>
                </div>
                <div className="p-2.5 bg-white rounded-lg border border-emerald-200">
                  <div className="text-[10px] font-bold text-gray-500 uppercase">XX_ Roles Verified</div>
                  <div className="text-xl font-black text-violet-600">{rpaVerifiedRolesCount}</div>
                </div>
              </div>
              <div className="space-y-1 bg-white rounded-lg border border-emerald-200 p-3 text-[11px]">
                {hierarchySteps.map((s, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <StatusIcon status={s.status} />
                    <span className="text-gray-700 font-medium flex-1 truncate" title={s.privilege}>{s.privilege}</span>
                    <span className="text-[10px] font-bold" style={{ color: STATUS_COLOR[s.status] }}>{s.status}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* FOOTER */}
        <div className="px-6 py-4 border-t flex items-center justify-between bg-gray-50 shrink-0"
          style={{ borderColor: 'var(--theme-border)' }}>
          <div className="text-xs text-gray-500 flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-violet-500" />
            One-level flow: granting role → XX_ clone → strip costly → immediate parent (if any) → eligible users
          </div>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="px-4 py-2 rounded-xl text-xs font-semibold text-gray-600 hover:bg-gray-200 transition-colors">
              Close
            </button>
            {isCompleted && (
              <button
                onClick={() => { setIsSimulated(true); onApplySimulation?.({ savedLicenses: rpaSavingsSummary?.confirmedLicenseSavings ?? 0, employeeName: targetUsername }) }}
                disabled={isSimulated || (rpaSavingsSummary?.confirmedLicenseSavings ?? 0) === 0}
                className={`px-5 py-2 rounded-xl text-xs font-bold text-white shadow-md flex items-center gap-2 transition-all disabled:opacity-50 ${
                  isSimulated ? 'bg-emerald-600 opacity-90' : 'bg-gradient-to-r from-violet-600 to-indigo-600 hover:opacity-95'
                }`}
              >
                {isSimulated ? <Check size={14} /> : <RefreshCw size={14} />}
                {isSimulated ? 'Applied!' : 'Apply Verified Savings'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
