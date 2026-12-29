import { CheckCircle2, Circle, Loader2, AlertTriangle, XCircle } from 'lucide-react'

export type StepState = 'pending' | 'active' | 'done' | 'skipped' | 'failed'
export type RemediationFlowType = 'DIRECT' | 'HIERARCHY' | 'AGGREGATE_PRIVILEGE'

export interface EssentialStepsProps {
  status: string
  currentStage?: string
  logs?: string[]
  flowType?: RemediationFlowType
  progress?: number
  hasAlternativePrivilege: boolean
  alternativePrivilegeStatus?: string
  alternativePrivilegeReason?: string
  hasImmediateParent: boolean
  verifiedRolesCount?: number
  totalRolesCount?: number
  userSyncAssigned?: number
  unresolvedEmployeesCount?: number
  noAssignmentsPerformed?: boolean
  assignmentsSkipped?: boolean
  error?: string | null
}

function dedupeLogs(logs: string[] = []): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const line of logs) {
    const clean = String(line || '').replace(/^\[\d{4}-\d{2}-\d{2}T[^\]]+\]\s*/, '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(line)
  }
  return out
}

export function getDeduplicatedLogs(logs: string[] = []): string[] {
  return dedupeLogs(logs)
}

export default function EssentialExecutionSteps({
  status,
  currentStage = '',
  logs = [],
  flowType,
  progress,
  hasAlternativePrivilege,
  alternativePrivilegeStatus = '',
  alternativePrivilegeReason = '',
  hasImmediateParent,
  verifiedRolesCount = 0,
  totalRolesCount = 0,
  userSyncAssigned = 0,
  unresolvedEmployeesCount = 0,
  noAssignmentsPerformed = false,
  assignmentsSkipped = false,
  error = null,
}: EssentialStepsProps) {
  const upperStatus = String(status || '').toUpperCase()
  const upperStage = String(currentStage || '').toUpperCase()
  const joined = logs.join('\n').toLowerCase()

  const resolvedFlow: RemediationFlowType =
    flowType || (hasImmediateParent ? 'HIERARCHY' : 'DIRECT')

  const isDirect = resolvedFlow === 'DIRECT'
  const isHierarchy = resolvedFlow === 'HIERARCHY'
  const isAggregate = resolvedFlow === 'AGGREGATE_PRIVILEGE'

  const isPendingCreation = upperStatus === 'PENDING_CREATION' || upperStage === 'PENDING_CREATION'
  const isComplete = upperStatus === 'COMPLETED'
  const isPartial = upperStatus === 'PARTIAL'
  const isFailed = ['FAILED', 'ROLE_NOT_FOUND', 'MANUAL_REVIEW', 'BLOCKED'].includes(upperStatus)
  const isTerminal = isComplete || isPartial || isFailed || isPendingCreation

  const searchDone =
    joined.includes('verified costed privilege') ||
    joined.includes('matched role in table') ||
    ['COPY_ROLE', 'REMOVE_PRIVILEGE', 'ADD_PRIVILEGE', 'VERIFY_ROLE', 'REPLACE_CHILD_ROLE', 'REMOVE_CHILD_ROLE', 'REPLACE_EMPLOYEE_ASSIGNMENT', 'FINAL_PRIVILEGE_CHECK'].includes(upperStage) ||
    isComplete

  const copyOrigMatches = logs.filter(l => l.toLowerCase().includes('role copied successfully'))
  const copyOrigDone =
    !isAggregate &&
    (copyOrigMatches.length >= 1 ||
      ['REMOVE_PRIVILEGE', 'ADD_PRIVILEGE', 'VERIFY_ROLE', 'REPLACE_CHILD_ROLE', 'REMOVE_CHILD_ROLE', 'REPLACE_EMPLOYEE_ASSIGNMENT', 'FINAL_PRIVILEGE_CHECK'].includes(upperStage) ||
      isComplete)

  const removeDone =
    !isAggregate &&
    (joined.includes('costed privilege removed successfully') ||
      ['ADD_PRIVILEGE', 'REPLACE_CHILD_ROLE', 'REMOVE_CHILD_ROLE', 'REPLACE_EMPLOYEE_ASSIGNMENT', 'FINAL_PRIVILEGE_CHECK'].includes(upperStage) ||
      (isDirect && upperStage === 'VERIFY_ROLE') ||
      isComplete)

  const structuredAltStatus = String(alternativePrivilegeStatus || '').trim()
  const structuredAltLower = structuredAltStatus.toLowerCase()
  const structuredAltFailed = structuredAltLower.includes('fail') || structuredAltLower.includes('error')
  const structuredAltAdded = structuredAltLower === 'alternative privilege added'
  const structuredAltSkipped =
    structuredAltLower === 'alternative privilege skipped — unavailable' ||
    structuredAltLower === 'alternative privilege skipped — verification unavailable' ||
    structuredAltLower === 'alternative privilege skipped — not selected'

  const altSkipped =
    !structuredAltAdded &&
    !structuredAltFailed &&
    (structuredAltSkipped ||
      !hasAlternativePrivilege ||
      joined.includes('alternative privilege skipped —') ||
      joined.includes('alternative privilege not available. skipping') ||
      joined.includes('alternative privilege not selected'))

  const altDone =
    !structuredAltFailed &&
    (structuredAltAdded ||
      (hasAlternativePrivilege && !altSkipped &&
        (joined.includes('alternative privilege added successfully') || isComplete)))

  const childSubmitted =
    !isAggregate &&
    (verifiedRolesCount >= 1 ||
      joined.includes('creation reached complete') ||
      joined.includes('proceeding immediately to copy the immediate parent role') ||
      joined.includes('role created and verified successfully') ||
      copyOrigMatches.length >= 2 ||
      ['REPLACE_CHILD_ROLE', 'REMOVE_CHILD_ROLE', 'REPLACE_EMPLOYEE_ASSIGNMENT', 'FINAL_PRIVILEGE_CHECK'].includes(upperStage) ||
      isComplete)

  const copyParentDone =
    (isHierarchy || isAggregate) &&
    ((isAggregate ? copyOrigMatches.length >= 1 : copyOrigMatches.length >= 2) ||
      ['REPLACE_CHILD_ROLE', 'REMOVE_CHILD_ROLE', 'REPLACE_EMPLOYEE_ASSIGNMENT', 'FINAL_PRIVILEGE_CHECK'].includes(upperStage) ||
      isComplete)

  const replaceChildDone =
    (isHierarchy || isAggregate) &&
    (joined.includes('role hierarchy updated successfully') ||
      joined.includes('successfully replaced') ||
      ['REPLACE_EMPLOYEE_ASSIGNMENT', 'FINAL_PRIVILEGE_CHECK'].includes(upperStage) ||
      isComplete)

  // Never let the single child completion log prematurely turn Step 8 (parent verification) green!
  const verifiedRoleLogsCount = logs.filter(l => l.toLowerCase().includes('role created and verified successfully')).length
  const expectedVerifiedTotal = totalRolesCount || (isAggregate ? 1 : 2)

  const verifyParentDone =
    (isHierarchy || isAggregate) &&
    (verifiedRolesCount >= expectedVerifiedTotal ||
      verifiedRoleLogsCount >= expectedVerifiedTotal ||
      isComplete)

  const explicitNoAssignments =
    Boolean(noAssignmentsPerformed) ||
    Boolean(assignmentsSkipped) ||
    joined.includes('no employee assignments were performed') ||
    joined.includes('no employee assignments performed')

  const hasVerifiedAssignmentEvidence =
    userSyncAssigned > 0 ||
    joined.includes('visible assignment completed') ||
    joined.includes('bulk assignment completed') ||
    joined.includes('employee assignment updated and verified')

  const assignStarted =
    !explicitNoAssignments &&
    (userSyncAssigned > 0 ||
      joined.includes('assigning employees') ||
      joined.includes('assigning "') ||
      upperStage === 'REPLACE_EMPLOYEE_ASSIGNMENT' ||
      upperStatus === 'BULK_SYNCING_USERS')

  // NEVER let isComplete alone turn Step 9 or Step 10 green when 0 employees were assigned!
  const assignDone = !explicitNoAssignments && hasVerifiedAssignmentEvidence

  const verifyAssignDone =
    !explicitNoAssignments &&
    hasVerifiedAssignmentEvidence &&
    ((joined.includes('verifying employee assignments') && isComplete) ||
      (joined.includes('employee assignment updated and verified') && isComplete) ||
      isComplete)

  const rolesVerifiedNoAssignments =
    explicitNoAssignments ||
    ((isComplete || isPartial) && !hasVerifiedAssignmentEvidence)

  const stepState = (done: boolean, activeCheck: boolean, failedHere = false, skipped = false): StepState => {
    if (skipped && !done) return 'skipped'
    if (failedHere) return 'failed'
    if (done) return 'done'
    if (!isTerminal && activeCheck) return 'active'
    return 'pending'
  }

  const errText = String(error || '').toLowerCase()

  const isDiscoveryFailure =
    isFailed &&
    (upperStage === 'SEARCH_COSTED_PRIVILEGE' ||
      upperStage === 'LIVE_HIERARCHY_VERIFY' ||
      upperStage === 'HIERARCHY_DISCOVERY' ||
      upperStage === 'PATH_SELECTION' ||
      upperStage === 'VERIFY_DIRECT_GRANT' ||
      /live oracle discovered|hierarchy discovery|could not verify parent hierarchy|missing from bi report|discovery_incomplete|selected immediate parent relationship/i.test(errText))

  const altFailed =
    structuredAltFailed ||
    (!altDone &&
      !altSkipped &&
      isFailed &&
      !isDiscoveryFailure &&
      (upperStage === 'ADD_PRIVILEGE' || /alternative privilege|add privilege|addalternate/.test(errText)))

  const altSkippedVerificationUnavail =
    structuredAltLower === 'alternative privilege skipped — verification unavailable' ||
    joined.includes('alternative privilege skipped — verification unavailable') ||
    joined.includes('verification unavailable')

  const altSkippedUnavailable =
    structuredAltLower === 'alternative privilege skipped — unavailable' ||
    joined.includes('alternative privilege skipped — unavailable') ||
    joined.includes('alternative privilege not available. skipping') ||
    joined.includes('alternative privilege unavailable')

  const altSkippedNotSelected =
    structuredAltLower === 'alternative privilege skipped — not selected' ||
    joined.includes('alternative privilege skipped — not selected') ||
    joined.includes('alternative privilege not selected') ||
    !hasAlternativePrivilege

  const altSkipLabel = altSkippedVerificationUnavail
    ? 'Alternative privilege skipped — verification unavailable'
    : (altSkippedUnavailable
      ? 'Alternative privilege skipped — unavailable'
      : (altSkippedNotSelected
        ? 'Alternative privilege skipped — not selected'
        : 'Alternative privilege skipped'))

  const altSkipConfirmed =
    altSkipped &&
    (structuredAltSkipped ||
      removeDone ||
      isAggregate ||
      isComplete ||
      joined.includes('alternative privilege skipped') ||
      joined.includes('alternative privilege not available. skipping') ||
      joined.includes('alternative privilege not selected'))

  const altStepLabel = altDone
    ? 'Alternative privilege added'
    : (altSkipConfirmed
      ? altSkipLabel
      : 'Adding or skipping alternative privilege')

  const altStepState: StepState = altDone
    ? 'done'
    : (altSkipped && altSkipConfirmed && !altFailed
      ? 'done'
      : (altFailed ? 'failed' : (!isTerminal && upperStage === 'ADD_PRIVILEGE' ? 'active' : 'pending')))

  const allSteps: Array<{ id: number; label: string; applicable: boolean; state: StepState }> = [
    {
      id: 1,
      label: isDiscoveryFailure && searchDone
        ? 'Verifying live immediate parent hierarchy'
        : 'Searching costed privilege',
      applicable: true,
      state: isDiscoveryFailure
        ? 'failed'
        : stepState(
          searchDone,
          upperStage === 'SEARCH_COSTED_PRIVILEGE' || upperStage === 'LIVE_HIERARCHY_VERIFY' || upperStatus === 'VERIFYING_PRIVILEGE' || upperStatus === 'AUTHENTICATING',
          isFailed && !searchDone
        ),
    },
    {
      id: 2,
      label: 'Copying original role',
      applicable: !isAggregate,
      state: stepState(
        copyOrigDone,
        upperStage === 'COPY_ROLE' && !copyOrigDone,
        isFailed && !isDiscoveryFailure && searchDone && !copyOrigDone
      ),
    },
    {
      id: 3,
      label: 'Removing costed privilege',
      applicable: !isAggregate,
      state: stepState(
        removeDone,
        upperStage === 'REMOVE_PRIVILEGE',
        isFailed && copyOrigDone && !removeDone
      ),
    },
    {
      id: 4,
      label: altStepLabel,
      applicable: true,
      state: altStepState,
    },
    {
      id: 5,
      label: 'Submitting original role',
      applicable: !isAggregate,
      state: stepState(
        childSubmitted,
        upperStage === 'VERIFY_ROLE' && !childSubmitted && !copyParentDone,
        isFailed && removeDone && !childSubmitted
      ),
    },
    {
      id: 6,
      label: 'Copying immediate parent role',
      applicable: isHierarchy || isAggregate,
      state: stepState(
        copyParentDone,
        upperStage === 'COPY_ROLE' && (isAggregate || childSubmitted) && !copyParentDone,
        isFailed && (isAggregate ? searchDone : childSubmitted) && !copyParentDone
      ),
    },
    {
      id: 7,
      label: isAggregate ? 'Removing aggregate privilege in hierarchy' : 'Replacing child role in hierarchy',
      applicable: isHierarchy || isAggregate,
      state: stepState(
        replaceChildDone,
        upperStage === 'REPLACE_CHILD_ROLE' || upperStage === 'REMOVE_CHILD_ROLE',
        isFailed && copyParentDone && !replaceChildDone && (upperStage === 'REPLACE_CHILD_ROLE' || upperStage === 'REMOVE_CHILD_ROLE' || /hierarchy|add role|child|unavailable/.test(errText))
      ),
    },
    {
      id: 8,
      label: isPendingCreation && replaceChildDone && !verifyParentDone
        ? 'Parent role still processing (pending checkpoint)'
        : 'Submitting and verifying parent role',
      applicable: isHierarchy || isAggregate,
      state: isPendingCreation && replaceChildDone && !verifyParentDone
        ? 'active'
        : stepState(
          verifyParentDone,
          upperStage === 'VERIFY_ROLE' && replaceChildDone,
          isFailed && replaceChildDone && !verifyParentDone
        ),
    },
    {
      id: 9,
      label: explicitNoAssignments || (isTerminal && !hasVerifiedAssignmentEvidence && !assignStarted)
        ? 'No employee assignments performed'
        : (userSyncAssigned > 0 ? `Assigning employees (${userSyncAssigned})` : 'Assigning employees'),
      applicable: true,
      state: stepState(
        assignDone,
        assignStarted && (upperStage === 'REPLACE_EMPLOYEE_ASSIGNMENT' || upperStatus === 'BULK_SYNCING_USERS'),
        isFailed && assignStarted && (isDirect ? childSubmitted : verifyParentDone) && !assignDone,
        explicitNoAssignments || ((isComplete || isPartial) && !hasVerifiedAssignmentEvidence)
      ),
    },
    {
      id: 10,
      label: explicitNoAssignments || (isTerminal && !hasVerifiedAssignmentEvidence)
        ? 'Assignment verification skipped (0 assigned)'
        : 'Verifying employee assignments',
      applicable: true,
      state: stepState(
        verifyAssignDone,
        upperStage === 'FINAL_PRIVILEGE_CHECK' && hasVerifiedAssignmentEvidence,
        (isFailed || isPartial) && assignDone && !verifyAssignDone,
        explicitNoAssignments || ((isComplete || isPartial) && !hasVerifiedAssignmentEvidence)
      ),
    },
    {
      id: 11,
      label: isPendingCreation
        ? 'Pending Oracle completion (resumable)'
        : (isPartial
          ? 'Remediation partially completed'
          : (isFailed
            ? 'Remediation failed'
            : (rolesVerifiedNoAssignments && isComplete
              ? 'Roles verified — no assignments performed'
              : 'Remediation completed'))),
      applicable: true,
      state: (isComplete && !rolesVerifiedNoAssignments)
        ? 'done'
        : (isPendingCreation
          ? 'active'
          : ((isPartial || isFailed || (isComplete && rolesVerifiedNoAssignments)) ? 'failed' : 'pending')),
    },
  ]

  const visibleSteps = allSteps.filter(s => s.applicable)

  const renderIcon = (s: StepState) => {
    if (s === 'done') return <CheckCircle2 size={14} className="text-emerald-400 shrink-0" />
    if (s === 'active') return <Loader2 size={14} className="animate-spin text-amber-400 shrink-0" />
    if (s === 'failed') return isPartial ? <AlertTriangle size={14} className="text-amber-400 shrink-0" /> : <XCircle size={14} className="text-red-400 shrink-0" />
    if (s === 'skipped') return <Circle size={14} className="text-gray-500 shrink-0" />
    return <Circle size={14} className="text-gray-600 shrink-0" />
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-gray-400">
        <span>
          Flow: <strong className="text-gray-200">{isAggregate ? 'Aggregate Privilege' : (isHierarchy ? 'Hierarchy (1 Parent)' : 'Direct')}</strong>
          {totalRolesCount > 0 && <> · Verified Roles: <strong className="text-emerald-300">{verifiedRolesCount}/{totalRolesCount}</strong></>}
        </span>
        {typeof progress === 'number' && (
          <span>Progress: <strong className="text-purple-300">{progress}%</strong></span>
        )}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
        {visibleSteps.map((step, idx) => (
          <div
            key={step.id}
            className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] font-sans ${step.state === 'done'
              ? 'bg-emerald-950/50 border-emerald-800/70 text-emerald-200'
              : step.state === 'active'
                ? 'bg-amber-950/50 border-amber-700/70 text-amber-100'
                : step.state === 'failed'
                  ? (isPartial ? 'bg-amber-950/60 border-amber-600/80 text-amber-200' : 'bg-red-950/60 border-red-700/80 text-red-200')
                  : 'bg-gray-800/60 border-gray-700/70 text-gray-400'
              }`}
          >
            {renderIcon(step.state)}
            <span
              className="truncate"
              title={step.id === 4 && alternativePrivilegeReason ? `${step.label}: ${alternativePrivilegeReason}` : step.label}
            >
              {idx + 1}. {step.label}
              {step.state === 'skipped' ? ' (skipped)' : ''}
            </span>
          </div>
        ))}
      </div>

      {unresolvedEmployeesCount > 0 && (
        <div className="px-2.5 py-1.5 rounded-lg bg-amber-950/50 border border-amber-700/60 text-[11px] font-sans text-amber-200 flex items-center gap-2">
          <AlertTriangle size={13} className="text-amber-400 shrink-0" />
          <span>{unresolvedEmployeesCount.toLocaleString()} unresolved employee(s) require separate review.</span>
        </div>
      )}
    </div>
  )
}
