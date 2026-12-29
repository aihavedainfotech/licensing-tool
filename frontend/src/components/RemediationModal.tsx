import { useState, useEffect, useMemo } from 'react'
import {
  X, Shield, CheckCircle2, Copy, Check, Download,
  Layers, Users, ArrowRight, Sparkles, Terminal, FileText,
  RefreshCw, Info, AlertTriangle,
  Cpu, Play, Loader2, ExternalLink
} from 'lucide-react'
import type { Employee, Role } from '../types'
import EssentialExecutionSteps, { getDeduplicatedLogs } from './EssentialExecutionSteps'
import LiveBrowserPreview from './LiveBrowserPreview'
import { apiUrl, proofAssetUrl } from '../config/api'

interface RemediationModalProps {
  isOpen: boolean
  onClose: () => void
  serviceName: string
  roleName: string
  employeeName?: string
  employeeId?: string
  costlyPrivilegeName?: string
  recommendedAlternativePrivilege?: string
  recommendedAlternativeMeta?: {
    verificationStatus?: 'VERIFIED_FREE' | 'VERIFIED_COSTED' | 'UNVERIFIED' | 'ROLE_NOT_PRIVILEGE' | 'NONE'
    verificationReason?: string
    objectType?: 'PRIVILEGE' | 'ROLE' | 'UNKNOWN' | 'NONE'
  }
  serviceCost?: number
  roleEmployees?: Employee[]
  privilegeRoles?: Role[]
  onApplySimulation?: (data: {
    serviceName: string
    roleName: string
    customRoleName: string
    employeeName: string
    savedLicenses: number
    costlyPrivilegeName?: string
    replacementPrivilege?: string
    swappedRoles?: Array<{
      originalRoleId: string
      originalRoleName: string
      customRoleName: string
      customRoleCode: string
      employees: Employee[]
    }>
  }) => void
}

export default function RemediationModal({
  isOpen,
  onClose,
  serviceName,
  roleName,
  employeeName = '',
  employeeId = '',
  costlyPrivilegeName = '',
  recommendedAlternativePrivilege = '',
  recommendedAlternativeMeta,
  serviceCost = 0,
  roleEmployees = [],
  privilegeRoles = [],
  onApplySimulation
}: RemediationModalProps) {
  // Available Roles pool granting this privilege
  const availableRoles: Role[] = useMemo(() => {
    if (privilegeRoles && privilegeRoles.length > 0) return privilegeRoles
    return [{
      id: roleName,
      name: roleName,
      employeeCount: roleEmployees.length,
      licenseUsed: roleEmployees.length,
      licenseTotal: roleEmployees.length,
      employees: roleEmployees.length > 0 ? roleEmployees : (employeeName ? [{
        id: employeeId || employeeName,
        name: employeeName,
        email: `${employeeName.toLowerCase()}@corp.com`,
        department: '',
        status: 'active',
        avatar: employeeName.slice(0, 2).toUpperCase()
      }] : [])
    }]
  }, [privilegeRoles, roleName, roleEmployees, employeeName, employeeId])

  const [selectedRoleIds, setSelectedRoleIds] = useState<Set<string>>(
    () => new Set(availableRoles.map(r => r.id))
  )

  // Derive Oracle Role Code (<= 30 chars) from the ORIGINAL role code, NEVER by truncating the display name.
  // If the original role already starts with XX_, append _01 so it is never identical or double-prefixed (XX_XX_).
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

  // Step 1: Cloned Role Names & Codes map: roleId -> { customName, customCode }
  const [clonedRoleConfig, setClonedRoleConfig] = useState<Record<string, { name: string; code: string }>>({})

  // Initialize role cloning dictionary
  useEffect(() => {
    const config: Record<string, { name: string; code: string }> = {}
    availableRoles.forEach(r => {
      config[r.id] = {
        name: `XX_${r.name}`,
        code: buildDefaultRoleCode(r.roleCode, r.name)
      }
    })
    setClonedRoleConfig(config)
    setSelectedRoleIds(new Set(availableRoles.map(r => r.id)))
  }, [availableRoles])

  const getInitialAlternatePrivilege = (priv: string) => {
    const p = (priv || '').toUpperCase()
    if (p.includes('TIME_WORK_AREA') || p.includes('HWM')) return 'View Time Work Area'
    if (p.includes('ORDER') || p.includes('FOM')) return 'View Orders'
    if (p.includes('INVOICE') || p.includes('PAYABLE')) return 'View Invoices'
    if (p.includes('INVENTORY') || p.includes('INV_')) return 'View On-Hand Quantity'
    if (p.includes('PURCHASE') || p.includes('PO_')) return 'View Purchase Orders'
    return ''
  }

  const resolvedRecommendedAlt = String(recommendedAlternativePrivilege || getInitialAlternatePrivilege(costlyPrivilegeName) || '').trim()
  const [replacementPrivilege, setReplacementPrivilege] = useState(() => getInitialAlternatePrivilege(costlyPrivilegeName))
  const [addAlternativePrivilege, setAddAlternativePrivilege] = useState<boolean>(() => Boolean(getInitialAlternatePrivilege(costlyPrivilegeName)))

  useEffect(() => {
    const mapped = String(recommendedAlternativePrivilege || getInitialAlternatePrivilege(costlyPrivilegeName) || '').trim()
    setReplacementPrivilege(mapped)
    setAddAlternativePrivilege(Boolean(mapped))
  }, [costlyPrivilegeName, recommendedAlternativePrivilege])

  const effectiveReplacementPrivilege = addAlternativePrivilege ? (replacementPrivilege.trim() || null) : null

  const [isSimulated, setIsSimulated] = useState(false)
  const [activeTab, setActiveTab] = useState<'hdl' | 'scim' | 'sop' | 'rpa'>('rpa')
  const [copied, setCopied] = useState(false)

  // ── RPA BOT AUTOMATION STATE (USES BACKEND .ENV DIRECTLY) ──────────
  const [isDirectAssignment, setIsDirectAssignment] = useState<boolean>(true)
  const [oracleEnvConfig, setOracleEnvConfig] = useState<{ configured: boolean; host: string | null; username: string | null; readOnlyMode?: boolean; liveModificationsEnabled?: boolean } | null>(null)
  const [isHeadless, setIsHeadless] = useState(false)
  const [rpaCoverageSummary, setRpaCoverageSummary] = useState<{ isCompleteCoverage?: boolean; warning?: string; excludedAssignedRoleCodes?: string[]; excludedUsers?: number; unresolvedHigherLevelUsers?: number; unresolvedHigherLevelRoles?: string[]; unresolvedUnsupportedBranchUsers?: number; unresolvedUnsupportedBranchRoles?: string[] } | null>(null)
  const [rpaSavingsSummary, setRpaSavingsSummary] = useState<{ previewedLicenseSavings?: number; verifiedPrivilegeClearanceCount?: number; confirmedLicenseSavings?: number; skuEligibilityVerified?: boolean; unresolvedHigherLevelUsers?: number; unresolvedUnsupportedBranchUsers?: number; savingsStatus?: string } | null>(null)
  const [aggregateImpactApproved, setAggregateImpactApproved] = useState<boolean>(false)
  const [, setRpaUnsupportedBranches] = useState<Array<{ roleCode?: string; roleType?: string; branch?: string; affectedUsers?: number; reason?: string }>>([])
  const [rpaDiscoveredPlan, setRpaDiscoveredPlan] = useState<any>(null)
  const [rpaCandidatePaths, setRpaCandidatePaths] = useState<Array<{
    type?: string
    grantingRoleCode: string
    grantingRoleName?: string
    immediateParentCode?: string | null
    immediateParentName?: string
    effectiveAssignedCode?: string
    directEmployeeCount?: number
    effectiveUsers?: string[]
    matchedUsers?: string[]
  }>>([])
  const [, setRpaCanResume] = useState<boolean>(false)
  const [rpaVerifiedRolesCount, setRpaVerifiedRolesCount] = useState<{ verified: number; total: number } | null>(null)
  const [rpaJobId, setRpaJobId] = useState<string | null>(null)
  const [rpaStatus, setRpaStatus] = useState<string>('IDLE')
  const [rpaProgress, setRpaProgress] = useState<number>(0)
  const [rpaMessage, setRpaMessage] = useState<string>('')
  const [rpaLogs, setRpaLogs] = useState<string[]>([])
  const [rpaScreenshot, setRpaScreenshot] = useState<string | null>(null)
  const [isRpaRunning, setIsRpaRunning] = useState<boolean>(false)
  const [rpaError, setRpaError] = useState<string | null>(null)
  const [selectedParentRoleCode, setSelectedParentRoleCode] = useState<string>('')
  const [showRpaDetailsLog, setShowRpaDetailsLog] = useState<boolean>(true)
  const [, setRpaRoleCodeMap] = useState<Record<string, string>>({})
  const [rpaManualReview, setRpaManualReview] = useState<Array<{ roleCode?: string; employeeLogin?: string; stage?: string; reason?: string }>>([])
  const [rpaCurrentStage, setRpaCurrentStage] = useState<string>('')
  const [rpaAltPrivStatus, setRpaAltPrivStatus] = useState<string>('')
  const [rpaAltPrivReason, setRpaAltPrivReason] = useState<string>('')
  const [rpaAssignmentMode, setRpaAssignmentMode] = useState<string>('')
  const [rpaBrowserMode, setRpaBrowserMode] = useState<string>('')
  const [showLivePreview, setShowLivePreview] = useState<boolean>(false)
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
    sampleUsers?: string[]
    unresolvedUsers?: string[]
    failedAssignUsers?: Array<{ user: string; error: string }>
    failedRevokeUsers?: Array<{ user: string; error: string }>
  } | null>(null)
  const [isVerifyingOracle, setIsVerifyingOracle] = useState<boolean>(false)
  const [verifiedRoleMeta, setVerifiedRoleMeta] = useState<Record<string, {
    verified: boolean
    originalRoleId?: string
    originalRoleType?: string
    originalRoleName?: string
    conflict?: boolean
    replacedFromCode?: string
    error?: string
  }>>({})


  useEffect(() => {
    fetch(apiUrl('/api/remediation/oracle-config'))
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (data) setOracleEnvConfig(data)
      })
      .catch(() => {})
  }, [])

  if (!isOpen) return null

  // Active roles based on user selection in Step 1
  const activeRoles = availableRoles.filter(r => selectedRoleIds.has(r.id))
  const effectiveRoles = activeRoles.length > 0 ? activeRoles : availableRoles.slice(0, 1)

  // Gather unique employees across all active roles
  const uniqueEmployeeMap = new Map<string, { employee: Employee; roles: string[] }>()
  effectiveRoles.forEach(r => {
    (r.employees || []).forEach(emp => {
      if (!uniqueEmployeeMap.has(emp.id)) {
        uniqueEmployeeMap.set(emp.id, { employee: emp, roles: [r.name] })
      } else {
        uniqueEmployeeMap.get(emp.id)?.roles.push(r.name)
      }
    })
  })

  const totalUniqueEmployees = uniqueEmployeeMap.size > 0 ? uniqueEmployeeMap.size : 1
  const totalPotentialSavings = (serviceCost || 0) * totalUniqueEmployees

  // Formatted HDL File Content (User.dat) across ALL selected roles and employees
  const hdlHeader = [
    '# ==========================================================================',
    '# Oracle HCM Data Loader (HDL) - Multi-Role Assignment Swap',
    '# File: User.dat',
    `# Mode: ${isDirectAssignment ? 'DIRECT USER ROLE SWAP' : 'INHERITED PARENT ROLE HIERARCHY SWAP'}`,
    `# Costly Privilege Eliminated: ${costlyPrivilegeName}`,
    `# Alternate Privilege Status: ${effectiveReplacementPrivilege ? `Assigned (${effectiveReplacementPrivilege})` : 'None (Costly Privilege Stripped Only)'}`,
    `# Total Roles Remediated: ${effectiveRoles.length}`,
    `# Total Unique Employees: ${totalUniqueEmployees}`,
    `# Target Cloud Service: ${serviceName}`,
    '# ==========================================================================',
    'METADATA|UserRole|PersonNumber|RoleCommonName|AddRemoveRole'
  ]

  const hdlRows: string[] = []
  effectiveRoles.forEach(r => {
    const origCode = r.roleCode || ''
    const customCode = clonedRoleConfig[r.id]?.code || buildDefaultRoleCode(r.roleCode, r.name)
    
    hdlRows.push(`# --- Role: ${r.name}${origCode ? ` (${origCode})` : ''} (${(r.employees || []).length} users) ---`)
    const emps = r.employees && r.employees.length > 0 ? r.employees : [{ id: employeeId, name: employeeName }]
    emps.forEach(emp => {
      if (origCode) hdlRows.push(`MERGE|UserRole|${emp.id}|${origCode}|REMOVE`)
      hdlRows.push(`MERGE|UserRole|${emp.id}|${customCode}|ADD`)
    })
  })

  const hdlContent = [...hdlHeader, ...hdlRows, ''].join('\n')

  // Formatted SCIM v2 Batch Command across all roles
  const scimSections = effectiveRoles.map(r => {
    const origCode = r.roleCode || ''
    const customCode = clonedRoleConfig[r.id]?.code || buildDefaultRoleCode(r.roleCode, r.name)
    const emps = r.employees && r.employees.length > 0 ? r.employees : [{ id: employeeId, name: employeeName }]

    const revokeMembers = emps.map(emp => ({ value: `<${emp.id.toUpperCase()}_USER_GUID>`, operation: 'REMOVE' }))
    const assignMembers = emps.map(emp => ({ value: `<${emp.id.toUpperCase()}_USER_GUID>`, operation: 'ADD' }))

    return `# --- Role: ${r.name} (${emps.length} users) ---
# 1. Revoke Seeded Role: ${r.name}${origCode ? ` (${origCode})` : ''}
${origCode ? `curl -X PATCH "https://<your-fusion-pod>/hcmRestApi/scim/Roles/<${origCode}_GUID>" \\
  -H "Authorization: Bearer <ACCESS_TOKEN>" \\
  -H "Content-Type: application/scim+json" \\
  -d '${JSON.stringify({ members: revokeMembers }, null, 2)}'` : '# Source Oracle role code is unavailable; look up the seeded role code in Oracle before revoking it.'}

# 2. Assign Custom Role: ${clonedRoleConfig[r.id]?.name || `XX_${r.name}`}
curl -X PATCH "https://<your-fusion-pod>/hcmRestApi/scim/Roles/<${customCode}_GUID>" \\
  -H "Authorization: Bearer <ACCESS_TOKEN>" \\
  -H "Content-Type: application/scim+json" \\
  -d '${JSON.stringify({ members: assignMembers }, null, 2)}'`
  }).join('\n\n')

  // Handle HDL Download
  const handleDownloadHdl = () => {
    const blob = new Blob([hdlContent], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'User.dat'
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
  }

  // Handle Copy
  const handleCopy = (text: string) => {
    navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  // Handle Live Simulation
  const handleSimulate = () => {
    setIsSimulated(true)
    if (onApplySimulation) {
      const swappedRoles = effectiveRoles.map(r => ({
        originalRoleId: r.id,
        originalRoleName: r.name,
        customRoleName: clonedRoleConfig[r.id]?.name || `XX_${r.name}`,
        customRoleCode: clonedRoleConfig[r.id]?.code || buildDefaultRoleCode(r.roleCode, r.name),
        employees: r.employees && r.employees.length > 0 ? r.employees : [{ id: employeeId || '100597', name: employeeName, email: '', department: '', status: 'active' as const, avatar: '' }]
      }))

      onApplySimulation({
        serviceName,
        roleName: effectiveRoles.map(r => r.name).join(', '),
        customRoleName: effectiveRoles.map(r => clonedRoleConfig[r.id]?.name || `XX_${r.name}`).join(', '),
        employeeName: `All ${totalUniqueEmployees} Employees across ${effectiveRoles.length} Roles`,
        savedLicenses: totalUniqueEmployees,
        costlyPrivilegeName,
        replacementPrivilege: effectiveReplacementPrivilege || undefined,
        swappedRoles
      })
    }
  }

  // Toggle role selection
  const toggleRole = (id: string) => {
    const next = new Set(selectedRoleIds)
    if (next.has(id)) {
      if (next.size > 1) next.delete(id)
    } else {
      next.add(id)
    }
    setSelectedRoleIds(next)
  }

  const selectAllRoles = () => {
    setSelectedRoleIds(new Set(availableRoles.map(r => r.id)))
  }

  const selectOnlyRole = (id: string) => {
    setSelectedRoleIds(new Set([id]))
  }

  const roleValidations = effectiveRoles.map((r, index) => {
    const origCode = (r.originalRoleCode || r.roleCode || '').trim()
    const origName = (r.originalRoleName || r.name || '').trim()
    const vMeta = verifiedRoleMeta[r.id]
    const origId = vMeta?.originalRoleId || r.originalRoleId || r.roleId || ''
    const origType = vMeta?.originalRoleType || r.originalRoleType || r.roleType || ''
    const rawRel = (r.relationshipType || (r.hierarchyRows && r.hierarchyRows.length > 0 ? r.hierarchyRows[0]?.RELATIONSHIP_TYPE : '') || '').toUpperCase().trim()
    const rows = Array.isArray(r.hierarchyRows) ? r.hierarchyRows : []
    const rowRels = new Set(rows.map(row => String(row.RELATIONSHIP_TYPE || '').toUpperCase().trim()).filter(Boolean))
    const relType = rawRel === 'BOTH' || (rowRels.has('DIRECT') && rowRels.has('INHERITED'))
      ? 'BOTH'
      : (rawRel || (rowRels.has('INHERITED') ? 'INHERITED' : (rowRels.has('DIRECT') ? 'DIRECT' : 'UNKNOWN')))
    const upperType = String(origType || '').toUpperCase()
    const upperCat = String(r.roleCategory || '').toUpperCase()
    const isAggPriv = upperType.includes('AGGREGATE') || upperCat.includes('AGGREGATE') || rows.some(row => String(row.ROLE_TYPE || '').toUpperCase().includes('AGGREGATE'))
    const effectiveRoleType = isAggPriv ? 'AGGREGATE_PRIVILEGE' : (origType || (rows[0]?.ROLE_TYPE ? String(rows[0]?.ROLE_TYPE).trim().toUpperCase() : 'UNKNOWN'))
    const isDutyRole = upperCat === 'DUTY' || upperType.includes('DUTY')
    const immediateParentSet = new Set<string>()
    const topAssignedSet = new Set<string>()
    let maxDepth = 1
    rows.forEach(row => {
      const pathStr = Array.isArray(row.HIERARCHY_PATH) ? row.HIERARCHY_PATH.join(' > ') : String(row.HIERARCHY_PATH || '')
      const segs = pathStr.split('>').map(s => s.trim()).filter(Boolean)
      if (segs.length > maxDepth) maxDepth = segs.length

      const origIdx = segs.findIndex(s => s.toUpperCase() === origCode.toUpperCase())
      if (origIdx !== -1 && origIdx < segs.length - 1) {
        const immParent = segs[origIdx + 1]
        if (immParent && immParent.toUpperCase() !== origCode.toUpperCase()) {
          immediateParentSet.add(immParent)
        }
      }

      const assignedCode = String(row.ASSIGNED_ROLE_CODE || '').trim()
      const assignedName = String(row.ASSIGNED_ROLE_NAME || '').trim()
      if (assignedCode && assignedCode.toUpperCase() !== origCode.toUpperCase()) {
        topAssignedSet.add(assignedName ? `${assignedName} (${assignedCode})` : assignedCode)
      }
    })
    const topAssignedCodeSet = new Set<string>()
    rows.forEach(row => {
      const assignedCode = String(row.ASSIGNED_ROLE_CODE || '').trim()
      if (assignedCode && assignedCode.toUpperCase() !== origCode.toUpperCase()) {
        topAssignedCodeSet.add(assignedCode)
      }
    })
    const parentRoles = immediateParentSet.size > 0 ? Array.from(immediateParentSet) : Array.from(topAssignedCodeSet)
    const assignedRoles = Array.from(topAssignedSet)
    const needsHierarchy = isDutyRole || relType === 'INHERITED' || relType === 'BOTH' || parentRoles.length > 0 || maxDepth > 1
    const isDirectOnly = relType === 'DIRECT' && !needsHierarchy
    const newName = (clonedRoleConfig[r.id]?.name || `XX_${origName}`).trim()
    const newCode = (clonedRoleConfig[r.id]?.code || '').trim()
    const issues: string[] = []
    if (!origCode) issues.push('Missing exact original Oracle role code')
    if (!newName) issues.push('Missing proposed new role name')
    if (!newCode) issues.push('Missing proposed new role code')
    else if (newCode.length > 30) issues.push('Proposed role code exceeds 30 characters')
    else if (!newCode.startsWith('XX_')) issues.push('Proposed role code must start with XX_')
    else if (origCode && newCode.toUpperCase() === origCode.toUpperCase()) issues.push('Proposed role code must differ from the original role code')
    if (vMeta?.conflict) issues.push(`Existing XX_ role code conflict (${newCode})`)
    if (vMeta && !vMeta.verified && vMeta.error) issues.push(vMeta.error)
    if (addAlternativePrivilege && effectiveReplacementPrivilege && effectiveReplacementPrivilege.trim().toUpperCase() === costlyPrivilegeName.trim().toUpperCase()) {
      issues.push('Alternative privilege cannot be identical to the costly privilege being removed')
    }
    return {
      role: r,
      sequence: index + 1,
      originalRoleName: origName,
      originalRoleCode: origCode,
      originalRoleId: origId,
      originalRoleType: effectiveRoleType || 'PENDING_ORACLE_VERIFY',
      isAggregatePrivilege: isAggPriv,
      relationshipType: relType,
      isDutyRole,
      needsHierarchy,
      isDirectOnly,
      parentRoles,
      assignedRoles,
      maxDepth,
      newRoleName: newName,
      newRoleCode: newCode,
      issues,
      valid: issues.length === 0,
    }
  })

  const scopeNeedsHierarchy = roleValidations.some(v => v.needsHierarchy)
  const hierarchyRoleCount = roleValidations.filter(v => v.needsHierarchy).length
  const directOnlyRoleCount = roleValidations.filter(v => !v.needsHierarchy).length
  const immediateParentDetails = useMemo(() => {
    const map = new Map<string, { code: string; directUsers: Set<string>; higherLevelUsers: Set<string> }>()
    for (const r of effectiveRoles) {
      const rows = Array.isArray(r.hierarchyRows) ? r.hierarchyRows : []
      for (const row of rows) {
        const hp = String(row.HIERARCHY_PATH || '')
          .split('>')
          .map(s => s.trim())
          .filter(Boolean)
        const immCode = hp.length >= 2 ? hp[1] : ''
        if (!immCode) continue
        if (!map.has(immCode)) map.set(immCode, { code: immCode, directUsers: new Set(), higherLevelUsers: new Set() })
        const entry = map.get(immCode)!
        const logins = Array.isArray(row.EMPLOYEE_LOGINS)
          ? row.EMPLOYEE_LOGINS
          : (row.EMPLOYEE_LOGIN ? [row.EMPLOYEE_LOGIN] : [])
        for (const rawLogin of logins) {
          const login = String(rawLogin || '').trim()
          if (login) {
            if (hp.length === 2) entry.directUsers.add(login)
            else entry.higherLevelUsers.add(login)
          }
        }
      }
    }
    // Fallback if hierarchyRows lacked HIERARCHY_PATH strings
    if (map.size === 0) {
      for (const v of roleValidations) {
        for (const p of v.parentRoles || []) {
          const clean = String(p || '').trim()
          if (clean && !map.has(clean)) map.set(clean, { code: clean, directUsers: new Set(), higherLevelUsers: new Set() })
        }
      }
    }
    return [...map.values()]
      .map(e => {
        const higherOnly = [...e.higherLevelUsers].filter(u => !e.directUsers.has(u))
        return {
          code: e.code,
          directEmployeeCount: e.directUsers.size,
          higherLevelInheritedCount: higherOnly.length,
          directUsers: [...e.directUsers],
        }
      })
      .sort((a, b) =>
        b.directEmployeeCount - a.directEmployeeCount ||
        b.higherLevelInheritedCount - a.higherLevelInheritedCount ||
        a.code.localeCompare(b.code)
      )
  }, [effectiveRoles, roleValidations])

  const immediateParentOptions = useMemo(
    () => immediateParentDetails.map(d => d.code),
    [immediateParentDetails]
  )

  const hierarchySummary = (() => {
    const parentRoles = new Map<string, { code: string; roleType: string }>()
    const employees = new Set<string>()
    for (const r of effectiveRoles) {
      const rows = Array.isArray(r.hierarchyRows) ? r.hierarchyRows : []
      for (const row of rows) {
        const code = String(row.ASSIGNED_ROLE_CODE || row.ROLE_CODE || '').trim()
        if (code && !parentRoles.has(code)) {
          parentRoles.set(code, {
            code,
            roleType: String(row.EFFECTIVE_ROLE_TYPE || row.ROLE_TYPE || 'UNKNOWN').trim().toUpperCase(),
          })
        }
        if (Array.isArray(row.EMPLOYEE_LOGINS)) {
          for (const login of row.EMPLOYEE_LOGINS) {
            if (login) employees.add(String(login))
          }
        } else if (row.EMPLOYEE_LOGIN) {
          employees.add(String(row.EMPLOYEE_LOGIN))
        }
      }
    }
    const items = [...parentRoles.values()]
    const hasAbstract = items.some(p => {
      const norm = String(p.roleType || '').trim().toUpperCase().replace(/[\s_-]+/g, '_')
      return norm.includes('ABSTRACT')
    })
    return {
      totalParentRoles: items.length,
      totalUsers: employees.size || totalUniqueEmployees,
      hasAbstract,
    }
  })()

  useEffect(() => {
    setIsDirectAssignment(!scopeNeedsHierarchy)
  }, [scopeNeedsHierarchy, effectiveRoles.length])

  const hasValidationBlockers = roleValidations.some(v => !v.valid)
  const liveWritesBlocked = Boolean(oracleEnvConfig && (oracleEnvConfig.readOnlyMode || oracleEnvConfig.liveModificationsEnabled === false))

  const handleVerifyRolesInOracle = async () => {
    setIsVerifyingOracle(true)
    setRpaError(null)
    try {
      const payloadRoles = effectiveRoles.map(r => ({
        originalRoleCode: r.originalRoleCode || r.roleCode || '',
        newRoleCode: clonedRoleConfig[r.id]?.code || '',
        newRoleName: clonedRoleConfig[r.id]?.name || `XX_${r.name}`,
      }))
      const res = await fetch(apiUrl('/api/remediation/verify-roles'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roles: payloadRoles }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Oracle verification failed.')
      const nextMeta: typeof verifiedRoleMeta = {}
      const updatedClonedConfig: Record<string, { name: string; code: string }> = {}
      effectiveRoles.forEach((r, idx) => {
        const item = data.results?.[idx]
        if (!item) return
        const autoResolved = Boolean(item.conflictCheck?.conflict && item.suggestedNewRoleCode)
        if (autoResolved) {
          updatedClonedConfig[r.id] = {
            name: item.suggestedNewRoleName || `XX_${r.name}`,
            code: item.suggestedNewRoleCode,
          }
        }
        nextMeta[r.id] = {
          verified: Boolean(item.sourceCheck?.verified),
          originalRoleId: item.sourceCheck?.originalRoleId,
          originalRoleType: item.sourceCheck?.originalRoleType,
          originalRoleName: item.sourceCheck?.originalRoleName,
          conflict: autoResolved ? false : Boolean(item.conflictCheck?.conflict),
          replacedFromCode: autoResolved ? item.newRoleCode : undefined,
          error: item.sourceCheck?.error || (autoResolved ? undefined : item.conflictCheck?.error) || undefined,
        }
      })
      if (Object.keys(updatedClonedConfig).length > 0) {
        setClonedRoleConfig(prev => ({ ...prev, ...updatedClonedConfig }))
      }
      setVerifiedRoleMeta(prev => ({ ...prev, ...nextMeta }))
    } catch (err: any) {
      setRpaError(err.message)
    } finally {
      setIsVerifyingOracle(false)
    }
  }

  // Launch Puppeteer RPA Bot to automate Oracle Cloud Security Console using backend .env
  const runLaunchRpa = async (overrideSelection?: string | { grantingRoleCode?: string; immediateParentCode?: string; matchedUsers?: string[] }) => {
    const overrideObj = typeof overrideSelection === 'string'
      ? { immediateParentCode: overrideSelection }
      : (overrideSelection || {});
    const overrideParentRoleCode = overrideObj.immediateParentCode || '';
    const overrideGrantingRoleCode = overrideObj.grantingRoleCode || '';
    const overrideMatchedUsers = Array.isArray(overrideObj.matchedUsers) && overrideObj.matchedUsers.length > 0
      ? new Set(overrideObj.matchedUsers.map(u => String(u || '').trim().toUpperCase()))
      : null;
    if (hasValidationBlockers) {
      setRpaStatus('FAILED')
      setRpaError(roleValidations.flatMap(v => v.issues).join('; '))
      return
    }
    const mergedHierarchyRows = effectiveRoles.flatMap(r =>
      Array.isArray(r.hierarchyRows) ? r.hierarchyRows : []
    )
    const targetRolesToProcess = roleValidations.map(v => ({
      originalRoleName: v.originalRoleName,
      originalRoleCode: v.originalRoleCode,
      grantingRoleCode: v.originalRoleCode,
      originalRoleId: v.originalRoleId,
      originalRoleType: v.originalRoleType === 'PENDING_ORACLE_VERIFY' ? '' : v.originalRoleType,
      newRoleName: v.newRoleName,
      newRoleCode: v.newRoleCode,
      customRoleName: v.newRoleName,
      customRoleCode: v.newRoleCode,
      employees: (v.role.employees && v.role.employees.length > 0) ? v.role.employees : (roleEmployees && roleEmployees.length > 0 ? roleEmployees : (employeeName ? [{ name: employeeName, id: employeeId }] : []))
    }))

    const primaryRole = targetRolesToProcess[0] || {
      originalRoleName: roleName,
      originalRoleCode: '',
      originalRoleId: '',
      originalRoleType: '',
      newRoleName: `XX_${roleName}`,
      newRoleCode: buildDefaultRoleCode('', roleName),
      customRoleName: `XX_${roleName}`,
      customRoleCode: buildDefaultRoleCode('', roleName),
      employees: roleEmployees && roleEmployees.length > 0 ? roleEmployees : (employeeName ? [{ name: employeeName, id: employeeId }] : [])
    }

    const chosenParentCode = overrideParentRoleCode || selectedParentRoleCode || immediateParentOptions[0] || ''
    const chosenParentDetail = immediateParentDetails.find(
      d => d.code.toUpperCase() === chosenParentCode.toUpperCase()
    )
    // Scope employees strictly to the direct members of the chosen immediate parent
    // (never send all 7,475 dashboard employees assigned to unrelated parents or grandparents!).
    const scopedDirectSet = !overrideMatchedUsers && chosenParentDetail && chosenParentDetail.directUsers.length > 0
      ? new Set(chosenParentDetail.directUsers.map(u => u.trim().toUpperCase()))
      : null
    const filterToScope = (list: any[]) => {
      const activeSet = overrideMatchedUsers || scopedDirectSet
      if (!activeSet) return list
      return (list || []).filter((e: any) => {
        const login = String(typeof e === 'string' ? e : (e?.username || e?.userLogin || e?.login || e?.id || e?.name || '')).trim().toUpperCase()
        return activeSet.has(login)
      })
    }
    const scopedEmployeeCount = filterToScope(primaryRole.employees || []).length

    setIsRpaRunning(true)
    setShowLivePreview(true)
    setRpaBrowserMode('')
    setRpaJobId(null)
    setRpaStatus('INITIALIZING')
    setRpaProgress(5)
    setRpaMessage(`Connecting to Oracle Fusion Cloud for ${targetRolesToProcess.length} role(s)...`)
    setRpaLogs([
      `[${new Date().toLocaleTimeString()}] Target Pod: ${oracleEnvConfig?.host || 'From .env'}`,
      `[${new Date().toLocaleTimeString()}] Authenticated as: ${oracleEnvConfig?.username || 'From .env'}`,
      `[${new Date().toLocaleTimeString()}] Execution Scope: ${targetRolesToProcess.length} role(s) (${targetRolesToProcess.map(t => t.originalRoleName).join(', ')})`,
      `[${new Date().toLocaleTimeString()}] Assigned Employees Scope: ${scopedEmployeeCount} direct user(s)${chosenParentCode ? ` on ${chosenParentCode}` : ''} (dashboard total: ${totalUniqueEmployees})`,
      `[${new Date().toLocaleTimeString()}] Initializing Puppeteer automation engine...`
    ])
    setRpaError(null)
    setRpaScreenshot(null)
    setRpaUserSyncSummary(null)
    setRpaRoleCodeMap({})
    setRpaManualReview([])
    setRpaCoverageSummary(null)
    setRpaSavingsSummary(null)
    setRpaUnsupportedBranches([])
    setRpaDiscoveredPlan(null)
    setRpaCandidatePaths([])
    setAggregateImpactApproved(false)
    setRpaCanResume(false)
    setRpaVerifiedRolesCount(null)
    setRpaCurrentStage('')
    setRpaAltPrivStatus('')
    setRpaAltPrivReason('')
    setRpaAssignmentMode('')
    setRpaFinalPrivStatus({})

    try {
      const res = await fetch(apiUrl('/api/remediation/oracle-auto-clone'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approved: true,
          roles: targetRolesToProcess
            .filter(t => !overrideGrantingRoleCode || String(t.originalRoleCode || '').trim().toUpperCase() === overrideGrantingRoleCode.toUpperCase())
            .map(t => ({
              ...t,
              employees: filterToScope(t.employees),
              replacementPrivilege: effectiveReplacementPrivilege
            })),
          originalRoleName: primaryRole.originalRoleName,
          originalRoleCode: overrideGrantingRoleCode || primaryRole.originalRoleCode,
          grantingRoleCode: overrideGrantingRoleCode || primaryRole.originalRoleCode,
          selectedGrantingRoleCode: overrideGrantingRoleCode || '',
          originalRoleId: primaryRole.originalRoleId,
          originalRoleType: primaryRole.originalRoleType,
          newRoleName: primaryRole.newRoleName,
          newRoleCode: primaryRole.newRoleCode,
          customRoleName: primaryRole.customRoleName,
          customRoleCode: primaryRole.customRoleCode,
          employees: filterToScope(primaryRole.employees),
          hierarchyRows: mergedHierarchyRows,
          approvedAssignedRoleCodes: chosenParentCode ? [chosenParentCode] : [],
          selectedParentRoleCode: chosenParentCode,
          maxImmediateParents: 1,
          allowAbstractRoles: true,
          allowAggregatePrivilegeRemoval: false,
          freshStart: true,
          allowRoleReuse: false,
          addAlternativePrivilege,
          privilegeToStrip: costlyPrivilegeName,
          replacementPrivilege: effectiveReplacementPrivilege,
          headless: isHeadless
        })
      })

      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || 'Failed to start Oracle RPA automation.')
      }

      setRpaJobId(data.jobId)

      // Start status polling
      const pollTimer = setInterval(async () => {
        try {
          const pollRes = await fetch(apiUrl(`/api/remediation/oracle-status/${data.jobId}`))
          if (pollRes.ok) {
            const statusData = await pollRes.json()
            setRpaStatus(statusData.status || 'RUNNING')
            setRpaProgress(statusData.progress || 0)
            setRpaMessage(statusData.message || '')
            if (statusData.logs) setRpaLogs(statusData.logs)
            if (statusData.assignmentMode) setRpaAssignmentMode(statusData.assignmentMode)
            if (statusData.browserMode) setRpaBrowserMode(statusData.browserMode)
            if (statusData.proofScreenshot) setRpaScreenshot(statusData.proofScreenshot)
            if (statusData.userSyncSummary) setRpaUserSyncSummary(statusData.userSyncSummary)
            if (statusData.roleCodeMap) setRpaRoleCodeMap(statusData.roleCodeMap)
            if (statusData.coverageSummary) setRpaCoverageSummary(statusData.coverageSummary)
            if (statusData.savingsSummary) setRpaSavingsSummary(statusData.savingsSummary)
            if (Array.isArray(statusData.unsupportedBranches)) setRpaUnsupportedBranches(statusData.unsupportedBranches)
            if (statusData.discoveredPlan) setRpaDiscoveredPlan(statusData.discoveredPlan)
            if (Array.isArray(statusData.candidatePaths)) setRpaCandidatePaths(statusData.candidatePaths)
            setRpaCanResume(Boolean(statusData.canResume))
            if (typeof statusData.totalRolesCount === 'number') {
              setRpaVerifiedRolesCount({ verified: statusData.verifiedRolesCount || 0, total: statusData.totalRolesCount })
            }
            if (Array.isArray(statusData.manualReview)) setRpaManualReview(statusData.manualReview)
            if (statusData.currentStage) setRpaCurrentStage(statusData.currentStage)
            if (statusData.alternativePrivilegeStatus !== undefined) setRpaAltPrivStatus(String(statusData.alternativePrivilegeStatus || ''))
            if (statusData.alternativePrivilegeReason !== undefined) setRpaAltPrivReason(String(statusData.alternativePrivilegeReason || ''))
            if (statusData.assignmentMode) setRpaAssignmentMode(statusData.assignmentMode)
            if (statusData.finalPrivilegeVerification) setRpaFinalPrivStatus(statusData.finalPrivilegeVerification)

            if (statusData.status === 'COMPLETED') {
              clearInterval(pollTimer)
              setIsRpaRunning(false)
            } else if (['FAILED', 'ROLE_NOT_FOUND', 'MANUAL_REVIEW', 'PARTIAL', 'BLOCKED', 'APPROVAL_REQUIRED', 'SELECTION_REQUIRED', 'PENDING_CREATION'].includes(statusData.status)) {
              clearInterval(pollTimer)
              setIsRpaRunning(false)
              setRpaStatus(statusData.status)
              setRpaError(statusData.error || statusData.message)
            }
          }
        } catch {
          // ignore transient poll error
        }
      }, 1500)

    } catch (err: any) {
      setIsRpaRunning(false)
      setRpaStatus('FAILED')
      setRpaError(err.message)
    }
  }
  const handleLaunchRpa = () => { void runLaunchRpa() }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#0F1B2D]/60 backdrop-blur-xs animate-in fade-in duration-200">
      <div
        className="relative w-full max-w-5xl max-h-[94vh] flex flex-col rounded-2xl shadow-2xl overflow-hidden border bg-white"
        style={{
          borderColor: 'var(--line, #E1E6EE)',
          color: 'var(--ink, #0F1B2D)'
        }}
      >
        {/* Modal Header */}
        <div
          className="px-6 py-4 flex items-center justify-between border-b bg-white"
          style={{ borderColor: 'var(--line, #E1E6EE)' }}
        >
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl flex items-center justify-center text-white shadow-2xs" style={{ background: 'var(--acc, #1D4ED8)' }}>
              <Sparkles size={18} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase tracking-wider" style={{ background: 'var(--accbg, #E7EEFF)', color: 'var(--acct, #1B3FA8)' }}>
                  Enterprise Privilege Remediation Studio
                </span>
                <span className="text-[10px] font-semibold px-2.5 py-0.5 rounded-full flex items-center gap-1.5 border" style={{ background: 'var(--accbg, #E7EEFF)', color: 'var(--acct, #1B3FA8)', borderColor: 'var(--line, #E1E6EE)' }}>
                  <Info size={11} /> Preview: Up to {totalUniqueEmployees} Licenses Estimated (Unverified)
                </span>
              </div>
              <h2 className="text-base font-bold tracking-tight mt-1" style={{ color: 'var(--ink, #0F1B2D)' }}>
                Remediate Costly Privilege Across All Assigned Roles
              </h2>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-lg flex items-center justify-center text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors cursor-pointer"
          >
            <X size={18} />
          </button>
        </div>

        {/* Modal Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5" style={{ background: 'var(--bg, #F4F6FA)' }}>
          {/* Target Summary Banner */}
          <div className="p-4 rounded-xl border flex flex-wrap items-center justify-between gap-4 shadow-2xs bg-white" style={{ borderColor: 'var(--line, #E1E6EE)' }}>
            <div className="space-y-1">
              <span className="text-[10px] font-bold uppercase tracking-wider block" style={{ color: 'var(--mut, #586377)' }}>
                Target Cloud Service &amp; Costly Privilege
              </span>
              <p className="text-xs font-bold" style={{ color: 'var(--ink, #0F1B2D)' }}>{serviceName}</p>
              <div className="flex items-center gap-2 flex-wrap pt-0.5">
                <span className="px-2 py-0.5 rounded text-[11px] font-mono font-bold border" style={{ background: 'var(--rb, #FDEBEA)', color: 'var(--rt, #B3261E)', borderColor: 'var(--rb, #FDEBEA)' }}>
                  {costlyPrivilegeName}
                </span>
                <span className="text-[11px]" style={{ color: 'var(--mut, #586377)' }}>
                  inherited by <strong style={{ color: 'var(--ink, #0F1B2D)' }}>{effectiveRoles.length} roles</strong> with <strong style={{ color: 'var(--ink, #0F1B2D)' }}>{totalUniqueEmployees} total employees</strong>.
                </span>
                {roleValidations.some(v => v.isAggregatePrivilege || v.originalRoleType === 'AGGREGATE_PRIVILEGE') && (
                  <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-900 border border-purple-300 flex items-center gap-1">
                    ⚡ Bundled in Aggregate Privilege
                  </span>
                )}
              </div>
            </div>
            <div className="text-right">
              <span className="text-[10px] font-bold uppercase tracking-wider block" style={{ color: 'var(--mut, #586377)' }}>
                Total Potential Savings
              </span>
              <span className="text-2xl font-black font-mono" style={{ color: 'var(--gt, #0E6B38)' }}>
                {totalPotentialSavings > 0 ? `$${totalPotentialSavings.toLocaleString()}/mo` : `${totalUniqueEmployees} Paid Licenses`}
              </span>
              {totalUniqueEmployees > 1 && serviceCost > 0 && (
                <span className="text-[10px] block" style={{ color: 'var(--mut, #586377)' }}>
                  (${serviceCost.toLocaleString()} &times; {totalUniqueEmployees} users)
                </span>
              )}
            </div>
          </div>

          {/* 3 Steps Container */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-stretch">
            {/* Step 1: Clone Selected Roles */}
            <div className="p-4 rounded-xl border flex flex-col justify-between shadow-2xs bg-white h-full" style={{ borderColor: 'var(--line, #E1E6EE)' }}>
              <div>
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-2">
                    <span className="w-5 h-5 rounded-full text-white text-[11px] font-bold flex items-center justify-center shrink-0" style={{ background: 'var(--acc, #1D4ED8)' }}>1</span>
                    <h3 className="text-xs font-bold uppercase tracking-wider" style={{ color: 'var(--ink, #0F1B2D)' }}>
                      {roleValidations.some(v => v.isAggregatePrivilege || v.originalRoleType === 'AGGREGATE_PRIVILEGE')
                        ? `Remediate ${effectiveRoles.length} Role${effectiveRoles.length !== 1 ? 's' : ''} (Clone & Unbundle)`
                        : `Clone ${effectiveRoles.length} Role${effectiveRoles.length !== 1 ? 's' : ''} (XX_)`}
                    </h3>
                  </div>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full border" style={{ background: 'var(--accbg, #E7EEFF)', color: 'var(--acct, #1B3FA8)', borderColor: 'var(--line, #E1E6EE)' }}>
                    {effectiveRoles.length} of {availableRoles.length} selected
                  </span>
                </div>

                {/* Scope Switcher: Both Roles vs Single Role */}
                {availableRoles.length > 1 && (
                  <div className="mb-3 p-2 rounded-lg border flex flex-col gap-1.5" style={{ background: 'var(--soft, #F0F3F8)', borderColor: 'var(--line, #E1E6EE)' }}>
                    <div className="text-[10px] font-bold uppercase tracking-wider flex items-center justify-between" style={{ color: 'var(--mut, #586377)' }}>
                      <span className="flex items-center gap-1.5"><Layers size={12} style={{ color: 'var(--acc, #1D4ED8)' }} /> Remediation Scope:</span>
                    </div>
                    <div className="grid grid-cols-1 gap-1.5">
                      <button
                        type="button"
                        onClick={selectAllRoles}
                        className={`px-2.5 py-1.5 rounded-md text-[11px] font-bold border transition-all text-left flex items-center justify-between cursor-pointer ${
                          selectedRoleIds.size === availableRoles.length
                            ? 'bg-[var(--acc,#1D4ED8)] text-white border-[var(--acc,#1D4ED8)] shadow-2xs'
                            : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                        }`}
                      >
                        <span>✓ Remediate All Roles</span>
                        <span className="text-[10px] opacity-80 font-mono">({availableRoles.length} Roles)</span>
                      </button>

                      <div className="flex items-center gap-1.5 pt-0.5">
                        <span className="text-[9px] font-bold uppercase tracking-wider" style={{ color: 'var(--mut, #586377)' }}>Or Single:</span>
                        {availableRoles.map(r => (
                          <button
                            key={r.id}
                            type="button"
                            onClick={() => selectOnlyRole(r.id)}
                            className={`flex-1 px-2 py-1 rounded text-[10px] font-bold border transition-all text-left truncate flex items-center justify-between cursor-pointer ${
                              selectedRoleIds.size === 1 && selectedRoleIds.has(r.id)
                                ? 'bg-[var(--acct,#1B3FA8)] text-white border-[var(--acct,#1B3FA8)] shadow-2xs'
                                : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                            }`}
                          >
                            <span className="truncate">{r.name}</span>
                            <span className="text-[9px] opacity-80 font-mono ml-1 shrink-0">({(r.employees || []).length})</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                <div className="space-y-2.5 max-h-72 overflow-y-auto pr-0.5">
                  {availableRoles.map(r => {
                    const isSelected = selectedRoleIds.has(r.id);
                    const v = roleValidations.find(x => x.role.id === r.id);
                    const isAgg = v?.isAggregatePrivilege || v?.originalRoleType === 'AGGREGATE_PRIVILEGE';
                    const currentCode = clonedRoleConfig[r.id]?.code || buildDefaultRoleCode(r.roleCode, r.name);
                    const currentName = clonedRoleConfig[r.id]?.name || `XX_${r.name}`;
                    const isCodeTooLong = currentCode.length > 30;

                    return (
                      <div
                        key={r.id}
                        className={`p-2.5 rounded-lg border transition-all space-y-2 ${
                          isSelected
                            ? 'bg-[var(--soft,#F0F3F8)] border-[var(--line,#E1E6EE)]'
                            : 'bg-gray-50 border-gray-200 opacity-60'
                        }`}
                      >
                        <div className="flex items-center justify-between text-[11px] gap-2">
                          <label className="flex items-center gap-2 cursor-pointer font-bold flex-1 min-w-0" style={{ color: 'var(--ink, #0F1B2D)' }}>
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleRole(r.id)}
                              className="w-4 h-4 rounded accent-[var(--acc,#1D4ED8)] cursor-pointer"
                            />
                            <span className="truncate" title={r.name}>{r.name}</span>
                            {isAgg && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-extrabold bg-purple-100 text-purple-800 border border-purple-300 shrink-0 uppercase tracking-wide">
                                ⚡ Aggregate Privilege
                              </span>
                            )}
                          </label>
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded font-bold bg-white border border-[var(--line,#E1E6EE)] shrink-0" style={{ color: 'var(--ink, #0F1B2D)' }}>
                            {(r.employees || []).length} users
                          </span>
                        </div>

                        {isSelected ? (
                          <div className="space-y-2 pt-1 border-t" style={{ borderColor: 'var(--line, #E1E6EE)' }}>
                            <div className="rounded-md border bg-white px-2.5 py-2 text-[10px] leading-4 space-y-0.5" style={{ borderColor: 'var(--line, #E1E6EE)', color: 'var(--mut, #586377)' }}>
                              <div className="flex items-center justify-between">
                                <span>Execution Seq: <strong>#{v?.sequence || 1}</strong></span>
                                <span className={`px-1.5 py-0.5 rounded font-bold ${v?.valid ? 'bg-emerald-100 text-emerald-800' : 'bg-red-100 text-red-800'}`}>
                                  {v?.valid ? 'VALIDATED' : 'BLOCKED'}
                                </span>
                              </div>
                              <div>Oracle Role Name: <strong style={{ color: 'var(--ink, #0F1B2D)' }}>{v?.originalRoleName || r.name}</strong></div>
                              <div>Oracle Role Code: <code className="font-mono font-bold" style={{ color: 'var(--ink, #0F1B2D)' }}>{v?.originalRoleCode || 'Not provided in source data'}</code></div>
                              {v?.originalRoleId && <div>Oracle Role ID: <code className="font-mono">{v.originalRoleId}</code></div>}
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span>Actual Role Type:</span>
                                {isAgg ? (
                                  <span className="inline-flex items-center gap-1 font-mono font-bold text-purple-800 bg-purple-50 px-1.5 py-0.5 rounded border border-purple-300">
                                    ⚡ AGGREGATE_PRIVILEGE (Non-Copyable)
                                  </span>
                                ) : (
                                  <strong>{v?.originalRoleType || 'PENDING_ORACLE_VERIFY'}</strong>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                {isAgg && (
                                  <span className="px-1.5 py-0.5 rounded font-bold border bg-purple-100 text-purple-800 border-purple-300 flex items-center gap-1">
                                    ⚡ AGGREGATE PRIVILEGE
                                  </span>
                                )}
                                <span className={`px-1.5 py-0.5 rounded font-bold border ${
                                  v?.relationshipType === 'DIRECT'
                                    ? 'bg-blue-50 text-blue-800 border-blue-200'
                                    : v?.relationshipType === 'BOTH'
                                      ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                                      : 'bg-amber-50 text-amber-800 border-amber-200'
                                }`}>
                                  {v?.relationshipType === 'DIRECT'
                                    ? 'DIRECT'
                                    : v?.relationshipType === 'BOTH'
                                      ? 'DIRECT + INHERITED'
                                      : v?.relationshipType === 'INHERITED'
                                        ? 'INHERITED'
                                        : 'RELATIONSHIP UNKNOWN'}
                                </span>
                                <span className={`px-1.5 py-0.5 rounded font-bold border ${
                                  v?.needsHierarchy
                                    ? 'bg-purple-50 text-purple-800 border-purple-200'
                                    : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                }`}>
                                  {v?.needsHierarchy ? 'Hierarchy Needed: YES' : 'Hierarchy Needed: NO (Direct)'}
                                </span>
                              </div>
                              {v?.needsHierarchy && v.parentRoles.length > 0 && (
                                <div className="text-[9px] pt-0.5 truncate" title={v.parentRoles.join(', ')}>
                                  Immediate Parent: <span className="font-mono font-semibold">{v.parentRoles.slice(0, 2).join(', ')}{v.parentRoles.length > 2 ? ` +${v.parentRoles.length - 2} more` : ''}</span>
                                </div>
                              )}
                              {v?.needsHierarchy && v.assignedRoles && v.assignedRoles.length > 0 && v.assignedRoles[0] !== v.parentRoles[0] && (
                                <div className="text-[9px] pt-0.5 truncate" title={v.assignedRoles.join(', ')}>
                                  Assigned Endpoint: <span className="font-mono font-semibold">{v.assignedRoles.slice(0, 2).join(', ')}{v.assignedRoles.length > 2 ? ` +${v.assignedRoles.length - 2} more` : ''}</span>
                                </div>
                              )}
                              {isAgg && (
                                <div className="p-2.5 mt-1 rounded-lg bg-purple-50/90 border border-purple-200 text-purple-950 text-[10px] leading-relaxed space-y-1">
                                  <div className="flex items-center gap-1.5 font-bold text-purple-900">
                                    <AlertTriangle size={13} className="text-purple-600 shrink-0" />
                                    <span>Oracle Aggregate Privilege (Case C Remediation)</span>
                                  </div>
                                  <p>
                                    In Oracle Fusion, <strong>{v?.originalRoleName || r.name}</strong> is an <strong>Aggregate Privilege</strong> bundling a function privilege with data security. Oracle Security Console <strong>does not permit copying aggregate privileges directly</strong>.
                                  </p>
                                  <p className="text-purple-900 font-medium">
                                    <strong>Automated Action:</strong> The bot will clone its immediate parent role (<code className="font-mono font-bold bg-purple-200/70 px-1 py-0.5 rounded text-purple-900">{v?.parentRoles[0] || 'parent duty role'}</code>) and unbundle / remove this aggregate privilege from its role hierarchy.
                                  </p>
                                </div>
                              )}
                              {v && !v.valid && <div className="text-red-700 font-semibold pt-0.5">{v.issues.join(' · ')}</div>}
                              {verifiedRoleMeta[r.id]?.replacedFromCode && (
                                <div className="text-amber-700 font-semibold pt-0.5">
                                  "{verifiedRoleMeta[r.id].replacedFromCode}" already exists in Oracle — switched to "{currentCode}"
                                </div>
                              )}
                            </div>

                            {/* Editable Role Name */}
                            <div className="space-y-1">
                              <label className="text-[10px] font-bold uppercase tracking-wider block" style={{ color: 'var(--mut, #586377)' }}>
                                {isAgg
                                  ? `New Clone Role Name (For Parent Duty Role: ${v?.parentRoles[0] || 'Parent'})`
                                  : 'New Clone Role Name'}
                              </label>
                              <input
                                type="text"
                                value={currentName}
                                onChange={e => {
                                  const val = e.target.value;
                                  setClonedRoleConfig(prev => ({
                                    ...prev,
                                    [r.id]: {
                                      name: val,
                                      code: prev[r.id]?.code || currentCode
                                    }
                                  }));
                                }}
                                placeholder={isAgg ? `e.g. XX_${v?.parentRoles[0] || 'PARENT_DUTY'}` : "Enter the name for the cloned Oracle role"}
                                className="w-full text-xs font-semibold p-2 rounded bg-white border text-[var(--ink,#0F1B2D)] focus:outline-none focus:ring-2 focus:ring-[var(--acc,#1D4ED8)]/20 transition-all"
                                style={{ borderColor: 'var(--line, #E1E6EE)' }}
                              />
                            </div>

                            {/* Editable Role Code */}
                            <div className="space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <label className="text-[10px] font-bold uppercase tracking-wider" style={{ color: 'var(--mut, #586377)' }}>
                                  {isAgg
                                    ? 'New Clone Role Code (For Parent Duty Role)'
                                    : 'New Clone Role Code'}
                                </label>
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const suffix = String(Math.floor(100 + Math.random() * 900))
                                      const baseSlug = currentCode
                                        .replace(/^XX_/, '')
                                        .replace(/_[0-9]{1,6}$/, '')
                                        .replace(/[^A-Z0-9_]/g, '_')
                                        .replace(/_+$/, '') || 'ROLE'
                                      const maxSlug = Math.max(4, 30 - 3 - 1 - suffix.length)
                                      const nextCode = `XX_${baseSlug.substring(0, maxSlug).replace(/_+$/, '')}_${suffix}`
                                      const baseName = currentName.replace(/^XX_/i, '').replace(/\s+[0-9]{1,6}$/, '').trim() || r.name
                                      setClonedRoleConfig(prev => ({
                                        ...prev,
                                        [r.id]: { name: `XX_${baseName} ${suffix}`, code: nextCode }
                                      }))
                                      setVerifiedRoleMeta(prev => prev[r.id] ? { ...prev, [r.id]: { ...prev[r.id], conflict: false, replacedFromCode: currentCode } } : prev)
                                    }}
                                    className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 cursor-pointer"
                                  >
                                    Unique Code
                                  </button>
                                  <span className={`text-[9px] font-mono font-bold px-1.5 py-0.5 rounded ${
                                    isCodeTooLong
                                      ? 'bg-red-100 text-red-700 border border-red-200'
                                      : 'bg-white text-[var(--mut,#586377)] border border-[var(--line,#E1E6EE)]'
                                  }`}>
                                    {currentCode.length}/30 chars
                                  </span>
                                </div>
                              </div>
                              <input
                                type="text"
                                maxLength={30}
                                value={currentCode}
                                onChange={e => {
                                  const val = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
                                  setClonedRoleConfig(prev => ({
                                    ...prev,
                                    [r.id]: {
                                      name: prev[r.id]?.name || currentName,
                                      code: val
                                    }
                                  }));
                                }}
                                placeholder="e.g. XX_FOM_ORDER_ENTRY_SPEC"
                                className={`w-full text-xs font-mono font-bold p-2 rounded border focus:outline-none focus:ring-2 transition-all ${
                                  isCodeTooLong
                                    ? 'bg-red-50 border-red-300 text-red-900 focus:ring-red-500'
                                    : 'bg-white text-[var(--ink,#0F1B2D)] focus:ring-[var(--acc,#1D4ED8)]/20'
                                }`}
                                style={{ borderColor: isCodeTooLong ? undefined : 'var(--line, #E1E6EE)' }}
                              />
                            </div>
                          </div>
                        ) : (
                          <div className="text-[10px] text-gray-400 italic flex items-center justify-between pt-1 border-t" style={{ borderColor: 'var(--line, #E1E6EE)' }}>
                            <span>Excluded from execution</span>
                            <button
                              type="button"
                              onClick={() => toggleRole(r.id)}
                              className="text-[10px] font-bold hover:underline cursor-pointer"
                              style={{ color: 'var(--acc, #1D4ED8)' }}
                            >
                              + Include
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
              <div className="mt-3 pt-2 border-t text-[10px] flex items-center gap-1.5" style={{ borderColor: 'var(--line, #E1E6EE)', color: 'var(--mut, #586377)' }}>
                <Info size={12} /> Clones {effectiveRoles.length} selected role{effectiveRoles.length !== 1 ? 's' : ''} to preserve standard templates.
              </div>
            </div>

            {/* Step 2: Strip Costly Privilege */}
            <div className="p-4 rounded-xl border flex flex-col justify-between shadow-2xs bg-white h-full" style={{ borderColor: 'var(--line, #E1E6EE)' }}>
              <div>
                <div className="flex items-center gap-2 mb-3">
                  <span className="w-5 h-5 rounded-full text-white text-[11px] font-bold flex items-center justify-center shrink-0" style={{ background: 'var(--acc, #1D4ED8)' }}>2</span>
                  <h3 className="text-xs font-bold uppercase tracking-wider" style={{ color: 'var(--ink, #0F1B2D)' }}>
                    Strip Costly Privilege
                  </h3>
                </div>
                <div className="space-y-3">
                  {/* Costly Privilege To Remove */}
                  <div>
                    <label className="text-[10px] font-bold uppercase tracking-wider block mb-1" style={{ color: 'var(--rt, #B3261E)' }}>
                      Costly Privilege to Remove
                    </label>
                    <div className="p-2.5 rounded-lg border space-y-1" style={{ background: 'var(--rb, #FDEBEA)', borderColor: 'rgba(179,38,30,0.2)' }}>
                      <div className="text-xs font-mono font-bold break-all flex items-center gap-1.5" style={{ color: 'var(--rt, #B3261E)' }}>
                        <span className="font-bold">✕</span> {costlyPrivilegeName}
                      </div>
                      <p className="text-[10px] leading-snug" style={{ color: 'var(--rt, #B3261E)' }}>
                        Will be stripped from all <strong>{effectiveRoles.length} custom cloned role{effectiveRoles.length !== 1 ? 's' : ''}</strong>.
                      </p>
                    </div>
                  </div>

                  {/* Alternate Privilege Input (Optional) */}
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="text-[10px] font-bold uppercase tracking-wider flex items-center gap-1.5 select-none" style={{ color: 'var(--ink, #0F1B2D)' }}>
                        <span>Approved Alternate Privilege</span>
                      </label>
                      <label className="flex items-center gap-1.5 cursor-pointer text-[10px] font-semibold select-none" style={{ color: 'var(--gt, #0E6B38)' }}>
                        <input
                          type="checkbox"
                          checked={addAlternativePrivilege}
                          onChange={e => setAddAlternativePrivilege(e.target.checked)}
                          className="rounded border-emerald-400 text-emerald-600 focus:ring-emerald-500 h-3.5 w-3.5"
                        />
                        <span>Add alternative</span>
                      </label>
                    </div>
                    <input
                      type="text"
                      value={replacementPrivilege}
                      onChange={e => setReplacementPrivilege(e.target.value)}
                      placeholder={resolvedRecommendedAlt || "Enter approved alternate privilege code (optional)"}
                      className={`w-full text-xs p-2 rounded-lg border font-medium focus:outline-none transition-all bg-white text-[var(--ink,#0F1B2D)] focus:ring-2 focus:ring-[var(--acc,#1D4ED8)]/20 ${!addAlternativePrivilege ? 'opacity-75' : ''}`}
                      style={{ borderColor: 'var(--line, #E1E6EE)' }}
                    />
                    {resolvedRecommendedAlt && (() => {
                      const objType = recommendedAlternativeMeta?.objectType || 'UNKNOWN'
                      const rawStatus = recommendedAlternativeMeta?.verificationStatus || (objType === 'ROLE' ? 'ROLE_NOT_PRIVILEGE' : 'UNVERIFIED')
                      const vStatus = rawStatus === 'UNVERIFIED' && objType === 'ROLE' ? 'ROLE_NOT_PRIVILEGE' : rawStatus
                      const statusLabel = vStatus === 'VERIFIED_FREE'
                        ? 'Verified Free'
                        : vStatus === 'VERIFIED_COSTED'
                        ? 'Verified Costed'
                        : vStatus === 'ROLE_NOT_PRIVILEGE'
                        ? 'Role, not a privilege'
                        : vStatus === 'NONE'
                        ? 'No alternative found'
                        : 'Unverified — Check Oracle'
                      const statusColor = vStatus === 'VERIFIED_FREE'
                        ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                        : vStatus === 'VERIFIED_COSTED'
                        ? 'bg-red-100 text-red-800 border-red-300'
                        : vStatus === 'ROLE_NOT_PRIVILEGE'
                        ? 'bg-orange-100 text-orange-800 border-orange-300'
                        : 'bg-amber-100 text-amber-800 border-amber-300'
                      const typeLabel = objType === 'ROLE' ? 'Role' : (objType === 'PRIVILEGE' ? 'Privilege' : 'Type Unverified')
                      return (
                        <div className="flex flex-wrap items-center gap-1.5 mt-1">
                          <p className="text-[10px] font-mono leading-snug text-slate-700">
                            AI Method 2 recommended: <strong>{resolvedRecommendedAlt}</strong>
                          </p>
                          <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${statusColor}`}>
                            {statusLabel}
                          </span>
                          <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded border bg-slate-100 text-slate-700 border-slate-300">
                            {typeLabel}
                          </span>
                        </div>
                      )
                    })()}
                    <p className="text-[10px] mt-1 leading-snug" style={{ color: 'var(--mut, #586377)' }}>
                      {addAlternativePrivilege
                        ? "Optional: adds it if verified eligible in Oracle; otherwise skips with reason and removes the costed privilege."
                        : "Alternative privilege skipped — not selected. Costed privilege will be removed only."}
                    </p>
                  </div>
                </div>
              </div>
              <div className="mt-3 pt-2 border-t text-[10px] font-semibold flex items-center gap-1.5" style={{ borderColor: 'var(--line, #E1E6EE)', color: 'var(--gt, #0E6B38)' }}>
                <CheckCircle2 size={12} /> Eliminates the paid SKU dependency across all {effectiveRoles.length} roles!
              </div>
            </div>

            {/* Step 3: Swap Assignment & Target Selection */}
            <div className="p-4 rounded-xl border flex flex-col justify-between shadow-2xs bg-white h-full" style={{ borderColor: 'var(--line, #E1E6EE)' }}>
              <div>
                <div className="flex items-center gap-2 mb-3">
                  <span className="w-5 h-5 rounded-full text-white text-[11px] font-bold flex items-center justify-center shrink-0" style={{ background: 'var(--acc, #1D4ED8)' }}>3</span>
                  <h3 className="text-xs font-bold uppercase tracking-wider" style={{ color: 'var(--ink, #0F1B2D)' }}>
                    Swap {totalUniqueEmployees} Employees
                  </h3>
                </div>

                <div className="space-y-3">
                  {/* Direct vs Inherited & Hierarchy indicator */}
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-[10px] font-bold uppercase tracking-wider" style={{ color: 'var(--mut, #586377)' }}>
                        Role Assignment Hierarchy
                      </label>
                      <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${
                        scopeNeedsHierarchy
                          ? 'bg-purple-50 text-purple-800 border-purple-200'
                          : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                      }`}>
                        {scopeNeedsHierarchy ? 'Hierarchy Required' : 'No Hierarchy Needed'}
                      </span>
                    </div>
                    <div className="seg w-full">
                      <button
                        type="button"
                        onClick={() => setIsDirectAssignment(true)}
                        className={`flex-1 flex items-center justify-center gap-1.5 cursor-pointer ${isDirectAssignment ? 'on' : ''}`}
                      >
                        <CheckCircle2 size={12} /> YES (Direct)
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsDirectAssignment(false)}
                        className={`flex-1 flex items-center justify-center gap-1.5 cursor-pointer ${!isDirectAssignment ? 'on' : ''}`}
                      >
                        <Layers size={12} /> NO (Inherited)
                      </button>
                    </div>
                    <p className="text-[10px] mt-1 leading-snug" style={{ color: 'var(--mut, #586377)' }}>
                      {scopeNeedsHierarchy
                        ? `${hierarchyRoleCount} role(s) require parent hierarchy copy${directOnlyRoleCount > 0 ? ` · ${directOnlyRoleCount} direct top role(s)` : ''}.`
                        : `All ${directOnlyRoleCount} selected role(s) are direct top roles — no hierarchy copy needed.`}
                    </p>
                  </div>

                  {/* Summary Breakdown */}
                  <div>
                    <label className="text-[10px] font-bold uppercase tracking-wider block mb-1" style={{ color: 'var(--mut, #586377)' }}>
                      Swap Distribution per Role
                    </label>
                    <div className="p-2.5 rounded-lg border space-y-1.5 max-h-48 overflow-y-auto" style={{ background: 'var(--soft, #F0F3F8)', borderColor: 'var(--line, #E1E6EE)' }}>
                      {roleValidations.map(v => (
                        <div key={v.role.id} className="text-[11px] border-b pb-1.5 last:border-0 last:pb-0 space-y-1" style={{ borderColor: 'var(--line, #E1E6EE)' }}>
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate max-w-[165px] font-medium" style={{ color: 'var(--ink, #0F1B2D)' }} title={v.role.name}>{v.role.name}</span>
                            <span className="font-bold shrink-0" style={{ color: 'var(--gt, #0E6B38)' }}>{(v.role.employees || []).length} users</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1 text-[9px]">
                            {v.originalRoleType === 'AGGREGATE_PRIVILEGE' && (
                              <span className="px-1.5 py-0.5 rounded font-bold border bg-purple-100 text-purple-800 border-purple-300">
                                ⚡ Aggregate Priv
                              </span>
                            )}
                            <span className={`px-1.5 py-0.5 rounded font-bold border ${
                              v.relationshipType === 'DIRECT'
                                ? 'bg-blue-50 text-blue-800 border-blue-200'
                                : v.relationshipType === 'BOTH'
                                  ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                                  : 'bg-amber-50 text-amber-800 border-amber-200'
                            }`}>
                              {v.relationshipType === 'BOTH' ? 'DIRECT + INHERITED' : v.relationshipType}
                            </span>
                            <span className={`px-1.5 py-0.5 rounded font-bold border ${
                              v.needsHierarchy
                                ? 'bg-purple-50 text-purple-800 border-purple-200'
                                : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            }`}>
                              {v.needsHierarchy ? 'Needs Hierarchy' : 'No Hierarchy'}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              <div className="mt-3 pt-2 border-t text-[10px] flex items-center gap-1.5" style={{ borderColor: 'var(--line, #E1E6EE)', color: 'var(--mut, #586377)' }}>
                <Shield size={12} /> Total of {totalUniqueEmployees} employees swapped across {effectiveRoles.length} roles.
              </div>
            </div>
          </div>

          {/* Verification & Proof of Execution Card (shown after clicking Apply Simulation) */}
          {isSimulated && (
            <div className="p-4 rounded-xl border-2 border-sky-400 bg-sky-50/90 shadow-md animate-in fade-in slide-in-from-top-2 duration-300 space-y-3">
              <div className="flex items-center justify-between border-b border-sky-200 pb-2.5">
                <div className="flex items-center gap-2">
                  <div className="w-6 h-6 rounded-full bg-sky-600 text-white flex items-center justify-center font-bold">
                    <Info size={15} />
                  </div>
                  <div>
                    <span className="font-bold text-xs text-sky-950 uppercase tracking-wider block">
                      Simulation Preview Applied (Not Verified in Oracle)
                    </span>
                    <span className="text-[10px] text-sky-700">
                      Previewed savings only — confirmed savings require live post-remediation privilege verification
                    </span>
                  </div>
                </div>
                <span className="px-3 py-1 rounded-full text-xs font-black bg-sky-600 text-white shadow-sm flex items-center gap-1">
                  PREVIEW ONLY
                </span>
              </div>

              {/* Before vs After comparison grid */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-3 rounded-lg bg-white border border-emerald-200 text-center shadow-xs">
                  <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">Billable Users</div>
                  <div className="text-sm font-mono font-bold text-gray-900 mt-1 flex items-center justify-center gap-1.5">
                    <span className="line-through text-red-500">{totalUniqueEmployees}</span>
                    <ArrowRight size={13} className="text-gray-400" />
                    <span className="text-emerald-600 text-base font-black">0</span>
                  </div>
                  <div className="text-[10px] font-bold text-emerald-700 mt-1 bg-emerald-50 py-0.5 rounded">
                    -{totalUniqueEmployees} Users (-100%)
                  </div>
                </div>

                <div className="p-3 rounded-lg bg-white border border-emerald-200 text-center shadow-xs">
                  <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">Monthly License Cost</div>
                  <div className="text-sm font-mono font-bold text-gray-900 mt-1 flex items-center justify-center gap-1.5">
                    <span className="line-through text-red-500">${(serviceCost * totalUniqueEmployees).toLocaleString()}</span>
                    <ArrowRight size={13} className="text-gray-400" />
                    <span className="text-emerald-600 text-base font-black">$0</span>
                  </div>
                  <div className="text-[10px] font-bold text-sky-700 mt-1 bg-sky-50 py-0.5 rounded">
                    Est. ${(serviceCost * totalUniqueEmployees).toLocaleString()} (Preview)
                  </div>
                </div>

                <div className="p-3 rounded-lg bg-white border border-emerald-200 text-center shadow-xs">
                  <div className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">Role Swaps Verified</div>
                  <div className="text-sm font-mono font-bold text-emerald-700 mt-1">
                    {effectiveRoles.length} Roles &bull; {totalUniqueEmployees} Users
                  </div>
                  <div className="text-[10px] font-bold text-blue-700 mt-1 bg-blue-50 py-0.5 rounded">
                    Reassigned to XX_
                  </div>
                </div>
              </div>

              {/* Checklist */}
              {/* User-by-User Reassignment Table */}
              <div className="bg-white rounded-lg border border-emerald-200 overflow-hidden shadow-xs">
                <div className="p-2.5 bg-emerald-100/50 border-b border-emerald-200 flex items-center justify-between">
                  <div className="text-xs font-bold text-emerald-900 flex items-center gap-1.5">
                    <Users size={14} className="text-emerald-700" />
                    <span>Live Reassigned Users ({totalUniqueEmployees} Employees Swapped to Custom Role)</span>
                  </div>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-200 text-emerald-800">
                    Role Swapped: Old Role Stripped &bull; New Role Assigned
                  </span>
                </div>
                <div className="max-h-56 overflow-y-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-gray-50 border-b border-gray-200 text-[10px] font-bold text-gray-500 uppercase tracking-wider">
                      <tr>
                        <th className="px-3 py-2">User / Employee</th>
                        <th className="px-3 py-2">Previous Seeded Role</th>
                        <th className="px-3 py-2">New Assigned Custom Role</th>
                        <th className="px-3 py-2 text-right">License Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {effectiveRoles.flatMap(r => {
                        const emps = r.employees && r.employees.length > 0 ? r.employees : [{ id: employeeId || '100597', name: employeeName }]
                        const customRole = clonedRoleConfig[r.id]?.name || `XX_${r.name}`
                        return emps.map(emp => (
                          <tr key={`${r.id}_${emp.id}`} className="hover:bg-emerald-50/40 transition-colors">
                            <td className="px-3 py-2 font-semibold text-gray-900 flex items-center gap-2">
                              <div className="w-5 h-5 rounded-full bg-emerald-600 text-white text-[10px] font-bold flex items-center justify-center shrink-0">
                                {emp.name.slice(0, 2).toUpperCase()}
                              </div>
                              <span className="truncate">{emp.name}</span>
                              <span className="text-[10px] font-mono text-gray-400">({emp.id})</span>
                            </td>
                            <td className="px-3 py-2">
                              <span className="line-through text-gray-400 text-[11px] font-mono">
                                {r.name}
                              </span>
                            </td>
                            <td className="px-3 py-2">
                              <span className="inline-flex items-center gap-1 text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-300">
                                <CheckCircle2 size={11} className="text-emerald-600 shrink-0" />
                                {customRole}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-right font-bold text-emerald-700 text-[11px]">
                              ✓ 1 Paid License Saved
                            </td>
                          </tr>
                        ))
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* Export / Execution Console */}
          <div className="rounded-xl border overflow-hidden bg-white shadow-2xs" style={{ borderColor: 'var(--line, #E1E6EE)' }}>
            {/* Tabs Header */}
            <div className="flex items-center justify-between border-b px-3 py-2 flex-wrap gap-2" style={{ background: 'var(--soft, #F0F3F8)', borderColor: 'var(--line, #E1E6EE)' }}>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  onClick={() => setActiveTab('rpa')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                    activeTab === 'rpa'
                      ? 'bg-white text-[var(--acct,#1B3FA8)] shadow-2xs border border-[var(--line,#E1E6EE)]'
                      : 'text-[var(--mut,#586377)] hover:text-[var(--ink,#0F1B2D)] hover:bg-white/50 border border-transparent'
                  }`}
                >
                  <Cpu size={13} style={{ color: activeTab === 'rpa' ? 'var(--acc, #1D4ED8)' : undefined }} /> 1-Click Auto-Deploy to Oracle Cloud (RPA Bot)
                </button>
                <button
                  onClick={() => setActiveTab('hdl')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                    activeTab === 'hdl'
                      ? 'bg-white text-[var(--acct,#1B3FA8)] shadow-2xs border border-[var(--line,#E1E6EE)]'
                      : 'text-[var(--mut,#586377)] hover:text-[var(--ink,#0F1B2D)] hover:bg-white/50 border border-transparent'
                  }`}
                >
                  <Download size={13} /> Oracle HDL ({effectiveRoles.length} Roles, {totalUniqueEmployees} Users)
                </button>
                <button
                  onClick={() => setActiveTab('scim')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                    activeTab === 'scim'
                      ? 'bg-white text-[var(--acct,#1B3FA8)] shadow-2xs border border-[var(--line,#E1E6EE)]'
                      : 'text-[var(--mut,#586377)] hover:text-[var(--ink,#0F1B2D)] hover:bg-white/50 border border-transparent'
                  }`}
                >
                  <Terminal size={13} /> SCIM Batch Script
                </button>
                <button
                  onClick={() => setActiveTab('sop')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                    activeTab === 'sop'
                      ? 'bg-white text-[var(--acct,#1B3FA8)] shadow-2xs border border-[var(--line,#E1E6EE)]'
                      : 'text-[var(--mut,#586377)] hover:text-[var(--ink,#0F1B2D)] hover:bg-white/50 border border-transparent'
                  }`}
                >
                  <FileText size={13} /> Security Console SOP
                </button>
              </div>

              {/* Action Buttons */}
              <div className="flex items-center gap-2">
                {activeTab === 'hdl' && (
                  <button
                    onClick={handleDownloadHdl}
                    className="px-3 py-1.5 rounded-lg text-white text-xs font-bold flex items-center gap-1.5 shadow-2xs transition-all hover:brightness-110 cursor-pointer"
                    style={{ background: 'var(--acc, #1D4ED8)' }}
                  >
                    <Download size={12} /> Download User.dat ({effectiveRoles.length} Roles)
                  </button>
                )}
                {activeTab !== 'rpa' && (
                  <button
                    onClick={() => handleCopy(activeTab === 'hdl' ? hdlContent : scimSections)}
                    className="px-3 py-1.5 rounded-lg bg-white border hover:bg-gray-50 text-xs font-semibold flex items-center gap-1.5 transition-colors shadow-2xs cursor-pointer"
                    style={{ borderColor: 'var(--line, #E1E6EE)', color: 'var(--ink, #0F1B2D)' }}
                  >
                    {copied ? <Check size={12} className="text-emerald-600" /> : <Copy size={12} />}
                    {copied ? 'Copied!' : 'Copy Code'}
                  </button>
                )}
              </div>
            </div>

            {/* Tab 0: RPA Automation Bot */}
            {activeTab === 'rpa' && (
              <div className="p-5 bg-white text-gray-900 space-y-4">
                <div className="p-3.5 rounded-xl border flex items-start gap-3" style={{ background: 'var(--accbg, #E7EEFF)', borderColor: 'rgba(29, 78, 216, 0.2)' }}>
                  <div className="p-2 rounded-lg text-white shadow-2xs shrink-0" style={{ background: 'var(--acc, #1D4ED8)' }}>
                    <Cpu size={16} />
                  </div>
                  <div>
                    <h4 className="text-xs font-bold" style={{ color: 'var(--ink, #0F1B2D)' }}>
                      Automated Oracle Security Console Role Cloning &amp; Privilege Stripping
                    </h4>
                    <p className="text-[11px] leading-relaxed mt-0.5" style={{ color: 'var(--acct, #1B3FA8)' }}>
                      This Puppeteer RPA worker securely connects to your Oracle Fusion Cloud pod, searches for <strong>{effectiveRoles[0]?.name || roleName}</strong>, creates <strong>{clonedRoleConfig[effectiveRoles[0]?.id]?.name || `XX_${roleName}`}</strong>, deletes the costly privilege <strong>{costlyPrivilegeName}</strong>, and submits the custom role definition into Oracle’s security database automatically.
                    </p>
                  </div>
                </div>

                {/* Oracle Environment Connected Card (Direct from .env) */}
                <div className="p-4 rounded-xl border flex flex-col md:flex-row md:items-center justify-between gap-4" style={{ background: 'var(--soft, #F0F3F8)', borderColor: 'var(--line, #E1E6EE)' }}>
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                      <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border" style={{ background: 'var(--gb, #E4F5EA)', color: 'var(--gt, #0E6B38)', borderColor: 'rgba(14,107,56,0.2)' }}>
                        Oracle Instance Connected (.env)
                      </span>
                    </div>
                    <div className="text-xs pt-0.5" style={{ color: 'var(--ink, #0F1B2D)' }}>
                      <strong>Host:</strong> <span className="font-mono font-semibold" style={{ color: 'var(--acc, #1D4ED8)' }}>{oracleEnvConfig?.host || 'fa-eubg-test-saasfademo1.ds-fa.oraclepdemos.com'}</span>
                    </div>
                    <div className="text-xs" style={{ color: 'var(--mut, #586377)' }}>
                      <strong>Authenticated User:</strong> <span className="font-semibold" style={{ color: 'var(--ink, #0F1B2D)' }}>{oracleEnvConfig?.username || 'Curtis.Feitty'}</span>
                    </div>
                  </div>

                  <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3">
                    <button
                      type="button"
                      onClick={() => void handleVerifyRolesInOracle()}
                      disabled={isVerifyingOracle || isRpaRunning}
                      className="px-3 py-2 rounded-lg text-xs font-bold bg-white border hover:bg-gray-50 cursor-pointer disabled:opacity-50"
                      style={{ borderColor: 'var(--line, #E1E6EE)', color: 'var(--ink, #0F1B2D)' }}
                    >
                      {isVerifyingOracle ? 'Verifying in Oracle…' : 'Verify Role Codes (Read-Only)'}
                    </button>
                    <label className="flex items-center gap-2 cursor-pointer text-xs bg-white px-3 py-2 rounded-lg border shadow-2xs" style={{ borderColor: 'var(--line, #E1E6EE)', color: 'var(--ink, #0F1B2D)' }}>
                      <input
                        type="checkbox"
                        checked={isHeadless}
                        onChange={e => setIsHeadless(e.target.checked)}
                        disabled={isRpaRunning}
                        className="rounded accent-[var(--acc,#1D4ED8)]"
                      />
                      <span>Headless mode (uncheck to watch visible browser)</span>
                    </label>

                    <button
                      onClick={handleLaunchRpa}
                      disabled={isRpaRunning || hasValidationBlockers || liveWritesBlocked}
                      title={hasValidationBlockers ? `Fix role validation blockers: ${roleValidations.flatMap(v => v.issues).join('; ')}` : liveWritesBlocked ? 'Live Oracle writes are disabled in backend .env (REMEDIATION_READ_ONLY=true)' : 'Launch Auto-Provisioning Bot'}
                      className="px-5 py-2.5 rounded-xl text-xs font-bold text-white shadow-sm flex items-center gap-2 transition-all hover:brightness-110 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                      style={{ background: 'var(--acc, #1D4ED8)' }}
                    >
                      {isRpaRunning ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />}
                      {isRpaRunning ? 'Bot Executing in Oracle Cloud...' : 'Launch Auto-Provisioning Bot'}
                    </button>
                  </div>
                </div>

                {liveWritesBlocked && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-xs text-amber-900 font-medium flex items-center gap-2">
                    <AlertTriangle size={15} className="text-amber-700 shrink-0" />
                    <span>Live Oracle write operations are currently disabled in <code>backend/.env</code> (<code>REMEDIATION_READ_ONLY=true</code>). Set <code>REMEDIATION_READ_ONLY=false</code> to enable the Launch button.</span>
                  </div>
                )}
                {hasValidationBlockers && (
                  <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-xs text-rose-900 font-medium flex items-center gap-2">
                    <AlertTriangle size={15} className="text-rose-700 shrink-0" />
                    <span>Validation Blockers: {roleValidations.flatMap(v => v.issues).join(' · ')}</span>
                  </div>
                )}

                {/* Compact Scope Summary + single immediate parent selector when multiple exist */}
                {hierarchySummary.totalParentRoles > 0 && (
                  <div className="px-3.5 py-2.5 rounded-xl border bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs" style={{ borderColor: 'var(--line, #E1E6EE)' }}>
                    <span className="font-bold text-slate-900">Immediate-Parent Scope (1 Parent)</span>
                    {immediateParentOptions.length > 1 ? (
                      <select
                        value={selectedParentRoleCode || immediateParentOptions[0]}
                        disabled={isRpaRunning}
                        onChange={e => setSelectedParentRoleCode(e.target.value)}
                        aria-label="Selected immediate parent role"
                        className="text-[11px] font-mono px-2 py-1 rounded border border-slate-300 bg-white text-slate-800 max-w-[320px]"
                      >
                        {immediateParentDetails.map(d => (
                          <option key={d.code} value={d.code}>
                            {d.code} ({d.directEmployeeCount.toLocaleString()} direct{d.higherLevelInheritedCount > 0 ? `, ${d.higherLevelInheritedCount.toLocaleString()} higher-level` : ''})
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-[11px] font-semibold text-slate-600">
                        {hierarchySummary.totalUsers.toLocaleString()} affected employee(s)
                      </span>
                    )}
                  </div>
                )}

                {/* Live RPA Progress Card */}
                {rpaStatus !== 'IDLE' && (
                  <div className="p-4 rounded-xl border bg-gray-900 text-gray-100 space-y-3 font-mono shadow-md">
                    <div className="flex items-center justify-between text-xs">
                      <div className="flex items-center gap-2">
                        <span className={`w-2.5 h-2.5 rounded-full ${isRpaRunning ? 'bg-amber-400 animate-ping' : rpaStatus === 'COMPLETED' ? 'bg-emerald-400' : 'bg-red-400'}`}></span>
                        <strong className="text-white uppercase font-sans">Execution Status:</strong>
                        <span className={`font-sans font-bold ${rpaStatus === 'ROLE_NOT_FOUND' ? 'text-red-400 bg-red-950/60 px-2 py-0.5 rounded border border-red-700 text-[11px]' : 'text-purple-300'}`}>
                          {rpaStatus === 'ROLE_NOT_FOUND' ? 'ROLE NOT FOUND' : (rpaMessage || rpaStatus)}
                        </span>
                      </div>
                      <span className="text-xs font-bold text-purple-400 font-mono">{rpaProgress}%</span>
                    </div>

                    {/* Progress Bar */}
                    <div className="w-full bg-gray-800 rounded-full h-2 overflow-hidden border border-gray-700">
                      <div
                        className={`h-full transition-all duration-300 ${
                          rpaStatus === 'COMPLETED'
                            ? 'bg-emerald-500'
                            : (rpaStatus === 'FAILED' || rpaStatus === 'ROLE_NOT_FOUND')
                            ? 'bg-red-500'
                            : 'bg-gradient-to-r from-purple-500 to-indigo-500'
                        }`}
                        style={{ width: `${rpaProgress}%` }}
                      ></div>
                    </div>

                    {rpaJobId && (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-gray-400">
                        <span>Execution Job: {rpaJobId}</span>
                        {rpaVerifiedRolesCount && rpaVerifiedRolesCount.total > 0 && (
                          <span className="text-emerald-300">
                            Verified Roles: {rpaVerifiedRolesCount.verified}/{rpaVerifiedRolesCount.total}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Resume From Checkpoint removed from normal UI — every Launch Bot click executes fresh from the beginning. Previous journals remain preserved server-side for audit only. */}

                    {rpaStatus === 'SELECTION_REQUIRED' && rpaCandidatePaths.length > 0 && (
                      <div className="p-3.5 rounded-xl bg-amber-950/80 border border-amber-500/90 text-xs font-sans text-amber-100 flex flex-col gap-2.5">
                        <div>
                          <div className="font-bold text-amber-200">
                            Select Verified Remediation Path ({rpaCandidatePaths.length} options)
                          </div>
                          <div className="text-[11px] text-amber-300/90">
                            Multiple active paths match this privilege. Select the exact remediation path to continue; no automatic selection was made.
                          </div>
                        </div>
                        <div className="flex flex-col gap-1.5">
                          {rpaCandidatePaths.map((cp, idx) => {
                            const targetCode = cp.immediateParentCode || cp.effectiveAssignedCode || cp.grantingRoleCode
                            const users = cp.matchedUsers?.length ? cp.matchedUsers : (cp.effectiveUsers || [])
                            return (
                              <button
                                key={`${cp.grantingRoleCode}_${targetCode}_${idx}`}
                                type="button"
                                disabled={isRpaRunning || liveWritesBlocked}
                                onClick={() => {
                                  setSelectedParentRoleCode(targetCode)
                                  void runLaunchRpa({
                                    grantingRoleCode: cp.grantingRoleCode,
                                    immediateParentCode: cp.immediateParentCode || '',
                                    matchedUsers: users,
                                  })
                                }}
                                className="text-left p-2.5 rounded-lg bg-slate-900/90 hover:bg-slate-800 border border-amber-600/60 hover:border-amber-400 transition cursor-pointer disabled:opacity-50"
                              >
                                <div className="font-mono text-[11px] text-amber-100 font-semibold">
                                  {cp.grantingRoleCode}
                                  {cp.immediateParentCode ? ` → ${cp.immediateParentCode}` : ' (Direct)'}
                                  {cp.immediateParentName && cp.immediateParentName !== cp.immediateParentCode ? ` (${cp.immediateParentName})` : ''}
                                </div>
                                <div className="text-[10px] text-slate-300 mt-0.5">
                                  {typeof cp.directEmployeeCount === 'number' ? `${cp.directEmployeeCount} direct active user(s) · ` : ''}
                                  {users.length} matched user(s){users.length > 0 ? `: ${users.slice(0, 4).join(', ')}${users.length > 4 ? '…' : ''}` : ''}
                                </div>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {(rpaStatus === 'APPROVAL_REQUIRED' || (rpaStatus === 'MANUAL_REVIEW' && rpaDiscoveredPlan)) && (rpaDiscoveredPlan || (rpaManualReview && rpaManualReview.length > 0)) && (() => {
                      const aggItems = ((rpaDiscoveredPlan?.manualReview || rpaManualReview || []) as any[])
                        .filter((m: any) => m && m.roleType === 'AGGREGATE_PRIVILEGE')
                      const requiresAggApproval = aggItems.length > 0
                      const aggImpacts = rpaDiscoveredPlan?.aggregatePrivilegeImpacts || {}
                      const aggBindings = aggItems.flatMap((m: any) => {
                        const impact = aggImpacts[m.roleCode] || {}
                        const bundled = Array.isArray(m.bundledPrivileges) ? m.bundledPrivileges : (Array.isArray(impact.bundledPrivileges) ? impact.bundledPrivileges : [])
                        const parents = Array.isArray(m.discoveredParentRoles) ? m.discoveredParentRoles : []
                        return parents.map((parentRoleCode: string) => ({
                          approved: aggregateImpactApproved,
                          parentRoleCode,
                          aggregateRoleCode: m.roleCode,
                          bundledPrivileges: bundled,
                        }))
                      })
                      return (
                      <div className="p-3.5 rounded-xl bg-amber-950/80 border border-amber-600/90 text-xs font-sans text-amber-100 flex flex-col gap-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="font-bold text-amber-200">
                              Execution Approval Required: Discovered Remediation Scope
                            </div>
                            <div className="text-[11px] text-amber-300/90">
                              {rpaDiscoveredPlan?.proposedRoles?.length
                                ? `Roles: ${(rpaDiscoveredPlan?.proposedRoles || []).map((r: any) => `${r.originalRoleCode} → ${r.newRoleCode}`).join(' | ')}`
                                : 'Review the complete discovered role hierarchy and employee assignments before approving live execution.'}
                            </div>
                          </div>
                        </div>
                        {requiresAggApproval && (
                          <div className="p-2.5 rounded-lg bg-slate-900/90 border border-amber-500/70 space-y-1.5">
                            <div className="font-semibold text-amber-200 text-[11px]">
                              Aggregate Privilege Impact Confirmation Required
                            </div>
                            {aggItems.map((m: any, i: number) => {
                              const impact = aggImpacts[m.roleCode] || {}
                              const bundled = Array.isArray(m.bundledPrivileges) ? m.bundledPrivileges : (Array.isArray(impact.bundledPrivileges) ? impact.bundledPrivileges : [])
                              return (
                                <div key={`${m.roleCode}_${i}`} className="text-[10px] text-slate-300 font-mono">
                                  <div>Aggregate: {m.roleCode} · Parent(s): {(m.discoveredParentRoles || []).join(', ') || 'Unknown'}</div>
                                  <div>Bundled privileges impacted ({bundled.length}): {bundled.length > 0 ? bundled.slice(0, 6).join(', ') : 'Unverified'}</div>
                                </div>
                              )
                            })}
                            <label className="flex items-start gap-2 text-[11px] text-amber-100 cursor-pointer pt-1">
                              <input
                                type="checkbox"
                                checked={aggregateImpactApproved}
                                onChange={(e) => setAggregateImpactApproved(e.target.checked)}
                                className="mt-0.5"
                              />
                              <span>I explicitly approve removing the exact aggregate privilege relationship(s) and bundled permission impact listed above.</span>
                            </label>
                          </div>
                        )}
                        <div className="flex justify-end">
                          <button
                            type="button"
                            disabled={isRpaRunning || liveWritesBlocked || (requiresAggApproval && !aggregateImpactApproved)}
                            onClick={async () => {
                              setIsRpaRunning(true)
                              setShowLivePreview(true)
                              setRpaBrowserMode('')
                              setRpaStatus('INITIALIZING')
                              setRpaError(null)
                              const allowAgg = Boolean(requiresAggApproval && aggregateImpactApproved)
                              const approvedAggCodes = allowAgg ? aggItems.map((m: any) => m.roleCode).filter(Boolean) : []
                              const payload: any = {
                                approved: true,
                                freshStart: true,
                                allowRoleReuse: false,
                                allowAbstractRoles: true,
                                allowAggregatePrivilegeRemoval: allowAgg,
                                approvedAggregatePrivileges: approvedAggCodes,
                                aggregateApprovalBindings: allowAgg ? aggBindings : [],
                                headless: isHeadless,
                              }
                              if (rpaDiscoveredPlan) {
                                payload.plan = {
                                  ...rpaDiscoveredPlan,
                                  allowAbstractRoles: true,
                                  allowAggregatePrivilegeRemoval: allowAgg,
                                  approvedAggregatePrivileges: approvedAggCodes,
                                  aggregateApprovalBindings: allowAgg ? aggBindings : [],
                                }
                              } else {
                                handleLaunchRpa()
                                return
                              }
                              const res = await fetch(apiUrl('/api/remediation/oracle-auto-clone'), {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify(payload),
                              })
                              const d = await res.json()
                              if (!res.ok) {
                                setIsRpaRunning(false)
                                setRpaStatus('FAILED')
                                setRpaError(d.error || 'Could not start approved plan.')
                                return
                              }
                              setRpaJobId(d.jobId)
                              const t = setInterval(async () => {
                                try {
                                  const sr = await fetch(apiUrl(`/api/remediation/oracle-status/${d.jobId}`))
                                  if (!sr.ok) return
                                  const sd = await sr.json()
                                  setRpaStatus(sd.status || 'RUNNING')
                                  setRpaProgress(sd.progress || 0)
                                  setRpaMessage(sd.message || '')
                                  if (sd.logs) setRpaLogs(sd.logs)
                                  if (sd.assignmentMode) setRpaAssignmentMode(sd.assignmentMode)
                                  if (sd.browserMode) setRpaBrowserMode(sd.browserMode)
                                  if (sd.proofScreenshot) setRpaScreenshot(sd.proofScreenshot)
                                  if (sd.userSyncSummary) setRpaUserSyncSummary(sd.userSyncSummary)
                                  if (sd.roleCodeMap) setRpaRoleCodeMap(sd.roleCodeMap)
                                  if (sd.savingsSummary) setRpaSavingsSummary(sd.savingsSummary)
                                  setRpaCanResume(Boolean(sd.canResume))
                                  if (Array.isArray(sd.candidatePaths)) setRpaCandidatePaths(sd.candidatePaths)
                                  if (Array.isArray(sd.manualReview)) setRpaManualReview(sd.manualReview)
                                  if (sd.currentStage) setRpaCurrentStage(sd.currentStage)
                                  if (sd.alternativePrivilegeStatus !== undefined) setRpaAltPrivStatus(String(sd.alternativePrivilegeStatus || ''))
                                  if (sd.alternativePrivilegeReason !== undefined) setRpaAltPrivReason(String(sd.alternativePrivilegeReason || ''))
                                  if (sd.assignmentMode) setRpaAssignmentMode(sd.assignmentMode)
                                  if (sd.finalPrivilegeVerification) setRpaFinalPrivStatus(sd.finalPrivilegeVerification)
                                  if (['COMPLETED', 'FAILED', 'ROLE_NOT_FOUND', 'MANUAL_REVIEW', 'PARTIAL', 'BLOCKED', 'APPROVAL_REQUIRED', 'SELECTION_REQUIRED', 'PENDING_CREATION'].includes(sd.status)) {
                                    clearInterval(t)
                                    setIsRpaRunning(false)
                                    if (sd.status !== 'COMPLETED') setRpaError(sd.error || sd.message)
                                  }
                                } catch { }
                              }, 1500)
                            }}
                            className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs cursor-pointer disabled:opacity-50"
                          >
                            Approve Plan &amp; Execute Live
                          </button>
                        </div>
                      </div>
                      )
                    })()}

                    {rpaUserSyncSummary && (() => {
                      const targetTotal = (rpaUserSyncSummary.resolved && rpaUserSyncSummary.resolved > 0)
                        ? rpaUserSyncSummary.resolved
                        : (rpaUserSyncSummary.attempted ?? 0)
                      const assignedCount = rpaUserSyncSummary.assigned ?? 0
                      const revokedCount = rpaUserSyncSummary.revoked ?? 0
                      const currentUsers = rpaUserSyncSummary.currentBatchUsers || []
                      const addedUsers = (rpaUserSyncSummary.recentAddedUsers && rpaUserSyncSummary.recentAddedUsers.length > 0)
                        ? rpaUserSyncSummary.recentAddedUsers
                        : (rpaUserSyncSummary.sampleUsers || [])
                      const revokedUsersList = rpaUserSyncSummary.recentRevokedUsers || []

                      return (
                        <div className="p-3 rounded-lg bg-indigo-950/60 border border-indigo-700/70 text-[11px] font-sans text-indigo-100 space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <span className="font-bold text-indigo-300">Automated Bulk User Sync:</span>{' '}
                              <span className="font-mono">{rpaUserSyncSummary.oldRoleCode} → {rpaUserSyncSummary.newRoleCode}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                              {rpaUserSyncSummary.resolved !== undefined && rpaUserSyncSummary.attempted !== undefined && rpaUserSyncSummary.resolved < rpaUserSyncSummary.attempted && (
                                <span className="px-2 py-0.5 rounded bg-amber-900/60 text-amber-200 border border-amber-700/70">
                                  Resolved: {rpaUserSyncSummary.resolved}/{rpaUserSyncSummary.attempted}
                                </span>
                              )}
                              {rpaUserSyncSummary.batchIndex && rpaUserSyncSummary.totalBatches && (
                                <span className="px-2 py-0.5 rounded bg-indigo-900/80 text-indigo-200 border border-indigo-600/70">
                                  Batch {rpaUserSyncSummary.batchIndex}/{rpaUserSyncSummary.totalBatches}
                                </span>
                              )}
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
                                style={{
                                  width: `${Math.min(100, Math.round((assignedCount / Math.max(1, targetTotal)) * 100))}%`,
                                }}
                              />
                            </div>
                          )}

                          {/* Live in-flight batch of users currently being added */}
                          {rpaUserSyncSummary.phase === 'ASSIGNING_USERS' && currentUsers.length > 0 && (
                            <div className="bg-indigo-950/90 border border-indigo-700/80 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between text-[10px] text-indigo-200 font-semibold">
                                <span className="flex items-center gap-1.5">
                                  <Loader2 size={11} className="animate-spin text-indigo-300" />
                                  Adding users to {rpaUserSyncSummary.newRoleCode} (in-flight batch of {currentUsers.length}):
                                </span>
                              </div>
                              <div className="flex flex-wrap gap-1 max-h-16 overflow-y-auto">
                                {currentUsers.slice(0, 24).map((u, idx) => (
                                  <span
                                    key={`${u}-${idx}`}
                                    className="px-1.5 py-0.5 rounded bg-indigo-900/70 border border-indigo-600/60 text-indigo-100 font-mono text-[10px]"
                                  >
                                    + {u}
                                  </span>
                                ))}
                                {currentUsers.length > 24 && (
                                  <span className="px-1.5 py-0.5 text-[10px] font-mono text-indigo-300">
                                    +{currentUsers.length - 24} more…
                                  </span>
                                )}
                              </div>
                            </div>
                          )}

                          {/* Live feed of users successfully added */}
                          {addedUsers.length > 0 && (
                            <div className="bg-black/50 border border-emerald-800/70 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between text-[10px] text-emerald-300 font-semibold">
                                <span className="flex items-center gap-1">
                                  <CheckCircle2 size={11} />
                                  Users Added to {rpaUserSyncSummary.newRoleCode} ({assignedCount}/{targetTotal})
                                </span>
                                {addedUsers.length < assignedCount && (
                                  <span className="text-[9px] font-mono text-emerald-400/80">
                                    showing latest {addedUsers.length}
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto">
                                {addedUsers.slice().reverse().map((u, idx) => (
                                  <span
                                    key={`${u}-${idx}`}
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-950/90 border border-emerald-700/70 text-emerald-200 font-mono text-[10px]"
                                  >
                                    <Check size={9} className="text-emerald-400 shrink-0" />
                                    {u}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {/* Live feed of users revoked from old role */}
                          {revokedUsersList.length > 0 && (
                            <div className="bg-black/40 border border-blue-800/60 rounded p-2 space-y-1">
                              <div className="flex items-center justify-between text-[10px] text-blue-300 font-semibold">
                                <span>Old Role {rpaUserSyncSummary.oldRoleCode} Revoked ({revokedCount}/{assignedCount})</span>
                                {revokedUsersList.length < revokedCount && (
                                  <span className="text-[9px] font-mono text-blue-300/75">
                                    showing latest {revokedUsersList.length}
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-1 max-h-16 overflow-y-auto">
                                {revokedUsersList.slice().reverse().map((u, idx) => (
                                  <span
                                    key={`${u}-${idx}`}
                                    className="px-1.5 py-0.5 rounded bg-blue-950/80 border border-blue-700/60 text-blue-200 font-mono text-[10px]"
                                  >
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

                    {/* Auto-opening Live Browser Preview (2s masked JPEG polling, zero RPA logic changes) */}
                    {showLivePreview && (
                      <LiveBrowserPreview
                        jobId={rpaJobId}
                        isRunning={isRpaRunning}
                        status={rpaStatus}
                        browserMode={rpaBrowserMode}
                        fallbackScreenshot={rpaScreenshot}
                        onClose={() => setShowLivePreview(false)}
                      />
                    )}

                    {/* 11 Flow-Aware Execution Steps + compact unresolved employee summary */}
                    <EssentialExecutionSteps
                      status={rpaStatus}
                      currentStage={rpaCurrentStage}
                      logs={rpaLogs}
                      flowType={
                        roleValidations.some(v => v.isAggregatePrivilege || v.originalRoleType === 'AGGREGATE_PRIVILEGE')
                          ? 'AGGREGATE_PRIVILEGE'
                          : (scopeNeedsHierarchy ? 'HIERARCHY' : 'DIRECT')
                      }
                      progress={rpaProgress}
                      hasAlternativePrivilege={Boolean(effectiveReplacementPrivilege)}
                      alternativePrivilegeStatus={rpaAltPrivStatus}
                      alternativePrivilegeReason={rpaAltPrivReason}
                      hasImmediateParent={scopeNeedsHierarchy}
                      verifiedRolesCount={rpaVerifiedRolesCount?.verified ?? 0}
                      totalRolesCount={rpaVerifiedRolesCount?.total ?? 0}
                      userSyncAssigned={rpaUserSyncSummary?.assigned ?? 0}
                      noAssignmentsPerformed={Boolean((rpaUserSyncSummary as any)?.noAssignmentsPerformed)}
                      assignmentsSkipped={Boolean((rpaUserSyncSummary as any)?.skipped)}
                      unresolvedEmployeesCount={
                        (rpaSavingsSummary?.unresolvedHigherLevelUsers ?? rpaCoverageSummary?.unresolvedHigherLevelUsers ?? 0) +
                        (rpaSavingsSummary?.unresolvedUnsupportedBranchUsers ?? rpaCoverageSummary?.unresolvedUnsupportedBranchUsers ?? 0)
                      }
                      error={rpaError}
                    />

                    {rpaSavingsSummary && (rpaSavingsSummary.verifiedPrivilegeClearanceCount !== undefined || rpaSavingsSummary.confirmedLicenseSavings !== undefined) && (
                      <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono px-2.5 py-1.5 rounded-lg bg-slate-900/70 border border-slate-700/80 text-slate-200">
                        <span>Privilege Cleared: <strong className="text-sky-300">{rpaSavingsSummary.verifiedPrivilegeClearanceCount ?? 0}</strong></span>
                        <span>·</span>
                        <span>
                          Confirmed License Savings:{' '}
                          <strong className={rpaSavingsSummary.skuEligibilityVerified ? 'text-emerald-300' : 'text-amber-300'}>
                            {rpaSavingsSummary.confirmedLicenseSavings ?? 0}
                            {!rpaSavingsSummary.skuEligibilityVerified ? ' (Unconfirmed — SKU eligibility not verified)' : ''}
                          </strong>
                        </span>
                      </div>
                    )}

                    {/* Prominent Role Not Found / Genuine Execution Error Alert */}
                    {(rpaStatus === 'ROLE_NOT_FOUND' || rpaError?.toLowerCase().includes('not found') || rpaError?.toLowerCase().includes('does not match')) ? (
                      <div className="p-3 rounded-lg bg-red-950/70 border border-red-600 text-red-200 text-xs space-y-1.5 font-sans">
                        <div className="flex items-center gap-2 font-bold text-red-300 text-sm">
                          <AlertTriangle size={16} className="text-red-400 shrink-0" />
                          <span>Role Not Found in Demo Instance</span>
                        </div>
                        <p className="font-mono text-[11px] text-red-200 leading-relaxed">
                          {rpaError || `The role "${roleName}" was not found or does not match any role in the Oracle demo instance.`}
                        </p>
                      </div>
                    ) : rpaError ? (
                      <div className="text-xs text-red-300 bg-red-950/50 p-2.5 rounded border border-red-700 font-mono">
                        {rpaError}
                      </div>
                    ) : null}

                    {/* Detailed real-time RPA execution log (expanded by default, deduplicated) */}
                    <div>
                      <button
                        type="button"
                        onClick={() => setShowRpaDetailsLog(v => !v)}
                        className="text-[10px] text-gray-300 hover:text-white font-sans font-semibold cursor-pointer flex items-center gap-1"
                      >
                        <Terminal size={11} />
                        {showRpaDetailsLog ? 'Hide execution log' : 'Show execution log'}
                      </button>
                      {showRpaDetailsLog && (
                        <div className="mt-1.5 bg-black/80 p-3 rounded-lg text-[11px] text-emerald-400 font-mono max-h-56 overflow-y-auto space-y-1 border border-gray-800">
                          {getDeduplicatedLogs(rpaLogs).map((log, i) => (
                            <div key={i} className="flex items-start gap-1.5">
                              <span className="text-gray-500">&gt;</span>
                              <span>{log}</span>
                            </div>
                          ))}
                          {isRpaRunning && (
                            <div className="flex items-center gap-1 text-purple-300 animate-pulse">
                              <span>&gt;</span>
                              <span className="inline-block w-2 h-4 bg-purple-400"></span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Proof Screenshot */}
                    {rpaScreenshot && (
                      <div className="pt-2 border-t border-gray-800">
                        <div className="flex items-center justify-between text-xs mb-2">
                          <span className="text-emerald-400 font-sans font-bold flex items-center gap-1.5">
                            <CheckCircle2 size={13} /> Oracle Cloud Confirmation Proof Screenshot
                          </span>
                          <a
                            href={proofAssetUrl(rpaScreenshot)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-blue-400 hover:text-blue-300 flex items-center gap-1 text-[11px] font-sans"
                          >
                            <ExternalLink size={11} /> Open Full Size
                          </a>
                        </div>
                        <div className="rounded-lg overflow-hidden border border-gray-700 max-h-48 bg-black">
                          <img
                            src={proofAssetUrl(rpaScreenshot)}
                            alt="Oracle Cloud Remediation Proof"
                            className="w-full object-cover"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Tab 1: HDL */}
            {activeTab === 'hdl' && (
              <div className="p-4 bg-gray-900 text-gray-100 font-mono text-xs overflow-x-auto leading-relaxed max-h-64">
                <pre>{hdlContent}</pre>
              </div>
            )}

            {/* Tab 2: SCIM REST */}
            {activeTab === 'scim' && (
              <div className="p-4 bg-gray-900 text-gray-100 font-mono text-xs overflow-x-auto leading-relaxed max-h-64">
                <pre>{scimSections}</pre>
              </div>
            )}

            {/* Tab 3: SOP */}
            {activeTab === 'sop' && (
              <div className="p-4 bg-white text-gray-800 text-xs space-y-2.5">
                <ol className="list-decimal pl-5 space-y-1.5 leading-relaxed">
                  <li>Log in to Oracle Fusion Cloud as <strong>IT Security Manager</strong>.</li>
                  <li>Navigate to: <strong>Navigator &gt; Tools &gt; Security Console &gt; Roles</strong>.</li>
                  <li>For each of the <strong>{effectiveRoles.length} roles</strong> listed in Step 1:
                    <ul className="list-disc pl-5 mt-1 space-y-0.5">
                      {effectiveRoles.map(r => (
                        <li key={r.id}>
                          Search <code>{r.name}</code> &gt; Copy Role &gt; Name it <code>{clonedRoleConfig[r.id]?.name || `XX_${r.name}`}</code> &gt; Strip <code>{costlyPrivilegeName}</code>
                          {effectiveReplacementPrivilege ? (
                            <> &gt; Add Alternate Privilege <code>{effectiveReplacementPrivilege}</code>.</>
                          ) : (
                            <> (No alternate privilege &mdash; stripped only).</>
                          )}
                        </li>
                      ))}
                    </ul>
                  </li>
                  <li>Click <strong>Download User.dat</strong> above to get the complete batch file covering all <strong>{totalUniqueEmployees} employees across all {effectiveRoles.length} roles</strong>.</li>
                  <li>Go to <strong>My Client Groups &gt; Data Exchange &gt; Import and Load Data</strong> &gt; Upload the <code>User.dat</code> zip file.</li>
                  <li>Run scheduled process: <strong>Send Pending LDAP Requests</strong> to complete the swap for all {totalUniqueEmployees} employees!</li>
                </ol>
              </div>
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div
          className="px-6 py-3.5 border-t flex items-center justify-between"
          style={{ background: 'var(--soft, #F0F3F8)', borderColor: 'var(--line, #E1E6EE)' }}
        >
          <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--mut, #586377)' }}>
            <span className="dot dg"></span>
            Multi-role remediation covers <strong style={{ color: 'var(--ink, #0F1B2D)' }}>{effectiveRoles.length} role{effectiveRoles.length !== 1 ? 's' : ''}</strong> and <strong style={{ color: 'var(--ink, #0F1B2D)' }}>{totalUniqueEmployees} unique employees</strong>.
          </div>

          <div className="flex items-center gap-3">
            <button
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-semibold bg-white border hover:bg-gray-100 transition-colors cursor-pointer"
              style={{ borderColor: 'var(--line, #E1E6EE)', color: 'var(--ink, #0F1B2D)' }}
            >
              Close
            </button>
            <button
              onClick={handleSimulate}
              disabled={isSimulated}
              className="px-5 py-2.5 rounded-xl text-xs font-bold text-white shadow-sm flex items-center gap-2 transition-all cursor-pointer hover:brightness-110 disabled:opacity-90"
              style={{ background: isSimulated ? 'var(--gt, #0E6B38)' : 'var(--acc, #1D4ED8)' }}
            >
              {isSimulated ? <Check size={14} /> : <RefreshCw size={14} />}
              {isSimulated
                ? `Simulation Applied (-${totalUniqueEmployees} Licenses across ${effectiveRoles.length} Roles)!`
                : `Apply Simulation To Dashboard (-${totalUniqueEmployees} Licenses across ${effectiveRoles.length} Roles)`}
            </button>
            {isSimulated && (
              <button
                onClick={onClose}
                className="px-4 py-2.5 rounded-xl text-xs font-bold text-white shadow-sm flex items-center gap-1.5 transition-all hover:brightness-110 cursor-pointer"
                style={{ background: 'var(--gt, #0E6B38)' }}
              >
                <Check size={14} /> View Reassigned Users in Dashboard
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
