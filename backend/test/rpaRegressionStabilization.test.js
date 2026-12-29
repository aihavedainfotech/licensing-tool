'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildRemediationPlan } = require('../services/roleHierarchy');
const { executeRemediationPlan } = require('../services/roleHierarchyExecutor');

const PROD_DATA_ROLES = [
  'GSE_HCM_APPLIC_ADMIN_-_AOR_BY_BU_DATA',
  'HCM_APPLIC_ADMIN_-_VIEW_ALL_DATA',
  'HCM_APPLICATION_ADMINISTRATOR_VIEW_FRANCE_DATA',
];

function buildProdDataRoleRows() {
  const granting = 'ORA_HRA_PERFORMANCE_MANAGEMENT_ADMINISTRATION_DUTY';
  const immParent = 'ORA_HRC_HUMAN_CAPITAL_MANAGEMENT_APPLICATION_ADMINISTRATOR_JOB';
  const grandParentJob = 'HRC_HUMAN_CAPITAL_MANAGEMENT_APPLICATION_ADMINISTRATOR_JOB';
  const priv = 'HRA_MANAGE_PERFORMANCE_ROLES_PRIV';
  return [
    {
      PRIVILEGE_CODE: priv,
      PRIVILEGE_NAME: 'Manage Performance Roles',
      ROLE_CODE: granting,
      ROLE_NAME: 'Performance Management Administration Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: immParent,
      ASSIGNED_ROLE_NAME: 'HCM Application Administrator',
      EFFECTIVE_ROLE_TYPE: 'HCM_JOB',
      HIERARCHY_PATH: `${granting} > ${immParent}`,
      RELATIONSHIP_TYPE: 'INHERITED',
      EMPLOYEE_LOGIN: 'EMP_IMM_01',
    },
    {
      PRIVILEGE_CODE: priv,
      PRIVILEGE_NAME: 'Manage Performance Roles',
      ROLE_CODE: granting,
      ROLE_NAME: 'Performance Management Administration Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: PROD_DATA_ROLES[0],
      ASSIGNED_ROLE_NAME: 'GSE HCM Applic Admin - AOR by BU Data',
      EFFECTIVE_ROLE_TYPE: 'HCM_DATA',
      HIERARCHY_PATH: `${granting} > ${immParent} > ${PROD_DATA_ROLES[0]}`,
      RELATIONSHIP_TYPE: 'INHERITED',
      EMPLOYEE_LOGIN: 'EMP_DATA_BU',
    },
    {
      PRIVILEGE_CODE: priv,
      PRIVILEGE_NAME: 'Manage Performance Roles',
      ROLE_CODE: granting,
      ROLE_NAME: 'Performance Management Administration Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: PROD_DATA_ROLES[1],
      ASSIGNED_ROLE_NAME: 'HCM Applic Admin - View All Data',
      EFFECTIVE_ROLE_TYPE: 'HCM_DATA',
      HIERARCHY_PATH: `${granting} > ${immParent} > ${grandParentJob} > ${PROD_DATA_ROLES[1]}`,
      RELATIONSHIP_TYPE: 'INHERITED',
      EMPLOYEE_LOGIN: 'EMP_DATA_ALL',
    },
    {
      PRIVILEGE_CODE: priv,
      PRIVILEGE_NAME: 'Manage Performance Roles',
      ROLE_CODE: granting,
      ROLE_NAME: 'Performance Management Administration Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: PROD_DATA_ROLES[2],
      ASSIGNED_ROLE_NAME: 'HCM Application Administrator View France Data',
      EFFECTIVE_ROLE_TYPE: 'HCM_DATA',
      HIERARCHY_PATH: `${granting} > ${immParent} > ${PROD_DATA_ROLES[2]}`,
      RELATIONSHIP_TYPE: 'INHERITED',
      EMPLOYEE_LOGIN: 'EMP_DATA_FR',
    },
  ];
}

test('Regression 1: Three production DATA_ROLE grandparents/great-grandparents never block execution at 0%', () => {
  const rows = buildProdDataRoleRows();
  const plan = buildRemediationPlan({
    rows,
    privilegeCode: 'HRA_MANAGE_PERFORMANCE_ROLES_PRIV',
    alternativePrivilege: 'HRA_VIEW_PERFORMANCE_ROLES_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MANAGEMENT_ADMINISTRATION_DUTY',
    approvedAssignedRoleCodes: [
      'ORA_HRC_HUMAN_CAPITAL_MANAGEMENT_APPLICATION_ADMINISTRATOR_JOB',
      ...PROD_DATA_ROLES,
    ],
    approvedEmployeeLogins: ['EMP_IMM_01', 'EMP_DATA_BU', 'EMP_DATA_ALL', 'EMP_DATA_FR'],
    autoResolveConflicts: true,
  });

  // Must NOT stop at 0% / MANUAL_REVIEW!
  assert.equal(plan.status, 'READY');
  assert.equal(plan.scopeMode, 'IMMEDIATE_PARENTS');
  assert.equal(plan.maxHierarchyDepth, 1);

  // Only exact granting role + genuine immediate parent are copied
  const plannedCodes = plan.proposedRoles.map(r => r.originalRoleCode);
  assert.deepEqual(plannedCodes, [
    'ORA_HRA_PERFORMANCE_MANAGEMENT_ADMINISTRATION_DUTY',
    'ORA_HRC_HUMAN_CAPITAL_MANAGEMENT_APPLICATION_ADMINISTRATOR_JOB',
  ]);
  for (const dataRole of PROD_DATA_ROLES) {
    assert.ok(!plannedCodes.includes(dataRole), `Grandparent DATA_ROLE ${dataRole} must never be copied`);
  }

  // Original granting role processed strictly before immediate parent
  const copyOps = plan.operations.filter(o => o.operation === 'COPY_ROLE');
  assert.equal(copyOps[0].originalRoleCode, 'ORA_HRA_PERFORMANCE_MANAGEMENT_ADMINISTRATION_DUTY');
  assert.equal(copyOps[1].originalRoleCode, 'ORA_HRC_HUMAN_CAPITAL_MANAGEMENT_APPLICATION_ADMINISTRATOR_JOB');

  // Higher-level ancestor users are accurately reported as unresolved, never silently swapped or falsely saved
  assert.equal(plan.coverageSummary.unresolvedHigherLevelUsers, 3);
  for (const dataRole of PROD_DATA_ROLES) {
    assert.ok(plan.coverageSummary.unresolvedHigherLevelRoles.includes(dataRole));
  }
  const swaps = plan.operations.filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT');
  assert.deepEqual(swaps.map(s => s.employeeLogin), ['EMP_IMM_01']);

  // Previewed savings MUST NEVER be reported as confirmed savings before verification
  assert.equal(plan.savingsSummary.previewedLicenseSavings, 1);
  assert.equal(plan.savingsSummary.confirmedLicenseSavings, 0);
  assert.equal(plan.savingsSummary.savingsStatus, 'PREVIEW_ONLY');
  assert.equal(plan.coverageSummary.confirmedLicenseSavings, 0);
  assert.equal(plan.coverageSummary.isCompleteCoverage, false);
});

test('Regression 2: Genuinely unsupported immediate parent does not block granting role or independent eligible branches', async () => {
  const rows = [
    {
      PRIVILEGE_CODE: 'COSTED_PRIV',
      ROLE_CODE: 'ORA_DUTY_GRANT',
      ROLE_NAME: 'Granting Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: 'ORA_JOB_ELIGIBLE',
      ASSIGNED_ROLE_NAME: 'Eligible Job Parent',
      EFFECTIVE_ROLE_TYPE: 'JOB_ROLE',
      HIERARCHY_PATH: 'ORA_DUTY_GRANT > ORA_JOB_ELIGIBLE',
      EMPLOYEE_LOGIN: 'ELIGIBLE_USER',
    },
    {
      PRIVILEGE_CODE: 'COSTED_PRIV',
      ROLE_CODE: 'ORA_DUTY_GRANT',
      ROLE_NAME: 'Granting Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: 'ORA_DATA_UNSUPPORTED',
      ASSIGNED_ROLE_NAME: 'Unsupported Data Parent',
      EFFECTIVE_ROLE_TYPE: 'DATA_ROLE',
      HIERARCHY_PATH: 'ORA_DUTY_GRANT > ORA_DATA_UNSUPPORTED',
      EMPLOYEE_LOGIN: 'UNSUPPORTED_USER',
    },
  ];
  const catalog = [
    { ROLE_CODE: 'ORA_DUTY_GRANT', ROLE_NAME: 'Granting Duty', ROLE_TYPE: 'DUTY_ROLE' },
    { ROLE_CODE: 'ORA_JOB_ELIGIBLE', ROLE_NAME: 'Eligible Job Parent', ROLE_TYPE: 'JOB_ROLE' },
    { ROLE_CODE: 'ORA_DATA_UNSUPPORTED', ROLE_NAME: 'Unsupported Data Parent', ROLE_TYPE: 'DATA_ROLE' },
  ];

  const plan = buildRemediationPlan({
    rows,
    roleCatalog: catalog,
    roleCapabilities: {
      ORA_DATA_UNSUPPORTED: {
        verified: true,
        copyable: false,
        assignable: false,
        dataSecurityPreserved: false,
        reason: 'Oracle Security Console disabled Copy for ORA_DATA_UNSUPPORTED.',
      },
    },
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    grantingRoleCode: 'ORA_DUTY_GRANT',
    approvedAssignedRoleCodes: ['ORA_JOB_ELIGIBLE', 'ORA_DATA_UNSUPPORTED'],
    approvedEmployeeLogins: ['ELIGIBLE_USER', 'UNSUPPORTED_USER'],
  });

  assert.equal(plan.status, 'READY');
  assert.equal(plan.hasUnsupportedBranches, true);
  assert.deepEqual(
    plan.proposedRoles.map(r => r.originalRoleCode),
    ['ORA_DUTY_GRANT', 'ORA_JOB_ELIGIBLE']
  );
  assert.equal(plan.unsupportedBranches.length, 1);
  assert.equal(plan.unsupportedBranches[0].roleCode, 'ORA_DATA_UNSUPPORTED');
  assert.equal(plan.coverageSummary.unresolvedUnsupportedBranchUsers, 1);
  assert.equal(plan.savingsSummary.confirmedLicenseSavings, 0);

  // Execute: executor MUST complete eligible branch and never assign to ORA_DATA_UNSUPPORTED
  const copied = [];
  const created = new Set();
  const assignments = new Set(['ELIGIBLE_USER|ORA_JOB_ELIGIBLE', 'UNSUPPORTED_USER|ORA_DATA_UNSUPPORTED']);
  const journal = await executeRemediationPlan(plan, {
    findRoleByCode: async (code) => (created.has(code) || !code.startsWith('XX_')) ? { roleCode: code } : null,
    verifyRoleCopy: async () => false,
    copyRole: async (orig, _n, next) => { copied.push(orig); created.add(next); return { roleCode: next }; },
    removePrivilege: async () => {},
    addPrivilege: async () => {},
    removeChildRole: async () => {},
    addChildRole: async () => {},
    verifyChildReplacement: async () => true,
    verifyRole: async () => true,
    hasAssignment: async (u, r) => assignments.has(`${u}|${r}`),
    addAssignment: async (u, r) => { assignments.add(`${u}|${r}`); },
    removeAssignment: async (u, r) => { assignments.delete(`${u}|${r}`); },
    hasCostedPrivilege: async (u) => u === 'UNSUPPORTED_USER',
  });

  assert.equal(journal.status, 'COMPLETED');
  assert.deepEqual(copied, ['ORA_DUTY_GRANT', 'ORA_JOB_ELIGIBLE']);
  assert.equal(journal.unsupportedBranches.length, 1);
  assert.ok(assignments.has('UNSUPPORTED_USER|ORA_DATA_UNSUPPORTED'), 'Unsupported branch user preserved');
  assert.ok(!assignments.has('ELIGIBLE_USER|ORA_JOB_ELIGIBLE'), 'Eligible branch user swapped');
});

test('Regression 3: Verified copyable DATA_ROLE with preserved data security policies is allowed; non-assignable DATA_ROLE never gets user assignments', () => {
  const rows = [{
    PRIVILEGE_CODE: 'COSTED_PRIV',
    ROLE_CODE: 'ORA_DUTY',
    ROLE_NAME: 'Duty',
    ROLE_TYPE: 'DUTY_ROLE',
    ASSIGNED_ROLE_CODE: 'ORA_DATA_COPYABLE',
    ASSIGNED_ROLE_NAME: 'Copyable Data Role',
    EFFECTIVE_ROLE_TYPE: 'DATA_ROLE',
    HIERARCHY_PATH: 'ORA_DUTY > ORA_DATA_COPYABLE',
    EMPLOYEE_LOGIN: 'DATA_USER',
  }];
  const catalog = [
    { ROLE_CODE: 'ORA_DUTY', ROLE_NAME: 'Duty', ROLE_TYPE: 'DUTY_ROLE' },
    { ROLE_CODE: 'ORA_DATA_COPYABLE', ROLE_NAME: 'Copyable Data Role', ROLE_TYPE: 'DATA_ROLE' },
  ];

  // Case A: Oracle verified copyable=true, dataSecurityPreserved=true, assignable=true -> READY with swap
  const planAllowed = buildRemediationPlan({
    rows,
    roleCatalog: catalog,
    roleCapabilities: {
      ORA_DATA_COPYABLE: { verified: true, copyable: true, assignable: true, dataSecurityPreserved: true },
    },
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_PRIV',
    approvedAssignedRoleCodes: ['ORA_DATA_COPYABLE'],
    approvedEmployeeLogins: ['DATA_USER'],
  });
  assert.equal(planAllowed.status, 'READY');
  assert.equal(planAllowed.operations.filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT').length, 1);

  // Case B: Oracle verified copyable=true, dataSecurityPreserved=true, assignable=false -> copy allowed, NO user assignment
  const planNonAssignable = buildRemediationPlan({
    rows,
    roleCatalog: catalog,
    roleCapabilities: {
      ORA_DATA_COPYABLE: { verified: true, copyable: true, assignable: false, dataSecurityPreserved: true },
    },
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_PRIV',
    approvedAssignedRoleCodes: ['ORA_DATA_COPYABLE'],
    approvedEmployeeLogins: ['DATA_USER'],
  });
  assert.equal(planNonAssignable.status, 'READY');
  assert.equal(planNonAssignable.operations.filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT').length, 0);
  assert.equal(planNonAssignable.coverageSummary.unresolvedUnsupportedBranchUsers, 1);

  // Case C: dataSecurityPreserved=false -> DATA_ROLE branch skipped, granting role still eligible
  const planNoDsp = buildRemediationPlan({
    rows,
    roleCatalog: catalog,
    roleCapabilities: {
      ORA_DATA_COPYABLE: { verified: true, copyable: true, assignable: true, dataSecurityPreserved: false },
    },
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_PRIV',
    approvedAssignedRoleCodes: ['ORA_DATA_COPYABLE'],
    approvedEmployeeLogins: ['DATA_USER'],
  });
  assert.equal(planNoDsp.status, 'READY');
  assert.deepEqual(planNoDsp.proposedRoles.map(r => r.originalRoleCode), ['ORA_DUTY']);
  assert.ok(planNoDsp.unsupportedBranches[0].reason.includes('Data security policies'));
});

test('Regression 4: Direct, one-level hierarchy, and Aggregate Privilege flows remain functional and repeated executions stay idempotent', async () => {
  // Direct flow
  const directPlan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: 'COSTED_PRIV', ROLE_CODE: 'ORA_JOB_DIR', ROLE_NAME: 'Job Direct',
      ROLE_TYPE: 'JOB_ROLE', ASSIGNED_ROLE_CODE: 'ORA_JOB_DIR', ASSIGNED_ROLE_NAME: 'Job Direct',
      HIERARCHY_PATH: 'ORA_JOB_DIR', EMPLOYEE_LOGIN: 'DIR_USER',
    }],
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: '',
    addAlternativePrivilege: false,
    approvedAssignedRoleCodes: ['ORA_JOB_DIR'],
    approvedEmployeeLogins: ['DIR_USER'],
  });
  assert.equal(directPlan.status, 'READY');
  assert.equal(directPlan.operations.some(o => o.operation === 'ADD_PRIVILEGE'), false);

  // Aggregate Privilege flow: never copies the Aggregate Privilege itself, removes from immediate parent
  const aggPlan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: 'COSTED_PRIV', ROLE_CODE: 'ORA_AGG_PRIV', ROLE_NAME: 'Agg Priv',
      ROLE_TYPE: 'AGGREGATE_PRIVILEGE', ASSIGNED_ROLE_CODE: 'ORA_JOB_PARENT', ASSIGNED_ROLE_NAME: 'Parent Job',
      EFFECTIVE_ROLE_TYPE: 'JOB_ROLE', HIERARCHY_PATH: 'ORA_AGG_PRIV > ORA_JOB_PARENT', EMPLOYEE_LOGIN: 'AGG_USER',
    }],
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_PRIV',
    allowAggregatePrivilegeRemoval: true,
    approvedAggregatePrivileges: ['ORA_AGG_PRIV'],
    aggregatePrivilegeImpacts: { ORA_AGG_PRIV: { verified: true, bundledPrivileges: [{ code: 'COSTED_PRIV' }] } },
    approvedAssignedRoleCodes: ['ORA_JOB_PARENT'],
    approvedEmployeeLogins: ['AGG_USER'],
  });
  assert.equal(aggPlan.status, 'READY');
  assert.deepEqual(aggPlan.proposedRoles.map(r => r.originalRoleCode), ['ORA_JOB_PARENT']);
  assert.ok(aggPlan.operations.some(o => o.operation === 'REMOVE_CHILD_ROLE' && o.removeChildCode === 'ORA_AGG_PRIV'));

  // Repeated Launch Bot executions produce consistent deterministic READY plans without reintroducing errors
  for (let run = 0; run < 3; run += 1) {
    const repeat = buildRemediationPlan({
      rows: buildProdDataRoleRows(),
      privilegeCode: 'HRA_MANAGE_PERFORMANCE_ROLES_PRIV',
      alternativePrivilege: 'HRA_VIEW_PERFORMANCE_ROLES_PRIV',
      grantingRoleCode: 'ORA_HRA_PERFORMANCE_MANAGEMENT_ADMINISTRATION_DUTY',
      approvedAssignedRoleCodes: [
        'ORA_HRC_HUMAN_CAPITAL_MANAGEMENT_APPLICATION_ADMINISTRATOR_JOB',
        ...PROD_DATA_ROLES,
      ],
      approvedEmployeeLogins: ['EMP_IMM_01', 'EMP_DATA_BU', 'EMP_DATA_ALL', 'EMP_DATA_FR'],
      autoResolveConflicts: true,
    });
    assert.equal(repeat.status, 'READY');
    assert.equal(repeat.proposedRoles.length, 2);
    assert.equal(repeat.savingsSummary.confirmedLicenseSavings, 0);
  }
});

test('Regression 5: Frontend modals reflect simplified 8-step immediate-parent UI and never claim confirmed savings on preview', () => {
  const remModal = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'RemediationModal.tsx'), 'utf8');
  const hierModal = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'HierarchyRemediationModal.tsx'), 'utf8');
  const stepsCmp = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'EssentialExecutionSteps.tsx'), 'utf8');

  assert.ok(!remModal.includes('recursively update all affected parent/intermediate roles'));
  assert.ok(!remModal.includes('Skipped Unsupported Branches'));
  assert.ok(!remModal.includes('Flagged for Manual Review'));
  assert.ok(!remModal.includes('100% PERFECTLY EXECUTED'));
  assert.ok(remModal.includes('Simulation Preview Applied'));
  assert.ok(remModal.includes('EssentialExecutionSteps'));
  assert.ok(remModal.includes('setRpaUnsupportedBranches'));
  assert.ok(remModal.includes('setRpaSavingsSummary'));

  assert.ok(!hierModal.includes('Recursive Hierarchy Remediation'));
  assert.ok(!hierModal.includes('recursing through inherited chains automatically'));
  assert.ok(!hierModal.includes('Skipped Unsupported Branches'));
  assert.ok(!hierModal.includes('Flagged for Manual Review'));
  assert.ok(hierModal.includes('One-Level Immediate-Parent Remediation'));
  assert.ok(hierModal.includes('Apply Verified Savings'));
  assert.ok(hierModal.includes('EssentialExecutionSteps'));
  assert.ok(hierModal.includes('setRpaUnsupportedBranches'));
  assert.ok(hierModal.includes('setRpaSavingsSummary'));

  for (const label of [
    'Searching costed privilege',
    'Copying original role',
    'Removing costed privilege',
    'Adding or skipping alternative privilege',
    'Submitting original role',
    'Copying immediate parent role',
    'Replacing child role in hierarchy',
    'Submitting and verifying parent role',
    'Assigning employees',
    'Verifying employee assignments',
    'Remediation completed',
    'unresolved employee(s) require separate review',
  ]) {
    assert.ok(stepsCmp.includes(label), `Missing essential step label: ${label}`);
  }
});

test('Regression 7: Progress calculation never reports 95% when zero roles are verified', () => {
  const { computeRemediationProgress } = require('../services/oracleSecurityRpa');

  const zeroVerified = computeRemediationProgress({
    verifiedRolesCount: 0,
    totalRolesCount: 3,
    doneOpsCount: 4,
    totalOpsCount: 15,
    status: 'MANUAL_REVIEW',
  });
  assert.ok(zeroVerified < 45, `Expected progress < 45% with 0 verified roles, got ${zeroVerified}%`);

  const oneOfThree = computeRemediationProgress({
    verifiedRolesCount: 1,
    totalRolesCount: 3,
    doneOpsCount: 5,
    totalOpsCount: 15,
    status: 'EXECUTING_HIERARCHY',
  });
  assert.ok(oneOfThree > zeroVerified && oneOfThree < 60, `Expected incremental progress for 1/3 verified roles, got ${oneOfThree}%`);

  const completed = computeRemediationProgress({
    verifiedRolesCount: 3,
    totalRolesCount: 3,
    doneOpsCount: 15,
    totalOpsCount: 15,
    status: 'COMPLETED',
  });
  assert.equal(completed, 100);
});

test('Regression 8: Role Status waits for Complete before copying parent role; hierarchy replacement verifies optimized child before removing original', () => {
  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');

  // Verify child role waits for Role Status Complete before copying immediate parent, and caches completed role
  assert.ok(rpaSrc.includes('const isChildRole = Boolean('));
  assert.ok(rpaSrc.includes('creation reached Complete'));
  assert.ok(rpaSrc.includes('completedRoleVerifications'));

  // Verify replaceRoleInHierarchy confirms & attaches optimized child BEFORE removing original child
  const fnStart = rpaSrc.indexOf('async function replaceRoleInHierarchy(');
  const fnEnd = rpaSrc.indexOf('async function isAddRoleDialogOpen(', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'Expected replaceRoleInHierarchy function');
  const fnBody = rpaSrc.slice(fnStart, fnEnd);
  const addIdx = fnBody.indexOf('addRoleMembershipInDialog(');
  const removeIdx = fnBody.indexOf('removeChildRoleFromHierarchy(');
  assert.ok(addIdx > 0 && removeIdx > 0 && addIdx < removeIdx, 'Optimized child must be attached/confirmed before removing original child');
  assert.ok(fnBody.includes('original child "${oldRoleCode || oldRoleName}" preserved'));
  const navIdx = fnBody.indexOf('navigateToRoleHierarchyStep(page, jobId)');
  assert.ok(navIdx > 0 && navIdx < addIdx, 'Must navigate from Step 2 to Role Hierarchy (Step 5) before clicking + Add Role');
});

test('Regression 9: Limit remediation strictly to original granting role and one explicitly selected immediate parent role', () => {
  const rows = [
    {
      PRIVILEGE_CODE: 'COSTED_PRIV',
      ROLE_CODE: 'ORA_DUTY_GRANT',
      ROLE_NAME: 'Granting Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: 'ORA_PARENT_A',
      ASSIGNED_ROLE_NAME: 'Parent A',
      EFFECTIVE_ROLE_TYPE: 'JOB_ROLE',
      HIERARCHY_PATH: 'ORA_DUTY_GRANT > ORA_PARENT_A',
      EMPLOYEE_LOGIN: 'USER_A',
    },
    {
      PRIVILEGE_CODE: 'COSTED_PRIV',
      ROLE_CODE: 'ORA_DUTY_GRANT',
      ROLE_NAME: 'Granting Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: 'ORA_PARENT_B',
      ASSIGNED_ROLE_NAME: 'Parent B',
      EFFECTIVE_ROLE_TYPE: 'JOB_ROLE',
      HIERARCHY_PATH: 'ORA_DUTY_GRANT > ORA_PARENT_B',
      EMPLOYEE_LOGIN: 'USER_B',
    },
    {
      PRIVILEGE_CODE: 'COSTED_PRIV',
      ROLE_CODE: 'ORA_DUTY_GRANT',
      ROLE_NAME: 'Granting Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: 'ORA_GRANDPARENT_C',
      ASSIGNED_ROLE_NAME: 'Grandparent C',
      EFFECTIVE_ROLE_TYPE: 'DATA_ROLE',
      HIERARCHY_PATH: 'ORA_DUTY_GRANT > ORA_PARENT_A > ORA_GRANDPARENT_C',
      EMPLOYEE_LOGIN: 'USER_C',
    },
  ];

  // Explicit selection: only ORA_PARENT_A is processed; ORA_PARENT_B and ORA_GRANDPARENT_C are excluded
  const selectedPlan = buildRemediationPlan({
    rows,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_PRIV',
    grantingRoleCode: 'ORA_DUTY_GRANT',
    selectedParentRoleCode: 'ORA_PARENT_A',
    approvedAssignedRoleCodes: ['ORA_PARENT_A', 'ORA_PARENT_B', 'ORA_GRANDPARENT_C'],
    approvedEmployeeLogins: ['USER_A', 'USER_B', 'USER_C'],
  });
  assert.equal(selectedPlan.status, 'READY');
  assert.deepEqual(selectedPlan.proposedRoles.map(r => r.originalRoleCode), ['ORA_DUTY_GRANT', 'ORA_PARENT_A']);
  assert.equal(selectedPlan.coverageSummary.unresolvedHigherLevelUsers, 2); // USER_B + USER_C
  assert.deepEqual(
    selectedPlan.operations.filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT').map(o => o.employeeLogin),
    ['USER_A']
  );

  // maxImmediateParents: 1 with no explicit selection still processes only 1 immediate parent
  const cappedPlan = buildRemediationPlan({
    rows,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_PRIV',
    grantingRoleCode: 'ORA_DUTY_GRANT',
    maxImmediateParents: 1,
    approvedAssignedRoleCodes: ['ORA_PARENT_A', 'ORA_PARENT_B', 'ORA_GRANDPARENT_C'],
    approvedEmployeeLogins: ['USER_A', 'USER_B', 'USER_C'],
  });
  assert.equal(cappedPlan.status, 'READY');
  assert.equal(cappedPlan.proposedRoles.length, 2);
  assert.equal(cappedPlan.proposedRoles[0].originalRoleCode, 'ORA_DUTY_GRANT');
  assert.equal(cappedPlan.coverageSummary.unresolvedHigherLevelUsers, 2);
});

test('Regression 10: Add Role Membership clears & verifies exact final roleCodeMap code with bounded retries and distinguishes input mismatch from unavailable role', () => {
  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');

  // Must resolve final optimized code from runtime roleCodeMap (including numeric suffix)
  assert.ok(rpaSrc.includes('op.roleCodeMap && op.roleCodeMap[removeChildCode]'));
  assert.ok(rpaSrc.includes('refusing to replace with original or empty code'));

  // Must inspect addRoleMembershipInDialog guarantees
  const fnStart = rpaSrc.indexOf('async function addRoleMembershipInDialog(');
  const fnEnd = rpaSrc.indexOf('async function verifyAddedRoleInHierarchyTable(', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'Expected addRoleMembershipInDialog function');
  const fnBody = rpaSrc.slice(fnStart, fnEnd);

  assert.ok(fnBody.includes('const exactRoleCode = String(roleCode || \'\').trim();'));
  assert.ok(fnBody.includes('const searchTerm = exactRoleCode || exactRoleName;'));
  assert.ok(fnBody.includes('actualVal.toUpperCase() !== searchTerm.toUpperCase()'));
  assert.ok(fnBody.includes('SEARCH_INPUT_MISMATCH'));
  assert.ok(fnBody.includes('ROLE_NOT_AVAILABLE'));
  assert.ok(fnBody.includes('attempt < maxRetries'));
});

test('Regression 11: Step 4 displays green checkmark for added or skipped alternative privilege, pending otherwise, red on failure', () => {
  const stepsCmp = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'EssentialExecutionSteps.tsx'), 'utf8');

  assert.ok(stepsCmp.includes("'Alternative privilege added'"));
  assert.ok(stepsCmp.includes("'Alternative privilege skipped'"));
  assert.ok(stepsCmp.includes("altFailed ? 'failed'"));
  // Verify both added and skipped resolve to 'done' (green checkmark), never 'skipped' (incomplete gray circle)
  assert.ok(/const altStepState:\s*StepState\s*=\s*altDone\s*\?\s*'done'\s*:\s*\(altSkipped[\s\S]{0,200}\?\s*'done'/.test(stepsCmp));
});

test('Regression 12: Multiple role search results select uniquely verified copyable role, reject lookalikes, and report ambiguity', () => {
  const { selectVerifiedRoleCandidate } = require('../services/oracleSecurityRpa');

  // Case A: First result does NOT expose Copy Role; second exact match DOES -> select second result!
  const firstNoCopySecondCopy = [
    { index: 0, roleCode: 'ORA_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY', roleName: 'Performance Management HR Specialist', hasCopyRole: false },
    { index: 1, roleCode: 'ORA_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY', roleName: 'Performance Management HR Specialist', hasCopyRole: true },
  ];
  const resA = selectVerifiedRoleCandidate(firstNoCopySecondCopy, {
    expectedCode: 'ORA_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY',
    expectedName: 'Performance Management HR Specialist',
    requireCopyRole: true,
  });
  assert.equal(resA.status, 'SELECTED');
  assert.equal(resA.candidate.index, 1, 'Must select second matching card that exposes Copy Role');

  // Case B: Never select similarly named / REL_-prefixed lookalike roles even if copyable
  const lookalikeOnly = [
    { index: 0, roleCode: 'REL_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY', roleName: 'RELPerformance Management HR Specialist', hasCopyRole: true },
    { index: 1, roleCode: 'ORA_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY_COPY', roleName: 'Performance Management HR Specialist Copy', hasCopyRole: true },
  ];
  const resB = selectVerifiedRoleCandidate(lookalikeOnly, {
    expectedCode: 'ORA_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY',
    expectedName: 'Performance Management HR Specialist',
    requireCopyRole: true,
  });
  assert.equal(resB.status, 'NOT_FOUND');

  // Case C: Multiple valid copyable matches with NO privilege disambiguator -> report AMBIGUOUS
  const twoValidNoPriv = [
    { index: 0, roleCode: 'ORA_TEST_DUTY', roleName: 'Test Duty', hasCopyRole: true },
    { index: 1, roleCode: 'ORA_TEST_DUTY', roleName: 'Test Duty', hasCopyRole: true },
  ];
  const resC = selectVerifiedRoleCandidate(twoValidNoPriv, {
    expectedCode: 'ORA_TEST_DUTY',
    expectedName: 'Test Duty',
    requireCopyRole: true,
  });
  assert.equal(resC.status, 'AMBIGUOUS');
  assert.match(resC.reason, /AMBIGUOUS_ROLE_MATCH/);

  // Case D: Multiple valid copyable matches disambiguated by confirmed direct costed privilege
  const twoValidWithPriv = [
    { index: 0, roleCode: 'ORA_TEST_DUTY', roleName: 'Test Duty', hasCopyRole: true, hasCostedPrivilege: false },
    { index: 1, roleCode: 'ORA_TEST_DUTY', roleName: 'Test Duty', hasCopyRole: true, hasCostedPrivilege: true },
  ];
  const resD = selectVerifiedRoleCandidate(twoValidWithPriv, {
    expectedCode: 'ORA_TEST_DUTY',
    expectedName: 'Test Duty',
    privilegeCode: 'COSTED_PRIV',
    requireCopyRole: true,
  });
  assert.equal(resD.status, 'SELECTED');
  assert.equal(resD.candidate.index, 1);

  // Case E: None expose Copy Role -> NOT_COPYABLE (explicitly reports count)
  const noneCopyable = [
    { index: 0, roleCode: 'ORA_AGG_ROLE', roleName: 'Agg Role', hasCopyRole: false },
  ];
  const resE = selectVerifiedRoleCandidate(noneCopyable, {
    expectedCode: 'ORA_AGG_ROLE',
    requireCopyRole: true,
  });
  assert.equal(resE.status, 'NOT_COPYABLE');
});

test('Regression 13: Detailed real-time execution logs are expanded by default alongside the 11-step UI', () => {
  const remModal = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'RemediationModal.tsx'), 'utf8');
  const hierModal = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'HierarchyRemediationModal.tsx'), 'utf8');

  assert.ok(remModal.includes('useState<boolean>(true)'), 'RemediationModal execution logs must be expanded by default');
  assert.ok(remModal.includes('EssentialExecutionSteps'));
  assert.ok(remModal.includes('getDeduplicatedLogs(rpaLogs)'));

  assert.ok(hierModal.includes('const [showLogs, setShowLogs]           = useState(true)'), 'HierarchyRemediationModal execution logs must be expanded by default');
  assert.ok(hierModal.includes('EssentialExecutionSteps'));
  assert.ok(hierModal.includes('getDeduplicatedLogs(logs)'));
});

test('Regression 14: Representative live Oracle ADF search result HTML extracts both cards (never resList::db) and matches exact ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', () => {
  const { parseRoleCardsFromHtml, selectVerifiedRoleCandidate } = require('../services/oracleSecurityRpa');

  // Representative DOM captured live from Oracle Security Console (Search Result Count : 2)
  // Notice resList::db wraps BOTH resList:0:li1 (_OBI lookalike) and resList:1:li1 (exact match)!
  const liveOracleHtml = `
    <div id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList::db" class="xj5">
      <div id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:0:li1" class="xjb" data-afrrk="0">
        <div id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:0:pfl1" class="x2ll x19">
          <table><tbody><tr><td class="x4w"><table><tbody>
            <tr class="x2i8 xk6 p_AFReadOnly" id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:0:plam9">
              <td class="x15 x4z"><label class="af_panelLabelAndMessage_label-text">Name</label></td>
              <td class="x18w xk7"><span class="xmu">Performance Management Worker</span></td>
            </tr>
            <tr class="x2i8 xk6 p_AFReadOnly" id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:0:plam1">
              <td class="x15 x4z"><label class="af_panelLabelAndMessage_label-text">Code</label></td>
              <td class="x18w xk7">ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY_OBI</td>
            </tr>
            <tr class="x2i8 xk6 p_AFReadOnly" id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:0:plam2">
              <td class="x15 x4z"><label class="af_panelLabelAndMessage_label-text">Description</label></td>
              <td class="x18w xk7">Adds content to rate to performance document and evaluates self.</td>
            </tr>
          </tbody></table></td></tr></tbody></table>
        </div>
        <button id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:0:cb1" title="Actions"><img title="Actions" alt="Actions"></button>
      </div>
      <div id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:1:li1" class="xjb" data-afrrk="1">
        <div id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:1:pfl1" class="x2ll x19">
          <table><tbody><tr><td class="x4w"><table><tbody>
            <tr class="x2i8 xk6 p_AFReadOnly" id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:1:plam9">
              <td class="x15 x4z"><label class="af_panelLabelAndMessage_label-text">Name</label></td>
              <td class="x18w xk7"><span class="xmu">Performance Management Worker</span></td>
            </tr>
            <tr class="x2i8 xk6 p_AFReadOnly" id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:1:plam1">
              <td class="x15 x4z"><label class="af_panelLabelAndMessage_label-text">Code</label></td>
              <td class="x18w xk7">ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY</td>
            </tr>
            <tr class="x2i8 xk6 p_AFReadOnly" id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:1:plam2">
              <td class="x15 x4z"><label class="af_panelLabelAndMessage_label-text">Description</label></td>
              <td class="x18w xk7">Adds content to rate to performance document and evaluates self.</td>
            </tr>
          </tbody></table></td></tr></tbody></table>
        </div>
        <button id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:1:cb1" title="Actions"><img title="Actions" alt="Actions"></button>
      </div>
    </div>
  `;

  const cards = parseRoleCardsFromHtml(liveOracleHtml);
  assert.equal(cards.length, 2, 'Must parse both individual cards and never collapse to resList::db');
  assert.equal(cards[0].roleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY_OBI');
  assert.equal(cards[1].roleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');

  // Even if first card exposes Copy Role, selector must reject _OBI lookalike and select exact card #1
  const selection = selectVerifiedRoleCandidate(
    cards.map(c => ({ ...c, hasCopyRole: true })),
    {
      expectedCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
      expectedName: 'Performance Management Worker',
      requireCopyRole: true,
    }
  );
  assert.equal(selection.status, 'SELECTED');
  assert.equal(selection.candidate.index, 1);
  assert.equal(selection.candidate.roleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');

  // Tooltip/title extraction when visible text is ellipsized/truncated
  const truncatedHtml = `
    <div id="_FOpt1:sp1:resList::db">
      <div id="_FOpt1:sp1:resList:0:li1" data-afrrk="0">
        <table><tbody>
          <tr><td><label class="af_panelLabelAndMessage_label-text">Name</label></td><td>Performance Management Worker</td></tr>
          <tr><td><label class="af_panelLabelAndMessage_label-text">Code</label></td><td><span title="ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY">ORA_HRA_PERFORMANCE_MGT_WORKER_DU...</span></td></tr>
        </tbody></table>
      </div>
    </div>
  `;
  const truncCards = parseRoleCardsFromHtml(truncatedHtml);
  assert.equal(truncCards.length, 1);
  assert.equal(truncCards[0].roleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'Must prefer full title/tooltip attribute over truncated text');
});

test('Regression 15: Two separate search result cards are enumerated individually without deduplication, and only the second copyable card is selected', () => {
  const { parseRoleCardsFromHtml, selectVerifiedRoleCandidate } = require('../services/oracleSecurityRpa');

  // Two distinct ADF cards sharing identical Name and exact Code (never deduplicate before Actions check!)
  const twoIdenticalCardsHtml = `
    <div id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList::db" class="xj5">
      <div id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:0:li1" class="xjb" data-afrrk="0">
        <table><tbody>
          <tr><td><label class="af_panelLabelAndMessage_label-text">Name</label></td><td>Performance Management Worker</td></tr>
          <tr><td><label class="af_panelLabelAndMessage_label-text">Code</label></td><td>ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY</td></tr>
        </tbody></table>
        <button id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:0:cb1" title="Actions"></button>
      </div>
      <div id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:1:li1" class="xjb" data-afrrk="1">
        <table><tbody>
          <tr><td><label class="af_panelLabelAndMessage_label-text">Name</label></td><td>Performance Management Worker</td></tr>
          <tr><td><label class="af_panelLabelAndMessage_label-text">Code</label></td><td>ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY</td></tr>
        </tbody></table>
        <button id="_FOpt1:_FOr1:0:_FONSr2:0:_FOTr0:0:sp1:resList:1:cb1" title="Actions"></button>
      </div>
    </div>
  `;

  const parsed = parseRoleCardsFromHtml(twoIdenticalCardsHtml);
  assert.equal(parsed.length, 2, 'Both separate cards must be preserved without deduplicating by Name or Code');
  assert.equal(parsed[0].roleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  assert.equal(parsed[1].roleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');

  // Attach per-card inspected Actions menu results (live Oracle pattern: card 0 has no Copy Role, card 1 does)
  const inspected = [
    {
      ...parsed[0],
      menuOpened: true,
      menuItems: ['Edit Role', 'Compare Roles', 'Simulate Navigator'],
      hasCopyRole: false,
      hasCostedPrivilege: false,
    },
    {
      ...parsed[1],
      menuOpened: true,
      menuItems: ['Edit Role', 'Copy Role', 'Compare Roles', 'Simulate Navigator'],
      hasCopyRole: true,
      hasCostedPrivilege: true,
    },
  ];

  const picked = selectVerifiedRoleCandidate(inspected, {
    expectedCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    expectedName: 'Performance Management Worker',
    privilegeCode: 'HRA_MANAGE_PERFORMANCE_ROLES_PRIV',
    requireCopyRole: true,
  });
  assert.equal(picked.status, 'SELECTED');
  assert.equal(picked.matchedCount, 2, 'Both matching cards must be evaluated');
  assert.equal(picked.copyableCount, 1);
  assert.equal(picked.candidate.index, 1, 'Must select second card exposing Copy Role and costed privilege');

  // Different complete role code on second card must NOT be blindly selected even if it exposes Copy Role
  const lookalikeSecond = [
    { ...parsed[0], roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', hasCopyRole: false, menuItems: ['Edit Role', 'Compare Roles', 'Simulate Navigator'] },
    { ...parsed[1], roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY_OBI', hasCopyRole: true, menuItems: ['Edit Role', 'Copy Role', 'Compare Roles', 'Simulate Navigator'] },
  ];
  const rejected = selectVerifiedRoleCandidate(lookalikeSecond, {
    expectedCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    expectedName: 'Performance Management Worker',
    requireCopyRole: true,
  });
  assert.equal(rejected.status, 'NOT_COPYABLE');
  assert.equal(rejected.matchedCount, 1);

  // Confirm live RPA binds Actions inspection strictly to each card's own ADF popup menu and selects the card first
  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');
  assert.ok(rpaSrc.includes('async function openCardActionsMenu('), 'Expected dedicated openCardActionsMenu helper');
  assert.ok(rpaSrc.includes('resList:${idxStr}:m1::menu'), 'Must bind Actions menu polling strictly to each card resList:<idx>:m1::menu');
  assert.ok(rpaSrc.includes('await closeVisibleRoleMenus(page);'), 'Must close previous card Actions menu before inspecting next card');
  assert.ok(rpaSrc.includes('card.resIdx'), 'Must pass each card resIdx when inspecting Actions menus');
});

test('Regression 16: Unverified DEFAULT/UNKNOWN immediate parent stays in hierarchy plan (2 roles), emits REPLACE_CHILD_ROLE, and skips child verifyRoleCreated', () => {
  const rows = [
    {
      PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_MANAGER_PRIV',
      PRIVILEGE_NAME: 'Create Performance Document by Manager',
      ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY',
      ROLE_NAME: 'Performance Management HR Specialist',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: 'GSE_TALENT_HR_SPECIALIST',
      ASSIGNED_ROLE_NAME: 'GSE Talent HR Specialist',
      HIERARCHY_PATH: 'ORA_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY > GSE_TALENT_HR_SPECIALIST',
      EMPLOYEE_LOGIN: 'emp1@example.com',
    },
  ];
  const roleCatalog = [
    { ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY', ROLE_NAME: 'Performance Management HR Specialist', ROLE_TYPE: 'DUTY_ROLE' },
    { ROLE_CODE: 'GSE_TALENT_HR_SPECIALIST', ROLE_NAME: 'GSE Talent HR Specialist', ROLE_TYPE: 'DEFAULT' },
  ];

  // Step 1: initial build marks unverified DEFAULT parent as non-blocking (1 role temporarily)
  const initialPlan = buildRemediationPlan({
    rows,
    roleCatalog,
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_MANAGER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY',
    selectedParentRoleCode: 'GSE_TALENT_HR_SPECIALIST',
    maxImmediateParents: 1,
    autoResolveConflicts: true,
    allowAbstractRoles: true,
    scopeMode: 'IMMEDIATE_PARENTS',
    isolateUnsupportedBranches: true,
  });
  assert.equal(initialPlan.proposedRoles.length, 1);
  assert.equal(initialPlan.manualReview[0].roleCode, 'GSE_TALENT_HR_SPECIALIST');
  assert.equal(initialPlan.manualReview[0].blocking, false);

  // Step 2: approved launch defers UI verification for unverified DEFAULT/UNKNOWN parents (even when blocking:false)
  const deferredCaps = {};
  for (const m of initialPlan.manualReview) {
    if (m.roleCode && ['DEFAULT', 'UNKNOWN'].includes(m.roleType) && !/does not support copying/i.test(String(m.reason || ''))) {
      deferredCaps[m.roleCode] = { verified: false, deferUiVerify: true, copyable: true, roleType: m.roleType };
    }
  }
  const rebuiltPlan = buildRemediationPlan({
    rows,
    roleCatalog,
    roleCapabilities: deferredCaps,
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_MANAGER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY',
    selectedParentRoleCode: 'GSE_TALENT_HR_SPECIALIST',
    maxImmediateParents: 1,
    autoResolveConflicts: true,
    allowAbstractRoles: true,
    scopeMode: 'IMMEDIATE_PARENTS',
    isolateUnsupportedBranches: true,
  });
  assert.equal(rebuiltPlan.status, 'READY');
  assert.equal(rebuiltPlan.proposedRoles.length, 2, 'Plan must include BOTH granting role and selected immediate parent');
  const replaceOp = rebuiltPlan.operations.find(o => o.operation === 'REPLACE_CHILD_ROLE');
  assert.ok(replaceOp, 'Plan must emit REPLACE_CHILD_ROLE so child verifyRoleCreated is skipped');
  assert.equal(replaceOp.removeChildCode, 'ORA_HRA_PERFORMANCE_MGT_HR_SPECIALIST_DUTY');
  assert.equal(replaceOp.parentOriginalCode, 'GSE_TALENT_HR_SPECIALIST');

  // Verify source enforces non-blocking deferral & skips confirmed non-copyable roles
  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');
  const defStart = rpaSrc.indexOf('const deferrableReviews = unifiedPlan.manualReview.filter');
  const defSlice = rpaSrc.slice(defStart, defStart + 360);
  assert.ok(!defSlice.includes('m.blocking !== false'), 'Must include non-blocking unverified DEFAULT/UNKNOWN immediate parents');
  assert.ok(defSlice.includes('does not support copying'), 'Must never defer roles confirmed non-copyable by Oracle');
  assert.ok(rpaSrc.includes('const statusRes = await verifyRoleCreated(page, podUrl, submittedName, roleCode, jobId, proofsDir'));
  assert.ok(rpaSrc.includes('Proceeding immediately to copy the immediate parent role.'));

  // Verify RemediationModal passes pure parent role codes (not "Name (CODE)")
  const modalSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'RemediationModal.tsx'), 'utf8');
  assert.ok(modalSrc.includes('topAssignedCodeSet'), 'Must derive parentRoles from exact role codes, not display labels');
});

test('Regression 17: Add Role Membership uses fresh retries with configurable timeout and diagnoses creation failure vs processing delay vs search failure without routine child Role Status navigation', () => {
  const { classifyRoleAvailabilityStatus } = require('../services/oracleSecurityRpa');

  // 1. Creation failure (with Oracle error detail)
  const failed = classifyRoleAvailabilityStatus(
    { found: true, isFailed: true, isProcessing: false, isComplete: false, text: '279566 XX_PERF_01 Error' },
    'XX_PERF_01',
    'Error occurred during copy of role: XX_PERF_01'
  );
  assert.equal(failed.category, 'CREATION_FAILED');
  assert.equal(failed.retryable, false);
  assert.match(failed.reason, /Error occurred during copy of role: XX_PERF_01/);

  // 2. Processing delay (in progress & not yet registered)
  const proc = classifyRoleAvailabilityStatus(
    { found: true, isFailed: false, isProcessing: true, isComplete: false, text: '279567 XX_PERF_02 Processing' },
    'XX_PERF_02'
  );
  assert.equal(proc.category, 'PROCESSING_DELAY');
  assert.equal(proc.retryable, true);

  const notYetListed = classifyRoleAvailabilityStatus(
    { found: false, isFailed: false, isProcessing: false, isComplete: false, text: '' },
    'XX_PERF_02'
  );
  assert.equal(notYetListed.category, 'PROCESSING_DELAY');
  assert.equal(notYetListed.retryable, true);

  // 3. Search failure (Oracle finished creating the role, so Add Role search/indexing missed it)
  const searchMiss = classifyRoleAvailabilityStatus(
    { found: true, isFailed: false, isProcessing: false, isComplete: true, text: '279568 XX_PERF_03 Complete' },
    'XX_PERF_03'
  );
  assert.equal(searchMiss.category, 'SEARCH_FAILURE');
  assert.equal(searchMiss.retryable, false);

  // 4. Verify fresh retries, configurable timeout, background diagnostic tab, and safe child preservation
  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');
  assert.ok(rpaSrc.includes('CHILD_ROLE_AVAILABILITY_TIMEOUT_MS'));
  assert.ok(rpaSrc.includes('CHILD_ROLE_RETRY_INTERVAL_MS'));
  assert.ok(rpaSrc.includes('const suggestPicked = attempt === 1 ? await pickAutoSuggestOnce'));
  assert.ok(rpaSrc.includes('ROLE_CREATION_FAILED:'));
  assert.ok(rpaSrc.includes('ROLE_SEARCH_FAILURE:'));
  assert.ok(rpaSrc.includes('ROLE_NOT_AVAILABLE (PROCESSING_DELAY):'));
  assert.ok(rpaSrc.includes('diagPage = await browser.newPage()'));
  assert.ok(rpaSrc.includes('completedRoleVerifications.has(codeUpper)'));
  // Ensure replaceRoleInHierarchy passes opts ({ podUrl }) and removes original child only after add + verify
  const repStart = rpaSrc.indexOf('async function replaceRoleInHierarchy(');
  const repEnd = rpaSrc.indexOf('async function isAddRoleDialogOpen(', repStart);
  const repBody = rpaSrc.slice(repStart, repEnd);
  assert.ok(repBody.indexOf('addRoleMembershipInDialog(') < repBody.indexOf('removeChildRoleFromHierarchy('));
  assert.ok(repBody.includes('addRoleMembershipInDialog(page, newCustomRoleCode, newCustomRoleName, jobId, opts)'));
});

test('Regression 18: Role Status diagnostics always select latest numeric process ID (never earlier failed row) and support Duty Role reuse via UI fallback', () => {
  const { selectLatestRoleStatusRow } = require('../services/oracleSecurityRpa');

  // Case A: Duplicate code rows 279569 (old Error, smaller height) and 279572 (new Error, larger height)
  // Regardless of DOM order or row height, must ALWAYS pick 279572!
  const duplicateRows = [
    { text: '279569 XX_RELPERFORMANCE_MANAGEM Error', cells: ['279569', 'XX_RELPERFORMANCE_MANAGEM', 'Error'], height: 28 },
    { text: '279572 XX_RELPERFORMANCE_MANAGEM Error', cells: ['279572', 'XX_RELPERFORMANCE_MANAGEM', 'Error'], height: 34 },
  ];
  const latest = selectLatestRoleStatusRow(duplicateRows, 'XX_RELPERFORMANCE_MANAGEM');
  assert.equal(latest.found, true);
  assert.equal(latest.processId, 279572);
  assert.equal(latest.matchedCount, 2);
  assert.deepEqual(latest.allProcessIds, [279572, 279569]);

  // Case B: Earlier failed attempt 279569 + newer successful retry 279573 Complete -> MUST pick 279573 Complete!
  const retryComplete = selectLatestRoleStatusRow([
    { text: '279569 XX_RELPERFORMANCE_MANAGEM Error', cells: ['279569', 'XX_RELPERFORMANCE_MANAGEM', 'Error'], height: 28 },
    { text: '279573 XX_RELPERFORMANCE_MANAGEM Complete', cells: ['279573', 'XX_RELPERFORMANCE_MANAGEM', 'Complete'], height: 32 },
  ], 'XX_RELPERFORMANCE_MANAGEM');
  assert.equal(retryComplete.found, true);
  assert.equal(retryComplete.processId, 279573);
  assert.equal(retryComplete.isComplete, true);
  assert.equal(retryComplete.isFailed, false);

  // Case C: Baseline afterProcessId ignores earlier failed process 279569
  const onlyOlder = selectLatestRoleStatusRow([
    { text: '279569 XX_RELPERFORMANCE_MANAGEM Error', cells: ['279569', 'XX_RELPERFORMANCE_MANAGEM', 'Error'], height: 28 },
  ], 'XX_RELPERFORMANCE_MANAGEM', { afterProcessId: 279569 });
  assert.equal(onlyOlder.found, false);
  assert.deepEqual(onlyOlder.ignoredOlderProcessIds, [279569]);

  // Case D: Source guarantees targetProcessId alert icon lookup (:i1, never t.gif :s2) and UI fallback reuse for Duty Roles
  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');
  assert.ok(rpaSrc.includes('async function readRoleStatusErrorDetail(page, customRoleCode, targetProcessId = null)'));
  assert.ok(rpaSrc.includes('img[id$=":i1"], img[title*="Error" i], img[alt*="Error" i], img[src*="qual_alert"]'));
  assert.ok(rpaSrc.includes('selectLatestRoleStatusRow(rawRows, cleanCode, { afterProcessId })'));
  assert.ok(rpaSrc.includes('Oracle SCIM') && rpaSrc.includes('does not index Duty Roles'));
  assert.ok(rpaSrc.includes('completedRoleVerifications.set(codeUpper'));
});

test('Regression 19: Role creation synchronization tracks exact role code + process ID (e.g. XX_REL_HRA_PMG_WORKER_T01 / 279574), uses configurable timeout, stops safely on Error, and never re-verifies completed roles', () => {
  const { selectLatestRoleStatusRow } = require('../services/oracleSecurityRpa');

  // Simulated Oracle Role Status sequence mirroring successful manual creation XX_REL_HRA_PMG_WORKER_T01 (279574)
  const processingRow = selectLatestRoleStatusRow([
    { text: '279574 XX_REL_HRA_PMG_WORKER_T01 Processing', cells: ['279574', 'XX_REL_HRA_PMG_WORKER_T01', 'Processing'], height: 30 },
  ], 'XX_REL_HRA_PMG_WORKER_T01');
  assert.equal(processingRow.found, true);
  assert.equal(processingRow.processId, 279574);
  assert.equal(processingRow.isProcessing, true);
  assert.equal(processingRow.isComplete, false);

  const completeRow = selectLatestRoleStatusRow([
    { text: '279574 XX_REL_HRA_PMG_WORKER_T01 Complete', cells: ['279574', 'XX_REL_HRA_PMG_WORKER_T01', 'Complete'], height: 30 },
  ], 'XX_REL_HRA_PMG_WORKER_T01');
  assert.equal(completeRow.found, true);
  assert.equal(completeRow.processId, 279574);
  assert.equal(completeRow.isComplete, true);
  assert.equal(completeRow.isFailed, false);

  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');
  // 1. submitRole extracts process ID from confirmation dialog
  assert.ok(rpaSrc.includes('return { submitted: true, acknowledged: submitResolved, processId: capturedProcessId, dialogText };'));
  // 2. verifyRoleCreated supports configurable timeout & poll interval and expectedProcessId filtering
  assert.ok(rpaSrc.includes('ROLE_CREATION_TIMEOUT_MS'));
  assert.ok(rpaSrc.includes('ROLE_CREATION_POLL_INTERVAL_MS'));
  assert.ok(rpaSrc.includes('expectedProcessId'));
  assert.ok(rpaSrc.includes("status: 'COMPLETE'"));
  assert.ok(rpaSrc.includes("status: 'ERROR'"));
  assert.ok(rpaSrc.includes("status: 'TIMEOUT'"));
  // 3. Already-completed roles are cached and never repeatedly verified
  assert.ok(rpaSrc.includes('Skipping repeat verification'));
  // 4. Both child roles (before copying parent) and direct/parent roles (before employee assignment) wait for Complete
  assert.ok(rpaSrc.includes('Proceeding immediately to copy the immediate parent role.'));
  assert.ok(rpaSrc.includes('Ready for employee assignments.'));
  assert.ok(rpaSrc.includes('Stopping branch safely'));
});

test('Regression 20: Step 5 reflects current role creation completion event and does not depend on outdated log messages', () => {
  const stepsCmp = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'EssentialExecutionSteps.tsx'), 'utf8');
  const start = stepsCmp.indexOf('const childSubmitted =');
  const end = stepsCmp.indexOf('const copyParentDone =', start);
  assert.ok(start > 0 && end > start, 'Expected childSubmitted definition in EssentialExecutionSteps.tsx');
  const block = stepsCmp.slice(start, end);

  assert.ok(!block.includes('proceeding directly to immediate parent role'), 'Must not depend on outdated child-skip log message');
  assert.ok(block.includes('verifiedRolesCount >= 1'), 'Must mark Step 5 done from verifiedRolesCount for both Direct and Hierarchy');
  assert.ok(block.includes("'creation reached complete'"), 'Must reflect the new Role Status Complete log event');
  assert.ok(block.includes("'proceeding immediately to copy the immediate parent role'"), 'Must reflect the parent-copy transition event');
});

test('Regression 21: pendingBulkOps deduplicates by employeeLogin + originalAssignedRoleCode and preserves multi-role replacements', () => {
  const { filterPendingBulkAssignmentOps } = require('../services/oracleSecurityRpa');

  const journalOps = [
    // emp1 completed ROLE_A visibly (must be excluded from bulk)
    { operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', employeeLogin: 'emp1@example.com', originalAssignedRoleCode: 'ORA_ROLE_A', status: 'VERIFIED' },
    // emp2 failed ROLE_A visibly (must remain in bulk)
    { operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', employeeLogin: 'emp2@example.com', originalAssignedRoleCode: 'ORA_ROLE_A', status: 'FAILED' },
  ];

  const bulkOps = [
    // Duplicate of completed visible emp1 + ORA_ROLE_A -> EXCLUDE
    { employeeLogin: 'emp1@example.com', originalAssignedRoleCode: 'ORA_ROLE_A', newAssignedRoleCode: 'XX_ROLE_A' },
    // Second role for emp1 (ORA_ROLE_B) -> MUST BE PRESERVED!
    { employeeLogin: 'emp1@example.com', originalAssignedRoleCode: 'ORA_ROLE_B', newAssignedRoleCode: 'XX_ROLE_B' },
    // Case-insensitive match on completed emp1 + ORA_ROLE_A -> EXCLUDE
    { employeeLogin: 'EMP1@EXAMPLE.COM', originalAssignedRoleCode: 'ora_role_a', newAssignedRoleCode: 'XX_ROLE_A' },
    // Failed visible emp2 + ORA_ROLE_A -> PRESERVE
    { employeeLogin: 'emp2@example.com', originalAssignedRoleCode: 'ORA_ROLE_A', newAssignedRoleCode: 'XX_ROLE_A' },
    // New bulk-only emp3 -> PRESERVE
    { employeeLogin: 'emp3@example.com', originalAssignedRoleCode: 'ORA_ROLE_A', newAssignedRoleCode: 'XX_ROLE_A' },
  ];

  const pending = filterPendingBulkAssignmentOps(bulkOps, journalOps);
  assert.equal(pending.length, 3);
  assert.deepEqual(
    pending.map(p => `${p.employeeLogin}|${p.originalAssignedRoleCode}`),
    [
      'emp1@example.com|ORA_ROLE_B',
      'emp2@example.com|ORA_ROLE_A',
      'emp3@example.com|ORA_ROLE_A',
    ]
  );

  // Confirm executeValidatedHierarchyPlan uses the composite-key helper
  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');
  assert.ok(rpaSrc.includes('const pendingBulkOps = filterPendingBulkAssignmentOps(bulkAssignOps, journal.operations || []);'));
});

test('Regression 22: fillRoleNameAndCode syncs real Oracle ADF component values via findComponent (no ::content) and verifies DOM + ADF before Next; submitRole logs Summary', () => {
  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');

  // Ensure no unguarded legacy findComponentByClientId calls remain
  const bareLegacyCalls = rpaSrc.match(/AdfPage\.PAGE\.findComponentByClientId\(/g) || [];
  const guardedLegacyCalls = rpaSrc.match(/typeof\s+(?:window\.)?(?:AdfPage\.PAGE|pageApi)\.findComponentByClientId\s*===\s*'function'/g) || [];
  assert.equal(bareLegacyCalls.length, guardedLegacyCalls.length, 'Every findComponentByClientId call must be guarded with findComponent fallback');

  // Verify fillRoleNameAndCode uses natural click/type, checks DOM + ADF + validity, and blocks Next on mismatch
  const fillStart = rpaSrc.indexOf('async function fillRoleNameAndCode(');
  const fillEnd = rpaSrc.indexOf('async function navigateToPrivilegesStep(', fillStart);
  assert.ok(fillStart > 0 && fillEnd > fillStart);
  const fillBody = rpaSrc.slice(fillStart, fillEnd);
  assert.ok(fillBody.includes("replace(/::content$/, '')"));
  assert.ok(fillBody.includes('comp.getValue()'));
  assert.ok(fillBody.includes('comp.setValue(expected)'));
  assert.ok(fillBody.includes('comp.getValid()'));
  assert.ok(fillBody.includes('!nameState.synced || !codeState.synced'));
  assert.ok(fillBody.includes('click({ clickCount: 3 })'));

  // Verify submitRole logs Summary page heading and Added/Removed counts before clicking Submit and Close
  const subStart = rpaSrc.indexOf('async function submitRole(');
  const subEnd = rpaSrc.indexOf('async function readRoleStatusErrorDetail(', subStart);
  const subBody = rpaSrc.slice(subStart, subEnd);
  assert.ok(subBody.includes('Summary before submit:'));
});

test('Regression 23: Role code generation uses originalRoleCode (never display-name truncation), avoids failedRoleCodes, supports XX_REL_HRA_PMG_WKR_T03, and verifies Summary role name', () => {
  // 1. Frontend modals must generate default XX_ codes from original roleCode, NOT display name
  const remModal = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'RemediationModal.tsx'), 'utf8');
  const hierModal = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'HierarchyRemediationModal.tsx'), 'utf8');
  assert.ok(remModal.includes('buildDefaultRoleCode(r.roleCode, r.name)'));
  assert.ok(!remModal.includes("r.name.toUpperCase().replace(/[^A-Z0-9_]/g, '_').substring(0, 22)"));
  assert.ok(hierModal.includes('buildDefaultRoleCode(targetRoleCode, targetRoleName)'));
  assert.ok(!hierModal.includes("targetRoleName.toUpperCase().replace(/[^A-Z0-9_]/g, '_').substring(0, 22)"));

  // 2. Backend planner generates from originalRoleCode, accepts explicit XX_REL_HRA_PMG_WKR_T03, and rejects failedRoleCodes
  const baseRows = [
    {
      PRIVILEGE_CODE: 'HRA_VIEW_PERFORMANCE_WORKER_DASHBOARD_PRIV',
      PRIVILEGE_NAME: 'View Performance Worker Dashboard',
      ROLE_CODE: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
      ROLE_NAME: 'RELPerformance Management Worker',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
      ASSIGNED_ROLE_NAME: 'RELPerformance Management Worker',
      HIERARCHY_PATH: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
      EMPLOYEE_LOGIN: 'emp1',
    },
  ];
  const autoPlan = buildRemediationPlan({
    rows: baseRows,
    privilegeCode: 'HRA_VIEW_PERFORMANCE_WORKER_DASHBOARD_PRIV',
    grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    failedRoleCodes: ['XX_RELPERFORMANCE_MANAGEM'],
    autoResolveConflicts: true,
  });
  assert.notEqual(autoPlan.proposedRoles[0].newRoleCode, 'XX_RELPERFORMANCE_MANAGEM', 'Must never generate code from display name');
  assert.ok(autoPlan.proposedRoles[0].newRoleCode.startsWith('XX_REL_HRA_PERFORMANCE'), `Expected code derived from originalRoleCode, got ${autoPlan.proposedRoles[0].newRoleCode}`);
  assert.ok(autoPlan.proposedRoles[0].newRoleCode.length <= 30);

  const explicitPlan = buildRemediationPlan({
    rows: baseRows,
    privilegeCode: 'HRA_VIEW_PERFORMANCE_WORKER_DASHBOARD_PRIV',
    grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    proposedRoleEdits: {
      REL_HRA_PERFORMANCE_MGT_WORKER_DUTY: {
        newRoleName: 'XX Performance Worker Optimized T03',
        newRoleCode: 'XX_REL_HRA_PMG_WKR_T03',
      },
    },
    failedRoleCodes: ['XX_RELPERFORMANCE_MANAGEM'],
    autoResolveConflicts: true,
  });
  assert.equal(explicitPlan.status, 'READY');
  assert.equal(explicitPlan.proposedRoles[0].newRoleName, 'XX Performance Worker Optimized T03');
  assert.equal(explicitPlan.proposedRoles[0].newRoleCode, 'XX_REL_HRA_PMG_WKR_T03');

  const blockedFailedReuse = buildRemediationPlan({
    rows: baseRows,
    privilegeCode: 'HRA_VIEW_PERFORMANCE_WORKER_DASHBOARD_PRIV',
    grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    proposedRoleEdits: {
      REL_HRA_PERFORMANCE_MGT_WORKER_DUTY: {
        newRoleName: 'XX_RELPerformance Management Worker',
        newRoleCode: 'XX_RELPERFORMANCE_MANAGEM',
      },
    },
    failedRoleCodes: ['XX_RELPERFORMANCE_MANAGEM'],
    autoResolveConflicts: false,
  });
  assert.ok(blockedFailedReuse.validationErrors.some(e => e.includes('Previously failed XX_ role code')));

  // 3. RPA guards failedRoleCodes, checks duplicate Role Name & Code, and verifies Summary role name before Submit
  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');
  assert.ok(rpaSrc.includes('failedRoleCodesSet.has(activeRoleCode.toUpperCase())'));
  assert.ok(rpaSrc.includes('different name'));
  assert.ok(rpaSrc.includes('SUMMARY_ROLE_MISMATCH'));
  assert.ok(rpaSrc.includes('failedRoleCodes.add(codeUpper)'));
});

test('Regression 24: parseValidProcessId rejects null/empty/0/invalid (never tracks process 0) and submitRole waits for Summary & visible confirmation ack', () => {
  const { parseValidProcessId, selectLatestRoleStatusRow } = require('../services/oracleSecurityRpa');

  assert.equal(parseValidProcessId(null), null);
  assert.equal(parseValidProcessId(undefined), null);
  assert.equal(parseValidProcessId(''), null);
  assert.equal(parseValidProcessId('   '), null);
  assert.equal(parseValidProcessId(0), null);
  assert.equal(parseValidProcessId('0'), null);
  assert.equal(parseValidProcessId(-5), null);
  assert.equal(parseValidProcessId(false), null);
  assert.equal(parseValidProcessId(true), null);
  assert.equal(parseValidProcessId('abc'), null);
  assert.equal(parseValidProcessId('279574'), 279574);
  assert.equal(parseValidProcessId(279577), 279577);

  // When afterProcessId is null, selectLatestRoleStatusRow must NOT filter against 0
  const matched = selectLatestRoleStatusRow([
    { text: '279577 XX_REL_HRA_PERFORMANCE_MGT_WOR Error', cells: ['279577', 'XX_REL_HRA_PERFORMANCE_MGT_WOR', 'Error'], height: 30 },
  ], 'XX_REL_HRA_PERFORMANCE_MGT_WOR', { afterProcessId: null });
  assert.equal(matched.found, true);
  assert.equal(matched.processId, 279577);

  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');
  assert.ok(!rpaSrc.includes('Number.isFinite(Number(opts?.expectedProcessId))'), 'Must not coerce null expectedProcessId to 0');
  assert.ok(!rpaSrc.includes('Number.isFinite(Number(opts?.afterProcessId))'), 'Must not coerce null afterProcessId to 0');
  assert.ok(!rpaSrc.includes('Number.isFinite(Number(opts.afterProcessId))'), 'Must not coerce null afterProcessId to 0');
  assert.ok(rpaSrc.includes('Submission Confirmation acknowledged'));
  assert.ok(rpaSrc.includes('acknowledged: submitResolved'));
});

test('Regression 25: Alternative privilege never defaults to generic View Time Work Area when no valid mapping exists', () => {
  const remModal = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'RemediationModal.tsx'), 'utf8');
  const start = remModal.indexOf('const getInitialAlternatePrivilege =');
  const end = remModal.indexOf('const effectiveReplacementPrivilege =', start);
  assert.ok(start > 0 && end > start, 'Expected getInitialAlternatePrivilege block');
  const block = remModal.slice(start, end);

  assert.ok(block.includes("return ''"), 'Unmapped privileges must return empty string');
  assert.ok(!/return\s+'View Time Work Area'\s*\r?\n\s*\}/.test(block), 'Must NOT fall back to View Time Work Area for unmapped privileges');
  assert.ok(block.includes('setAddAlternativePrivilege(Boolean(mapped))'), 'Must default addAlternativePrivilege to false when no mapping exists');
  assert.ok(block.includes('useState<boolean>(() => Boolean(getInitialAlternatePrivilege(costlyPrivilegeName)))'));
});

test('Regression 26: Historical Role Status failures are avoided and Summary diff counts are verified before Submit and Close', () => {
  const {
    extractFailedRoleCodesFromStatusRows,
    parseSummaryDiffCounts,
    evaluateSummaryExpectations,
  } = require('../services/oracleSecurityRpa');

  const statusRows = [
    { text: '279580 XX_REL_HRA_PERFORMANCE_MGT_WOR Error', cells: ['279580', 'XX_REL_HRA_PERFORMANCE_MGT_WOR', 'Error'] },
    { text: '279579 XX_REL_HRA_PMG_ISO_B01 Complete', cells: ['279579', 'XX_REL_HRA_PMG_ISO_B01', 'Complete'] },
    { text: '279578 XX_REL_HRA_PMG_ISO_A01 Complete', cells: ['279578', 'XX_REL_HRA_PMG_ISO_A01', 'Complete'] },
    { text: '279577 XX_REL_HRA_PERFORMANCE_MGT_WOR Error', cells: ['279577', 'XX_REL_HRA_PERFORMANCE_MGT_WOR', 'Error'] },
    { text: '279576 XX_RELPERFORMANCE_MANAGEM Error', cells: ['279576', 'XX_RELPERFORMANCE_MANAGEM', 'Error'] },
    { text: '279574 XX_REL_HRA_PMG_WORKER_T01 Complete', cells: ['279574', 'XX_REL_HRA_PMG_WORKER_T01', 'Complete'] },
  ];
  const failedCodes = extractFailedRoleCodesFromStatusRows(statusRows);
  assert.ok(failedCodes.includes('XX_REL_HRA_PERFORMANCE_MGT_WOR'));
  assert.ok(failedCodes.includes('XX_RELPERFORMANCE_MANAGEM'));
  assert.ok(!failedCodes.includes('XX_REL_HRA_PMG_ISO_B01'));
  assert.ok(!failedCodes.includes('XX_REL_HRA_PMG_ISO_A01'));
  assert.ok(!failedCodes.includes('XX_REL_HRA_PMG_WORKER_T01'));

  // With autoResolveConflicts: true, a historical failed explicit code must be replaced with a fresh code
  const planAvoided = buildRemediationPlan({
    rows: [
      {
        PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
        ROLE_CODE: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        ROLE_NAME: 'Performance Management Worker Duty',
        ROLE_TYPE: 'DUTY_ROLE',
        ASSIGNED_ROLE_CODE: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        HIERARCHY_PATH: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        EMPLOYEE_LOGIN: 'emp1',
      },
    ],
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    addAlternativePrivilege: false,
    grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    approvedAssignedRoleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY'],
    approvedEmployeeLogins: ['emp1'],
    proposedRoleEdits: {
      REL_HRA_PERFORMANCE_MGT_WORKER_DUTY: {
        newRoleName: 'XX Performance Worker App',
        newRoleCode: 'XX_REL_HRA_PERFORMANCE_MGT_WOR',
      },
    },
    failedRoleCodes: failedCodes,
    autoResolveConflicts: true,
  });
  assert.equal(planAvoided.status, 'READY');
  assert.notEqual(planAvoided.proposedRoles[0].newRoleCode, 'XX_REL_HRA_PERFORMANCE_MGT_WOR');

  // Fresh explicit code XX_REL_HRA_PMG_APP_T04 is preserved verbatim
  const planT04 = buildRemediationPlan({
    rows: [
      {
        PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
        ROLE_CODE: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        ROLE_NAME: 'Performance Management Worker Duty',
        ROLE_TYPE: 'DUTY_ROLE',
        ASSIGNED_ROLE_CODE: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        HIERARCHY_PATH: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        EMPLOYEE_LOGIN: 'emp1',
      },
    ],
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    addAlternativePrivilege: false,
    grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    approvedAssignedRoleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY'],
    approvedEmployeeLogins: ['emp1'],
    proposedRoleEdits: {
      REL_HRA_PERFORMANCE_MGT_WORKER_DUTY: {
        newRoleName: 'XX Performance Worker App T04',
        newRoleCode: 'XX_REL_HRA_PMG_APP_T04',
      },
    },
    failedRoleCodes: failedCodes,
    autoResolveConflicts: true,
  });
  assert.equal(planT04.status, 'READY');
  assert.equal(planT04.proposedRoles[0].newRoleCode, 'XX_REL_HRA_PMG_APP_T04');
  assert.equal(planT04.proposedRoles[0].newRoleName, 'XX Performance Worker App T04');

  // Empty Summary ("no diff lines detected") must be rejected when privilege removal was expected
  const emptyParsed = parseSummaryDiffCounts('Copy Role XX Performance Worker: Function Security Policies');
  assert.equal(emptyParsed.hasDiffLines, false);
  const emptyCheck = evaluateSummaryExpectations(emptyParsed, { expectFspRemoved: 1 });
  assert.equal(emptyCheck.ok, false);

  // Removed (0) must be rejected when costed privilege removal was expected
  const zeroRemoved = parseSummaryDiffCounts(
    'Function Security Policies: Added (0), Removed (0) Permission Groups: Added (0), Removed (0)'
  );
  assert.equal(evaluateSummaryExpectations(zeroRemoved, { expectFspRemoved: 1 }).ok, false);

  // Exact Test B Summary format passes
  const testBParsed = parseSummaryDiffCounts(
    'Function Security Policies: Added (0), Removed (1) Permission Groups: Added (0), Removed (0) Role Hierarchy: Added (0), Removed (0) Users: Added (0), Removed (0)'
  );
  assert.equal(testBParsed.fsp.removed, 1);
  assert.equal(testBParsed.fsp.added, 0);
  assert.equal(evaluateSummaryExpectations(testBParsed, { expectFspRemoved: 1 }).ok, true);
});

test('Regression 27: Runtime role name/code survive COPY_ROLE into VERIFY_ROLE and submitRole navigates explicitly to Summary', async () => {
  const { executeRemediationPlan } = require('../services/roleHierarchyExecutor');
  const seenVerify = [];
  const plan = {
    planId: 'plan_reg27',
    status: 'READY',
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    roleCodeMap: { REL_HRA_PERFORMANCE_MGT_WORKER_DUTY: 'XX_REL_HRA_PERFORMANCE_MGT_WOR' },
    operations: [
      {
        operation: 'COPY_ROLE',
        originalRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        newRoleName: 'Stale Plan Name',
        newRoleCode: 'XX_REL_HRA_PERFORMANCE_MGT_WOR',
      },
      {
        operation: 'REMOVE_PRIVILEGE',
        originalRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        roleCode: 'XX_REL_HRA_PERFORMANCE_MGT_WOR',
        privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
      },
      {
        operation: 'VERIFY_ROLE',
        originalRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        roleName: 'Stale Plan Name',
        roleCode: 'XX_REL_HRA_PERFORMANCE_MGT_WOR',
      },
    ],
    manualReview: [],
    hierarchy: { cycles: [] },
  };
  const adapter = {
    async findRoleByCode(code) {
      return code === 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY' ? { roleCode: code } : null;
    },
    async copyRole() {
      return { roleCode: 'XX_REL_HRA_PMG_APP_T04', roleName: 'XX Performance Worker App T04' };
    },
    async removePrivilegeFromCurrentRole() {},
    async verifyRole(code, op) {
      seenVerify.push({ code, roleName: op.roleName });
      return true;
    },
  };
  const journal = await executeRemediationPlan(plan, adapter);
  assert.equal(journal.status, 'COMPLETED');
  assert.equal(journal.roleCodeMap.REL_HRA_PERFORMANCE_MGT_WORKER_DUTY, 'XX_REL_HRA_PMG_APP_T04');
  assert.equal(journal.roleNameMap.REL_HRA_PERFORMANCE_MGT_WORKER_DUTY, 'XX Performance Worker App T04');
  assert.deepEqual(seenVerify, [{ code: 'XX_REL_HRA_PMG_APP_T04', roleName: 'XX Performance Worker App T04' }]);

  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');
  assert.ok(rpaSrc.includes('SUMMARY_NOT_REACHED'));
  assert.ok(rpaSrc.includes('SUMMARY_CHANGES_NOT_VERIFIED'));
  assert.ok(rpaSrc.includes('loadHistoricalFailedRoleCodes'));
  assert.ok(rpaSrc.includes('const expectedNameForSummary = activeWizardRoleName || op.roleName || roleCode;'));
});

test('Regression 28: confirmAnyDeleteDialog sends a single clean Yes click (no 5x ADF event spam) and submitRole steps sequentially with Next and _afrDscl Summary disclosure', () => {
  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');

  const cStart = rpaSrc.indexOf('async function confirmAnyDeleteDialog(');
  const cEnd = rpaSrc.indexOf('async function ', cStart + 10);
  assert.ok(cStart > 0 && cEnd > cStart);
  const confirmBody = rpaSrc.slice(cStart, cEnd);
  assert.ok(!confirmBody.includes('new window.AdfActionEvent'), 'confirmAnyDeleteDialog must not spam raw AdfActionEvent');
  assert.ok(!confirmBody.includes('await page.mouse.down()'), 'confirmAnyDeleteDialog must not double-fire mouse.down/up + click');
  assert.ok(confirmBody.includes('if (el) el.click();'), 'confirmAnyDeleteDialog must send a single clean click');

  const sStart = rpaSrc.indexOf('async function submitRole(');
  const sEnd = rpaSrc.indexOf('async function readRoleStatusErrorDetail(', sStart);
  assert.ok(sStart > 0 && sEnd > sStart);
  const submitBody = rpaSrc.slice(sStart, sEnd);
  assert.ok(submitBody.includes('a[id*="_afrDscl"]'), 'submitRole must target Oracle ADF _afrDscl disclosure icon when verifying Summary diff');
  assert.ok(submitBody.includes('SUMMARY_CHANGES_NOT_VERIFIED'), 'submitRole must keep Summary validation enabled');
  assert.ok(submitBody.indexOf('const clickedNext =') < submitBody.indexOf('const clickedStop ='), 'submitRole must step sequentially with Next before train-stop fallback');
});

test('Regression 29: Role Hierarchy clears leftover QBE filters, uses physical _qbeTbr + Ase2Ip Role Code column + rhgrv::scroller, matches complete codes, and removes only direct child relationships', () => {
  const { matchHierarchyRow } = require('../services/oracleSecurityRpa');

  // Exact direct child match on copied parent XX_REL_PER_EMPLOYEE_CUSTOM
  const direct = matchHierarchyRow(
    ['RELPerformance Management Worker', 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'XX_Custom_Employee', 'XX_REL_PER_EMPLOYEE_CUSTOM'],
    { roleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', parentRoleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM' }
  );
  assert.equal(direct.matched, true);
  assert.equal(direct.isDirect, true);

  // Indirectly inherited child (via intermediate role) must NOT be treated as direct
  const indirect = matchHierarchyRow(
    ['RELPerformance Management Worker', 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'Intermediate Duty', 'SOME_INTERMEDIATE_DUTY'],
    { roleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', parentRoleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM' }
  );
  assert.equal(indirect.matched, true);
  assert.equal(indirect.isDirect, false);

  // Optimized child / unrelated lookalike must never match the original child code
  const optChild = matchHierarchyRow(
    ['XX_RELPerformance Management Worker_14163', 'XX_REL_HRA_PERFORMANCE_M_14163', 'XX_Custom_Employee', 'XX_REL_PER_EMPLOYEE_CUSTOM'],
    { roleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', parentRoleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM' }
  );
  assert.equal(optChild.matched, false);

  const lookalike = matchHierarchyRow(
    ['Performance Management Worker OBI', 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY_OBI', 'XX_Custom_Employee', 'XX_REL_PER_EMPLOYEE_CUSTOM'],
    { roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', parentRoleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM' }
  );
  assert.equal(lookalike.matched, false);

  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');
  assert.ok(rpaSrc.includes('[id$=":_qbeTbr"]'), 'Must target visible _qbeTbr funnel icon (never hidden _qbeMn)');
  assert.ok(rpaSrc.includes(':Ase2Ip::content'), 'Must filter exact Role Code QBE column (Ase2Ip)');
  assert.ok(rpaSrc.includes('[id$=":rhgrv::scroller"]'), 'Must scroll real Oracle ADF virtual scroller rhgrv::scroller');
  assert.ok(rpaSrc.includes('clearHierarchyTableFilters'), 'Must clear leftover QBE filters before locating original child');
  assert.ok(rpaSrc.includes('Refusing to remove an indirectly inherited relationship'), 'Must refuse indirect relationship removal');
  assert.ok(rpaSrc.includes('was not confirmed attached in Role Hierarchy table'), 'verifyAddedRoleInHierarchyTable must assert optimized child attachment');
});

test('Regression 30: Parent role creation timeout defaults to 5 minutes, saves pending checkpoint (279584), resumes same process without duplicating, stops on Error, and Step 8/9 reflect true verification/assignment states', async () => {
  const { executeRemediationPlan } = require('../services/roleHierarchyExecutor');
  const rpaSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'oracleSecurityRpa.js'), 'utf8');
  const stepsCmp = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'EssentialExecutionSteps.tsx'), 'utf8');

  // 1. Default role creation timeout is 5 minutes (300000ms)
  assert.ok(rpaSrc.includes('process.env.ROLE_CREATION_TIMEOUT_MS || 300000'), 'Default ROLE_CREATION_TIMEOUT_MS must be 300000ms (5 minutes)');
  assert.ok(rpaSrc.includes('pendingRoleCreations'), 'Adapter must track pendingRoleCreations across timeout & resume');

  // 2. End-to-end executor timeout -> resume without duplicate COPY_ROLE -> Complete -> employee assignment
  const plan = {
    planId: 'plan_reg30',
    status: 'READY',
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    roleCodeMap: {},
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: 'REL_PER_EMPLOYEE_Custom', newRoleName: 'XX_Custom_Employee', newRoleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM' },
      { operation: 'REPLACE_CHILD_ROLE', parentOriginalCode: 'REL_PER_EMPLOYEE_Custom', parentNewCode: 'XX_REL_PER_EMPLOYEE_CUSTOM', removeChildCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', addChildCode: 'XX_REL_HRA_PERFORMANCE_M_14163' },
      { operation: 'VERIFY_ROLE', originalRoleCode: 'REL_PER_EMPLOYEE_Custom', roleName: 'XX_Custom_Employee', roleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM', requiredChildCodes: ['XX_REL_HRA_PERFORMANCE_M_14163'], rejectedChildCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY'] },
      { operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', approved: true, employeeLogin: 'emp_01', originalAssignedRoleCode: 'REL_PER_EMPLOYEE_Custom', newAssignedRoleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM' },
    ],
    manualReview: [],
    hierarchy: { cycles: [] },
  };

  let copyCalls = 0;
  let verifyAttempt = 0;
  const seenPending = [];
  const assignments = new Set(['REL_PER_EMPLOYEE_Custom']);
  const adapter = {
    async findRoleByCode(code) { return code === 'REL_PER_EMPLOYEE_Custom' ? { roleCode: code } : null; },
    async copyRole() { copyCalls += 1; return { roleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM', roleName: 'XX_Custom_Employee' }; },
    async replaceChildRoleInCurrentRole() {},
    async verifyChildReplacement() { return true; },
    async verifyRole(code, op) {
      verifyAttempt += 1;
      seenPending.push(op.pendingCreation || null);
      if (verifyAttempt === 1) {
        return {
          verified: false,
          pending: true,
          uncertain: true,
          status: 'PENDING_CREATION',
          processId: 279584,
          reason: 'Role Status for "XX_REL_PER_EMPLOYEE_CUSTOM" (process 279584) did not reach Complete within 300000ms.',
        };
      }
      assert.equal(op.pendingCreation?.processId, 279584, 'Resume must check the exact same process ID 279584');
      assert.equal(code, 'XX_REL_PER_EMPLOYEE_CUSTOM');
      return true;
    },
    async hasAssignment(_u, r) { return assignments.has(r); },
    async addAssignment(_u, r) { assignments.add(r); },
    async removeAssignment(_u, r) { assignments.delete(r); },
    async hasCostedPrivilege() { return false; },
  };

  // Run 1: Times out while Processing -> PENDING_CREATION checkpoint saved, employee NOT assigned
  const j1 = await executeRemediationPlan(plan, adapter);
  assert.equal(j1.status, 'PENDING_CREATION');
  assert.equal(copyCalls, 1);
  assert.equal(j1.pendingRoleCreations.XX_REL_PER_EMPLOYEE_CUSTOM?.processId, 279584);
  assert.equal(assignments.has('XX_REL_PER_EMPLOYEE_CUSTOM'), false);

  // Run 2: Resume from saved checkpoint -> NEVER copies duplicate parent, verifies same 279584 -> assigns emp_01 -> COMPLETED
  const j2 = await executeRemediationPlan(plan, adapter, { journal: j1 });
  assert.equal(j2.status, 'COMPLETED');
  assert.equal(copyCalls, 1, 'Resume must NEVER create a duplicate parent role');
  assert.equal(j2.pendingRoleCreations.XX_REL_PER_EMPLOYEE_CUSTOM, undefined, 'Pending checkpoint must clear once Complete');
  assert.equal(assignments.has('XX_REL_PER_EMPLOYEE_CUSTOM'), true);
  assert.equal(assignments.has('REL_PER_EMPLOYEE_Custom'), false);

  // Run 3: If Oracle reports Error on resumed process, stop safely before employee assignment
  let assignedOnError = false;
  const errAdapter = {
    ...adapter,
    async copyRole() { throw new Error('Must not copy duplicate parent on Error resume'); },
    async verifyRole() { return { verified: false, pending: false, uncertain: false, status: 'ERROR', processId: 279584, reason: 'Oracle reported Error' }; },
    async addAssignment() { assignedOnError = true; },
  };
  const errJournal = {
    planId: plan.planId,
    status: 'PENDING_CREATION',
    operations: [{ operation: 'COPY_ROLE', operationKey: 'k', status: 'COMPLETED', originalRoleCode: 'REL_PER_EMPLOYEE_Custom', newRoleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM' }],
    roleCodeMap: { REL_PER_EMPLOYEE_Custom: 'XX_REL_PER_EMPLOYEE_CUSTOM' },
    roleNameMap: { REL_PER_EMPLOYEE_Custom: 'XX_Custom_Employee' },
    pendingRoleCreations: { XX_REL_PER_EMPLOYEE_CUSTOM: { roleCode: 'XX_REL_PER_EMPLOYEE_CUSTOM', roleName: 'XX_Custom_Employee', originalRoleCode: 'REL_PER_EMPLOYEE_Custom', processId: 279584 } },
    manualReview: [],
    unsupportedBranches: [],
    finalPrivilegeVerification: {},
  };
  const j3 = await executeRemediationPlan(plan, errAdapter, { journal: errJournal });
  assert.equal(j3.status, 'PARTIAL');
  assert.equal(assignedOnError, false);
  assert.equal(j3.pendingRoleCreations.XX_REL_PER_EMPLOYEE_CUSTOM, undefined);

  // 3. Frontend Step 8 & Step 9 guards
  const vStart = stepsCmp.indexOf('const verifyParentDone =');
  const vEnd = stepsCmp.indexOf('const assignDone =', vStart);
  const vBlock = stepsCmp.slice(vStart, vEnd);
  assert.ok(!vBlock.includes("joined.includes('role created and verified successfully') && replaceChildDone"), 'Step 8 must NOT turn green from single child completion log');
  assert.ok(stepsCmp.includes('const assignStarted ='), 'Step 9 must stay pending until employee assignment actually starts');
  assert.ok(stepsCmp.includes('isFailed && assignStarted'), 'Step 9 must not show failed when assignment never started');
  assert.ok(stepsCmp.includes("upperStatus === 'PENDING_CREATION'"), 'UI must recognize PENDING_CREATION as resumable pending state');
});

test('Regression 6: Real backend/config/analysis_results_cache.json paths for Performance Management stay READY with no DATA_ROLE block', () => {
  const cachePath = path.join(__dirname, '..', 'config', 'analysis_results_cache.json');
  if (!fs.existsSync(cachePath)) return;
  const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  let targetPriv = null;
  let targetRole = null;
  for (const svc of cache.services || []) {
    for (const priv of svc.privileges || []) {
      if (priv.name === 'HRA_MANAGE_PERFORMANCE_ROLES_PRIV') {
        const r = (priv.roles || []).find(x => (x.roleCode || '').includes('ORA_HRA_PERFORMANCE_MANAGEMENT_ADMINISTRATION_DUTY'));
        if (r && Array.isArray(r.hierarchyRows) && r.hierarchyRows.length > 0) {
          targetPriv = priv.name;
          targetRole = r;
          break;
        }
      }
    }
    if (targetRole) break;
  }
  assert.ok(targetRole, 'Expected ORA_HRA_PERFORMANCE_MANAGEMENT_ADMINISTRATION_DUTY in cached dataset');

  const assignedCodes = [...new Set(targetRole.hierarchyRows.map(hr => hr.ASSIGNED_ROLE_CODE).filter(Boolean))];
  const empLogins = [...new Set(targetRole.hierarchyRows.map(hr => hr.EMPLOYEE_LOGIN).filter(Boolean))];
  const plan = buildRemediationPlan({
    rows: targetRole.hierarchyRows,
    privilegeCode: targetPriv,
    alternativePrivilege: 'HRA_VIEW_PERFORMANCE_ROLES_PRIV',
    grantingRoleCode: targetRole.roleCode,
    approvedAssignedRoleCodes: assignedCodes,
    approvedEmployeeLogins: empLogins,
    autoResolveConflicts: true,
  });

  assert.equal(plan.status, 'READY', `Expected READY but got ${plan.status}: ${(plan.validationErrors || []).join(' | ')}`);
  assert.equal(plan.proposedRoles[0].originalRoleCode, 'ORA_HRA_PERFORMANCE_MANAGEMENT_ADMINISTRATION_DUTY');
  assert.ok(!plan.proposedRoles.some(r => r.originalRoleType === 'DATA_ROLE'));
  assert.ok(plan.coverageSummary.unresolvedHigherLevelUsers > 0);
  assert.equal(plan.savingsSummary.confirmedLicenseSavings, 0);
});
