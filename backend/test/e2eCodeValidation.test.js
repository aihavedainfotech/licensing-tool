'use strict';

// Enforce read-only safety throughout every test
process.env.REMEDIATION_READ_ONLY = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const BACKEND_ROOT = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(BACKEND_ROOT, '..');

const {
  buildRemediationPlan,
  makeRoleCode,
  formatIncrementalRoleCandidate,
} = require('../services/roleHierarchy');

const {
  executeRemediationPlan,
  validateCheckpointJournal,
} = require('../services/roleHierarchyExecutor');

const rpa = require('../services/oracleSecurityRpa');

// Mirror of frontend buildDefaultRoleCode in RemediationModal.tsx & HierarchyRemediationModal.tsx
function frontendBuildDefaultRoleCode(origCode, fallbackName = '') {
  const rawOriginal = String(origCode || fallbackName || 'ROLE')
    .trim()
    .toUpperCase()
    .replace(/^ORA_/, '')
    .replace(/[^A-Z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/_+$/, '') || 'ROLE';
  const alreadyXx = rawOriginal.startsWith('XX_');
  const base = rawOriginal.replace(/^XX_/, '').replace(/_+$/, '') || 'ROLE';
  if (alreadyXx) {
    const slug = base.slice(0, 24).replace(/_+$/, '') || 'ROLE';
    return `XX_${slug}_01`.slice(0, 30);
  }
  return `XX_${base}`.slice(0, 30).replace(/_+$/, '');
}

function createSimulatedOracleAdapter(initialState = {}) {
  const calls = [];
  const roles = new Map(Object.entries(initialState.roles || {}));
  const userAssignments = new Map();
  for (const [u, set] of Object.entries(initialState.userAssignments || {})) {
    userAssignments.set(u, new Set(set));
  }
  const rolePrivileges = new Map();
  for (const [rc, privs] of Object.entries(initialState.rolePrivileges || {})) {
    rolePrivileges.set(rc, new Set(privs));
  }
  const roleChildren = new Map();
  for (const [pc, children] of Object.entries(initialState.roleChildren || {})) {
    roleChildren.set(pc, new Set(children));
  }
  const verifyOutcomes = initialState.verifyOutcomes || {};
  const unavailablePrivs = new Set(initialState.unavailablePrivs || []);
  const renameOverrides = initialState.renameOverrides || {};
  const failRevokeFor = new Set(initialState.failRevokeFor || []);
  const failedRoleCodes = new Set(initialState.failedRoleCodes || []);
  let activeCopyCode = null;

  const computeReachablePrivs = (login) => {
    const visited = new Set();
    const privs = new Set();
    const stack = [...(userAssignments.get(login) || [])];
    while (stack.length > 0) {
      const rc = stack.pop();
      if (visited.has(rc)) continue;
      visited.add(rc);
      for (const p of (rolePrivileges.get(rc) || [])) privs.add(p);
      for (const ch of (roleChildren.get(rc) || [])) stack.push(ch);
    }
    return privs;
  };

  return {
    calls,
    roles,
    userAssignments,
    rolePrivileges,
    roleChildren,
    async findRoleByCode(roleCode) {
      calls.push({ fn: 'findRoleByCode', searchCode: roleCode });
      return roles.get(roleCode) || null;
    },
    async verifyRoleCopy(originalRoleCode, newRoleCode, op = {}) {
      calls.push({ fn: 'verifyRoleCopy', originalRoleCode, newRoleCode });
      if (!roles.has(newRoleCode) || failedRoleCodes.has(newRoleCode)) return false;
      const privs = rolePrivileges.get(newRoleCode) || new Set();
      if (op.privilegeToRemove && privs.has(op.privilegeToRemove)) return false;
      return true;
    },
    async copyRole(originalRoleCode, newRoleName, newRoleCode) {
      const actualNewCode = renameOverrides[newRoleCode] || newRoleCode;
      calls.push({ fn: 'copyRole', originalRoleCode, requestedNewCode: newRoleCode, actualNewCode, newRoleName });
      if (!roles.has(originalRoleCode)) throw new Error(`Original role ${originalRoleCode} not found`);
      activeCopyCode = actualNewCode;
      roles.set(actualNewCode, { roleCode: actualNewCode, roleName: newRoleName, copiedFrom: originalRoleCode });
      rolePrivileges.set(actualNewCode, new Set(rolePrivileges.get(originalRoleCode) || []));
      roleChildren.set(actualNewCode, new Set(roleChildren.get(originalRoleCode) || []));
      return { roleCode: actualNewCode, roleName: newRoleName };
    },
    async removePrivilegeFromCurrentRole(privCode) {
      calls.push({ fn: 'removePrivilegeFromCurrentRole', roleCode: activeCopyCode, privCode });
      rolePrivileges.get(activeCopyCode)?.delete(privCode);
    },
    async addPrivilegeToCurrentRole(privCode) {
      calls.push({ fn: 'addPrivilegeToCurrentRole', roleCode: activeCopyCode, privCode });
      if (!privCode || unavailablePrivs.has(privCode)) {
        return { added: false, skipped: true, reason: `Alternative privilege "${privCode}" not available` };
      }
      rolePrivileges.get(activeCopyCode)?.add(privCode);
      return { added: true, skipped: false };
    },
    async removeChildRoleInCurrentRole(removeChildCode) {
      calls.push({ fn: 'removeChildRoleInCurrentRole', parentNewCode: activeCopyCode, removeChildCode });
      roleChildren.get(activeCopyCode)?.delete(removeChildCode);
    },
    async replaceChildRoleInCurrentRole(removeChildCode, addChildCode) {
      calls.push({ fn: 'replaceChildRoleInCurrentRole', parentNewCode: activeCopyCode, removeChildCode, addChildCode });
      const ch = roleChildren.get(activeCopyCode);
      if (!roles.has(addChildCode)) {
        throw new Error(`Optimized child role "${addChildCode}" is unavailable; original "${removeChildCode}" preserved.`);
      }
      if (!ch || !ch.has(removeChildCode)) {
        throw new Error(`Original direct child "${removeChildCode}" not found in "${activeCopyCode}".`);
      }
      ch.add(addChildCode);
      ch.delete(removeChildCode);
    },
    async verifyChildReplacement(parentNewCode, removeChildCode, addChildCode) {
      calls.push({ fn: 'verifyChildReplacement', parentNewCode, removeChildCode, addChildCode });
      const ch = roleChildren.get(parentNewCode) || new Set();
      if (removeChildCode && ch.has(removeChildCode)) return false;
      if (addChildCode && !ch.has(addChildCode)) return false;
      return true;
    },
    async verifyRole(roleCode, op = {}) {
      calls.push({
        fn: 'verifyRole',
        roleCode,
        originalRoleCode: op.originalRoleCode,
        pendingProcessId: op.pendingCreation?.processId ?? null,
        requiredChildCodes: op.requiredChildCodes || [],
        requirePrivilege: op.requirePrivilege || null,
      });
      const outcomeSpec = verifyOutcomes[roleCode];
      if (typeof outcomeSpec === 'function') return outcomeSpec(op, calls);
      if (Array.isArray(outcomeSpec) && outcomeSpec.length > 0) return outcomeSpec.shift();
      if (!roles.has(roleCode)) return { verified: false, reason: `Role ${roleCode} missing` };
      const privs = rolePrivileges.get(roleCode) || new Set();
      if (op.rejectPrivilege && privs.has(op.rejectPrivilege)) return { verified: false, reason: `Costed priv ${op.rejectPrivilege} still present` };
      if (op.requirePrivilege && !privs.has(op.requirePrivilege)) return { verified: false, reason: `Alt priv ${op.requirePrivilege} missing` };
      const ch = roleChildren.get(roleCode) || new Set();
      for (const req of (op.requiredChildCodes || [])) {
        if (!ch.has(req)) return { verified: false, reason: `Required child ${req} missing` };
      }
      return { verified: true, status: 'COMPLETE', processId: 280000 + calls.length };
    },
    async hasAssignment(employeeLogin, roleCode) {
      calls.push({ fn: 'hasAssignment', employeeLogin, roleCode });
      return Boolean(userAssignments.get(employeeLogin)?.has(roleCode));
    },
    async addAssignment(employeeLogin, roleCode) {
      calls.push({ fn: 'addAssignment', employeeLogin, roleCode });
      if (!userAssignments.has(employeeLogin)) userAssignments.set(employeeLogin, new Set());
      userAssignments.get(employeeLogin).add(roleCode);
    },
    async removeAssignment(employeeLogin, roleCode) {
      calls.push({ fn: 'removeAssignment', employeeLogin, roleCode });
      if (failRevokeFor.has(`${employeeLogin}|${roleCode}`)) {
        throw new Error(`Simulated revoke failure for ${employeeLogin} / ${roleCode}`);
      }
      userAssignments.get(employeeLogin)?.delete(roleCode);
    },
    async hasCostedPrivilege(employeeLogin, privilegeCode) {
      calls.push({ fn: 'hasCostedPrivilege', employeeLogin, privilegeCode });
      return computeReachablePrivs(employeeLogin).has(privilegeCode);
    },
  };
}

// ---------------------------------------------------------------------------
// S1: Direct Role Remediation
// ---------------------------------------------------------------------------
test('E2E S1: Direct role remediation (skip alt priv, remove costed priv, Summary diff, assign & clear user)', async () => {
  const priv = 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV';
  const orig = 'ORA_HRA_CUSTOM_WORKER_JOB';
  const plan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: priv,
      ROLE_CODE: orig,
      ROLE_NAME: 'Custom Performance Worker Job',
      ROLE_TYPE: 'JOB_ROLE',
      ASSIGNED_ROLE_CODE: orig,
      ASSIGNED_ROLE_NAME: 'Custom Performance Worker Job',
      HIERARCHY_PATH: orig,
      EMPLOYEE_LOGIN: 'alice.smith',
    }],
    privilegeCode: priv,
    addAlternativePrivilege: false,
    grantingRoleCode: orig,
    approvedAssignedRoleCodes: [orig],
    approvedEmployeeLogins: ['alice.smith'],
    planId: 'plan_s1_direct',
  });

  assert.equal(plan.status, 'READY');
  const opt = plan.proposedRoles[0].newRoleCode;
  assert.equal(opt, 'XX_HRA_CUSTOM_WORKER_JOB');

  const adapter = createSimulatedOracleAdapter({
    roles: { [orig]: { roleCode: orig, roleName: 'Custom Performance Worker Job' } },
    rolePrivileges: { [orig]: [priv, 'HRA_VIEW_GOAL_PRIV'] },
    userAssignments: { 'alice.smith': [orig] },
  });

  const journal = await executeRemediationPlan(plan, adapter);
  assert.equal(journal.status, 'COMPLETED');
  assert.equal(journal.finalPrivilegeVerification['alice.smith'].status, 'CLEAR');
  assert.ok(adapter.rolePrivileges.get(opt).has('HRA_VIEW_GOAL_PRIV'));
  assert.equal(adapter.rolePrivileges.get(opt).has(priv), false);

  const diffs = rpa.parseSummaryDiffCounts('Function Security Policies: Added (0), Removed (1) Role Hierarchy: Added (0), Removed (0)');
  assert.equal(rpa.evaluateSummaryExpectations(diffs, { expectFspRemoved: 1, requireSummaryChanges: true }).ok, true);
});

// ---------------------------------------------------------------------------
// S2: One-Parent Hierarchy Remediation
// ---------------------------------------------------------------------------
test('E2E S2: One-parent hierarchy remediation copies child first, then ONLY immediate parent (grandparent excluded)', async () => {
  const priv = 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV';
  const child = 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY';
  const parent = 'REL_PER_EMPLOYEE_CUSTOM';
  const grandParent = 'ORA_GRANDPARENT_DATA_ROLE';

  const plan = buildRemediationPlan({
    rows: [
      {
        PRIVILEGE_CODE: priv,
        ROLE_CODE: child,
        ROLE_NAME: 'REL Performance Management Worker',
        ROLE_TYPE: 'DUTY_ROLE',
        ASSIGNED_ROLE_CODE: parent,
        ASSIGNED_ROLE_NAME: 'REL Employee Custom',
        HIERARCHY_PATH: `${child} > ${parent}`,
        EMPLOYEE_LOGIN: 'bob.jones',
      },
      {
        PRIVILEGE_CODE: priv,
        ROLE_CODE: child,
        ROLE_NAME: 'REL Performance Management Worker',
        ROLE_TYPE: 'DUTY_ROLE',
        ASSIGNED_ROLE_CODE: grandParent,
        ASSIGNED_ROLE_NAME: 'Grandparent Data Role',
        HIERARCHY_PATH: `${child} > ${parent} > ${grandParent}`,
        EMPLOYEE_LOGIN: 'carol.higher',
      },
    ],
    roleCatalog: [
      { ROLE_CODE: child, ROLE_NAME: 'REL Performance Management Worker', ROLE_TYPE: 'DUTY_ROLE' },
      { ROLE_CODE: parent, ROLE_NAME: 'REL Employee Custom', ROLE_TYPE: 'ABSTRACT_ROLE' },
      { ROLE_CODE: grandParent, ROLE_NAME: 'Grandparent Data Role', ROLE_TYPE: 'DATA_ROLE' },
    ],
    privilegeCode: priv,
    addAlternativePrivilege: false,
    grantingRoleCode: child,
    selectedParentRoleCode: parent,
    maxImmediateParents: 1,
    approvedAssignedRoleCodes: [parent],
    approvedEmployeeLogins: ['bob.jones'],
    scopeMode: 'IMMEDIATE_PARENTS',
    planId: 'plan_s2_hier',
  });

  assert.equal(plan.status, 'READY');
  assert.deepEqual(plan.proposedRoles.map(r => r.originalRoleCode), [child, parent]);
  assert.equal(plan.coverageSummary.excludedUsers, 1);
  assert.equal(plan.coverageSummary.savingsStatus, 'PREVIEW_ONLY');
  assert.equal(plan.coverageSummary.confirmedLicenseSavings, 0);

  const optChild = plan.roleCodeMap[child];
  const optParent = plan.roleCodeMap[parent];
  const adapter = createSimulatedOracleAdapter({
    roles: {
      [child]: { roleCode: child, roleName: 'REL Performance Management Worker' },
      [parent]: { roleCode: parent, roleName: 'REL Employee Custom' },
    },
    rolePrivileges: { [child]: [priv, 'SAFE_PRIV'] },
    roleChildren: { [parent]: [child, 'UNRELATED_DUTY'] },
    userAssignments: { 'bob.jones': [parent] },
  });

  const journal = await executeRemediationPlan(plan, adapter);
  assert.equal(journal.status, 'COMPLETED');
  const idxCopyChild = adapter.calls.findIndex(c => c.fn === 'copyRole' && c.originalRoleCode === child);
  const idxVerifyChild = adapter.calls.findIndex(c => c.fn === 'verifyRole' && c.roleCode === optChild);
  const idxCopyParent = adapter.calls.findIndex(c => c.fn === 'copyRole' && c.originalRoleCode === parent);
  const idxReplace = adapter.calls.findIndex(c => c.fn === 'replaceChildRoleInCurrentRole' && c.addChildCode === optChild && c.removeChildCode === child);
  const idxAssign = adapter.calls.findIndex(c => c.fn === 'addAssignment' && c.roleCode === optParent);
  assert.ok(idxCopyChild < idxVerifyChild && idxVerifyChild < idxCopyParent && idxCopyParent < idxReplace && idxReplace < idxAssign);
  assert.equal(journal.finalPrivilegeVerification['bob.jones'].status, 'CLEAR');
});

// ---------------------------------------------------------------------------
// S3: Aggregate Privilege Remediation
// ---------------------------------------------------------------------------
test('E2E S3: Aggregate Privilege is never copied directly; immediate parent removes exact aggregate relationship', async () => {
  const priv = 'ORA_COSTED_PRIV';
  const agg = 'ORA_SOME_AGG_PRIV';
  const parent = 'ORA_PARENT_JOB_ROLE';
  const plan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: priv,
      ROLE_CODE: agg,
      ROLE_NAME: 'Some Aggregate Privilege',
      ROLE_TYPE: 'AGGREGATE_PRIVILEGE',
      ASSIGNED_ROLE_CODE: parent,
      ASSIGNED_ROLE_NAME: 'Parent Job Role',
      HIERARCHY_PATH: `${agg} > ${parent}`,
      EMPLOYEE_LOGIN: 'dana.lee',
    }],
    roleCatalog: [
      { ROLE_CODE: agg, ROLE_NAME: 'Some Aggregate Privilege', ROLE_TYPE: 'AGGREGATE_PRIVILEGE' },
      { ROLE_CODE: parent, ROLE_NAME: 'Parent Job Role', ROLE_TYPE: 'JOB_ROLE' },
    ],
    privilegeCode: priv,
    allowAggregatePrivilegeRemoval: true,
    approvedAggregatePrivileges: [agg],
    aggregatePrivilegeImpacts: { [agg]: { verified: true, bundledPrivileges: ['BUNDLED_A'] } },
    addAlternativePrivilege: false,
    approvedAssignedRoleCodes: [parent],
    approvedEmployeeLogins: ['dana.lee'],
    planId: 'plan_s3_agg',
  });

  assert.equal(plan.status, 'READY');
  assert.deepEqual(plan.proposedRoles.map(r => r.originalRoleCode), [parent]);
  const adapter = createSimulatedOracleAdapter({
    roles: { [parent]: { roleCode: parent, roleName: 'Parent Job Role' } },
    rolePrivileges: { [agg]: [priv] },
    roleChildren: { [parent]: [agg, 'SAFE_CHILD'] },
    userAssignments: { 'dana.lee': [parent] },
  });

  const journal = await executeRemediationPlan(plan, adapter);
  assert.equal(journal.status, 'COMPLETED');
  assert.equal(journal.finalPrivilegeVerification['dana.lee'].status, 'CLEAR');
});

// ---------------------------------------------------------------------------
// S4a: Dynamic Rename Propagation (Priority 2 Regression)
// ---------------------------------------------------------------------------
test('E2E S4a: Dynamic rename on COPY_ROLE propagates runtime code to child VERIFY_ROLE, REPLACE_CHILD_ROLE, parent VERIFY_ROLE, and resume', async () => {
  const priv = 'PRIV_X';
  const child = 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY';
  const parent = 'REL_PER_EMPLOYEE_CUSTOM';
  const plan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: priv,
      ROLE_CODE: child,
      ROLE_NAME: 'Worker Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: parent,
      ASSIGNED_ROLE_NAME: 'Employee Custom',
      HIERARCHY_PATH: `${child} > ${parent}`,
      EMPLOYEE_LOGIN: 'emp.one',
    }],
    roleCatalog: [
      { ROLE_CODE: child, ROLE_NAME: 'Worker Duty', ROLE_TYPE: 'DUTY_ROLE' },
      { ROLE_CODE: parent, ROLE_NAME: 'Employee Custom', ROLE_TYPE: 'ABSTRACT_ROLE' },
    ],
    privilegeCode: priv,
    addAlternativePrivilege: false,
    approvedAssignedRoleCodes: [parent],
    approvedEmployeeLogins: ['emp.one'],
    planId: 'plan_s4a_rename',
  });

  // Verify plan carries requiredChildOriginalCodes
  const parentVerifyOp = plan.operations.find(o => o.operation === 'VERIFY_ROLE' && o.originalRoleCode === parent);
  assert.deepEqual(parentVerifyOp.requiredChildOriginalCodes, [child]);

  const plannedChildCode = plan.roleCodeMap[child];
  const dynamicChildCode = 'XX_REL_HRA_PERFORMANCE_M_14163';
  const adapter = createSimulatedOracleAdapter({
    roles: {
      [child]: { roleCode: child, roleName: 'Worker Duty' },
      [parent]: { roleCode: parent, roleName: 'Employee Custom' },
    },
    rolePrivileges: { [child]: [priv] },
    roleChildren: { [parent]: [child] },
    userAssignments: { 'emp.one': [parent] },
    renameOverrides: { [plannedChildCode]: dynamicChildCode },
  });

  const journal = await executeRemediationPlan(plan, adapter);
  assert.equal(journal.status, 'COMPLETED');
  assert.equal(journal.roleCodeMap[child], dynamicChildCode);

  const verifyChildCall = adapter.calls.find(c => c.fn === 'verifyRole' && c.originalRoleCode === child);
  assert.equal(verifyChildCall.roleCode, dynamicChildCode);
  const replaceCall = adapter.calls.find(c => c.fn === 'replaceChildRoleInCurrentRole');
  assert.equal(replaceCall.addChildCode, dynamicChildCode);
  const verifyParentCall = adapter.calls.find(c => c.fn === 'verifyRole' && c.originalRoleCode === parent);
  assert.deepEqual(verifyParentCall.requiredChildCodes, [dynamicChildCode]);
  assert.equal(journal.finalPrivilegeVerification['emp.one'].status, 'CLEAR');

  // Also test backward-compatible fallback when older plans omit requiredChildOriginalCodes
  const legacyPlan = {
    ...plan,
    planId: 'plan_s4a_legacy',
    operations: plan.operations.map(o => {
      if (o.operation !== 'VERIFY_ROLE' || o.originalRoleCode !== parent) return o;
      const copy = { ...o };
      delete copy.requiredChildOriginalCodes;
      return copy;
    }),
  };
  const legacyAdapter = createSimulatedOracleAdapter({
    roles: {
      [child]: { roleCode: child, roleName: 'Worker Duty' },
      [parent]: { roleCode: parent, roleName: 'Employee Custom' },
    },
    rolePrivileges: { [child]: [priv] },
    roleChildren: { [parent]: [child] },
    userAssignments: { 'emp.one': [parent] },
    renameOverrides: { [plannedChildCode]: dynamicChildCode },
  });
  const legacyJournal = await executeRemediationPlan(legacyPlan, legacyAdapter);
  assert.equal(legacyJournal.status, 'COMPLETED');
  const legacyParentVerify = legacyAdapter.calls.find(c => c.fn === 'verifyRole' && c.originalRoleCode === parent);
  assert.deepEqual(legacyParentVerify.requiredChildCodes, [dynamicChildCode]);
});

// ---------------------------------------------------------------------------
// S4b: Existing XX_ Original Role Naming (Priority 3 Regression)
// ---------------------------------------------------------------------------
test('E2E S4b: Existing XX_ original roles avoid XX_XX_, never equal original, handle conflicts, and stay <= 30 chars', () => {
  const orig = 'XX_MY_CUSTOM_ROLE';
  const backendAuto = makeRoleCode(orig, new Set([orig]));
  const frontendDefault = frontendBuildDefaultRoleCode(orig);
  assert.equal(backendAuto, 'XX_MY_CUSTOM_ROLE_01');
  assert.equal(frontendDefault, 'XX_MY_CUSTOM_ROLE_01');
  assert.notEqual(backendAuto, orig);
  assert.equal(backendAuto.startsWith('XX_XX_'), false);
  assert.ok(backendAuto.length <= 30);

  // Long XX_ original role stays within Oracle 30-character limit
  const longOrig = 'XX_VERY_LONG_CUSTOM_ROLE_NAME_HERE';
  const longAuto = makeRoleCode(longOrig, new Set([longOrig]));
  const longFrontend = frontendBuildDefaultRoleCode(longOrig);
  assert.ok(longAuto.length <= 30 && longAuto.endsWith('_01') && !longAuto.startsWith('XX_XX_'));
  assert.ok(longFrontend.length <= 30 && longFrontend.endsWith('_01') && !longFrontend.startsWith('XX_XX_'));

  // Conflict when XX_MY_CUSTOM_ROLE_01 is already taken -> increments to _02
  const nextAuto = makeRoleCode(orig, new Set([orig, 'XX_MY_CUSTOM_ROLE_01']));
  assert.equal(nextAuto, 'XX_MY_CUSTOM_ROLE_02');

  // Explicit identical code REJECTED when autoResolveConflicts: false
  const blockedPlan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: 'PRIV_XX',
      ROLE_CODE: orig,
      ROLE_NAME: 'XX My Custom Role',
      ROLE_TYPE: 'JOB_ROLE',
      ASSIGNED_ROLE_CODE: orig,
      ASSIGNED_ROLE_NAME: 'XX My Custom Role',
      HIERARCHY_PATH: orig,
      EMPLOYEE_LOGIN: 'emp.xx',
    }],
    privilegeCode: 'PRIV_XX',
    proposedRoleEdits: { [orig]: { newRoleName: 'XX_My Custom Role', newRoleCode: orig } },
    autoResolveConflicts: false,
    approvedAssignedRoleCodes: [orig],
    approvedEmployeeLogins: ['emp.xx'],
    planId: 'plan_s4b_reject',
  });
  assert.equal(blockedPlan.status, 'BLOCKED');
  assert.ok(blockedPlan.validationErrors.some(e => /identical/i.test(e)));

  // Explicit identical code AUTO-RESOLVED when autoResolveConflicts: true
  const autoPlan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: 'PRIV_XX',
      ROLE_CODE: orig,
      ROLE_NAME: 'XX My Custom Role',
      ROLE_TYPE: 'JOB_ROLE',
      ASSIGNED_ROLE_CODE: orig,
      ASSIGNED_ROLE_NAME: 'XX My Custom Role',
      HIERARCHY_PATH: orig,
      EMPLOYEE_LOGIN: 'emp.xx',
    }],
    privilegeCode: 'PRIV_XX',
    proposedRoleEdits: { [orig]: { newRoleName: 'XX_My Custom Role', newRoleCode: orig } },
    autoResolveConflicts: true,
    approvedAssignedRoleCodes: [orig],
    approvedEmployeeLogins: ['emp.xx'],
    planId: 'plan_s4b_autoresolve',
  });
  assert.equal(autoPlan.status, 'READY');
  assert.equal(autoPlan.proposedRoles[0].newRoleCode, 'XX_MY_CUSTOM_ROLE_01');
  assert.notEqual(autoPlan.proposedRoles[0].newRoleCode, orig);

  // formatIncrementalRoleCandidate stays consistent
  assert.equal(formatIncrementalRoleCandidate(orig, 'My Custom Role', 1).newRoleCode, 'XX_MY_CUSTOM_ROLE_01');
});

// ---------------------------------------------------------------------------
// S4c: Stale Checkpoint Rejection (Priority 4 Regression)
// ---------------------------------------------------------------------------
test('E2E S4c: validateCheckpointJournal and executeRemediationPlan reject mismatched planId, job lineage, podUrl, foreign mappings, and invalid processIds', async () => {
  const priv = 'PRIV_CKPT';
  const orig = 'ORA_TEST_ROLE';
  const plan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: priv,
      ROLE_CODE: orig,
      ROLE_NAME: 'Test Role',
      ROLE_TYPE: 'JOB_ROLE',
      ASSIGNED_ROLE_CODE: orig,
      ASSIGNED_ROLE_NAME: 'Test Role',
      HIERARCHY_PATH: orig,
      EMPLOYEE_LOGIN: 'emp.s',
    }],
    privilegeCode: priv,
    addAlternativePrivilege: false,
    approvedAssignedRoleCodes: [orig],
    approvedEmployeeLogins: ['emp.s'],
    planId: 'plan_CURRENT_JOB',
  });
  const adapter = createSimulatedOracleAdapter({
    roles: { [orig]: { roleCode: orig, roleName: 'Test Role' } },
    rolePrivileges: { [orig]: [priv] },
  });

  // 1. Mismatched planId
  await assert.rejects(
    async () => executeRemediationPlan(plan, adapter, {
      journal: {
        planId: 'plan_DIFFERENT_OLD_JOB',
        operations: [],
        roleCodeMap: { [orig]: 'XX_STALE_FAILED_CODE' },
        roleNameMap: {},
        pendingRoleCreations: {},
      },
    }),
    /planId mismatch/i
  );

  // 2. Mismatched jobId lineage
  assert.throws(
    () => validateCheckpointJournal(plan, {
      planId: plan.planId,
      jobId: 'job_OTHER',
      rootJobId: 'job_OTHER',
      operations: [],
      roleCodeMap: { [orig]: 'XX_TEST_ROLE' },
      roleNameMap: {},
      pendingRoleCreations: {},
    }, { resumedFromJobId: 'job_EXPECTED', rootJobId: 'job_EXPECTED' }),
    /lineage mismatch/i
  );

  // 3. Mismatched Oracle podUrl
  assert.throws(
    () => validateCheckpointJournal(plan, {
      planId: plan.planId,
      podUrl: 'https://other-pod.example.com',
      operations: [],
      roleCodeMap: { [orig]: 'XX_TEST_ROLE' },
      roleNameMap: {},
      pendingRoleCreations: {},
    }, { podUrl: 'https://current-pod.example.com' }),
    /Oracle instance mismatch/i
  );

  // 4. Foreign roleCodeMap entry
  assert.throws(
    () => validateCheckpointJournal(plan, {
      planId: plan.planId,
      operations: [],
      roleCodeMap: { [orig]: 'XX_TEST_ROLE', FOREIGN_ROLE: 'XX_FOREIGN_ROLE' },
      roleNameMap: {},
      pendingRoleCreations: {},
    }),
    /unrelated role "FOREIGN_ROLE"/i
  );

  // 5. Foreign roleNameMap entry
  assert.throws(
    () => validateCheckpointJournal(plan, {
      planId: plan.planId,
      operations: [],
      roleCodeMap: { [orig]: 'XX_TEST_ROLE' },
      roleNameMap: { FOREIGN_ROLE: 'XX Foreign' },
      pendingRoleCreations: {},
    }),
    /roleNameMap contains unrelated role "FOREIGN_ROLE"/i
  );

  // 6. Invalid processId (0) in pendingRoleCreations
  assert.throws(
    () => validateCheckpointJournal(plan, {
      planId: plan.planId,
      operations: [],
      roleCodeMap: { [orig]: 'XX_TEST_ROLE' },
      roleNameMap: {},
      pendingRoleCreations: {
        XX_TEST_ROLE: { roleCode: 'XX_TEST_ROLE', originalRoleCode: orig, processId: 0 },
      },
    }),
    /invalid processId/i
  );

  // 7. Foreign pendingRoleCreations entry
  assert.throws(
    () => validateCheckpointJournal(plan, {
      planId: plan.planId,
      operations: [],
      roleCodeMap: { [orig]: 'XX_TEST_ROLE' },
      roleNameMap: {},
      pendingRoleCreations: {
        XX_UNRELATED: { roleCode: 'XX_UNRELATED', originalRoleCode: 'UNRELATED_ORIG', processId: 279584 },
      },
    }),
    /unrelated original role/i
  );
});

// ---------------------------------------------------------------------------
// S5a: Valid PENDING_CREATION Checkpoint & Resume
// ---------------------------------------------------------------------------
test('E2E S5a: Processing -> TIMEOUT saves PENDING_CREATION with lineage/podUrl; valid resume polls same processId with zero duplicate copyRole', async () => {
  const priv = 'PRIV_RESUME';
  const orig = 'REL_PER_EMPLOYEE_CUSTOM';
  const plan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: priv,
      ROLE_CODE: orig,
      ROLE_NAME: 'REL Employee Custom',
      ROLE_TYPE: 'ABSTRACT_ROLE',
      ASSIGNED_ROLE_CODE: orig,
      ASSIGNED_ROLE_NAME: 'REL Employee Custom',
      HIERARCHY_PATH: orig,
      EMPLOYEE_LOGIN: 'emp.r',
    }],
    privilegeCode: priv,
    addAlternativePrivilege: false,
    approvedAssignedRoleCodes: [orig],
    approvedEmployeeLogins: ['emp.r'],
    planId: 'plan_s5a_resume',
  });

  const opt = plan.roleCodeMap[orig];
  let attempt = 0;
  const adapter = createSimulatedOracleAdapter({
    roles: { [orig]: { roleCode: orig, roleName: 'REL Employee Custom' } },
    rolePrivileges: { [orig]: [priv] },
    userAssignments: { 'emp.r': [orig] },
    verifyOutcomes: {
      [opt]: (op) => {
        attempt += 1;
        if (attempt === 1) {
          return { verified: false, pending: true, status: 'PENDING_CREATION', processId: 279584, reason: 'Timed out after 300s while Processing' };
        }
        assert.equal(op.pendingCreation?.processId, 279584);
        return { verified: true, status: 'COMPLETE', processId: 279584 };
      },
    },
  });

  const j1 = await executeRemediationPlan(plan, adapter, {
    jobId: 'job_s5a_1',
    rootJobId: 'job_s5a_1',
    podUrl: 'https://test-pod.oraclecloud.com',
  });
  assert.equal(j1.status, 'PENDING_CREATION');
  assert.equal(j1.jobId, 'job_s5a_1');
  assert.equal(j1.podUrl, 'https://test-pod.oraclecloud.com');
  assert.equal(j1.pendingRoleCreations[opt.toUpperCase()].processId, 279584);

  const j2 = await executeRemediationPlan(plan, adapter, {
    journal: j1,
    jobId: 'job_s5a_2',
    resumedFromJobId: 'job_s5a_1',
    rootJobId: 'job_s5a_1',
    podUrl: 'https://test-pod.oraclecloud.com',
  });
  assert.equal(j2.status, 'COMPLETED');
  assert.equal(j2.error, null);
  assert.equal(adapter.calls.filter(c => c.fn === 'copyRole').length, 1);
  assert.equal(j2.pendingRoleCreations[opt.toUpperCase()], undefined);
});

// ---------------------------------------------------------------------------
// S5b: Process ID Parsing, Failed Codes & Documented selectLatestRoleStatusRow Shape
// ---------------------------------------------------------------------------
test('E2E S5b: parseValidProcessId rejects null/0, failedRoleCodes extracted, selectLatestRoleStatusRow returns documented shape', () => {
  assert.equal(rpa.parseValidProcessId(null), null);
  assert.equal(rpa.parseValidProcessId(''), null);
  assert.equal(rpa.parseValidProcessId(0), null);
  assert.equal(rpa.parseValidProcessId('279580'), 279580);

  const failed = rpa.extractFailedRoleCodesFromStatusRows([
    { cells: ['279580', 'XX_REL_HRA_PERFORMANCE_MGT_WOR'], text: '279580 XX_REL_HRA_PERFORMANCE_MGT_WOR Error' },
    { cells: ['279581', 'XX_REL_HRA_PERFORMANCE_M_14163'], text: '279581 XX_REL_HRA_PERFORMANCE_M_14163 Complete' },
  ]);
  assert.ok(failed.includes('XX_REL_HRA_PERFORMANCE_MGT_WOR'));
  assert.equal(failed.includes('XX_REL_HRA_PERFORMANCE_M_14163'), false);

  const latest = rpa.selectLatestRoleStatusRow([
    { processId: '279577', text: '279577 XX_DUP_TEST Error' },
    { processId: '279581', text: '279581 XX_DUP_TEST Complete' },
  ], 'XX_DUP_TEST');
  assert.equal(latest.found, true);
  assert.equal(latest.processId, 279581);
  assert.equal(latest.isComplete, true);
  assert.equal(latest.isFailed, false);
  assert.equal(latest.isProcessing, false);
});

// ---------------------------------------------------------------------------
// S6: Hybrid 20-User Split & Multi-Role Preservation
// ---------------------------------------------------------------------------
test('E2E S6: filterPendingBulkAssignmentOps preserves multi-role replacements per employee + originalAssignedRoleCode', () => {
  const bulkOps = [
    { employeeLogin: 'u21', originalAssignedRoleCode: 'ROLE_A', newAssignedRoleCode: 'XX_ROLE_A' },
    { employeeLogin: 'u21', originalAssignedRoleCode: 'ROLE_B', newAssignedRoleCode: 'XX_ROLE_B' },
    { employeeLogin: 'u22', originalAssignedRoleCode: 'ROLE_A', newAssignedRoleCode: 'XX_ROLE_A' },
  ];
  const journalOps = [{
    operation: 'REPLACE_EMPLOYEE_ASSIGNMENT',
    status: 'VERIFIED',
    employeeLogin: 'u21',
    originalAssignedRoleCode: 'ROLE_A',
    newAssignedRoleCode: 'XX_ROLE_A',
  }];
  const pending = rpa.filterPendingBulkAssignmentOps(bulkOps, journalOps);
  assert.equal(pending.length, 2);
  assert.ok(pending.some(p => p.employeeLogin === 'u21' && p.originalAssignedRoleCode === 'ROLE_B'));
  assert.ok(pending.some(p => p.employeeLogin === 'u22' && p.originalAssignedRoleCode === 'ROLE_A'));
});

// ---------------------------------------------------------------------------
// S7: Frontend Execution Status & XX_ Collision Guard Static Contracts
// ---------------------------------------------------------------------------
test('E2E S7: Frontend components enforce Step 4/8/9, PENDING_CREATION, XX_ default naming, and collision checks', () => {
  const stepsSrc = fs.readFileSync(path.join(WORKSPACE_ROOT, 'frontend/src/components/EssentialExecutionSteps.tsx'), 'utf8');
  assert.ok(stepsSrc.includes("'Alternative privilege added'"));
  assert.ok(stepsSrc.includes("'Alternative privilege skipped'"));
  assert.ok(stepsSrc.includes('verifiedRoleLogsCount >= expectedVerifiedTotal'));
  assert.ok(stepsSrc.includes('assignStarted'));
  assert.ok(stepsSrc.includes('PENDING_CREATION'));
  assert.equal(stepsSrc.includes("joined.includes('role created and verified successfully') && replaceChildDone"), false);

  const modalSrc = fs.readFileSync(path.join(WORKSPACE_ROOT, 'frontend/src/components/RemediationModal.tsx'), 'utf8');
  assert.ok(modalSrc.includes('PENDING_CREATION'));
  assert.ok(modalSrc.includes('alreadyXx'));
  assert.ok(modalSrc.includes('Proposed role code must differ from the original role code'));

  const hierModalSrc = fs.readFileSync(path.join(WORKSPACE_ROOT, 'frontend/src/components/HierarchyRemediationModal.tsx'), 'utf8');
  assert.ok(hierModalSrc.includes('alreadyXx'));
  assert.ok(hierModalSrc.includes('sameAsOriginal'));

  const pct = rpa.computeRemediationProgress({
    verifiedRolesCount: 0,
    totalRolesCount: 2,
    doneOpsCount: 8,
    totalOpsCount: 9,
    status: 'EXECUTING',
  });
  assert.ok(pct < 90, `Expected progress < 90% when 0/2 roles verified, got ${pct}%`);
});

// ---------------------------------------------------------------------------
// S8: Failure & Safety Scenarios + Syntax Check
// ---------------------------------------------------------------------------
test('E2E S8a: Multi-card Oracle search HTML picks card #2 when only card #2 exposes Copy Role', () => {
  const html = `
    <div id="_FOpt1:_FOr1:0:resList:0:li1">
      <table><tr><td><label>Name</label></td><td title="ORA Performance Management Worker">ORA Performance Management Worker</td></tr>
      <tr><td><label>Code</label></td><td title="ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY">ORA_HRA_PERFORMAN...</td></tr></table>
      <button title="Actions">Actions</button>
    </div>
    <div id="_FOpt1:_FOr1:0:resList:1:li1">
      <table><tr><td><label>Name</label></td><td title="ORA Performance Management Worker">ORA Performance Management Worker</td></tr>
      <tr><td><label>Code</label></td><td title="ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY">ORA_HRA_PERFORMAN...</td></tr></table>
      <button title="Actions">Actions</button>
    </div>
  `;
  const cards = rpa.parseRoleCardsFromHtml(html);
  assert.equal(cards.length, 2);
  const selected = rpa.selectVerifiedRoleCandidate(
    cards.map((c, idx) => ({ ...c, hasCopyRole: idx === 1, hasCostedPrivilege: true })),
    {
      expectedCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
      expectedName: 'ORA Performance Management Worker',
      privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
      requireCopyRole: true,
    }
  );
  assert.equal(selected.status, 'SELECTED');
  assert.equal(selected.candidate.index, 1);
});

test('E2E S8b: matchHierarchyRow distinguishes direct vs indirect inheritance using complete role codes', () => {
  const direct = rpa.matchHierarchyRow(
    ['REL Performance Management Worker', 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'XX Employee Custom', 'XX_REL_PER_EMPLOYEE_CUSTOM'],
    { roleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', parentRoleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM' }
  );
  assert.equal(direct.matched, true);
  assert.equal(direct.isDirect, true);

  const indirect = rpa.matchHierarchyRow(
    ['REL Performance Management Worker', 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'Other Intermediate Duty', 'OTHER_INTERMEDIATE_DUTY'],
    { roleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', parentRoleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM' }
  );
  assert.equal(indirect.matched, true);
  assert.equal(indirect.isDirect, false);
});

test('E2E S8c: Revoke failure preserves new verified assignment and marks PARTIAL', async () => {
  const priv = 'PRIV_REV';
  const orig = 'ORA_JOB_REV';
  const plan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: priv,
      ROLE_CODE: orig,
      ROLE_NAME: 'Job Rev',
      ROLE_TYPE: 'JOB_ROLE',
      ASSIGNED_ROLE_CODE: orig,
      ASSIGNED_ROLE_NAME: 'Job Rev',
      HIERARCHY_PATH: orig,
      EMPLOYEE_LOGIN: 'eve.fail',
    }],
    privilegeCode: priv,
    addAlternativePrivilege: false,
    approvedAssignedRoleCodes: [orig],
    approvedEmployeeLogins: ['eve.fail'],
    planId: 'plan_s8c_revoke',
  });
  const opt = plan.roleCodeMap[orig];
  const adapter = createSimulatedOracleAdapter({
    roles: { [orig]: { roleCode: orig, roleName: 'Job Rev' } },
    rolePrivileges: { [orig]: [priv] },
    userAssignments: { 'eve.fail': [orig] },
    failRevokeFor: [`eve.fail|${orig}`],
  });
  const journal = await executeRemediationPlan(plan, adapter);
  assert.equal(journal.status, 'PARTIAL');
  assert.ok(adapter.userAssignments.get('eve.fail').has(opt));
  assert.ok(adapter.userAssignments.get('eve.fail').has(orig));
});

test('E2E S8d: Missing optimized child during parent replacement throws safely and preserves original child', async () => {
  const priv = 'PRIV_MISS';
  const child = 'ORA_CHILD_M';
  const parent = 'ORA_PARENT_M';
  const plan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: priv,
      ROLE_CODE: child,
      ROLE_NAME: 'Child M',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: parent,
      ASSIGNED_ROLE_NAME: 'Parent M',
      HIERARCHY_PATH: `${child} > ${parent}`,
      EMPLOYEE_LOGIN: 'emp.m',
    }],
    roleCatalog: [
      { ROLE_CODE: child, ROLE_NAME: 'Child M', ROLE_TYPE: 'DUTY_ROLE' },
      { ROLE_CODE: parent, ROLE_NAME: 'Parent M', ROLE_TYPE: 'JOB_ROLE' },
    ],
    privilegeCode: priv,
    addAlternativePrivilege: false,
    approvedAssignedRoleCodes: [parent],
    approvedEmployeeLogins: ['emp.m'],
    planId: 'plan_s8d_missing_child',
  });
  const adapter = createSimulatedOracleAdapter({
    roles: {
      [child]: { roleCode: child, roleName: 'Child M' },
      [parent]: { roleCode: parent, roleName: 'Parent M' },
    },
    rolePrivileges: { [child]: [priv] },
    roleChildren: { [parent]: [child] },
    userAssignments: { 'emp.m': [parent] },
  });
  const origVerify = adapter.verifyRole.bind(adapter);
  adapter.verifyRole = async (rc, op) => {
    const res = await origVerify(rc, op);
    if (op.originalRoleCode === child) adapter.roles.delete(rc);
    return res;
  };
  const journal = await executeRemediationPlan(plan, adapter);
  assert.equal(journal.status, 'PARTIAL');
  assert.ok(adapter.roleChildren.get(plan.roleCodeMap[parent]).has(child));
});

test('E2E S8e: Actual workspace backend source files pass syntax check', () => {
  for (const rel of ['services/oracleSecurityRpa.js', 'services/roleHierarchy.js', 'services/roleHierarchyExecutor.js', 'index.js']) {
    const full = path.join(BACKEND_ROOT, rel);
    const res = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8' });
    assert.equal(res.status, 0, `Syntax error in ${rel}:\n${res.stderr}`);
  }
});

// ---------------------------------------------------------------------------
// S9: Privilege-Driven Discovery, Exact Selection, Indirect Relationships & Post-Creation Verification
// ---------------------------------------------------------------------------
test('E2E S9a: selectExactPrivilegeCard never falls back to resList:0 and rejects ambiguous or missing privileges', () => {
  const wrongFirst = [
    { index: 0, code: 'HRA_OTHER_PRIV', text: 'Other Performance Privilege HRA_OTHER_PRIV' },
    { index: 1, code: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV', text: 'Create Performance Document by Worker HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV' },
  ];
  const sel = rpa.selectExactPrivilegeCard(wrongFirst, 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV');
  assert.equal(sel.status, 'SELECTED');
  assert.equal(sel.candidate.index, 1, 'must select exact card #2, never card #1');

  const noMatch = rpa.selectExactPrivilegeCard(
    [{ index: 0, code: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_MANAGER_PRIV', text: 'Manager privilege' }],
    'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV'
  );
  assert.equal(noMatch.status, 'NOT_FOUND');
  assert.equal(noMatch.candidate, null);

  const ambiguous = rpa.selectExactPrivilegeCard([
    { index: 0, code: '', text: 'Mentions TARGET_PRIV in description' },
    { index: 1, code: '', text: 'Also mentions TARGET_PRIV in description' },
  ], 'TARGET_PRIV');
  assert.equal(ambiguous.status, 'AMBIGUOUS');
  assert.equal(ambiguous.candidate, null);
});

test('E2E S9b: reconcilePrivilegeDiscovery fails closed before any copyRole on failure, mismatch, or unverified indirect state', () => {
  const priv = 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV';
  const expectedRole = 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY';

  assert.equal(rpa.reconcilePrivilegeDiscovery(null, { privilegeCode: priv, expectedGrantingRoleCode: expectedRole }).ok, false);
  assert.equal(rpa.reconcilePrivilegeDiscovery({ error: 'PRIVILEGE_NOT_FOUND' }, { privilegeCode: priv, expectedGrantingRoleCode: expectedRole }).ok, false);
  assert.equal(rpa.reconcilePrivilegeDiscovery({ privilegeMatched: false, foundInTable: true, roleCode: expectedRole }, { privilegeCode: priv, expectedGrantingRoleCode: expectedRole }).ok, false);
  assert.equal(rpa.reconcilePrivilegeDiscovery({
    privilegeMatched: true,
    foundInTable: true,
    roleCode: expectedRole,
    indirectRelationships: { verified: false, reason: 'Indirect load failed' },
  }, { privilegeCode: priv, expectedGrantingRoleCode: expectedRole }).status, 'INDIRECT_RELATIONSHIPS_UNAVAILABLE');
  assert.equal(rpa.reconcilePrivilegeDiscovery({
    privilegeMatched: true,
    foundInTable: false,
    roleCode: '',
    indirectRelationships: { verified: true },
  }, { privilegeCode: priv, expectedGrantingRoleCode: expectedRole }).status, 'GRANTING_ROLE_NOT_VERIFIED');
  assert.equal(rpa.reconcilePrivilegeDiscovery({
    privilegeMatched: true,
    foundInTable: true,
    roleCode: 'UNRELATED_ROLE_CODE',
    indirectRelationships: { verified: true },
  }, { privilegeCode: priv, expectedGrantingRoleCode: expectedRole }).status, 'DISCOVERY_MISMATCH');

  const ok = rpa.reconcilePrivilegeDiscovery({
    privilegeMatched: true,
    foundInTable: true,
    roleCode: expectedRole,
    roleName: 'RELPerformance Management Worker',
    indirectRelationships: { verified: true, alreadyLoaded: true, rowCount: 2 },
    discoveredRoles: [{ roleCode: expectedRole, roleName: 'RELPerformance Management Worker', inheritedByCode: 'REL_PER_EMPLOYEE_Custom' }],
  }, { privilegeCode: priv, expectedGrantingRoleCode: expectedRole });
  assert.equal(ok.ok, true);
  assert.equal(ok.roleCode, expectedRole);
});

test('E2E S9c: triggerLoadIndirectRelationships distinguishes already-loaded vs unavailable (never silently continues)', async () => {
  const makeMockPage = (rowCount, noData) => ({
    evaluate: async () => ({ rowCount, noData }),
    evaluateHandle: async () => ({ asElement: () => null }),
    waitForFunction: async () => {},
  });
  const loaded = await rpa.triggerLoadIndirectRelationships(makeMockPage(3, false), 't_ind_1', { timeoutMs: 200 });
  assert.equal(loaded.verified, true);
  assert.equal(loaded.alreadyLoaded, true);
  assert.equal(loaded.rowCount, 3);

  const emptyExplicit = await rpa.triggerLoadIndirectRelationships(makeMockPage(0, true), 't_ind_2', { timeoutMs: 200 });
  assert.equal(emptyExplicit.verified, true);
  assert.equal(emptyExplicit.rowCount, 0);

  const unavailable = await rpa.triggerLoadIndirectRelationships(makeMockPage(0, false), 't_ind_3', { timeoutMs: 200 });
  assert.equal(unavailable.verified, false);
  assert.match(unavailable.reason, /INDIRECT_RELATIONSHIPS_UNAVAILABLE/);
});

test('E2E S9d: Fail-closed discovery, post-Complete read-back check, privilege-driven route, and .env safety flags', () => {
  const rpaSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'services/oracleSecurityRpa.js'), 'utf8');
  assert.equal(rpaSrc.includes("Privilege-first lookup note:"), false, 'must NOT swallow privilege discovery errors');
  assert.ok(rpaSrc.includes('reconcilePrivilegeDiscovery(privDiscovery'), 'executeValidatedHierarchyPlan must gate copyRole with reconcilePrivilegeDiscovery');
  assert.ok(rpaSrc.includes('needsPostCreateDeepCheck'), 'fresh submit must run inspectRoleContentsReadOnly after Complete');
  assert.equal(rpaSrc.includes('matched = items.find(it => (it.innerText || \'\').toLowerCase().includes(pLower)) || items[0]'), false, 'items[0] fallback must stay removed');
  assert.equal(rpaSrc.includes("const first = document.querySelector('[id*=\"resList:0\"]"), false, 'resList:0 fallback must stay removed');

  const indexSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('privilegeDrivenMode'), '/api/remediation/oracle-auto-clone must support privilege-driven mode without predefined originalRoleCode');
  assert.ok(indexSrc.includes('requireLiveDiscovery: true'));

  // Check parsed flag booleans ONLY — never print raw .env contents on failure (prevents secret leakage)
  const envSrc = fs.readFileSync(path.join(BACKEND_ROOT, '.env'), 'utf8');
  const getEnvFlag = (name) => {
    const m = envSrc.match(new RegExp(`^${name}\\s*=\\s*([^\\r\\n#]+)`, 'm'));
    return m ? m[1].trim().toLowerCase() : null;
  };
  const roFlag = getEnvFlag('REMEDIATION_READ_ONLY');
  const liveFlag = getEnvFlag('ORACLE_LIVE_MODIFICATIONS_ENABLED');
  assert.strictEqual(roFlag, 'true', `Expected REMEDIATION_READ_ONLY to be "true" in backend/.env, got "${roFlag ?? '<missing>'}"`);
  assert.strictEqual(liveFlag, 'false', `Expected ORACLE_LIVE_MODIFICATIONS_ENABLED to be "false" in backend/.env, got "${liveFlag ?? '<missing>'}"`);
});

test('E2E S9e: searchPrivilegeAndExpandTowardsUsers syncs ADF peer + AdfActionEvent(sp1:cil1), dismisses warnings, and supports exact-code-verified display-name fallback', () => {
  const rpaSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'services/oracleSecurityRpa.js'), 'utf8');
  assert.ok(rpaSrc.includes('a[id*="sp1:cil1"]'), 'must target real Security Console magnifying glass button');
  assert.ok(rpaSrc.includes('AdfActionEvent'), 'must queue AdfActionEvent for reliable ADF submission');
  assert.ok(rpaSrc.includes('setSubmittedValue'), 'must sync submitted value on ADF peer before search');
  assert.ok(rpaSrc.includes('selectMultipleCriterias::content'), 'must read and verify search criteria filter');
  assert.ok(rpaSrc.includes('Import User and Role'), 'must dismiss 24-hour Security Console warning dialog');
  assert.ok(rpaSrc.includes('runPrivilegeSearchAttempt(fallbackDisplayName, privilegeName)'), 'display-name fallback must still verify exact privilege code');
});

// ---------------------------------------------------------------------------
// S10: Viewport Independence, DISCOVERY_INCOMPLETE, Path Reconciliation, XX_ Inherited Access & Failed-Code Conflicts
// ---------------------------------------------------------------------------
test('E2E S10a: Hierarchy extraction uses semantic selectors (no fixed rect.left < 500 / > 350 / > 250 thresholds)', () => {
  const rpaSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'services/oracleSecurityRpa.js'), 'utf8');
  assert.equal(/rect\.left\s*<\s*500|rc\.left\s*<\s*500/.test(rpaSrc), false, 'fixed left < 500 threshold must be removed');
  assert.equal(/rect\.left\s*<=\s*250|r\.left\s*>\s*250/.test(rpaSrc), false, 'fixed left > 250 threshold must be removed');
  assert.equal(/r\.left\s*>\s*350/.test(rpaSrc), false, 'fixed left > 350 threshold must be removed');
  assert.equal(/rect\.left\s*>\s*300/.test(rpaSrc), false, 'fixed left > 300 threshold must be removed');
  assert.ok(rpaSrc.includes('closest(\'[id*="resList:"]'), 'must exclude resList semantically');
});

test('E2E S10b: discoverCompleteHierarchyFromUi never converts failed extraction into NO_PARENTS_CONFIRMED', () => {
  const rpaSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'services/oracleSecurityRpa.js'), 'utf8');
  assert.equal(rpaSrc.includes('/could not verify an exact parent role code/i.test(msg)'), false, 'must NOT swallow missing-parent errors as NO_PARENTS_CONFIRMED');
  assert.ok(rpaSrc.includes('emptyVerified === true && res?.indirectVerified !== false'), 'NO_PARENTS_CONFIRMED requires explicit verified empty state');
  assert.ok(rpaSrc.includes("throw new Error(`DISCOVERY_INCOMPLETE: Could not verify parent hierarchy"));
});

test('E2E S10c: reconcileDiscoveredRemediationPaths returns SELECTION_REQUIRED when multiple active paths exist (never guesses smallest/first)', () => {
  const res = rpa.reconcileDiscoveredRemediationPaths({
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    discoveredPaths: [
      { type: 'HIERARCHY_1_PARENT', grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', immediateParentCode: 'SSDD_Employee', assignedUsers: ['ss.dd'] },
      { type: 'HIERARCHY_1_PARENT', grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', immediateParentCode: 'REL_PER_EMPLOYEE_Custom', assignedUsers: ['HCM_IMPL21', 'Shiva.Technologies'] },
    ],
  });
  assert.equal(res.status, 'SELECTION_REQUIRED');
  assert.equal(res.selectedPath, null, 'must NOT auto-select smallest path ss.dd or first result');
  assert.equal(res.candidatePaths.length, 2);
});

test('E2E S10d: reconcileDiscoveredRemediationPaths selects the unique path matching dashboard selection', () => {
  const res = rpa.reconcileDiscoveredRemediationPaths({
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    discoveredPaths: [
      { type: 'HIERARCHY_1_PARENT', grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', immediateParentCode: 'SSDD_Employee', assignedUsers: ['ss.dd'] },
      { type: 'HIERARCHY_1_PARENT', grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', immediateParentCode: 'REL_PER_EMPLOYEE_Custom', assignedUsers: ['HCM_IMPL21', 'Shiva.Technologies'] },
    ],
    dashboardSelectedRoleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY'],
    dashboardSelectedEmployeeLogins: ['Shiva.Technologies'],
  });
  assert.equal(res.status, 'SELECTED');
  assert.equal(res.selectedPath.immediateParentCode, 'REL_PER_EMPLOYEE_Custom');
  assert.deepEqual(res.selectedPath.matchedUsers, ['Shiva.Technologies']);
});

test('E2E S10e: Existing XX_ roles with 0 direct users but active inherited parent assignments are NOT excluded', () => {
  const res = rpa.reconcileDiscoveredRemediationPaths({
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    discoveredPaths: [
      { type: 'HIERARCHY_1_PARENT', grantingRoleCode: 'XX_LEGIT_DUTY_ROLE', immediateParentCode: 'XX_ACTIVE_PARENT_ROLE', directAssignedUsers: [], assignedUsers: ['active.emp'] },
      { type: 'HIERARCHY_1_PARENT', grantingRoleCode: 'XX_EMPTY_TEST_CLONE', immediateParentCode: 'XX_EMPTY_PARENT', directAssignedUsers: [], assignedUsers: [] },
    ],
  });
  assert.equal(res.status, 'SELECTED');
  assert.equal(res.selectedPath.grantingRoleCode, 'XX_LEGIT_DUTY_ROLE');
  assert.equal(res.excludedPaths.length, 1);
  assert.equal(res.excludedPaths[0].grantingRoleCode, 'XX_EMPTY_TEST_CLONE');
});

test('E2E S10f: Historical failed role-code conflict is avoided automatically when generating optimized codes', () => {
  const plan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
      ROLE_CODE: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
      ROLE_NAME: 'RELPerformance Management Worker',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: 'REL_PER_EMPLOYEE_Custom',
      ASSIGNED_ROLE_NAME: 'Custom_Employee',
      HIERARCHY_PATH: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY > REL_PER_EMPLOYEE_Custom',
      EMPLOYEE_LOGIN: 'Shiva.Technologies',
    }],
    roleCatalog: [
      { ROLE_CODE: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', ROLE_NAME: 'RELPerformance Management Worker', ROLE_TYPE: 'DUTY_ROLE' },
      { ROLE_CODE: 'REL_PER_EMPLOYEE_Custom', ROLE_NAME: 'Custom_Employee', ROLE_TYPE: 'ABSTRACT_ROLE' },
    ],
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    addAlternativePrivilege: false,
    grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    selectedParentRoleCode: 'REL_PER_EMPLOYEE_Custom',
    approvedAssignedRoleCodes: ['REL_PER_EMPLOYEE_Custom'],
    approvedEmployeeLogins: ['Shiva.Technologies'],
    failedRoleCodes: ['XX_REL_HRA_PERFORMANCE_MGT_WOR'],
    existingRoleCodes: ['XX_REL_PER_EMPLOYEE_CUSTOM'],
    autoResolveConflicts: true,
    allowAbstractRoles: true,
    planId: 'plan_s10f_hist_failed',
  });
  assert.equal(plan.status, 'READY');
  assert.notEqual(plan.roleCodeMap.REL_HRA_PERFORMANCE_MGT_WORKER_DUTY, 'XX_REL_HRA_PERFORMANCE_MGT_WOR');
  assert.notEqual(plan.roleCodeMap.REL_PER_EMPLOYEE_Custom, 'XX_REL_PER_EMPLOYEE_CUSTOM');
});

test('E2E S11a: executeOracleRoleRemediation invokes reconcileDiscoveredRemediationPaths and handles SELECTION_REQUIRED safely', () => {
  const rpaSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'services/oracleSecurityRpa.js'), 'utf8');
  const fnIdx = rpaSrc.indexOf('async function executeOracleRoleRemediation(');
  assert.ok(fnIdx > 0, 'executeOracleRoleRemediation must exist');
  const nextFnIdx = rpaSrc.indexOf('\nfunction createOracleRpaHierarchyAdapter(', fnIdx + 1);
  const fnBody = rpaSrc.slice(fnIdx, nextFnIdx > fnIdx ? nextFnIdx : fnIdx + 60000);
  assert.ok(fnBody.includes('reconcileDiscoveredRemediationPaths({'), 'executeOracleRoleRemediation must invoke reconcileDiscoveredRemediationPaths');
  assert.ok(fnBody.includes("status: 'SELECTION_REQUIRED'"), 'must expose SELECTION_REQUIRED status');
  assert.ok(fnBody.includes('candidatePaths: pathReconciliation.candidatePaths'), 'must expose candidatePaths on job status');
  assert.ok(fnBody.includes("status: 'NO_MATCHING_PATH'"), 'must fail closed on NO_MATCHING_PATH without copying');
  // Verify reconciliation happens strictly BEFORE buildRemediationPlan(rows: selectedRows)
  assert.ok(fnBody.indexOf('reconcileDiscoveredRemediationPaths({') < fnBody.indexOf('rows: selectedRows'), 'reconciliation must run before building rediscoveredPlan');
});

test('E2E S11b: RemediationModal handles SELECTION_REQUIRED and lets operator pick a candidate path', () => {
  const modalPath = path.join(BACKEND_ROOT, '../frontend/src/components/RemediationModal.tsx');
  const modalSrc = fs.readFileSync(modalPath, 'utf8');
  assert.ok(modalSrc.includes('rpaCandidatePaths'), 'must track candidatePaths state');
  const stopMatches = modalSrc.match(/'SELECTION_REQUIRED'/g) || [];
  assert.ok(stopMatches.length >= 3, 'both poll loops and UI banner must handle SELECTION_REQUIRED');
  assert.ok(modalSrc.includes('Select Verified Remediation Path'), 'must render path picker UI');
  assert.ok(modalSrc.includes('grantingRoleCode: cp.grantingRoleCode'), 'must relaunch with complete path identity (granting + parent + matched users)');
  assert.ok(modalSrc.includes('immediateParentCode: cp.immediateParentCode'), 'must transmit immediateParentCode');
  assert.ok(modalSrc.includes('matchedUsers: users'), 'must preserve exact matched employee scope');
});

test('E2E S11c: Full 9-step mocked trace reconciles multi-path discovery and maps original/optimized role codes at every stage', () => {
  const priv = 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV';
  const discoveredPaths = [
    { type: 'HIERARCHY_1_PARENT', grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', grantingRoleName: 'RELPerformance Management Worker', immediateParentCode: 'SSDD_Employee', immediateParentName: 'SSDD Employee', directAssignedUsers: [], assignedUsers: ['ss.dd'] },
    { type: 'HIERARCHY_1_PARENT', grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', grantingRoleName: 'RELPerformance Management Worker', immediateParentCode: 'REL_PER_EMPLOYEE_Custom', immediateParentName: 'Custom_Employee', directAssignedUsers: [], assignedUsers: ['HCM_IMPL21', 'Shiva.Technologies'] },
  ];
  // Step 1-5 without dashboard employee scope -> SELECTION_REQUIRED
  const ambig = rpa.reconcileDiscoveredRemediationPaths({
    privilegeCode: priv,
    discoveredPaths,
    dashboardSelectedRoleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY'],
  });
  assert.equal(ambig.status, 'SELECTION_REQUIRED');

  // Step 6 with dashboard-selected employees -> uniquely SELECTED
  const recon = rpa.reconcileDiscoveredRemediationPaths({
    privilegeCode: priv,
    discoveredPaths,
    dashboardSelectedRoleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY'],
    dashboardSelectedEmployeeLogins: ['HCM_IMPL21', 'Shiva.Technologies'],
  });
  assert.equal(recon.status, 'SELECTED');
  assert.equal(recon.selectedPath.grantingRoleCode, 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  assert.equal(recon.selectedPath.immediateParentCode, 'REL_PER_EMPLOYEE_Custom');

  // Step 7-9: unique role codes + complete bottom-up plan
  const plan = buildRemediationPlan({
    rows: recon.selectedPath.matchedUsers.map(login => ({
      PRIVILEGE_CODE: priv,
      ROLE_CODE: recon.selectedPath.grantingRoleCode,
      ROLE_NAME: recon.selectedPath.grantingRoleName,
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: recon.selectedPath.immediateParentCode,
      ASSIGNED_ROLE_NAME: recon.selectedPath.immediateParentName,
      HIERARCHY_PATH: `${recon.selectedPath.grantingRoleCode} > ${recon.selectedPath.immediateParentCode}`,
      EMPLOYEE_LOGIN: login,
    })),
    roleCatalog: [
      { ROLE_CODE: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', ROLE_NAME: 'RELPerformance Management Worker', ROLE_TYPE: 'DUTY_ROLE' },
      { ROLE_CODE: 'REL_PER_EMPLOYEE_Custom', ROLE_NAME: 'Custom_Employee', ROLE_TYPE: 'ABSTRACT_ROLE' },
    ],
    privilegeCode: priv,
    addAlternativePrivilege: false,
    grantingRoleCode: recon.selectedPath.grantingRoleCode,
    approvedAssignedRoleCodes: [recon.selectedPath.immediateParentCode],
    approvedEmployeeLogins: ['HCM_IMPL21', 'Shiva.Technologies'],
    failedRoleCodes: ['XX_REL_HRA_PERFORMANCE_MGT_WOR'],
    existingRoleCodes: ['XX_REL_PER_EMPLOYEE_CUSTOM'],
    autoResolveConflicts: true,
    allowAbstractRoles: true,
    scopeMode: 'IMMEDIATE_PARENTS',
    planId: 'plan_s11c_trace',
  });
  assert.equal(plan.status, 'READY');
  const childOpt = plan.roleCodeMap.REL_HRA_PERFORMANCE_MGT_WORKER_DUTY;
  const parentOpt = plan.roleCodeMap.REL_PER_EMPLOYEE_Custom;
  assert.ok(childOpt && childOpt !== 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY' && childOpt !== 'XX_REL_HRA_PERFORMANCE_MGT_WOR');
  assert.ok(parentOpt && parentOpt !== 'REL_PER_EMPLOYEE_Custom' && parentOpt !== 'XX_REL_PER_EMPLOYEE_CUSTOM');

  // Verify bottom-up stage order and exact original/optimized codes per operation
  const copyChild = plan.operations.find(o => o.operation === 'COPY_ROLE' && o.originalRoleCode === 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  const copyParent = plan.operations.find(o => o.operation === 'COPY_ROLE' && o.originalRoleCode === 'REL_PER_EMPLOYEE_Custom');
  const removePriv = plan.operations.find(o => o.operation === 'REMOVE_PRIVILEGE');
  const replaceChild = plan.operations.find(o => o.operation === 'REPLACE_CHILD_ROLE');
  const verifyParent = plan.operations.find(o => o.operation === 'VERIFY_ROLE' && o.originalRoleCode === 'REL_PER_EMPLOYEE_Custom');
  assert.ok(copyChild && copyParent, 'plan must include bottom-up COPY_ROLE for child and immediate parent');
  assert.equal(copyChild.newRoleCode, childOpt);
  assert.equal(copyParent.newRoleCode, parentOpt);
  assert.ok(plan.operations.indexOf(copyChild) < plan.operations.indexOf(copyParent), 'child must be copied before parent');
  assert.ok(removePriv, 'plan must remove costed privilege from optimized child');
  assert.equal(removePriv.roleCode, childOpt);
  assert.equal(removePriv.privilegeCode, priv);
  assert.ok(replaceChild, 'plan must include REPLACE_CHILD_ROLE on immediate parent');
  assert.equal(replaceChild.parentOriginalCode, 'REL_PER_EMPLOYEE_Custom');
  assert.equal(replaceChild.parentNewCode, parentOpt);
  assert.equal(replaceChild.removeChildCode, 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  assert.equal(replaceChild.addChildCode, childOpt);
  assert.ok(verifyParent, 'plan must verify parent hierarchy');
  assert.deepEqual(verifyParent.requiredChildCodes, [childOpt]);
  assert.deepEqual(verifyParent.requiredChildOriginalCodes, ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY']);
  assert.deepEqual(verifyParent.rejectedChildCodes, ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY']);
  const empAssignOps = plan.operations.filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT');
  assert.equal(empAssignOps.length, 2, 'must generate assignment operations for both HCM_IMPL21 and Shiva.Technologies');
  for (const op of empAssignOps) {
    assert.equal(op.originalAssignedRoleCode, 'REL_PER_EMPLOYEE_Custom');
    assert.equal(op.newAssignedRoleCode, parentOpt);
  }
});
