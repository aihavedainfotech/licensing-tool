'use strict';

const { formatIncrementalRoleCandidate, generateUniqueNumericRoleCandidate, MAX_DUPLICATE_RETRIES } = require('./roleHierarchy');

const TERMINAL_STEP_STATES = new Set(['VERIFIED', 'COMPLETED']);

function normalizePodOrigin(podUrl) {
  const raw = String(podUrl || '').trim().toLowerCase().replace(/\/+$/, '');
  if (!raw) return '';
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return raw;
  }
}

function isValidPositiveProcessId(value) {
  if (value === null || value === undefined || value === '') return false;
  const n = Number(value);
  return Number.isInteger(n) && n > 0;
}

/**
 * Validates that a resume checkpoint journal strictly belongs to the current plan,
 * job lineage, Oracle pod instance, original role identities, and valid pending process IDs.
 * Rejects unrelated, incompatible, or unverifiable checkpoints before any operation executes.
 */
function validateCheckpointJournal(plan, journal, options = {}) {
  if (!journal || typeof journal !== 'object' || Array.isArray(journal)) {
    throw new Error('Checkpoint rejected: invalid or unreadable journal object.');
  }
  if (!plan || !plan.planId) {
    throw new Error('Checkpoint rejected: current plan is missing a valid planId.');
  }
  if (!journal.planId || String(journal.planId) !== String(plan.planId)) {
    throw new Error(`Checkpoint rejected: planId mismatch (journal="${journal.planId || ''}", plan="${plan.planId}").`);
  }

  // Validate job lineage when present on both sides
  const expectedRootJobId = options.rootJobId || options.resumedFromJobId || null;
  if (expectedRootJobId && journal.rootJobId && String(journal.rootJobId) !== String(expectedRootJobId)) {
    if (!Array.isArray(options.allowedJobIds) || !options.allowedJobIds.includes(String(journal.rootJobId))) {
      throw new Error(`Checkpoint rejected: job lineage mismatch (journal.rootJobId="${journal.rootJobId}", expected="${expectedRootJobId}").`);
    }
  }
  if (options.resumedFromJobId && journal.jobId && String(journal.jobId) !== String(options.resumedFromJobId)) {
    throw new Error(`Checkpoint rejected: jobId lineage mismatch (journal.jobId="${journal.jobId}", resumedFromJobId="${options.resumedFromJobId}").`);
  }

  // Validate Oracle instance when provided on both sides
  const planPod = normalizePodOrigin(options.podUrl);
  const journalPod = normalizePodOrigin(journal.podUrl);
  if (planPod && journalPod && planPod !== journalPod) {
    throw new Error(`Checkpoint rejected: Oracle instance mismatch (journal="${journalPod}", current="${planPod}").`);
  }

  // Collect valid original role codes declared by the current plan
  const validOriginalCodes = new Set();
  const validOriginalCodesUpper = new Set();
  const validTargetCodesUpper = new Set();
  for (const r of (plan.proposedRoles || [])) {
    if (r?.originalRoleCode) {
      validOriginalCodes.add(r.originalRoleCode);
      validOriginalCodesUpper.add(String(r.originalRoleCode).toUpperCase());
    }
    if (r?.newRoleCode) validTargetCodesUpper.add(String(r.newRoleCode).toUpperCase());
  }
  for (const [k, v] of Object.entries(plan.roleCodeMap || {})) {
    validOriginalCodes.add(k);
    validOriginalCodesUpper.add(String(k).toUpperCase());
    if (v) validTargetCodesUpper.add(String(v).toUpperCase());
  }
  for (const op of (plan.operations || [])) {
    if (op?.originalRoleCode) {
      validOriginalCodes.add(op.originalRoleCode);
      validOriginalCodesUpper.add(String(op.originalRoleCode).toUpperCase());
    }
    if (op?.newRoleCode) validTargetCodesUpper.add(String(op.newRoleCode).toUpperCase());
  }

  // Reject foreign or malformed entries in saved roleCodeMap
  if (journal.roleCodeMap !== undefined) {
    if (!journal.roleCodeMap || typeof journal.roleCodeMap !== 'object' || Array.isArray(journal.roleCodeMap)) {
      throw new Error('Checkpoint rejected: saved roleCodeMap is invalid.');
    }
    for (const [origKey, mappedVal] of Object.entries(journal.roleCodeMap)) {
      if (!validOriginalCodesUpper.has(String(origKey).toUpperCase())) {
        throw new Error(`Checkpoint rejected: roleCodeMap contains unrelated role "${origKey}" not present in plan "${plan.planId}".`);
      }
      if (typeof mappedVal !== 'string' || !mappedVal.trim()) {
        throw new Error(`Checkpoint rejected: roleCodeMap entry for "${origKey}" is empty or invalid.`);
      }
      if (String(mappedVal).trim().toUpperCase() === String(origKey).trim().toUpperCase()) {
        throw new Error(`Checkpoint rejected: roleCodeMap maps "${origKey}" to itself.`);
      }
      validTargetCodesUpper.add(String(mappedVal).trim().toUpperCase());
    }
  }

  // Reject foreign entries in saved roleNameMap
  if (journal.roleNameMap !== undefined) {
    if (!journal.roleNameMap || typeof journal.roleNameMap !== 'object' || Array.isArray(journal.roleNameMap)) {
      throw new Error('Checkpoint rejected: saved roleNameMap is invalid.');
    }
    for (const origKey of Object.keys(journal.roleNameMap)) {
      if (!validOriginalCodesUpper.has(String(origKey).toUpperCase())) {
        throw new Error(`Checkpoint rejected: roleNameMap contains unrelated role "${origKey}" not present in plan "${plan.planId}".`);
      }
    }
  }

  // Validate pendingRoleCreations entries belong to the plan and have valid process IDs (when non-null)
  if (journal.pendingRoleCreations !== undefined) {
    if (!journal.pendingRoleCreations || typeof journal.pendingRoleCreations !== 'object' || Array.isArray(journal.pendingRoleCreations)) {
      throw new Error('Checkpoint rejected: pendingRoleCreations is invalid.');
    }
    for (const [k, entry] of Object.entries(journal.pendingRoleCreations)) {
      if (!entry || typeof entry !== 'object') {
        throw new Error(`Checkpoint rejected: pendingRoleCreations entry "${k}" is invalid.`);
      }
      const orig = String(entry.originalRoleCode || '').trim().toUpperCase();
      const rc = String(entry.roleCode || k || '').trim().toUpperCase();
      if (orig && !validOriginalCodesUpper.has(orig)) {
        throw new Error(`Checkpoint rejected: pending role creation "${rc}" references unrelated original role "${entry.originalRoleCode}".`);
      }
      if (!orig && !validTargetCodesUpper.has(rc)) {
        throw new Error(`Checkpoint rejected: pending role creation "${rc}" cannot be verified against plan "${plan.planId}".`);
      }
      if (entry.processId !== null && entry.processId !== undefined && entry.processId !== '' && !isValidPositiveProcessId(entry.processId)) {
        throw new Error(`Checkpoint rejected: pending role creation "${rc}" has invalid processId "${entry.processId}".`);
      }
    }
  }

  return true;
}

async function executeRemediationPlan(plan, adapter, options = {}) {
  if (!plan || plan.status !== 'READY') throw new Error('Only a validated READY hierarchy plan can execute.');
  if (!adapter) throw new Error('A hierarchy execution adapter is required.');
  if (plan.hierarchy?.cycles?.length) throw new Error('Execution blocked: hierarchy contains a cycle.');
  const blockingReviews = (plan.manualReview || []).filter(m => m && m.blocking !== false);
  if (blockingReviews.length > 0) throw new Error('Execution blocked: manual review is required.');
  if (!Array.isArray(plan.operations) || plan.operations.length === 0) throw new Error('Execution blocked: plan has no operations.');

  const freshStart = options.freshStart === true;
  const allowRoleReuse = freshStart ? false : (options.allowRoleReuse !== false);
  const requireApprovedAlternative = options.requireApprovedAlternative === true;
  let journal;
  if (!freshStart && options.journal) {
    validateCheckpointJournal(plan, options.journal, options);
    journal = options.journal;
    if (!journal.jobId && options.jobId) journal.jobId = options.jobId;
    if (!journal.rootJobId && (options.rootJobId || options.jobId)) journal.rootJobId = options.rootJobId || options.jobId;
    if (!journal.podUrl && options.podUrl) journal.podUrl = normalizePodOrigin(options.podUrl);
  } else {
    journal = {
      planId: plan.planId,
      jobId: options.jobId || null,
      rootJobId: options.rootJobId || options.jobId || null,
      podUrl: options.podUrl ? normalizePodOrigin(options.podUrl) : null,
      status: 'EXECUTING',
      freshStart,
      allowRoleReuse,
      operations: [],
      roleCodeMap: { ...(plan.roleCodeMap || {}) },
      roleNameMap: {},
      pendingRoleCreations: {},
      wizardAssignments: {},
      skippedPrivileges: [...(Array.isArray(plan.skippedPrivileges) ? plan.skippedPrivileges : [])],
      manualReview: [...(plan.manualReview || []).filter(m => m && m.blocking === false)],
      unsupportedBranches: [...(plan.unsupportedBranches || [])],
      coverageSummary: plan.coverageSummary ? { ...plan.coverageSummary } : null,
      finalPrivilegeVerification: {},
      startedAt: new Date().toISOString(),
    };
  }
  if (!journal.roleCodeMap) journal.roleCodeMap = { ...(plan.roleCodeMap || {}) };
  if (!journal.roleNameMap) journal.roleNameMap = {};
  if (!journal.wizardAssignments) journal.wizardAssignments = {};
  if (!journal.pendingRoleCreations || typeof journal.pendingRoleCreations !== 'object') journal.pendingRoleCreations = {};
  if (!Array.isArray(journal.manualReview)) journal.manualReview = [];
  if (!Array.isArray(journal.unsupportedBranches)) journal.unsupportedBranches = [...(plan.unsupportedBranches || [])];
  if (!journal.finalPrivilegeVerification) journal.finalPrivilegeVerification = {};

  const verifiedExistingRoles = new Set();
  const usedRunSuffixes = new Set();
  const swappedEmployees = new Set();
  const deferFinalPrivilegeCheck = Boolean(options.deferFinalPrivilegeCheck);
  const emit = options.onProgress || (() => {});
  const keyFor = operation => JSON.stringify([operation.operation, operation.originalRoleCode, operation.newRoleCode, operation.roleCode, operation.parentNewCode, operation.removeChildCode, operation.addChildCode, operation.employeeLogin, operation.originalAssignedRoleCode, operation.newAssignedRoleCode, operation.privilegeCode]);
  const completedKeys = new Set(journal.operations.filter(op => op.status === 'VERIFIED' || op.status === 'COMPLETED').map(keyFor));
  const report = async (operation, status, details = {}) => {
    const entry = { operation: operation.operation, operationKey: keyFor(operation), status, ...operation, ...details, at: new Date().toISOString() };
    journal.operations.push(entry);
    emit(entry, journal);
    return entry;
  };
  const recordManualReview = (item) => {
    journal.manualReview.push({ ...item, at: new Date().toISOString() });
  };

  try {
    for (const operation of plan.operations) {
      if (completedKeys.has(keyFor(operation))) continue;
      const opWithMap = { ...operation, roleCodeMap: { ...journal.roleCodeMap } };
      if (operation.operation === 'COPY_ROLE') {
        if (!operation.originalRoleCode || !operation.newRoleCode) throw new Error('Role copy is missing an exact original or proposed role code.');
        // Resume guard: if a role creation process is still pending in Oracle (e.g. timed out while Processing),
        // NEVER create a duplicate role — map to the pending role code and proceed directly to polling its process ID.
        // Skipped when freshStart === true (fresh execution always starts from scratch).
        const pendingByCode = freshStart ? null : Object.values(journal.pendingRoleCreations || {}).find(p =>
          p && (
            (p.originalRoleCode && String(p.originalRoleCode).toUpperCase() === String(operation.originalRoleCode).toUpperCase()) ||
            (p.roleCode && String(p.roleCode).toUpperCase() === String(operation.newRoleCode).toUpperCase())
          )
        );
        if (pendingByCode) {
          journal.roleCodeMap[operation.originalRoleCode] = pendingByCode.roleCode;
          if (pendingByCode.roleName) journal.roleNameMap[operation.originalRoleCode] = pendingByCode.roleName;
          await report(operation, 'COMPLETED', {
            newRoleCode: pendingByCode.roleCode,
            newRoleName: pendingByCode.roleName || operation.newRoleName,
            resumedPendingCreation: true,
            processId: pendingByCode.processId ?? null,
          });
          continue;
        }
        let targetNewCode = operation.newRoleCode;
        let targetNewName = operation.newRoleName;
        if (freshStart && !allowRoleReuse) {
          // Issue 1 fix: Generate a unique run-specific numeric suffix directly and proceed
          // straight into the Copy Role wizard (Step 1: Basic Information).
          // Do NOT search the proposed XX_ role on the Roles page before creation —
          // fillRoleNameAndCode handles any confirmed Oracle duplicate inside the same wizard!
          const cand = generateUniqueNumericRoleCandidate(
            operation.originalRoleCode,
            operation.newRoleName || operation.originalRoleName,
            usedRunSuffixes
          );
          targetNewCode = cand.newRoleCode;
          targetNewName = cand.newRoleName;
          journal.roleCodeMap[operation.originalRoleCode] = targetNewCode;
          journal.roleNameMap[operation.originalRoleCode] = targetNewName;
        } else {
          const exists = await adapter.findRoleByCode(targetNewCode, {
            operation: 'COPY_ROLE_CONFLICT_CHECK',
            expectedRoleCode: targetNewCode,
            searchPurpose: 'Check if optimized role code already exists for reuse or conflict',
          });
          if (exists && allowRoleReuse) {
            if (await adapter.verifyRoleCopy(operation.originalRoleCode, targetNewCode, opWithMap)) {
              verifiedExistingRoles.add(targetNewCode);
              journal.roleCodeMap[operation.originalRoleCode] = targetNewCode;
              await report(operation, 'VERIFIED', { reusedExisting: true, message: `Reusing verified existing optimized role ${targetNewCode}` });
              continue;
            } else if (typeof adapter.openRoleForUpdate === 'function' && await adapter.openRoleForUpdate(targetNewCode)) {
              journal.roleCodeMap[operation.originalRoleCode] = targetNewCode;
              await report(operation, 'COMPLETED', { resumedExisting: true });
              continue;
            } else {
              const msg = `Existing XX_ role code conflict: ${targetNewCode} already exists and does not match the approved plan.`;
              recordManualReview({ stage: 'COPY_ROLE', roleCode: operation.originalRoleCode, newRoleCode: targetNewCode, reason: msg });
              throw new Error(msg);
            }
          }
          if (exists && !allowRoleReuse) {
            const maxConflictAttempts = 10;
            let resolvedUnique = null;
            for (let attempt = 1; attempt <= maxConflictAttempts; attempt++) {
              const cand = generateUniqueNumericRoleCandidate(
                operation.originalRoleCode,
                operation.newRoleName || operation.originalRoleName,
                usedRunSuffixes
              );
              const candExists = await adapter.findRoleByCode(cand.newRoleCode, {
                operation: 'COPY_ROLE_CONFLICT_CHECK',
                expectedRoleCode: cand.newRoleCode,
                searchPurpose: `Confirmed duplicate — check regenerated unique role code "${cand.newRoleCode}" (attempt ${attempt})`,
              });
              if (!candExists) {
                resolvedUnique = { roleCode: cand.newRoleCode, roleName: cand.newRoleName };
                break;
              }
            }
            if (!resolvedUnique) {
              const msg = `Could not generate a unique unused role code for "${operation.originalRoleCode}" after ${maxConflictAttempts} duplicate-conflict attempts (existing XX_ roles preserved untouched).`;
              recordManualReview({ stage: 'COPY_ROLE', roleCode: operation.originalRoleCode, newRoleCode: operation.newRoleCode, reason: msg });
              throw new Error(msg);
            }
            targetNewCode = resolvedUnique.roleCode;
            targetNewName = resolvedUnique.roleName;
            journal.roleCodeMap[operation.originalRoleCode] = targetNewCode;
            journal.roleNameMap[operation.originalRoleCode] = targetNewName;
          }
        }
        {
          const source = await adapter.findRoleByCode(operation.originalRoleCode, {
            operation: 'COPY_ROLE_SOURCE_CHECK',
            expectedRoleCode: operation.originalRoleCode,
            searchPurpose: 'Verify exact original source role exists before Copy Role',
          });
          if (!source || source.roleCode !== operation.originalRoleCode) throw new Error(`Original role ${operation.originalRoleCode} could not be uniquely verified.`);
          const copyRes = await adapter.copyRole(operation.originalRoleCode, targetNewName, targetNewCode, { ...opWithMap, newRoleCode: targetNewCode, newRoleName: targetNewName });
          const actualNewCode = copyRes?.roleCode || targetNewCode;
          const actualNewName = copyRes?.roleName || targetNewName;
          journal.roleCodeMap[operation.originalRoleCode] = actualNewCode;
          journal.roleNameMap[operation.originalRoleCode] = actualNewName;
          if (
            options.requireFreshApprovalOnRename &&
            (actualNewCode.toUpperCase() !== targetNewCode.toUpperCase() || actualNewName !== targetNewName)
          ) {
            const msg = `Approved role name/code changed due to live Oracle conflict (${targetNewCode} -> ${actualNewCode}). Fresh approval required before continuing.`;
            recordManualReview({ stage: 'COPY_ROLE_RENAME', roleCode: operation.originalRoleCode, previousNewRoleCode: targetNewCode, newRoleCode: actualNewCode, newRoleName: actualNewName, reason: msg });
            await report(operation, 'APPROVAL_REQUIRED', { newRoleCode: actualNewCode, newRoleName: actualNewName, reason: msg });
            journal.status = 'APPROVAL_REQUIRED';
            journal.error = msg;
            journal.failedAt = new Date().toISOString();
            emit({ status: journal.status, error: msg }, journal);
            return journal;
          }
          await report(operation, 'COMPLETED', { newRoleCode: actualNewCode, newRoleName: actualNewName, freshCopy: freshStart });
        }
      } else if (operation.operation === 'REMOVE_PRIVILEGE') {
        const effectiveRoleCode = (operation.originalRoleCode && journal.roleCodeMap[operation.originalRoleCode]) || operation.roleCode;
        if (verifiedExistingRoles.has(effectiveRoleCode)) { await report(operation, 'VERIFIED', { reusedExisting: true, roleCode: effectiveRoleCode }); continue; }
        if (journal.pendingRoleCreations[String(effectiveRoleCode || '').toUpperCase()]) continue;
        if (adapter.removePrivilegeFromCurrentRole) await adapter.removePrivilegeFromCurrentRole(operation.privilegeCode, opWithMap);
        else await adapter.removePrivilege(effectiveRoleCode, operation.privilegeCode, opWithMap);
        await report(operation, 'COMPLETED', { roleCode: effectiveRoleCode });
      } else if (operation.operation === 'ADD_PRIVILEGE') {
        const effectiveRoleCode = (operation.originalRoleCode && journal.roleCodeMap[operation.originalRoleCode]) || operation.roleCode;
        if (verifiedExistingRoles.has(effectiveRoleCode)) { await report(operation, 'VERIFIED', { reusedExisting: true, roleCode: effectiveRoleCode }); continue; }
        if (journal.pendingRoleCreations[String(effectiveRoleCode || '').toUpperCase()]) continue;
        let addRes = null;
        const addOp = { ...opWithMap, requireApprovedAlternative };
        if (adapter.addPrivilegeToCurrentRole) addRes = await adapter.addPrivilegeToCurrentRole(operation.privilegeCode, addOp);
        else addRes = await adapter.addPrivilege(effectiveRoleCode, operation.privilegeCode, addOp);
        const isUncertain = Boolean(addRes && addRes.uncertain === true);
        const skipped = addRes && (addRes.skipped === true || addRes.added === false || addRes.unavailable === true);
        if (isUncertain) {
          const msg = addRes?.reason || `Uncertain result while adding alternative privilege "${operation.privilegeCode}" on "${effectiveRoleCode}"; stopping safely for manual review.`;
          recordManualReview({ stage: 'ADD_PRIVILEGE', roleCode: effectiveRoleCode, privilegeCode: operation.privilegeCode, uncertain: true, reason: msg });
          await report(operation, 'MANUAL_REVIEW', { roleCode: effectiveRoleCode, privilegeCode: operation.privilegeCode, uncertain: true, reason: msg });
          journal.status = 'MANUAL_REVIEW';
          journal.error = msg;
          journal.failedAt = new Date().toISOString();
          emit({ status: journal.status, error: msg }, journal);
          return journal;
        }
        if (skipped && requireApprovedAlternative) {
          const msg = addRes?.reason || `Approved alternative privilege "${operation.privilegeCode}" could not be added/verified on "${effectiveRoleCode}"; stopping safely instead of silently skipping.`;
          recordManualReview({ stage: 'ADD_PRIVILEGE', roleCode: effectiveRoleCode, privilegeCode: operation.privilegeCode, reason: msg });
          await report(operation, 'MANUAL_REVIEW', { roleCode: effectiveRoleCode, privilegeCode: operation.privilegeCode, reason: msg });
          journal.status = 'MANUAL_REVIEW';
          journal.error = msg;
          journal.failedAt = new Date().toISOString();
          emit({ status: journal.status, error: msg }, journal);
          return journal;
        }
        if (skipped) {
          const reasonText = String(addRes?.reason || 'Alternative privilege not available.').trim();
          const isVerifUnavail = /verification unavailable|could not be verified|licensing classification|unverified|credentials unavailable|timeout/i.test(reasonText)
            && !/not found|could not locate|unavailable in oracle|is a (?:duty|job|abstract|data|common)_role|aggregate_privilege/i.test(reasonText);
          const skipStatus = isVerifUnavail
            ? 'Alternative privilege skipped — verification unavailable'
            : 'Alternative privilege skipped — unavailable';
          journal.skippedPrivileges = journal.skippedPrivileges || [];
          journal.skippedPrivileges.push({
            roleCode: effectiveRoleCode,
            originalRoleCode: operation.originalRoleCode || '',
            privilegeCode: operation.privilegeCode,
            reason: reasonText,
            status: skipStatus,
          });
          await report(operation, 'COMPLETED', { roleCode: effectiveRoleCode, skipped: true, alternativePrivilegeStatus: skipStatus, reason: reasonText });
        } else {
          await report(operation, 'COMPLETED', { roleCode: effectiveRoleCode, alternativePrivilegeStatus: 'Alternative privilege added' });
        }
      } else if (operation.operation === 'VERIFY_ROLE') {
        const effectiveRoleCode = (operation.originalRoleCode && journal.roleCodeMap[operation.originalRoleCode]) || operation.roleCode;
        const effectiveRoleName = (operation.originalRoleCode && journal.roleNameMap[operation.originalRoleCode]) || operation.roleName;
        if (verifiedExistingRoles.has(effectiveRoleCode)) { await report(operation, 'VERIFIED', { reusedExisting: true, roleCode: effectiveRoleCode, roleName: effectiveRoleName }); continue; }
        // Always resolve required child role codes through the ORIGINAL child role identity
        // against the current execution journal.roleCodeMap so dynamically renamed children
        // (e.g. XX_REL_HRA_PERFORMANCE_M_14163) are verified instead of outdated proposed codes.
        const mappedRequiredChildCodes = Array.isArray(operation.requiredChildOriginalCodes) && operation.requiredChildOriginalCodes.length > 0
          ? operation.requiredChildOriginalCodes.map((origChild, idx) =>
              journal.roleCodeMap[origChild] ||
              (operation.requiredChildCodes && operation.requiredChildCodes[idx]) ||
              origChild
            )
          : (operation.requiredChildCodes || []).map(c => {
              if (journal.roleCodeMap[c]) return journal.roleCodeMap[c];
              // Backward-compatible reverse lookup for older plans without requiredChildOriginalCodes
              for (const [orig, plannedNew] of Object.entries(plan.roleCodeMap || {})) {
                if (plannedNew === c && journal.roleCodeMap[orig]) {
                  return journal.roleCodeMap[orig];
                }
              }
              return c;
            });
        const normU = (v) => String(v || '').trim().toUpperCase();
        const effCodeUp = normU(effectiveRoleCode);
        const origCodeUp = normU(operation.originalRoleCode);
        const reqPrivUp = normU(operation.requirePrivilege);
        const wasSkipped = Boolean(
          reqPrivUp &&
          (journal.skippedPrivileges || []).some(sp =>
            sp &&
            normU(sp.privilegeCode) === reqPrivUp &&
            (normU(sp.roleCode) === effCodeUp || (origCodeUp && normU(sp.originalRoleCode) === origCodeUp))
          )
        );
        const effectiveRequirePrivilege = wasSkipped ? null : operation.requirePrivilege;
        const skippedForRole = (journal.skippedPrivileges || [])
          .filter(sp => sp && (normU(sp.roleCode) === effCodeUp || (origCodeUp && normU(sp.originalRoleCode) === origCodeUp)))
          .map(sp => sp.privilegeCode)
          .filter(Boolean);
        const effectiveCodeUpper = String(effectiveRoleCode || '').toUpperCase();
        const pendingCreation = journal.pendingRoleCreations[effectiveCodeUpper] || null;
        const rawWizardUsersForRole = (
          plan.wizardUsersByOriginalRole &&
          operation.originalRoleCode &&
          Array.isArray(plan.wizardUsersByOriginalRole[operation.originalRoleCode])
        ) ? plan.wizardUsersByOriginalRole[operation.originalRoleCode] : [];
        // Enforce hard maximum of 20 users in the Users wizard (defense in depth)
        const wizardUsersForRole = rawWizardUsersForRole.slice(0, 20);

        // Stage approved wizard users (min(N, 20)) inside Step 6 (Users) BEFORE submitRole
        // on the assignment-bearing optimized role (never on a child duty when a parent exists,
        // and never when resuming an already-submitted PENDING_CREATION role).
        if (
          wizardUsersForRole.length > 0 &&
          !pendingCreation &&
          !verifiedExistingRoles.has(effectiveRoleCode) &&
          typeof adapter.stageUsersInCurrentRole === 'function'
        ) {
          const stageRes = await adapter.stageUsersInCurrentRole(wizardUsersForRole, {
            ...opWithMap,
            originalRoleCode: operation.originalRoleCode,
            roleCode: effectiveRoleCode,
            roleName: effectiveRoleName,
          });
          const stagedUsers = Array.isArray(stageRes?.stagedUsers) ? stageRes.stagedUsers : [];
          const alreadyListedUsers = Array.isArray(stageRes?.alreadyListedUsers) ? stageRes.alreadyListedUsers : [];
          const failedUsers = Array.isArray(stageRes?.failedUsers) ? stageRes.failedUsers : [];
          journal.wizardAssignments[effectiveCodeUpper] = {
            roleCode: effectiveRoleCode,
            originalRoleCode: operation.originalRoleCode || '',
            requestedUsers: [...wizardUsersForRole],
            stagedUsers,
            alreadyListedUsers,
            failedUsers,
            status: 'STAGED_PENDING_COMPLETE',
            stagedAt: new Date().toISOString(),
          };
          emit({ status: journal.status, currentStage: 'WIZARD_STAGE_USERS', roleCode: effectiveRoleCode, stagedCount: stagedUsers.length, failedCount: failedUsers.length }, journal);
        }

        const verifyOp = {
          ...opWithMap,
          roleCode: effectiveRoleCode,
          roleName: effectiveRoleName,
          requiredChildCodes: mappedRequiredChildCodes,
          requirePrivilege: effectiveRequirePrivilege,
          skippedPrivileges: skippedForRole,
          pendingCreation,
          wizardUsers: wizardUsersForRole,
        };
        const rawVerified = await adapter.verifyRole(effectiveRoleCode, verifyOp);
        const isObj = rawVerified && typeof rawVerified === 'object';
        const verified = isObj ? Boolean(rawVerified.verified) : Boolean(rawVerified);
        const isPending = isObj && (rawVerified.pending === true || rawVerified.status === 'PENDING_CREATION');
        const uncertain = isObj ? Boolean(rawVerified.uncertain) : false;
        const reason = isObj && rawVerified.reason ? rawVerified.reason : `Role verification failed for ${effectiveRoleCode}.`;
        if (isPending) {
          const entry = {
            roleCode: effectiveRoleCode,
            roleName: effectiveRoleName,
            originalRoleCode: operation.originalRoleCode || pendingCreation?.originalRoleCode || '',
            processId: rawVerified.processId ?? pendingCreation?.processId ?? null,
            savedAt: new Date().toISOString(),
          };
          journal.pendingRoleCreations[effectiveCodeUpper] = entry;
          await report(operation, 'PENDING_CREATION', { uncertain: true, pending: true, processId: entry.processId, reason, roleCode: effectiveRoleCode });
          journal.status = 'PENDING_CREATION';
          journal.error = reason;
          journal.pendingAt = new Date().toISOString();
          emit({ status: journal.status, error: reason, processId: entry.processId, roleCode: effectiveRoleCode }, journal);
          return journal;
        }
        if (!verified || uncertain) {
          if (!uncertain && journal.pendingRoleCreations[effectiveCodeUpper]) {
            delete journal.pendingRoleCreations[effectiveCodeUpper];
          }
          recordManualReview({ stage: 'VERIFY_ROLE', roleCode: effectiveRoleCode, originalRoleCode: operation.originalRoleCode, uncertain, reason });
          await report(operation, uncertain ? 'MANUAL_REVIEW' : 'FAILED', { uncertain, reason, roleCode: effectiveRoleCode });
          journal.status = uncertain ? 'MANUAL_REVIEW' : 'PARTIAL';
          journal.error = reason;
          journal.failedAt = new Date().toISOString();
          emit({ status: journal.status, error: reason }, journal);
          return journal;
        }
        if (journal.pendingRoleCreations[effectiveCodeUpper]) {
          delete journal.pendingRoleCreations[effectiveCodeUpper];
        }
        await report(operation, 'VERIFIED', { roleCode: effectiveRoleCode });
      } else if (operation.operation === 'REMOVE_CHILD_ROLE') {
        const effectiveParentNewCode = (operation.parentOriginalCode && journal.roleCodeMap[operation.parentOriginalCode]) || operation.parentNewCode;
        if (verifiedExistingRoles.has(effectiveParentNewCode)) { await report(operation, 'VERIFIED', { reusedExisting: true, parentNewCode: effectiveParentNewCode }); continue; }
        if (journal.pendingRoleCreations[String(effectiveParentNewCode || '').toUpperCase()]) continue;
        if (adapter.removeChildRoleInCurrentRole) {
          await adapter.removeChildRoleInCurrentRole(operation.removeChildCode, opWithMap);
        } else {
          const parent = await adapter.findRoleByCode(effectiveParentNewCode);
          if (!parent || parent.roleCode !== effectiveParentNewCode) throw new Error(`Copied parent role ${effectiveParentNewCode} could not be uniquely verified.`);
          await adapter.removeChildRole(effectiveParentNewCode, operation.removeChildCode, opWithMap);
        }
        const removalVerified = await adapter.verifyChildReplacement(effectiveParentNewCode, operation.removeChildCode, null);
        if (!removalVerified) {
          const msg = `Child removal verification failed for ${operation.removeChildCode} in ${effectiveParentNewCode}.`;
          recordManualReview({ stage: 'REMOVE_CHILD_ROLE', parentNewCode: effectiveParentNewCode, removeChildCode: operation.removeChildCode, reason: msg });
          throw new Error(msg);
        }
        await report(operation, 'VERIFIED', { parentNewCode: effectiveParentNewCode });
      } else if (operation.operation === 'REPLACE_CHILD_ROLE') {
        const effectiveParentNewCode = (operation.parentOriginalCode && journal.roleCodeMap[operation.parentOriginalCode]) || operation.parentNewCode;
        if (verifiedExistingRoles.has(effectiveParentNewCode)) { await report(operation, 'VERIFIED', { reusedExisting: true, parentNewCode: effectiveParentNewCode }); continue; }
        if (journal.pendingRoleCreations[String(effectiveParentNewCode || '').toUpperCase()]) continue;
        const mappedAddChild = journal.roleCodeMap[operation.removeChildCode] || operation.addChildCode;
        const replaceOp = { ...opWithMap, addChildCode: mappedAddChild, parentNewCode: effectiveParentNewCode };
        if (adapter.replaceChildRoleInCurrentRole) await adapter.replaceChildRoleInCurrentRole(operation.removeChildCode, mappedAddChild, replaceOp);
        else {
          const parent = await adapter.findRoleByCode(effectiveParentNewCode);
          if (!parent || parent.roleCode !== effectiveParentNewCode) throw new Error(`Copied parent role ${effectiveParentNewCode} could not be uniquely verified.`);
          await adapter.removeChildRole(effectiveParentNewCode, operation.removeChildCode, replaceOp);
          await adapter.addChildRole(effectiveParentNewCode, mappedAddChild, replaceOp);
        }
        const edgeVerified = await adapter.verifyChildReplacement(effectiveParentNewCode, operation.removeChildCode, mappedAddChild);
        if (!edgeVerified) {
          const msg = `Hierarchy replacement failed in ${effectiveParentNewCode}.`;
          recordManualReview({ stage: 'REPLACE_CHILD_ROLE', parentNewCode: effectiveParentNewCode, removeChildCode: operation.removeChildCode, addChildCode: mappedAddChild, reason: msg });
          throw new Error(msg);
        }
        await report(operation, 'VERIFIED', { parentNewCode: effectiveParentNewCode, addChildCode: mappedAddChild });
      } else if (operation.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT') {
        if (!operation.approved || !operation.employeeLogin) throw new Error('Employee assignment was not explicitly approved.');
        const targetNewRoleCode = journal.roleCodeMap[operation.originalAssignedRoleCode] || operation.newAssignedRoleCode;
        const targetNewCodeUpper = String(targetNewRoleCode || '').toUpperCase();
        const loginUp = String(operation.employeeLogin || '').trim().toUpperCase();
        const wizInfo = journal.wizardAssignments?.[targetNewCodeUpper] || null;
        const wasStagedInWizard = Boolean(
          wizInfo && [...(wizInfo.stagedUsers || []), ...(wizInfo.alreadyListedUsers || [])]
            .some(u => String(u || '').trim().toUpperCase() === loginUp)
        );
        const failedInWizard = Boolean(
          wizInfo && (wizInfo.failedUsers || []).some(u => String(u || '').trim().toUpperCase() === loginUp)
        );

        if (failedInWizard) {
          const msg = `User "${operation.employeeLogin}" failed to stage in Step 6 (Users) wizard for ${targetNewRoleCode} (original ${operation.originalAssignedRoleCode} preserved).`;
          recordManualReview({ stage: 'WIZARD_STAGE_USER', blocking: false, employeeLogin: operation.employeeLogin, roleCode: targetNewRoleCode, originalRoleCode: operation.originalAssignedRoleCode, reason: msg });
          await report(operation, 'MANUAL_REVIEW', { newAssignedRoleCode: targetNewRoleCode, reason: msg });
          if (journal.status === 'RUNNING' || journal.status === 'COMPLETED') journal.status = 'PARTIAL';
          continue;
        }

        if (wasStagedInWizard) {
          // Verify persistence AFTER parent/direct role reached Complete — do NOT re-add via swapRoleOnUser!
          if (!(await adapter.hasAssignment(operation.employeeLogin, targetNewRoleCode))) {
            const msg = `Wizard-staged assignment ${targetNewRoleCode} did not persist for ${operation.employeeLogin} after Complete (original ${operation.originalAssignedRoleCode} preserved).`;
            recordManualReview({ stage: 'VERIFY_WIZARD_ASSIGNMENT', blocking: false, employeeLogin: operation.employeeLogin, roleCode: targetNewRoleCode, originalRoleCode: operation.originalAssignedRoleCode, reason: msg });
            await report(operation, 'MANUAL_REVIEW', { newAssignedRoleCode: targetNewRoleCode, reason: msg });
            if (journal.status === 'RUNNING' || journal.status === 'COMPLETED') journal.status = 'PARTIAL';
            continue;
          }
          try {
            await adapter.removeAssignment(operation.employeeLogin, operation.originalAssignedRoleCode);
          } catch (revokeErr) {
            const msg = `Wizard role ${targetNewRoleCode} verified, but revoking ${operation.originalAssignedRoleCode} failed for ${operation.employeeLogin}: ${revokeErr.message}`;
            recordManualReview({ stage: 'REVOKE_OLD', employeeLogin: operation.employeeLogin, roleCode: operation.originalAssignedRoleCode, newRoleCode: targetNewRoleCode, reason: msg });
            await report(operation, 'MANUAL_REVIEW', { newAssignedRoleCode: targetNewRoleCode, reason: msg });
            journal.status = 'PARTIAL';
            journal.error = msg;
            continue;
          }
          if (await adapter.hasAssignment(operation.employeeLogin, operation.originalAssignedRoleCode)) {
            const msg = `Original assignment ${operation.originalAssignedRoleCode} remains for ${operation.employeeLogin}.`;
            recordManualReview({ stage: 'VERIFY_OLD_REMOVED', employeeLogin: operation.employeeLogin, roleCode: operation.originalAssignedRoleCode, newRoleCode: targetNewRoleCode, reason: msg });
            await report(operation, 'MANUAL_REVIEW', { newAssignedRoleCode: targetNewRoleCode, reason: msg });
            journal.status = 'PARTIAL';
            continue;
          }
          swappedEmployees.add(operation.employeeLogin);
          await report(operation, 'VERIFIED', { newAssignedRoleCode: targetNewRoleCode, assignedVia: 'BROWSER_WIZARD', finalPrivilegeCheckDeferred: true });
          continue;
        }

        const assigned = await adapter.hasAssignment(operation.employeeLogin, operation.originalAssignedRoleCode);
        if (!assigned) {
          const msg = `Expected assignment ${operation.originalAssignedRoleCode} was not found for ${operation.employeeLogin}.`;
          recordManualReview({ stage: 'ASSIGN_PRECHECK', employeeLogin: operation.employeeLogin, roleCode: operation.originalAssignedRoleCode, reason: msg });
          throw new Error(msg);
        }
        try {
          await adapter.addAssignment(operation.employeeLogin, targetNewRoleCode);
        } catch (assignErr) {
          const msg = `Failed to assign ${targetNewRoleCode} to ${operation.employeeLogin} (original role preserved): ${assignErr.message}`;
          recordManualReview({ stage: 'ASSIGN_NEW', employeeLogin: operation.employeeLogin, roleCode: targetNewRoleCode, originalRoleCode: operation.originalAssignedRoleCode, reason: msg });
          throw new Error(msg);
        }
        if (!(await adapter.hasAssignment(operation.employeeLogin, targetNewRoleCode))) {
          const msg = `New assignment was not verified for ${operation.employeeLogin} (original role preserved).`;
          recordManualReview({ stage: 'VERIFY_NEW_ASSIGNMENT', employeeLogin: operation.employeeLogin, roleCode: targetNewRoleCode, originalRoleCode: operation.originalAssignedRoleCode, reason: msg });
          throw new Error(msg);
        }
        try {
          await adapter.removeAssignment(operation.employeeLogin, operation.originalAssignedRoleCode);
        } catch (revokeErr) {
          const msg = `New role ${targetNewRoleCode} assigned & verified, but revoking ${operation.originalAssignedRoleCode} failed for ${operation.employeeLogin}: ${revokeErr.message}`;
          recordManualReview({ stage: 'REVOKE_OLD', employeeLogin: operation.employeeLogin, roleCode: operation.originalAssignedRoleCode, newRoleCode: targetNewRoleCode, reason: msg });
          await report(operation, 'MANUAL_REVIEW', { newAssignedRoleCode: targetNewRoleCode, reason: msg });
          journal.status = 'PARTIAL';
          journal.error = msg;
          journal.failedAt = new Date().toISOString();
          emit({ status: journal.status, error: msg }, journal);
          return journal;
        }
        if (await adapter.hasAssignment(operation.employeeLogin, operation.originalAssignedRoleCode)) {
          const msg = `Original assignment remains for ${operation.employeeLogin}.`;
          recordManualReview({ stage: 'VERIFY_OLD_REMOVED', employeeLogin: operation.employeeLogin, roleCode: operation.originalAssignedRoleCode, newRoleCode: targetNewRoleCode, reason: msg });
          throw new Error(msg);
        }
        swappedEmployees.add(operation.employeeLogin);
        await report(operation, 'VERIFIED', { newAssignedRoleCode: targetNewRoleCode, finalPrivilegeCheckDeferred: true });
      } else {
        throw new Error(`Unsupported hierarchy operation: ${operation.operation}`);
      }
    }

    // Final costed-privilege access verification runs ONLY AFTER all affected role replacements
    // for every employee (direct + inherited) have completed.
    if (!deferFinalPrivilegeCheck && swappedEmployees.size > 0) {
      for (const employeeLogin of swappedEmployees) {
        const rawRemaining = await adapter.hasCostedPrivilege(employeeLogin, plan.privilegeCode);
        const isRemObj = Boolean(rawRemaining && typeof rawRemaining === 'object');
        const uncertainPriv = isRemObj ? Boolean(rawRemaining.uncertain) : false;
        const remaining = isRemObj ? Boolean(rawRemaining.reachable) : Boolean(rawRemaining);

        if (uncertainPriv) {
          const msg = rawRemaining.reason || `Privilege verification inconclusive for ${employeeLogin}; flagged for manual review.`;
          journal.finalPrivilegeVerification[employeeLogin] = { status: 'UNCERTAIN', reason: msg };
          recordManualReview({ stage: 'VERIFY_NO_ACCESS_PATH', employeeLogin, privilegeCode: plan.privilegeCode, uncertain: true, reason: msg });
          await report({ operation: 'FINAL_PRIVILEGE_CHECK', employeeLogin, privilegeCode: plan.privilegeCode }, 'MANUAL_REVIEW', { uncertain: true, reason: msg });
          journal.status = 'MANUAL_REVIEW';
          journal.error = msg;
          journal.failedAt = new Date().toISOString();
          emit({ status: journal.status, error: msg }, journal);
          return journal;
        }
        if (remaining) {
          const msg = `Costed privilege ${plan.privilegeCode} remains reachable for ${employeeLogin} after all role replacements.`;
          journal.finalPrivilegeVerification[employeeLogin] = { status: 'ACCESSIBLE', reason: msg };
          recordManualReview({ stage: 'VERIFY_NO_ACCESS_PATH', employeeLogin, privilegeCode: plan.privilegeCode, reason: msg });
          await report({ operation: 'FINAL_PRIVILEGE_CHECK', employeeLogin, privilegeCode: plan.privilegeCode }, 'PARTIAL', { remainingCostedPrivilege: true, reason: msg });
          journal.status = 'PARTIAL';
          journal.error = msg;
          journal.failedAt = new Date().toISOString();
          emit({ status: journal.status, error: msg }, journal);
          return journal;
        }
        journal.finalPrivilegeVerification[employeeLogin] = { status: 'CLEAR', reason: '' };
        await report({ operation: 'FINAL_PRIVILEGE_CHECK', employeeLogin, privilegeCode: plan.privilegeCode }, 'VERIFIED', { remainingCostedPrivilege: false });
      }
    }

    // Evaluate terminal status using the LATEST entry per operationKey so a resumed
    // PENDING_CREATION step that subsequently reaches VERIFIED completes cleanly (while keeping audit history).
    const latestByKey = new Map();
    for (const op of journal.operations) {
      latestByKey.set(op.operationKey || keyFor(op), op);
    }
    const allTerminal = [...latestByKey.values()].every(op => TERMINAL_STEP_STATES.has(op.status));
    const plannedAssignOps = (plan.operations || []).filter(op => op.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT');
    const verifiedAssignOps = [...latestByKey.values()].filter(
      op => op.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT' && TERMINAL_STEP_STATES.has(op.status)
    );
    const approvedUsersCount = Array.isArray(plan.approvedEmployeeLogins)
      ? plan.approvedEmployeeLogins.filter(u => String(u || '').trim()).length
      : 0;
    const missingApprovedAssignments = plannedAssignOps.length === 0 && approvedUsersCount > 0;
    const incompletePlannedAssignments = plannedAssignOps.length > 0 && verifiedAssignOps.length < plannedAssignOps.length;
    journal.assignmentEvidence = {
      planned: plannedAssignOps.length,
      verified: verifiedAssignOps.length,
      approvedEmployees: approvedUsersCount,
      zeroEligibleEmployees: plannedAssignOps.length === 0 && approvedUsersCount === 0,
      noAssignmentsPerformed: verifiedAssignOps.length === 0,
    };
    if (missingApprovedAssignments) {
      const msg = `No employee assignments were executed even though ${approvedUsersCount} approved employee login(s) were supplied; manual review required.`;
      recordManualReview({ stage: 'EMPLOYEE_ASSIGNMENT', blocking: false, reason: msg });
      journal.error = msg;
    }
    const hasBlockingManualReview = journal.manualReview.some(m => m && m.blocking !== false);
    journal.status = hasBlockingManualReview
      ? 'MANUAL_REVIEW'
      : ((allTerminal && !missingApprovedAssignments && !incompletePlannedAssignments) ? 'COMPLETED' : 'PARTIAL');
    if (journal.status === 'COMPLETED') {
      journal.error = null;
    }
    journal.hasSkippedBranches = Boolean(journal.unsupportedBranches && journal.unsupportedBranches.length > 0);
    journal.completedAt = new Date().toISOString();
    return journal;
  } catch (error) {
    if (!deferFinalPrivilegeCheck && swappedEmployees.size > 0) {
      for (const employeeLogin of swappedEmployees) {
        try {
          const rawRemaining = await adapter.hasCostedPrivilege(employeeLogin, plan.privilegeCode);
          const isRemObj = Boolean(rawRemaining && typeof rawRemaining === 'object');
          const uncertainPriv = isRemObj ? Boolean(rawRemaining.uncertain) : false;
          const remaining = isRemObj ? Boolean(rawRemaining.reachable) : Boolean(rawRemaining);
          if (uncertainPriv) {
            const msg = rawRemaining.reason || `Privilege verification inconclusive for ${employeeLogin}.`;
            journal.finalPrivilegeVerification[employeeLogin] = { status: 'UNCERTAIN', reason: msg };
            recordManualReview({ stage: 'VERIFY_NO_ACCESS_PATH', employeeLogin, privilegeCode: plan.privilegeCode, uncertain: true, reason: msg });
          } else if (remaining) {
            const msg = `Costed privilege ${plan.privilegeCode} remains reachable for ${employeeLogin} after partial swap.`;
            journal.finalPrivilegeVerification[employeeLogin] = { status: 'ACCESSIBLE', reason: msg };
            recordManualReview({ stage: 'VERIFY_NO_ACCESS_PATH', employeeLogin, privilegeCode: plan.privilegeCode, reason: msg });
          } else {
            journal.finalPrivilegeVerification[employeeLogin] = { status: 'CLEAR', reason: '' };
          }
          await report({ operation: 'FINAL_PRIVILEGE_CHECK', employeeLogin, privilegeCode: plan.privilegeCode }, uncertainPriv ? 'MANUAL_REVIEW' : (remaining ? 'PARTIAL' : 'VERIFIED'), { remainingCostedPrivilege: remaining, uncertain: uncertainPriv });
        } catch (checkErr) {
          journal.finalPrivilegeVerification[employeeLogin] = { status: 'UNCERTAIN', reason: checkErr.message };
        }
      }
    }
    journal.status = journal.manualReview.length > 0 && journal.operations.some(op => op.status === 'MANUAL_REVIEW')
      ? 'MANUAL_REVIEW'
      : (journal.operations.length === 0 ? 'FAILED' : 'PARTIAL');
    journal.error = error.message;
    journal.failedAt = new Date().toISOString();
    emit({ status: journal.status, error: error.message }, journal);
    return journal;
  }
}

module.exports = { executeRemediationPlan, validateCheckpointJournal };
