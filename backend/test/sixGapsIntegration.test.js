'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const rpa = require('../services/oracleSecurityRpa');
const { buildRemediationPlan } = require('../services/roleHierarchy');

function makeMockBrowser() {
  return {
    async newPage() {
      return {
        async setUserAgent() {},
        async goto() {},
        async evaluate() { return null; },
      };
    },
    async close() {},
  };
}

function makeDirectPlan(planId, opts = {}) {
  return buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: 'COSTED_PRIV',
      PRIVILEGE_NAME: 'COSTED_PRIV',
      ROLE_CODE: 'JOB_ORIG_1',
      ROLE_NAME: 'Job Orig 1',
      ROLE_TYPE: 'JOB_ROLE',
      ASSIGNED_ROLE_CODE: 'JOB_ORIG_1',
      ASSIGNED_ROLE_NAME: 'Job Orig 1',
      HIERARCHY_PATH: 'JOB_ORIG_1',
      EMPLOYEE_LOGIN: 'emp.one',
    }],
    roleCatalog: [
      { ROLE_CODE: 'JOB_ORIG_1', ROLE_NAME: 'Job Orig 1', ROLE_TYPE: 'JOB_ROLE' },
    ],
    privilegeCode: 'COSTED_PRIV',
    addAlternativePrivilege: false,
    grantingRoleCode: 'JOB_ORIG_1',
    approvedAssignedRoleCodes: ['JOB_ORIG_1'],
    approvedEmployeeLogins: ['emp.one'],
    autoResolveConflicts: true,
    planId,
    ...opts,
  });
}

test('SixGaps 1: Privilege-only request (no originalRoleCode, no hierarchyRows) runs live discovery and builds verified plan', async () => {
  let privSearchCalled = false;
  let discoverHierCalled = false;
  let copyCalls = 0;

  const res = await rpa.executeOracleRoleRemediation({
    jobId: 'sg_test_priv_only',
    podUrl: 'https://demo.oracle.test',
    username: 'tester',
    password: 'pw',
    privilegeToStrip: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    addAlternativePrivilege: false,
    employees: ['Shiva.Technologies', 'HCM_IMPL21'],
    hierarchyRows: [],
    approved: true,
    requireLiveDiscovery: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async (_p, priv) => {
        privSearchCalled = true;
        assert.equal(priv, 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV');
        return {
          privilegeMatched: true,
          foundInTable: true,
          indirectRelationships: { verified: true },
          roleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
          roleName: 'RELPerformance Management Worker',
          discoveredRoles: [{
            roleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
            roleName: 'RELPerformance Management Worker',
            roleType: 'DUTY_ROLE',
          }],
        };
      },
      detectRoleType: async (_p, _n, code) => code === 'REL_PER_EMPLOYEE_Custom' ? 'ABSTRACT_ROLE' : 'DUTY_ROLE',
      inspectRoleContentsReadOnly: async () => ({ verified: true, uncertain: false, reasons: [] }),
      discoverCompleteHierarchyFromUi: async () => {
        discoverHierCalled = true;
        return {
          verified: true,
          discoveryStatus: 'PARENTS_FOUND',
          nodes: [{ roleCode: 'REL_PER_EMPLOYEE_Custom', roleName: 'Custom_Employee' }],
          paths: [{ roleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'REL_PER_EMPLOYEE_Custom'] }],
        };
      },
      discoverDirectRoleMembersReadOnly: async () => ({
        verified: true,
        activeDirectUsers: ['Shiva.Technologies', 'HCM_IMPL21'],
        suspendedDirectUsers: [],
        directEmployeeCount: 2,
      }),
      createAdapter: () => ({
        proofScreenshots: [],
        copyRole: async () => { copyCalls += 1; return { roleCode: 'XX_FAIL', roleName: 'XX_FAIL' }; },
      }),
    },
  });

  assert.equal(privSearchCalled, true, 'must run live privilege search');
  assert.equal(discoverHierCalled, true, 'must run live hierarchy discovery');
  assert.equal(copyCalls, 0, 'must pause for APPROVAL_REQUIRED before copying parent hierarchy');
  assert.equal(res.status, 'APPROVAL_REQUIRED');
  assert.ok(res.discoveredPlan);
  assert.equal(res.discoveredPlan.grantingRoleCode, 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  assert.deepEqual(res.discoveredPlan.assignedRoleCodes, ['REL_PER_EMPLOYEE_Custom']);
});

test('SixGaps 2: Uploaded hierarchy / non-empty operations cannot bypass requireLiveHierarchyCheck', async () => {
  const plan = makeDirectPlan('plan_sg_live_hier');
  assert.ok(plan.operations.length > 0, 'plan must have populated operations');

  let liveHierChecked = false;
  let copyCalls = 0;

  const res = await rpa.executeValidatedHierarchyPlan({
    jobId: 'sg_test_live_hier',
    podUrl: 'https://demo.oracle.test',
    username: 'tester',
    password: 'pw',
    plan,
    approved: true,
    requireLiveHierarchyCheck: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({
        privilegeMatched: true,
        foundInTable: true,
        indirectRelationships: { verified: true },
        roleCode: 'JOB_ORIG_1',
        roleName: 'Job Orig 1',
      }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      discoverCompleteHierarchyFromUi: async () => {
        liveHierChecked = true;
        return { verified: true, discoveryStatus: 'PARENTS_FOUND', paths: [{ roleCodes: ['JOB_ORIG_1', 'EXTRA_UNAPPROVED_PARENT'] }] };
      },
      compareBiAndLiveHierarchies: () => ({
        complete: false,
        reason: 'Live Oracle hierarchy includes unapproved parent EXTRA_UNAPPROVED_PARENT.',
        missingInBi: ['JOB_ORIG_1 > EXTRA_UNAPPROVED_PARENT'],
      }),
      createAdapter: () => ({
        proofScreenshots: [],
        copyRole: async () => { copyCalls += 1; return { roleCode: 'XX_FAIL', roleName: 'XX_FAIL' }; },
      }),
    },
  });

  assert.equal(liveHierChecked, true, 'requireLiveHierarchyCheck MUST execute even when plan.operations is non-empty');
  assert.equal(copyCalls, 0, 'must NOT call copyRole when live hierarchy disagrees');
  assert.equal(res.status, 'MANUAL_REVIEW');
  assert.match(res.error, /EXTRA_UNAPPROVED_PARENT/);
});

test('SixGaps 3: Failed live privilege discovery stops execution before any Copy Role call', async () => {
  let copyCalls = 0;
  const res = await rpa.executeOracleRoleRemediation({
    jobId: 'sg_test_failed_disc',
    podUrl: 'https://demo.oracle.test',
    username: 'tester',
    password: 'pw',
    privilegeToStrip: 'COSTED_PRIV',
    employees: ['emp.one'],
    hierarchyRows: [],
    approved: true,
    requireLiveDiscovery: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({
        privilegeMatched: false,
        foundInTable: false,
        error: 'Oracle search returned 0 exact matches.',
      }),
      createAdapter: () => ({
        proofScreenshots: [],
        copyRole: async () => { copyCalls += 1; return { roleCode: 'XX_BAD', roleName: 'XX_BAD' }; },
      }),
    },
  });

  assert.equal(res.status, 'MANUAL_REVIEW');
  assert.equal(copyCalls, 0, 'copyRole must never run when discovery fails');
});

test('SixGaps 4: Shared-parent paths disambiguate using BOTH grantingRoleCode and parentRoleCode without expanding scope', () => {
  const discoveredPaths = [
    { type: 'HIERARCHY_1_PARENT', grantingRoleCode: 'DUTY_ALPHA', immediateParentCode: 'SHARED_PARENT', directAssignedUsers: [], assignedUsers: ['emp.one', 'emp.two'] },
    { type: 'HIERARCHY_1_PARENT', grantingRoleCode: 'DUTY_BETA', immediateParentCode: 'SHARED_PARENT', directAssignedUsers: [], assignedUsers: ['emp.one', 'emp.two', 'emp.extra'] },
  ];

  // Selecting parent alone remains ambiguous!
  const ambiguous = rpa.reconcileDiscoveredRemediationPaths({
    privilegeCode: 'COSTED_PRIV',
    discoveredPaths,
    selectedParentRoleCode: 'SHARED_PARENT',
    dashboardSelectedEmployeeLogins: ['emp.one'],
  });
  assert.equal(ambiguous.status, 'SELECTION_REQUIRED');
  assert.equal(ambiguous.candidatePaths.length, 2);

  // Selecting BOTH grantingRoleCode and parentRoleCode uniquely selects DUTY_BETA and preserves approved employee scope (only emp.one!)
  const resolved = rpa.reconcileDiscoveredRemediationPaths({
    privilegeCode: 'COSTED_PRIV',
    discoveredPaths,
    selectedGrantingRoleCode: 'DUTY_BETA',
    selectedParentRoleCode: 'SHARED_PARENT',
    dashboardSelectedEmployeeLogins: ['emp.one'],
  });
  assert.equal(resolved.status, 'SELECTED');
  assert.equal(resolved.selectedPath.grantingRoleCode, 'DUTY_BETA');
  assert.equal(resolved.selectedPath.immediateParentCode, 'SHARED_PARENT');
  assert.deepEqual(resolved.selectedPath.matchedUsers, ['emp.one'], 'must NOT expand approved employee scope to emp.two/emp.extra');
});

test('SixGaps 5: PENDING_CREATION sets canResume=true and resumes same process without duplicate copyRole', async () => {
  const plan = makeDirectPlan('plan_sg_pending_resume');
  let copyCalls = 0;
  let verifyAttempts = 0;
  const seenPendingPids = [];

  const commonDeps = {
    skipWriteGate: true,
    launchBrowser: async () => makeMockBrowser(),
    loginToOracle: async () => {},
    searchPrivilegeAndExpandTowardsUsers: async () => ({
      privilegeMatched: true,
      foundInTable: true,
      indirectRelationships: { verified: true },
      roleCode: 'JOB_ORIG_1',
      roleName: 'Job Orig 1',
    }),
    setShowRolesInHierarchy: async () => {},
    captureProof: async () => null,
    createAdapter: () => ({
      proofScreenshots: [],
      findRoleByCode: async (code) => code === 'JOB_ORIG_1' ? { roleCode: 'JOB_ORIG_1', roleName: 'Job Orig 1' } : null,
      verifyRoleCopy: async () => false,
      copyRole: async (orig, name, code) => {
        copyCalls += 1;
        return { roleCode: code, roleName: name };
      },
      removePrivilegeFromCurrentRole: async () => {},
      verifyRole: async (_code, op) => {
        verifyAttempts += 1;
        if (verifyAttempts === 1) {
          return { verified: false, pending: true, status: 'PENDING_CREATION', processId: 279999, reason: 'Still processing' };
        }
        seenPendingPids.push(op.pendingCreation?.processId);
        return true;
      },
      hasAssignment: async (_login, code) => code === 'JOB_ORIG_1' ? true : true,
      addAssignment: async () => {},
      removeAssignment: async () => {},
      hasCostedPrivilege: async () => ({ uncertain: false, reachable: false }),
    }),
  };

  // Run 1: times out while processing -> PENDING_CREATION with canResume: true
  const j1 = await rpa.executeValidatedHierarchyPlan({
    jobId: 'sg_pending_1',
    podUrl: 'https://demo.oracle.test',
    username: 'tester',
    password: 'pw',
    plan,
    approved: true,
    requireLiveHierarchyCheck: false,
    _deps: commonDeps,
  });
  const status1 = rpa.getJobStatus('sg_pending_1');
  assert.equal(j1.status, 'PENDING_CREATION');
  assert.equal(status1.canResume, true, 'PENDING_CREATION MUST set canResume=true');
  assert.equal(copyCalls, 1);

  // Run 2: resume from checkpoint -> polls SAME process ID 279999 without calling copyRole again!
  let removedOld = false;
  const resumeDeps = {
    ...commonDeps,
    createAdapter: () => ({
      ...commonDeps.createAdapter(),
      hasAssignment: async (_login, code) => code === 'JOB_ORIG_1' ? !removedOld : removedOld,
      addAssignment: async () => {},
      removeAssignment: async () => { removedOld = true; },
      verifyRole: async (_code, op) => {
        verifyAttempts += 1;
        seenPendingPids.push(op.pendingCreation?.processId);
        return true;
      },
    }),
  };
  // Track assignment state properly so precheck sees original & postcheck sees removed
  let assignedNew = false;
  let hasOrig = true;
  resumeDeps.createAdapter = () => ({
    proofScreenshots: [],
    findRoleByCode: async () => null,
    verifyRoleCopy: async () => false,
    copyRole: async () => { copyCalls += 1; throw new Error('Must NOT duplicate copyRole on resume!'); },
    removePrivilegeFromCurrentRole: async () => {},
    verifyRole: async (_code, op) => {
      seenPendingPids.push(op.pendingCreation?.processId);
      return true;
    },
    hasAssignment: async (_login, code) => code === 'JOB_ORIG_1' ? hasOrig : assignedNew,
    addAssignment: async () => { assignedNew = true; },
    removeAssignment: async () => { hasOrig = false; },
    hasCostedPrivilege: async () => ({ uncertain: false, reachable: false }),
  });

  const j2 = await rpa.executeValidatedHierarchyPlan({
    jobId: 'sg_pending_2',
    podUrl: 'https://demo.oracle.test',
    username: 'tester',
    password: 'pw',
    plan,
    resumeJournal: j1,
    resumedFromJobId: 'sg_pending_1',
    approved: true,
    requireLiveHierarchyCheck: false,
    _deps: resumeDeps,
  });

  assert.equal(copyCalls, 1, 'resume must NOT create a duplicate role');
  assert.deepEqual(seenPendingPids, [279999], 'resume must poll the EXACT saved processId');
  assert.equal(j2.status, 'COMPLETED');
});

test('SixGaps 6: Aggregate privilege removal requires explicit approval bound to role, parent, and discovered bundled impact', () => {
  const base = {
    rows: [{
      PRIVILEGE_CODE: 'COSTED_PRIV',
      ROLE_CODE: 'AGG_PRIV_X',
      ROLE_NAME: 'Agg Priv X',
      ROLE_TYPE: 'AGGREGATE_PRIVILEGE',
      ASSIGNED_ROLE_CODE: 'PARENT_JOB_Y',
      ASSIGNED_ROLE_NAME: 'Parent Job Y',
      HIERARCHY_PATH: 'AGG_PRIV_X > PARENT_JOB_Y',
      EMPLOYEE_LOGIN: 'emp.one',
    }],
    roleCatalog: [
      { ROLE_CODE: 'AGG_PRIV_X', ROLE_NAME: 'Agg Priv X', ROLE_TYPE: 'AGGREGATE_PRIVILEGE' },
      { ROLE_CODE: 'PARENT_JOB_Y', ROLE_NAME: 'Parent Job Y', ROLE_TYPE: 'JOB_ROLE' },
    ],
    privilegeCode: 'COSTED_PRIV',
    grantingRoleCode: 'AGG_PRIV_X',
    approvedAssignedRoleCodes: ['PARENT_JOB_Y'],
    approvedEmployeeLogins: ['emp.one'],
    aggregatePrivilegeImpacts: {
      AGG_PRIV_X: { verified: true, bundledPrivileges: ['COSTED_PRIV', 'OTHER_BUNDLED_PRIV'] },
    },
    autoResolveConflicts: true,
    planId: 'plan_sg_agg_bind',
  };

  // Without approval -> MANUAL_REVIEW
  const unapproved = buildRemediationPlan({ ...base, allowAggregatePrivilegeRemoval: false });
  assert.equal(unapproved.status, 'MANUAL_REVIEW');

  // With mismatched bundled impact binding -> STILL MANUAL_REVIEW
  const wrongImpact = buildRemediationPlan({
    ...base,
    allowAggregatePrivilegeRemoval: true,
    approvedAggregatePrivileges: ['AGG_PRIV_X'],
    aggregateApprovalBindings: [{
      approved: true,
      parentRoleCode: 'PARENT_JOB_Y',
      aggregateRoleCode: 'AGG_PRIV_X',
      bundledPrivileges: ['COSTED_PRIV'], // Missing OTHER_BUNDLED_PRIV!
    }],
  });
  assert.equal(wrongImpact.status, 'MANUAL_REVIEW');

  // With exact matching binding -> READY with REMOVE_CHILD_ROLE
  const bound = buildRemediationPlan({
    ...base,
    allowAggregatePrivilegeRemoval: true,
    approvedAggregatePrivileges: ['AGG_PRIV_X'],
    aggregateApprovalBindings: [{
      approved: true,
      parentRoleCode: 'PARENT_JOB_Y',
      aggregateRoleCode: 'AGG_PRIV_X',
      bundledPrivileges: ['COSTED_PRIV', 'OTHER_BUNDLED_PRIV'],
    }],
  });
  assert.equal(bound.status, 'READY');
  assert.ok(bound.operations.some(o => o.operation === 'REMOVE_CHILD_ROLE' && o.removeChildCode === 'AGG_PRIV_X'));
});

test('SixGaps 7: Privilege clearance alone never confirms license savings without verified full SKU eligibility', async () => {
  const makeRun = async (jobId, skuEligibilityEvaluator) => {
    const plan = makeDirectPlan(`plan_${jobId}`);
    let assignedNew = false;
    let hasOrig = true;
    await rpa.executeValidatedHierarchyPlan({
      jobId,
      podUrl: 'https://demo.oracle.test',
      username: 'tester',
      password: 'pw',
      plan,
      approved: true,
      requireLiveHierarchyCheck: false,
      skuEligibilityEvaluator,
      _deps: {
        skipWriteGate: true,
        launchBrowser: async () => makeMockBrowser(),
        loginToOracle: async () => {},
        searchPrivilegeAndExpandTowardsUsers: async () => ({
          privilegeMatched: true,
          foundInTable: true,
          indirectRelationships: { verified: true },
          roleCode: 'JOB_ORIG_1',
          roleName: 'Job Orig 1',
        }),
        setShowRolesInHierarchy: async () => {},
        captureProof: async () => null,
        createAdapter: () => ({
          proofScreenshots: [],
          findRoleByCode: async (code) => code === 'JOB_ORIG_1' ? { roleCode: 'JOB_ORIG_1', roleName: 'Job Orig 1' } : null,
          verifyRoleCopy: async () => false,
          copyRole: async (_orig, name, code) => ({ roleCode: code, roleName: name }),
          removePrivilegeFromCurrentRole: async () => {},
          verifyRole: async () => true,
          hasAssignment: async (_login, code) => code === 'JOB_ORIG_1' ? hasOrig : assignedNew,
          addAssignment: async () => { assignedNew = true; },
          removeAssignment: async () => { hasOrig = false; },
          hasCostedPrivilege: async () => ({ uncertain: false, reachable: false }),
        }),
      },
    });
    return rpa.getJobStatus(jobId).savingsSummary;
  };

  // Case A: No SKU evaluator -> privilege cleared (1), confirmed savings MUST remain 0!
  const unverifiedSku = await makeRun('sg_sav_unver', null);
  assert.equal(unverifiedSku.verifiedPrivilegeClearanceCount, 1);
  assert.equal(unverifiedSku.confirmedLicenseSavings, 0);
  assert.equal(unverifiedSku.skuEligibilityVerified, false);
  assert.equal(unverifiedSku.savingsStatus, 'PRIVILEGE_CLEARED_SKU_UNCONFIRMED');

  // Case B: SKU evaluator reports employee still holds another costed privilege -> savings MUST remain 0!
  const otherPriv = await makeRun('sg_sav_other', async () => ({
    verified: true,
    requiresSameSku: true,
    otherCostedPrivileges: ['ANOTHER_COSTED_PRIV'],
  }));
  assert.equal(otherPriv.verifiedPrivilegeClearanceCount, 1);
  assert.equal(otherPriv.confirmedLicenseSavings, 0);
  assert.equal(otherPriv.skuEligibilityVerified, true);
  assert.equal(otherPriv.savingsStatus, 'NO_SKU_SAVINGS_OTHER_PRIVILEGES');

  // Case C: SKU evaluator verifies NO other costed privileges require same SKU -> savings confirmed (1)!
  const fullEligible = await makeRun('sg_sav_conf', async () => ({
    verified: true,
    requiresSameSku: false,
    otherCostedPrivileges: [],
  }));
  assert.equal(fullEligible.verifiedPrivilegeClearanceCount, 1);
  assert.equal(fullEligible.confirmedLicenseSavings, 1);
  assert.equal(fullEligible.skuEligibilityVerified, true);
  assert.equal(fullEligible.savingsStatus, 'CONFIRMED');
});

test('OneLevel 1: 17 extra live grandparent/unrelated edges missing from BI do NOT fail verified immediate-parent path', () => {
  const { compareBiAndLiveHierarchies } = require('../services/roleHierarchy');
  const biPaths = [
    { roleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'REL_PER_EMPLOYEE_Custom'] },
  ];
  const extraPaths = [];
  for (let i = 1; i <= 17; i += 1) {
    extraPaths.push({
      roleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'REL_PER_EMPLOYEE_Custom', `GRANDPARENT_ANCESTOR_${i}`],
    });
  }
  extraPaths.push({ roleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'UNRELATED_OTHER_PARENT'] });

  const cmp = compareBiAndLiveHierarchies(
    biPaths,
    { verified: true, paths: [{ roleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'REL_PER_EMPLOYEE_Custom'] }, ...extraPaths] },
    {
      scopeMode: 'IMMEDIATE_PARENTS',
      grantingRoleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
      approvedParentCodes: ['REL_PER_EMPLOYEE_Custom'],
    }
  );
  assert.equal(cmp.complete, true);
  assert.equal(cmp.status, 'READY');
  assert.deepEqual(cmp.missingInBi, []);
  assert.deepEqual(cmp.missingInLive, []);
  assert.equal(cmp.ignoredHigherLevelEdges.length, 17);
  assert.deepEqual(cmp.outOfScopeImmediateParentEdges, ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY>UNRELATED_OTHER_PARENT']);
});

test('OneLevel 2: Selected immediate parent missing from live Oracle still fails closed as MANUAL_REVIEW', () => {
  const { compareBiAndLiveHierarchies } = require('../services/roleHierarchy');
  const cmp = compareBiAndLiveHierarchies(
    [{ roleCodes: ['DUTY_X', 'SELECTED_PARENT'] }],
    { verified: true, paths: [{ roleCodes: ['DUTY_X', 'DIFFERENT_PARENT'] }] },
    { scopeMode: 'IMMEDIATE_PARENTS', grantingRoleCode: 'DUTY_X', approvedParentCodes: ['SELECTED_PARENT'] }
  );
  assert.equal(cmp.complete, false);
  assert.equal(cmp.status, 'MANUAL_REVIEW');
  assert.deepEqual(cmp.missingInLive, ['DUTY_X>SELECTED_PARENT']);
});

test('OneLevel 3: Unselected immediate parents discovered live trigger SELECTION_REQUIRED instead of guessing', () => {
  const { compareBiAndLiveHierarchies } = require('../services/roleHierarchy');
  const cmp = compareBiAndLiveHierarchies(
    [{ roleCodes: ['DUTY_X'] }],
    {
      verified: true,
      nodes: [
        { roleCode: 'PARENT_A', roleName: 'Parent A' },
        { roleCode: 'PARENT_B', roleName: 'Parent B' },
      ],
      paths: [
        { roleCodes: ['DUTY_X', 'PARENT_A'] },
        { roleCodes: ['DUTY_X', 'PARENT_B'] },
      ],
    },
    { scopeMode: 'IMMEDIATE_PARENTS', grantingRoleCode: 'DUTY_X', approvedParentCodes: [] }
  );
  assert.equal(cmp.complete, false);
  assert.equal(cmp.status, 'SELECTION_REQUIRED');
  assert.equal(cmp.candidateImmediateParents.length, 2);
});

test('OneLevel 4: executeValidatedHierarchyPlan completes 1-level parent flow despite 17 extra live ancestor paths (no grandparents copied)', async () => {
  const { compareBiAndLiveHierarchies } = require('../services/roleHierarchy');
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
    approvedAssignedRoleCodes: ['REL_PER_EMPLOYEE_Custom'],
    approvedEmployeeLogins: ['Shiva.Technologies'],
    allowAbstractRoles: true,
    autoResolveConflicts: true,
    scopeMode: 'IMMEDIATE_PARENTS',
    planId: 'plan_one_level_17_extra',
  });
  assert.equal(plan.status, 'READY');

  const copiedRoles = [];
  let assignedParent = false;
  let hasOrigParent = true;
  const extraLivePaths = [
    { roleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'REL_PER_EMPLOYEE_Custom'] },
    ...Array.from({ length: 17 }, (_, i) => ({
      roleCodes: ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'REL_PER_EMPLOYEE_Custom', `HIGHER_ANCESTOR_${i + 1}`],
    })),
  ];

  const journal = await rpa.executeValidatedHierarchyPlan({
    jobId: 'sg_one_level_17_extra',
    podUrl: 'https://demo.oracle.test',
    username: 'tester',
    password: 'pw',
    plan,
    approved: true,
    requireLiveHierarchyCheck: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({
        privilegeMatched: true,
        foundInTable: true,
        indirectRelationships: { verified: true },
        roleCode: 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        roleName: 'RELPerformance Management Worker',
      }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      discoverCompleteHierarchyFromUi: async () => ({
        verified: true,
        discoveryStatus: 'PARENTS_FOUND',
        paths: extraLivePaths,
      }),
      compareBiAndLiveHierarchies,
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) =>
          (code === 'REL_HRA_PERFORMANCE_MGT_WORKER_DUTY' || code === 'REL_PER_EMPLOYEE_Custom')
            ? { roleCode: code, roleName: code }
            : null,
        verifyRoleCopy: async () => false,
        copyRole: async (orig, name, code) => {
          copiedRoles.push(orig);
          return { roleCode: code, roleName: name };
        },
        removePrivilegeFromCurrentRole: async () => {},
        replaceChildRoleInCurrentRole: async () => {},
        verifyChildReplacement: async () => true,
        verifyRole: async () => true,
        hasAssignment: async (_login, code) => code === 'REL_PER_EMPLOYEE_Custom' ? hasOrigParent : assignedParent,
        addAssignment: async () => { assignedParent = true; },
        removeAssignment: async () => { hasOrigParent = false; },
        hasCostedPrivilege: async () => ({ uncertain: false, reachable: false }),
      }),
    },
  });

  assert.equal(journal.status, 'COMPLETED');
  assert.deepEqual(copiedRoles, ['REL_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'REL_PER_EMPLOYEE_Custom'], 'must copy granting role then immediate parent ONLY — zero grandparents!');
  const logs = rpa.getJobStatus('sg_one_level_17_extra').logs.join('\n');
  assert.match(logs, /Ignored 17 higher-level ancestor edge\(s\)/);
});

test('OneLevel 5: EssentialExecutionSteps shows discovery/hierarchy failure on Step 1 instead of Role Copy Step 2', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const uiSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/EssentialExecutionSteps.tsx'), 'utf8');
  assert.ok(uiSrc.includes("upperStage === 'LIVE_HIERARCHY_VERIFY'"), 'must recognize LIVE_HIERARCHY_VERIFY as discovery failure');
  assert.ok(uiSrc.includes('isFailed && !isDiscoveryFailure && searchDone && !copyOrigDone'), 'Step 2 must NOT turn red when discovery/hierarchy verification failed');
  assert.ok(uiSrc.includes('Verifying live immediate parent hierarchy'), 'Step 1 must display clear hierarchy verification label');
});

test('CardSel 1: evaluateRoleCardAction selects Name span of exact matched original role code (never hardcoded resList:1)', async () => {
  const makeCard = (idx, name, code) => {
    const nameSpan = { tagName: 'SPAN', textContent: name };
    const nameTdLbl = { textContent: 'Name', innerText: 'Name', getAttribute: () => '' };
    const nameTdVal = { textContent: name, innerText: name, getAttribute: () => '', querySelector: (sel) => sel.includes('span') ? nameSpan : null };
    const codeTdLbl = { textContent: 'Code', innerText: 'Code', getAttribute: () => '' };
    const codeTdVal = { textContent: code, innerText: code, getAttribute: () => '', querySelector: () => null };
    const nameTr = { querySelectorAll: () => [nameTdLbl, nameTdVal] };
    const codeTr = { querySelectorAll: () => [codeTdLbl, codeTdVal] };
    return {
      id: `_FOpt1:sp1:resList:${idx}:li1`,
      textContent: `Name ${name} Code ${code}`,
      innerText: `Name ${name} Code ${code}`,
      getAttribute: () => '',
      closest: () => null,
      getBoundingClientRect: () => ({ left: 200, top: 250 + idx * 100, bottom: 330 + idx * 100, width: 320, height: 80 }),
      querySelectorAll: (sel) => sel === 'tr' ? [nameTr, codeTr] : [],
      querySelector: () => null,
      contains: () => false,
      _nameSpan: nameSpan,
    };
  };

  // Deliberately put the EXACT match FIRST and the _OBI lookalike SECOND to prove no hardcoded resList:1!
  const cardExact = makeCard(0, 'Performance Management Worker', 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  const cardObi = makeCard(1, 'Performance Management Worker', 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY_OBI');

  const fakePage = {
    async evaluateHandle(fn, arg) {
      const prevDoc = global.document;
      const prevWin = global.window;
      global.window = { innerWidth: 1440, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) };
      global.document = {
        querySelectorAll: (sel) => {
          if (sel.includes('resList:')) return [cardExact, cardObi];
          return [];
        },
        body: { innerText: 'Search Result Count : 2' },
      };
      try {
        return fn(arg);
      } finally {
        global.document = prevDoc;
        global.window = prevWin;
      }
    },
  };

  const picked = await rpa.evaluateRoleCardAction(fakePage, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'click_card');
  assert.equal(picked, cardExact._nameSpan, 'must return the Name span belonging to the exact matched code card');
  assert.notEqual(picked, cardObi._nameSpan, 'must never pick _OBI lookalike or hardcoded second card');
});

test('MemberDisc 1: discoverDirectRoleMembersReadOnly paginates ALL HCM REST pages, excludes suspended users, and avoids placeholders', async () => {
  const { discoverDirectRoleMembersReadOnly } = require('../services/oracleRoleDiscovery');
  const pages = [
    {
      items: [
        { Username: 'active.page1', GUID: 'g1', SuspendedFlag: false },
        { Username: 'suspended.page1', GUID: 'g2', SuspendedFlag: true },
      ],
      hasMore: true,
    },
    {
      items: [
        { Username: 'active.page2', GUID: 'g3', SuspendedFlag: false },
        { Username: 'unassigned.page2', GUID: 'g4', SuspendedFlag: false },
      ],
      hasMore: false,
    },
  ];
  const roleMap = {
    g1: [{ RoleCommonName: 'GSE_TALENT_EMPLOYEE_ABSTRACT' }],
    g2: [{ RoleCommonName: 'GSE_TALENT_EMPLOYEE_ABSTRACT' }],
    g3: [{ RoleCommonName: 'GSE_TALENT_EMPLOYEE_ABSTRACT' }],
    g4: [{ RoleCommonName: 'OTHER_ROLE' }],
  };
  const fakeFetch = async (url) => {
    if (url.includes('/scim/Roles')) {
      return { ok: true, json: async () => ({ Resources: [], totalResults: 0 }) };
    }
    if (url.includes('/child/userAccountRoles')) {
      const m = url.match(/userAccounts\/([^/]+)\/child/);
      const items = m ? (roleMap[m[1]] || []) : [];
      return { ok: true, json: async () => ({ items, hasMore: false }) };
    }
    if (url.includes('/userAccounts?')) {
      const om = url.match(/offset=(\d+)/);
      const off = om ? Number(om[1]) : 0;
      const pageIdx = off === 0 ? 0 : 1;
      return { ok: true, json: async () => pages[pageIdx] };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const res = await discoverDirectRoleMembersReadOnly({
    roleCode: 'GSE_TALENT_EMPLOYEE_ABSTRACT',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    pageSize: 2,
    maxPages: 5,
    fetchFn: fakeFetch,
  });

  assert.equal(res.verified, true);
  assert.equal(res.pagesScanned, 2, 'must paginate across ALL pages');
  assert.equal(res.totalAccountsScanned, 4);
  assert.deepEqual(res.activeDirectUsers.sort(), ['active.page1', 'active.page2']);
  assert.deepEqual(res.suspendedDirectUsers, ['suspended.page1']);
  assert.equal(res.directEmployeeCount, 2);
});

test('MultiParentCounts 1: executeOracleRoleRemediation surfaces verified direct employee counts per immediate parent in SELECTION_REQUIRED', async () => {
  const res = await rpa.executeOracleRoleRemediation({
    jobId: 'sg_multi_parent_counts',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    privilegeToStrip: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    addAlternativePrivilege: false,
    hierarchyRows: [],
    approved: true,
    requireLiveDiscovery: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({
        privilegeMatched: true,
        foundInTable: true,
        indirectRelationships: { verified: true },
        roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        roleName: 'Performance Management Worker',
        discoveredRoles: [{
          roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
          roleName: 'Performance Management Worker',
          roleType: 'DUTY_ROLE',
        }],
      }),
      detectRoleType: async (_p, _n, code) => code === 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY' ? 'DUTY_ROLE' : 'ABSTRACT_ROLE',
      inspectRoleContentsReadOnly: async () => ({ verified: true, uncertain: false, reasons: [] }),
      discoverCompleteHierarchyFromUi: async () => ({
        verified: true,
        discoveryStatus: 'PARENTS_FOUND',
        nodes: [
          { roleCode: 'PARENT_ONE', roleName: 'Parent One Abstract' },
          { roleCode: 'PARENT_TWO', roleName: 'Parent Two Abstract' },
        ],
        paths: [
          { roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PARENT_ONE'] },
          { roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PARENT_ONE', 'GRANDPARENT_IGNORED'] },
          { roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PARENT_TWO'] },
        ],
      }),
      discoverDirectRoleMembersReadOnly: async ({ roleCode }) => roleCode === 'PARENT_ONE'
        ? { verified: true, activeDirectUsers: ['alice.one', 'bob.two'], suspendedDirectUsers: [], directEmployeeCount: 2 }
        : { verified: true, activeDirectUsers: ['carol.three'], suspendedDirectUsers: [], directEmployeeCount: 1 },
    },
  });

  assert.equal(res.status, 'SELECTION_REQUIRED');
  assert.equal(res.candidatePaths.length, 2, 'must deduplicate PARENT_ONE even with grandparent path');
  const p1 = res.candidatePaths.find(c => c.immediateParentCode === 'PARENT_ONE');
  const p2 = res.candidatePaths.find(c => c.immediateParentCode === 'PARENT_TWO');
  assert.equal(p1.immediateParentName, 'Parent One Abstract');
  assert.equal(p1.directEmployeeCount, 2);
  assert.equal(p2.immediateParentName, 'Parent Two Abstract');
  assert.equal(p2.directEmployeeCount, 1);
});

test('AssignFix 1: Case-insensitive role/login matching preserves REPLACE_EMPLOYEE_ASSIGNMENT and populates assignmentAudit', () => {
  const plan = buildRemediationPlan({
    rows: [{
      PRIVILEGE_CODE: 'COSTED_PRIV',
      ROLE_CODE: 'DUTY_CHILD',
      ROLE_NAME: 'Duty Child',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: 'GSE_TALENT_EMPLOYEE_ABSTRACT',
      ASSIGNED_ROLE_NAME: 'Talent Employee Custom',
      HIERARCHY_PATH: 'DUTY_CHILD > GSE_TALENT_EMPLOYEE_ABSTRACT',
      EMPLOYEE_LOGIN: 'LISA.JONES',
    }],
    roleCatalog: [
      { ROLE_CODE: 'DUTY_CHILD', ROLE_NAME: 'Duty Child', ROLE_TYPE: 'DUTY_ROLE' },
      { ROLE_CODE: 'GSE_TALENT_EMPLOYEE_ABSTRACT', ROLE_NAME: 'Talent Employee Custom', ROLE_TYPE: 'ABSTRACT_ROLE' },
    ],
    privilegeCode: 'COSTED_PRIV',
    addAlternativePrivilege: false,
    grantingRoleCode: 'DUTY_CHILD',
    approvedAssignedRoleCodes: ['gse_talent_employee_abstract'],
    approvedEmployeeLogins: ['lisa.jones'],
    allowAbstractRoles: true,
    autoResolveConflicts: true,
    scopeMode: 'IMMEDIATE_PARENTS',
    planId: 'plan_assignfix_1',
  });
  assert.equal(plan.status, 'READY');
  const assignOps = plan.operations.filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT');
  assert.equal(assignOps.length, 1, 'case mismatch must NOT silently drop REPLACE_EMPLOYEE_ASSIGNMENT');
  assert.equal(assignOps[0].employeeLogin, 'LISA.JONES');
  assert.equal(assignOps[0].originalAssignedRoleCode, 'GSE_TALENT_EMPLOYEE_ABSTRACT');
  assert.equal(plan.assignmentAudit.plannedAssignmentOpsCount, 1);
  assert.equal(plan.assignmentAudit.skippedZeroEligible, false);
});

test('AssignFix 2: Executor refuses COMPLETED when approved employees exist but 0 assignments executed', async () => {
  const { executeRemediationPlan } = require('../services/roleHierarchyExecutor');
  const plan = {
    planId: 'plan_assignfix_2',
    status: 'READY',
    privilegeCode: 'COSTED_PRIV',
    approvedEmployeeLogins: ['alice.missing'],
    roleCodeMap: { JOB_ORIG_1: 'XX_JOB_ORIG_1' },
    proposedRoles: [{ originalRoleCode: 'JOB_ORIG_1', newRoleCode: 'XX_JOB_ORIG_1', newRoleName: 'XX Job' }],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: 'JOB_ORIG_1', newRoleCode: 'XX_JOB_ORIG_1', newRoleName: 'XX Job' },
      { operation: 'REMOVE_PRIVILEGE', originalRoleCode: 'JOB_ORIG_1', roleCode: 'XX_JOB_ORIG_1', privilegeCode: 'COSTED_PRIV' },
      { operation: 'VERIFY_ROLE', originalRoleCode: 'JOB_ORIG_1', roleCode: 'XX_JOB_ORIG_1', roleName: 'XX Job' },
    ],
    manualReview: [],
  };
  const journal = await executeRemediationPlan(plan, {
    findRoleByCode: async (code) => code === 'JOB_ORIG_1' ? { roleCode: 'JOB_ORIG_1' } : null,
    verifyRoleCopy: async () => false,
    copyRole: async (_o, n, c) => ({ roleCode: c, roleName: n }),
    removePrivilegeFromCurrentRole: async () => {},
    verifyRole: async () => true,
  });
  assert.equal(journal.status, 'PARTIAL', 'must NOT report COMPLETED when approved employees were not assigned');
  assert.equal(journal.assignmentEvidence.noAssignmentsPerformed, true);
  assert.ok(journal.manualReview.some(m => m.stage === 'EMPLOYEE_ASSIGNMENT'));
});

test('AssignFix 3: executeValidatedHierarchyPlan caps progress below 100% and flags noAssignmentsPerformed when 0 assigned', async () => {
  const plan = {
    ...makeDirectPlan('plan_assignfix_3'),
    approvedEmployeeLogins: ['emp.one'],
  };
  plan.operations = plan.operations.filter(o => o.operation !== 'REPLACE_EMPLOYEE_ASSIGNMENT');
  const journal = await rpa.executeValidatedHierarchyPlan({
    jobId: 'sg_assignfix_3',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan,
    approved: true,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({
        privilegeMatched: true,
        foundInTable: true,
        indirectRelationships: { verified: true },
        roleCode: 'JOB_ORIG_1',
        roleName: 'Job Orig 1',
      }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => code === 'JOB_ORIG_1' ? { roleCode: 'JOB_ORIG_1' } : null,
        verifyRoleCopy: async () => false,
        copyRole: async (_o, n, c) => ({ roleCode: c, roleName: n }),
        removePrivilegeFromCurrentRole: async () => {},
        verifyRole: async () => true,
        hasCostedPrivilege: async () => ({ uncertain: false, reachable: false }),
      }),
    },
  });
  const status = rpa.getJobStatus('sg_assignfix_3');
  assert.equal(journal.status, 'PARTIAL');
  assert.equal(status.noAssignmentsPerformed, true);
  assert.equal(status.assignmentsSkipped, true);
  assert.equal(status.userSyncSummary.skipped, true);
  assert.equal(status.userSyncSummary.assigned, 0);
  assert.ok(status.progress <= 85, `progress must be <= 85 when 0 employees assigned, got ${status.progress}`);
  assert.equal(status.logs.some(l => l === 'Remediation completed.'), false, 'must NOT log Remediation completed when 0 assigned');
});

test('AssignFix 4: EssentialExecutionSteps never marks Steps 9-11 green without actual assignment evidence', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const uiSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/EssentialExecutionSteps.tsx'), 'utf8');
  assert.ok(uiSrc.includes('const assignDone = !explicitNoAssignments && hasVerifiedAssignmentEvidence'), 'Step 9 must require verified assignment evidence');
  assert.ok(uiSrc.includes('No employee assignments performed'), 'Step 9 must display explicit skipped message');
  assert.ok(uiSrc.includes('Assignment verification skipped (0 assigned)'), 'Step 10 must display explicit skipped verification message');
  assert.ok(uiSrc.includes('Roles verified — no assignments performed'), 'Step 11 must distinguish roles-only verification from full completion');
});

test('ScopeReconcile 1: buildRemediationPlan ranks immediate parents by DIRECT employee count (never picks 0-direct GSE_TALENT_EMPLOYEE_ABSTRACT)', () => {
  const plan = buildRemediationPlan({
    rows: [
      {
        PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
        ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        ROLE_NAME: 'Performance Management Worker',
        ROLE_TYPE: 'DUTY_ROLE',
        ASSIGNED_ROLE_CODE: 'GSE_TALENT_HR_SPECIALIST',
        ASSIGNED_ROLE_NAME: 'Talent HR Specialist',
        HIERARCHY_PATH: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY > GSE_TALENT_EMPLOYEE_ABSTRACT > GSE_TALENT_HR_SPECIALIST',
        EMPLOYEE_LOGIN: 'VALENTINE.POUSSARD',
      },
      {
        PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
        ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        ROLE_NAME: 'Performance Management Worker',
        ROLE_TYPE: 'DUTY_ROLE',
        ASSIGNED_ROLE_CODE: 'PER_EMPLOYEE_ABSTRACT_GSE',
        ASSIGNED_ROLE_NAME: 'EmployeeGSE',
        HIERARCHY_PATH: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY > PER_EMPLOYEE_ABSTRACT_GSE',
        EMPLOYEE_LOGIN: 'LISA.JONES',
      },
    ],
    roleCatalog: [
      { ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', ROLE_NAME: 'Performance Management Worker', ROLE_TYPE: 'DUTY_ROLE' },
      { ROLE_CODE: 'GSE_TALENT_EMPLOYEE_ABSTRACT', ROLE_NAME: 'Talent Employee Custom', ROLE_TYPE: 'ABSTRACT_ROLE' },
      { ROLE_CODE: 'PER_EMPLOYEE_ABSTRACT_GSE', ROLE_NAME: 'EmployeeGSE', ROLE_TYPE: 'ABSTRACT_ROLE' },
    ],
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    addAlternativePrivilege: false,
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    allowAbstractRoles: true,
    autoResolveConflicts: true,
    scopeMode: 'IMMEDIATE_PARENTS',
    maxImmediateParents: 1,
    planId: 'plan_scope_reconcile_1',
  });
  assert.equal(plan.directParentsSummary[0].roleCode, 'PER_EMPLOYEE_ABSTRACT_GSE');
  assert.equal(plan.directParentsSummary[0].directEmployeeCount, 1);
  const gse = plan.directParentsSummary.find(d => d.roleCode === 'GSE_TALENT_EMPLOYEE_ABSTRACT');
  assert.equal(gse.directEmployeeCount, 0);
  assert.equal(gse.higherLevelInheritedCount, 1);
  assert.ok(plan.assignedRoleCodes.includes('PER_EMPLOYEE_ABSTRACT_GSE'));
  assert.equal(plan.assignedRoleCodes.includes('GSE_TALENT_EMPLOYEE_ABSTRACT'), false);
});

test('ScopeReconcile 2: executeOracleRoleRemediation stops BEFORE copying roles when selected parent has 0 matching direct assignments', async () => {
  let copyCalls = 0;
  const res = await rpa.executeOracleRoleRemediation({
    jobId: 'sg_scope_reconcile_2',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    originalRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    originalRoleName: 'Performance Management Worker',
    privilegeToStrip: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    addAlternativePrivilege: false,
    selectedParentRoleCode: 'GSE_TALENT_EMPLOYEE_ABSTRACT',
    employees: ['VALENTINE.POUSSARD', 'LISA.JONES', 'KERRY.LANE'],
    hierarchyRows: [
      {
        PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
        ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        ROLE_NAME: 'Performance Management Worker',
        ROLE_TYPE: 'DUTY_ROLE',
        ASSIGNED_ROLE_CODE: 'GSE_TALENT_HR_SPECIALIST',
        ASSIGNED_ROLE_NAME: 'Talent HR Specialist',
        HIERARCHY_PATH: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY > GSE_TALENT_EMPLOYEE_ABSTRACT > GSE_TALENT_HR_SPECIALIST',
        EMPLOYEE_LOGIN: 'VALENTINE.POUSSARD',
      },
      {
        PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
        ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        ROLE_NAME: 'Performance Management Worker',
        ROLE_TYPE: 'DUTY_ROLE',
        ASSIGNED_ROLE_CODE: 'PER_EMPLOYEE_ABSTRACT_GSE',
        ASSIGNED_ROLE_NAME: 'EmployeeGSE',
        HIERARCHY_PATH: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY > PER_EMPLOYEE_ABSTRACT_GSE',
        EMPLOYEE_LOGIN: 'LISA.JONES',
      },
      {
        PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
        ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        ROLE_NAME: 'Performance Management Worker',
        ROLE_TYPE: 'DUTY_ROLE',
        ASSIGNED_ROLE_CODE: 'PER_EMPLOYEE_ABSTRACT_GSE',
        ASSIGNED_ROLE_NAME: 'EmployeeGSE',
        HIERARCHY_PATH: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY > PER_EMPLOYEE_ABSTRACT_GSE',
        EMPLOYEE_LOGIN: 'KERRY.LANE',
      },
    ],
    roleCatalog: [
      { ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', ROLE_NAME: 'Performance Management Worker', ROLE_TYPE: 'DUTY_ROLE' },
      { ROLE_CODE: 'GSE_TALENT_EMPLOYEE_ABSTRACT', ROLE_NAME: 'Talent Employee Custom', ROLE_TYPE: 'ABSTRACT_ROLE' },
      { ROLE_CODE: 'PER_EMPLOYEE_ABSTRACT_GSE', ROLE_NAME: 'EmployeeGSE', ROLE_TYPE: 'ABSTRACT_ROLE' },
    ],
    allowAbstractRoles: true,
    approved: true,
    requireLiveDiscovery: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({
        privilegeMatched: true,
        foundInTable: true,
        indirectRelationships: { verified: true },
        roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        roleName: 'Performance Management Worker',
        discoveredRoles: [{
          roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
          roleName: 'Performance Management Worker',
          roleType: 'DUTY_ROLE',
        }],
      }),
      detectRoleType: async (_p, _n, code) => code === 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY' ? 'DUTY_ROLE' : 'ABSTRACT_ROLE',
      inspectRoleContentsReadOnly: async () => ({ verified: true, uncertain: false, reasons: [] }),
      discoverCompleteHierarchyFromUi: async () => ({
        verified: true,
        discoveryStatus: 'PARENTS_FOUND',
        nodes: [
          { roleCode: 'GSE_TALENT_EMPLOYEE_ABSTRACT', roleName: 'Talent Employee Custom' },
          { roleCode: 'GSE_TALENT_HR_SPECIALIST', roleName: 'Talent HR Specialist' },
          { roleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', roleName: 'EmployeeGSE' },
        ],
        paths: [
          { roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'GSE_TALENT_EMPLOYEE_ABSTRACT', 'GSE_TALENT_HR_SPECIALIST'] },
          { roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT_GSE'] },
        ],
      }),
      discoverDirectRoleMembersReadOnly: async ({ roleCode }) => roleCode === 'PER_EMPLOYEE_ABSTRACT_GSE'
        ? { verified: true, activeDirectUsers: ['LISA.JONES', 'KERRY.LANE'], suspendedDirectUsers: [], directEmployeeCount: 2 }
        : { verified: true, activeDirectUsers: [], suspendedDirectUsers: [], directEmployeeCount: 0 },
      createAdapter: () => ({
        proofScreenshots: [],
        copyRole: async () => { copyCalls += 1; return { roleCode: 'XX_SHOULD_NOT_RUN', roleName: 'XX' }; },
      }),
    },
  });
  assert.equal(copyCalls, 0, 'must NOT copy any role when selected parent has 0 matching direct assignments');
  assert.equal(res.status, 'MANUAL_REVIEW');
  assert.equal(res.discoveryStatus, 'NO_MATCHING_PATH');
  const gseExcluded = (res.excludedPaths || []).find(p => p.immediateParentCode === 'GSE_TALENT_EMPLOYEE_ABSTRACT');
  assert.ok(gseExcluded, 'must report GSE_TALENT_EMPLOYEE_ABSTRACT in excludedPaths');
  assert.match(gseExcluded.reason, /no active direct or inherited employee assignments/i);
  const perExcluded = (res.excludedPaths || []).find(p => p.immediateParentCode === 'PER_EMPLOYEE_ABSTRACT_GSE');
  assert.equal(perExcluded, undefined, 'must NOT even probe or switch to unselected PER_EMPLOYEE_ABSTRACT_GSE');
});

test('ScopeReconcile 2b: executeOracleRoleRemediation stops BEFORE copying on incomplete membership discovery (never reports zero members)', async () => {
  let copyCalls = 0;
  const res = await rpa.executeOracleRoleRemediation({
    jobId: 'sg_scope_reconcile_2b',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    originalRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    originalRoleName: 'Performance Management Worker',
    privilegeToStrip: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    addAlternativePrivilege: false,
    selectedParentRoleCode: 'GSE_TALENT_EMPLOYEE_ABSTRACT',
    hierarchyRows: [],
    roleCatalog: [
      { ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', ROLE_NAME: 'Performance Management Worker', ROLE_TYPE: 'DUTY_ROLE' },
      { ROLE_CODE: 'GSE_TALENT_EMPLOYEE_ABSTRACT', ROLE_NAME: 'Talent Employee Custom', ROLE_TYPE: 'ABSTRACT_ROLE' },
    ],
    allowAbstractRoles: true,
    approved: true,
    requireLiveDiscovery: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({
        privilegeMatched: true,
        foundInTable: true,
        indirectRelationships: { verified: true },
        roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        roleName: 'Performance Management Worker',
        discoveredRoles: [{
          roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
          roleName: 'Performance Management Worker',
          roleType: 'DUTY_ROLE',
        }],
      }),
      detectRoleType: async (_p, _n, code) => code === 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY' ? 'DUTY_ROLE' : 'ABSTRACT_ROLE',
      inspectRoleContentsReadOnly: async () => ({ verified: true, uncertain: false, reasons: [] }),
      discoverCompleteHierarchyFromUi: async () => ({
        verified: true,
        discoveryStatus: 'PARENTS_FOUND',
        nodes: [
          { roleCode: 'GSE_TALENT_EMPLOYEE_ABSTRACT', roleName: 'Talent Employee Custom' },
        ],
        paths: [
          { roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'GSE_TALENT_EMPLOYEE_ABSTRACT'] },
        ],
      }),
      discoverDirectRoleMembersReadOnly: async () => ({
        verified: false,
        activeDirectUsers: [],
        suspendedDirectUsers: [],
        directEmployeeCount: 0,
      }),
      createAdapter: () => ({
        proofScreenshots: [],
        copyRole: async () => { copyCalls += 1; return { roleCode: 'XX_SHOULD_NOT_RUN', roleName: 'XX' }; },
      }),
    },
  });
  assert.equal(copyCalls, 0, 'must NOT copy any role when membership discovery is incomplete');
  assert.equal(res.status, 'MANUAL_REVIEW');
  const gseExcluded = (res.excludedPaths || []).find(p => p.immediateParentCode === 'GSE_TALENT_EMPLOYEE_ABSTRACT');
  assert.ok(gseExcluded, 'must report GSE_TALENT_EMPLOYEE_ABSTRACT in excludedPaths');
  assert.equal(gseExcluded.discoveryIncomplete, true);
  assert.match(gseExcluded.reason, /incomplete/i);
});

test('ScopeReconcile 3: RemediationModal sorts immediate parents by direct count and scopes employees strictly to chosen parent', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const modalSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/RemediationModal.tsx'), 'utf8');
  assert.ok(modalSrc.includes('const immediateParentDetails = useMemo('), 'must compute direct vs higher-level counts');
  assert.ok(modalSrc.includes('b.directEmployeeCount - a.directEmployeeCount'), 'must sort immediate parents by direct employee count');
  assert.ok(modalSrc.includes('const filterToScope = (list: any[]) =>'), 'must filter employees strictly to chosen immediate parent');
  assert.ok(modalSrc.includes('approvedAssignedRoleCodes: chosenParentCode ? [chosenParentCode] : []'), 'must pass exact chosen parent code');
});

test('StrictFlow 1: executeOracleRoleRemediation skips unrelated XX_ granting roles and grandparent nodes during discovery', async () => {
  const inspectedCodes = [];
  const detectTypeCodes = [];
  const res = await rpa.executeOracleRoleRemediation({
    jobId: 'sg_strict_flow_1',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    privilegeToStrip: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    selectedGrantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    selectedParentRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE',
    employees: ['LISA.JONES'],
    hierarchyRows: [],
    addAlternativePrivilege: false,
    allowAbstractRoles: true,
    approved: true,
    requireLiveDiscovery: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({
        privilegeMatched: true,
        foundInTable: true,
        indirectRelationships: { verified: true },
        roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        roleName: 'Performance Management Worker',
        discoveredRoles: [
          { roleCode: 'XX_UNRELATED_OLD_CLONE', roleName: 'Unrelated XX Clone', roleType: 'DUTY_ROLE' },
          { roleCode: 'ORA_OTHER_DUTY_ROLE', roleName: 'Other Duty', roleType: 'DUTY_ROLE' },
          { roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', roleName: 'Performance Management Worker', roleType: 'DUTY_ROLE' },
        ],
      }),
      detectRoleType: async (_p, _n, code) => {
        detectTypeCodes.push(code);
        return code === 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY' ? 'DUTY_ROLE' : 'ABSTRACT_ROLE';
      },
      inspectRoleContentsReadOnly: async (_p, _u, code) => {
        inspectedCodes.push(code);
        return { verified: true, uncertain: false, reasons: [] };
      },
      discoverCompleteHierarchyFromUi: async () => ({
        verified: true,
        discoveryStatus: 'PARENTS_FOUND',
        nodes: [
          { roleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', roleName: 'EmployeeGSE' },
          { roleCode: 'GRANDPARENT_HR_SPECIALIST', roleName: 'Grandparent HR Specialist' },
          { roleCode: 'GREAT_GRANDPARENT_ADMIN', roleName: 'Great Grandparent Admin' },
        ],
        paths: [
          { roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT_GSE', 'GRANDPARENT_HR_SPECIALIST', 'GREAT_GRANDPARENT_ADMIN'] },
        ],
      }),
      discoverDirectRoleMembersReadOnly: async () => ({
        verified: true,
        activeDirectUsers: ['LISA.JONES'],
        suspendedDirectUsers: [],
        directEmployeeCount: 1,
      }),
      createAdapter: () => ({
        proofScreenshots: [],
        copyRole: async () => { throw new Error('STOP_BEFORE_COPY_CHECK'); },
      }),
    },
  });

  assert.equal(inspectedCodes.includes('XX_UNRELATED_OLD_CLONE'), false, 'must NOT inspect unrelated XX_ clone');
  assert.equal(inspectedCodes.includes('ORA_OTHER_DUTY_ROLE'), false, 'must NOT inspect unselected granting role');
  assert.deepEqual(inspectedCodes, ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY']);
  assert.equal(detectTypeCodes.includes('GRANDPARENT_HR_SPECIALIST'), false, 'must NOT detect role type on grandparents');
  assert.equal(detectTypeCodes.includes('GREAT_GRANDPARENT_ADMIN'), false, 'must NOT detect role type on great-grandparents');
  assert.equal(detectTypeCodes.includes('PER_EMPLOYEE_ABSTRACT_GSE'), true, 'must inspect immediate parent role type');
  assert.equal(res.status, 'APPROVAL_REQUIRED');
});

test('StrictFlow 2: validateOperationRoleSearch blocks every invalid role-code transition against locked path', () => {
  const lockedScope = rpa.buildLockedRemediationScope({
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    assignedRoleCodes: ['PER_EMPLOYEE_ABSTRACT_GSE'],
    selectedPaths: [{ roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT_GSE'] }],
    proposedRoles: [
      { originalRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', newRoleCode: 'XX_ORA_HRA_PERF_MGT_WKR_01' },
      { originalRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', newRoleCode: 'XX_PER_EMPLOYEE_ABS_GSE_01' },
    ],
    approvedEmployeeLogins: ['LISA.JONES'],
  });

  // Invalid transitions MUST fail closed
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_CHILD', expectedRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', actualRoleCode: 'XX_ORA_HRA_PERF_MGT_WKR_01', lockedScope }).ok, false, 'must block copying optimized child instead of original');
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_PARENT', expectedRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', actualRoleCode: 'XX_PER_EMPLOYEE_ABS_GSE_01', lockedScope }).ok, false, 'must block copying optimized parent instead of original');
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'ADD_CHILD_MEMBERSHIP', expectedRoleCode: 'XX_ORA_HRA_PERF_MGT_WKR_01', actualRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', lockedScope }).ok, false, 'must block adding original child instead of optimized child');
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'REMOVE_OLD_CHILD', expectedRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', actualRoleCode: 'XX_UNRELATED_ROLE', lockedScope }).ok, false, 'must block removing unrelated child');
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'ASSIGN_EMPLOYEE', expectedRoleCode: 'XX_PER_EMPLOYEE_ABS_GSE_01', actualRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', lockedScope }).ok, false, 'must block assigning original parent');
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'REMOVE_ORIGINAL_ASSIGNMENT', expectedRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', actualRoleCode: 'XX_PER_EMPLOYEE_ABS_GSE_01', lockedScope }).ok, false, 'must block removing optimized parent');

  // Exact locked transitions MUST pass
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_CHILD', expectedRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', actualRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', lockedScope }).ok, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'VERIFY_CHILD', expectedRoleCode: 'XX_ORA_HRA_PERF_MGT_WKR_01', actualRoleCode: 'XX_ORA_HRA_PERF_MGT_WKR_01', lockedScope }).ok, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_PARENT', expectedRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', actualRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', lockedScope }).ok, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'ADD_CHILD_MEMBERSHIP', expectedRoleCode: 'XX_ORA_HRA_PERF_MGT_WKR_01', actualRoleCode: 'XX_ORA_HRA_PERF_MGT_WKR_01', lockedScope }).ok, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'REMOVE_OLD_CHILD', expectedRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', actualRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', lockedScope }).ok, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'VERIFY_PARENT', expectedRoleCode: 'XX_PER_EMPLOYEE_ABS_GSE_01', actualRoleCode: 'XX_PER_EMPLOYEE_ABS_GSE_01', lockedScope }).ok, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'ASSIGN_EMPLOYEE', expectedRoleCode: 'XX_PER_EMPLOYEE_ABS_GSE_01', actualRoleCode: 'XX_PER_EMPLOYEE_ABS_GSE_01', lockedScope }).ok, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'REMOVE_ORIGINAL_ASSIGNMENT', expectedRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', actualRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', lockedScope }).ok, true);
});

test('StrictFlow 3: buildPlannedSearchSequence produces exact ordered one-level search and hybrid assignment plan', () => {
  const { lockedScope, plannedSearches } = rpa.buildPlannedSearchSequence({
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    assignedRoleCodes: ['PER_EMPLOYEE_ABSTRACT_GSE'],
    selectedPaths: [{ roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT_GSE'] }],
    proposedRoles: [
      { originalRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', newRoleCode: 'XX_ORA_HRA_PERF_MGT_WKR_01' },
      { originalRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', newRoleCode: 'XX_PER_EMPLOYEE_ABS_GSE_01' },
    ],
    approvedEmployeeLogins: Array.from({ length: 44 }, (_, i) => `EMP_${i + 1}`),
  });

  assert.equal(lockedScope.isDirectFlow, false);
  assert.deepEqual(
    plannedSearches.map(s => [s.operation, s.searchCode]),
    [
      ['SEARCH_COSTED_PRIVILEGE', 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV'],
      ['COPY_CHILD', 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY'],
      ['VERIFY_CHILD', 'XX_ORA_HRA_PERF_MGT_WKR_01'],
      ['COPY_PARENT', 'PER_EMPLOYEE_ABSTRACT_GSE'],
      ['ADD_CHILD_MEMBERSHIP', 'XX_ORA_HRA_PERF_MGT_WKR_01'],
      ['REMOVE_OLD_CHILD', 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY'],
      ['VERIFY_PARENT', 'XX_PER_EMPLOYEE_ABS_GSE_01'],
      ['ASSIGN_EMPLOYEE', 'XX_PER_EMPLOYEE_ABS_GSE_01'],
      ['REMOVE_ORIGINAL_ASSIGNMENT', 'PER_EMPLOYEE_ABSTRACT_GSE'],
      ['FINAL_PRIVILEGE_VERIFY', 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV'],
    ]
  );
  const assignStep = plannedSearches.find(s => s.operation === 'ASSIGN_EMPLOYEE');
  assert.equal(assignStep.employeeCount, 44);
  assert.equal(assignStep.visibleCount, 20);
  assert.equal(assignStep.bulkCount, 24);
});

test('StrictFlow 4: liveDiscoveryEvidence replaces credential-based bypass while enforcing direct-call checks', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const rpaSrc = fs.readFileSync(path.join(__dirname, '../services/oracleSecurityRpa.js'), 'utf8');
  assert.equal(rpaSrc.includes('liveDiscoveryPreVerified: Boolean(requireLiveDiscovery && podUrl && username && password)'), false, 'credentials must NEVER be treated as proof of live discovery');
  assert.ok(rpaSrc.includes('validateDiscoveryEvidence(liveDiscoveryEvidence, { podUrl, jobId, plan })'), 'must validate pod, job, privilege, granting role, and parent evidence');
  assert.ok(rpaSrc.includes('if (plan.privilegeCode && !hasVerifiedLiveDiscovery)'), 'must enforce mandatory privilege discovery when evidence is missing/invalid');
  assert.ok(rpaSrc.includes('if (requireLiveHierarchyCheck === true && !hasVerifiedLiveDiscovery &&'), 'must enforce mandatory live hierarchy check when evidence is missing/invalid');
  assert.equal(rpaSrc.includes('sorted.slice(0, 5)'), false, 'must remove top-5 REST candidate probing in extractParentJobRoleFromHierarchy');
});

test('WizardFlow 1: matchGrantingRoleByRoleCodeColumn matches Role Code column ONLY (never Inherited by Role Code)', () => {
  const headers = ['Role Name', 'Role Code', 'Inherited by Role Name', 'Inherited by Role Code'];
  const rows = [
    ['Performance Management Worker', 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'EmployeeGSE', 'PER_EMPLOYEE_ABSTRACT_GSE'],
  ];
  const wrongCol = rpa.matchGrantingRoleByRoleCodeColumn(rows, {
    headers,
    targetCode: 'PER_EMPLOYEE_ABSTRACT_GSE',
  });
  assert.equal(wrongCol.foundInTable, false, 'must NOT match Inherited by Role Code as the granting role');

  const rightCol = rpa.matchGrantingRoleByRoleCodeColumn(rows, {
    headers,
    targetCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
  });
  assert.equal(rightCol.foundInTable, true);
  assert.equal(rightCol.matchedColumn, 'ROLE_CODE');
  assert.equal(rightCol.roleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
});

test('WizardFlow 2: validateDiscoveryEvidence rejects wrong pod, wrong job, wrong privilege, wrong parent, or missing verification', () => {
  const plan = {
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    assignedRoleCodes: ['PER_EMPLOYEE_ABSTRACT_GSE'],
    selectedPaths: [{ roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT_GSE'] }],
  };
  const valid = rpa.buildDiscoveryEvidence({
    podUrl: 'https://demo-a.oracle.test/',
    jobId: 'job_1',
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    immediateParentCode: 'PER_EMPLOYEE_ABSTRACT_GSE',
    indirectRelationshipsVerified: true,
    hierarchyVerified: true,
  });
  assert.equal(rpa.validateDiscoveryEvidence(valid, { podUrl: 'https://demo-a.oracle.test', jobId: 'job_1', plan }), true);
  assert.equal(rpa.validateDiscoveryEvidence(valid, { podUrl: 'https://demo-b.oracle.test', jobId: 'job_1', plan }), false, 'wrong pod rejected');
  assert.equal(rpa.validateDiscoveryEvidence(valid, { podUrl: 'https://demo-a.oracle.test', jobId: 'job_2', plan }), false, 'wrong job rejected');
  assert.equal(rpa.validateDiscoveryEvidence(null, { podUrl: 'https://demo-a.oracle.test', jobId: 'job_1', plan }), false, 'null evidence rejected');
  assert.equal(rpa.validateDiscoveryEvidence({ ...valid, immediateParentCode: 'OTHER_PARENT' }, { podUrl: 'https://demo-a.oracle.test', jobId: 'job_1', plan }), false, 'wrong parent rejected');
  assert.equal(rpa.validateDiscoveryEvidence({ ...valid, indirectRelationshipsVerified: false }, { podUrl: 'https://demo-a.oracle.test', jobId: 'job_1', plan }), false, 'unverified indirect rejected');
});

test('WizardFlow 3: Full 1-level order — child Complete before parent copy, wizard Step 6 staged BEFORE parent submit, zero duplicate addAssignment', async () => {
  const events = [];
  const childCode = 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY';
  const childNew = 'XX_HRA_PERFORMANCE_MGT_WORKER';
  const parentCode = 'PER_EMPLOYEE_ABSTRACT_GSE';
  const parentNew = 'XX_PER_EMPLOYEE_ABSTRACT_GSE';
  const plan = {
    planId: 'plan_wf3',
    status: 'READY',
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    addAlternativePrivilege: false,
    grantingRoleCode: childCode,
    assignedRoleCodes: [parentCode],
    selectedPaths: [{ privilegeRoleCode: childCode, roleCodes: [childCode, parentCode] }],
    approvedEmployeeLogins: ['EMP_1', 'EMP_2'],
    roleCodeMap: { [childCode]: childNew, [parentCode]: parentNew },
    proposedRoles: [
      { originalRoleCode: childCode, originalRoleName: 'Perf Worker', originalRoleType: 'DUTY_ROLE', newRoleCode: childNew, newRoleName: 'XX Perf Worker' },
      { originalRoleCode: parentCode, originalRoleName: 'EmployeeGSE', originalRoleType: 'ABSTRACT_ROLE', newRoleCode: parentNew, newRoleName: 'XX EmployeeGSE' },
    ],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: childCode, newRoleCode: childNew, newRoleName: 'XX Perf Worker' },
      { operation: 'REMOVE_PRIVILEGE', originalRoleCode: childCode, roleCode: childNew, privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV' },
      { operation: 'VERIFY_ROLE', originalRoleCode: childCode, roleCode: childNew, roleName: 'XX Perf Worker', rejectPrivilege: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV' },
      { operation: 'COPY_ROLE', originalRoleCode: parentCode, newRoleCode: parentNew, newRoleName: 'XX EmployeeGSE' },
      { operation: 'REPLACE_CHILD_ROLE', parentOriginalCode: parentCode, parentNewCode: parentNew, removeChildCode: childCode, addChildCode: childNew },
      { operation: 'VERIFY_ROLE', originalRoleCode: parentCode, roleCode: parentNew, roleName: 'XX EmployeeGSE', requiredChildCodes: [childNew], requiredChildOriginalCodes: [childCode] },
      { operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', approved: true, employeeLogin: 'EMP_1', originalAssignedRoleCode: parentCode, newAssignedRoleCode: parentNew },
      { operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', approved: true, employeeLogin: 'EMP_2', originalAssignedRoleCode: parentCode, newAssignedRoleCode: parentNew },
    ],
    assignmentChanges: [
      { employeeLogin: 'EMP_1', originalAssignedRoleCode: parentCode, newAssignedRoleCode: parentNew },
      { employeeLogin: 'EMP_2', originalAssignedRoleCode: parentCode, newAssignedRoleCode: parentNew },
    ],
  };

  const userRoles = {
    EMP_1: new Set([parentCode]),
    EMP_2: new Set([parentCode]),
  };
  let addAssignmentCalls = 0;

  const res = await rpa.executeValidatedHierarchyPlan({
    jobId: 'wf_3',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan,
    approved: true,
    bulkThreshold: 20,
    requireLiveHierarchyCheck: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => {
        events.push('PRIV_SEARCH');
        return { privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: childCode, roleName: 'Perf Worker' };
      },
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      discoverCompleteHierarchyFromUi: async () => ({
        verified: true,
        discoveryStatus: 'PARENTS_FOUND',
        paths: [{ roleCodes: [childCode, parentCode] }],
      }),
      compareBiAndLiveHierarchies: () => ({ complete: true, status: 'COMPLETE' }),
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => (code === childCode || code === parentCode) ? { roleCode: code, roleName: code } : null,
        copyRole: async (orig, _name, next) => { events.push(`COPY:${orig}`); return { roleCode: next, roleName: next }; },
        removePrivilegeFromCurrentRole: async (p) => { events.push(`RM_PRIV:${p}`); },
        replaceChildRoleInCurrentRole: async (oldC, newC) => { events.push(`REPLACE:${oldC}->${newC}`); },
        verifyChildReplacement: async () => true,
        stageUsersInCurrentRole: async (users, op) => {
          events.push(`WIZARD_STAGE:${op.roleCode}:${users.join(',')}`);
          // Simulate Oracle persisting staged users when parent later submits
          return { requestedUsers: users, stagedUsers: [...users], alreadyListedUsers: [], failedUsers: [], totalStaged: users.length, totalFailed: 0 };
        },
        verifyRole: async (code) => {
          events.push(`VERIFY:${code}`);
          if (code === parentNew) {
            userRoles.EMP_1.add(parentNew);
            userRoles.EMP_2.add(parentNew);
          }
          return true;
        },
        hasAssignment: async (u, r) => Boolean(userRoles[u]?.has(r)),
        addAssignment: async (u, r) => { addAssignmentCalls += 1; events.push(`ADD_ASSIGN:${u}:${r}`); userRoles[u].add(r); },
        removeAssignment: async (u, r) => { events.push(`RM_ASSIGN:${u}:${r}`); userRoles[u].delete(r); },
        hasCostedPrivilege: async () => false,
      }),
    },
  });

  assert.equal(res.status, 'COMPLETED');
  assert.equal(addAssignmentCalls, 0, 'must NOT repeat addAssignment/swapRoleOnUser for wizard-staged verified users');
  assert.ok(events.indexOf('PRIV_SEARCH') < events.indexOf(`COPY:${childCode}`), 'privilege search must run first');
  assert.ok(events.indexOf(`VERIFY:${childCode}`) < events.indexOf(`COPY:${parentCode}`), 'child must Complete before parent copy');
  assert.ok(events.indexOf(`REPLACE:${childCode}->${childNew}`) < events.indexOf(`WIZARD_STAGE:${parentNew}:EMP_1,EMP_2`), 'hierarchy replace before wizard staging');
  assert.ok(events.indexOf(`WIZARD_STAGE:${parentNew}:EMP_1,EMP_2`) < events.indexOf(`VERIFY:${parentNew}`), 'wizard Step 6 staging MUST run before parent submit/verify');
  assert.ok(events.indexOf(`VERIFY:${parentNew}`) < events.indexOf(`RM_ASSIGN:EMP_1:${parentCode}`), 'original assignment removed ONLY after parent Complete & persistence check');
  assert.deepEqual([...userRoles.EMP_1], [parentNew]);
  assert.deepEqual([...userRoles.EMP_2], [parentNew]);
});

test('WizardFlow 4: Split rules for 0, 1, 20, 21, and 44 users + bulk runs even when 1 wizard user fails (journal PARTIAL)', async () => {
  const cases = [
    { n: 0, expWiz: 0, expBulk: 0 },
    { n: 1, expWiz: 1, expBulk: 0 },
    { n: 20, expWiz: 20, expBulk: 0 },
    { n: 21, expWiz: 20, expBulk: 1 },
    { n: 44, expWiz: 20, expBulk: 24 },
  ];
  for (const tc of cases) {
    const logins = Array.from({ length: tc.n }, (_, i) => `U_${i + 1}`);
    let stagedCount = 0;
    let bulkUsers = [];
    const parentOrig = 'PER_EMPLOYEE_ABSTRACT_GSE';
    const parentNew = 'XX_PER_EMPLOYEE_ABSTRACT_GSE';
    const plan = {
      planId: `plan_wf4_${tc.n}`,
      status: 'READY',
      privilegeCode: 'COSTED_PRIV',
      grantingRoleCode: parentOrig,
      assignedRoleCodes: [parentOrig],
      selectedPaths: [{ privilegeRoleCode: parentOrig, roleCodes: [parentOrig] }],
      approvedEmployeeLogins: logins,
      roleCodeMap: { [parentOrig]: parentNew },
      proposedRoles: [{ originalRoleCode: parentOrig, originalRoleName: 'P', originalRoleType: 'ABSTRACT_ROLE', newRoleCode: parentNew, newRoleName: 'XX P' }],
      operations: [
        { operation: 'COPY_ROLE', originalRoleCode: parentOrig, newRoleCode: parentNew, newRoleName: 'XX P' },
        { operation: 'REMOVE_PRIVILEGE', originalRoleCode: parentOrig, roleCode: parentNew, privilegeCode: 'COSTED_PRIV' },
        { operation: 'VERIFY_ROLE', originalRoleCode: parentOrig, roleCode: parentNew, roleName: 'XX P' },
        ...logins.map(u => ({ operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', approved: true, employeeLogin: u, originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentNew })),
      ],
      assignmentChanges: logins.map(u => ({ employeeLogin: u, originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentNew })),
    };
    const roleSet = Object.fromEntries(logins.map(u => [u, new Set([parentOrig])]));
    const res = await rpa.executeValidatedHierarchyPlan({
      jobId: `wf4_${tc.n}`,
      podUrl: 'https://demo.oracle.test',
      username: 'u',
      password: 'p',
      plan,
      approved: true,
      bulkThreshold: 20,
      requireLiveHierarchyCheck: false,
      _deps: {
        skipWriteGate: true,
        launchBrowser: async () => makeMockBrowser(),
        loginToOracle: async () => {},
        searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: parentOrig, roleName: 'P' }),
        setShowRolesInHierarchy: async () => {},
        captureProof: async () => null,
        syncBulkUsersAfterRoleSubmit: async ({ roleEmployees }) => {
          bulkUsers = [...roleEmployees];
          return { verifiedAssignedLogins: [...roleEmployees], unresolvedUsers: [], failedAssignUsers: [], failedRevokeUsers: [] };
        },
        createAdapter: () => ({
          proofScreenshots: [],
          findRoleByCode: async (code) => code === parentOrig ? { roleCode: code, roleName: code } : null,
          copyRole: async (_o, _n, next) => ({ roleCode: next, roleName: next }),
          removePrivilegeFromCurrentRole: async () => {},
          stageUsersInCurrentRole: async (users) => {
            stagedCount = users.length;
            // On 44-user case, simulate 1 wizard user failing to confirm bulk STILL runs!
            const failed = tc.n === 44 ? [users[users.length - 1]] : [];
            const staged = users.filter(u => !failed.includes(u));
            for (const u of staged) roleSet[u].add(parentNew);
            return { requestedUsers: users, stagedUsers: staged, alreadyListedUsers: [], failedUsers: failed, totalStaged: staged.length, totalFailed: failed.length };
          },
          verifyRole: async () => true,
          hasAssignment: async (u, r) => Boolean(roleSet[u]?.has(r)),
          addAssignment: async (u, r) => { roleSet[u].add(r); },
          removeAssignment: async (u, r) => { roleSet[u].delete(r); },
          hasCostedPrivilege: async () => false,
        }),
      },
    });
    assert.equal(stagedCount, tc.expWiz, `N=${tc.n}: wizard count must be ${tc.expWiz}`);
    assert.equal(bulkUsers.length, tc.expBulk, `N=${tc.n}: bulk count must be ${tc.expBulk}`);
    if (tc.n === 44) {
      assert.ok(['PARTIAL', 'MANUAL_REVIEW'].includes(res.status), `N=44 with 1 failed wizard user must be PARTIAL/MANUAL_REVIEW (never COMPLETED), got ${res.status}`);
      assert.notEqual(res.status, 'COMPLETED', 'must never report COMPLETED when a wizard user failed');
      assert.equal(roleSet.U_20.has(parentOrig), true, 'failed wizard user must keep original role assignment');
    } else if (tc.n > 0) {
      assert.equal(res.status, 'COMPLETED', `N=${tc.n}: must complete cleanly`);
    }
  }
});

test('WizardFlow 5: Reused verified optimized role skips copyRole/wizard and safely assigns missing approved users', async () => {
  const parentOrig = 'PER_EMPLOYEE_ABSTRACT_GSE';
  const parentNew = 'XX_PER_EMPLOYEE_ABSTRACT_GSE';
  let copyCalls = 0;
  let stageCalls = 0;
  let addCalls = 0;
  const userRoles = { EMP_REUSE: new Set([parentOrig]) };
  const plan = {
    planId: 'plan_wf5',
    status: 'READY',
    privilegeCode: 'COSTED_PRIV',
    grantingRoleCode: parentOrig,
    assignedRoleCodes: [parentOrig],
    selectedPaths: [{ privilegeRoleCode: parentOrig, roleCodes: [parentOrig] }],
    approvedEmployeeLogins: ['EMP_REUSE'],
    roleCodeMap: { [parentOrig]: parentNew },
    proposedRoles: [{ originalRoleCode: parentOrig, originalRoleName: 'P', originalRoleType: 'ABSTRACT_ROLE', newRoleCode: parentNew, newRoleName: 'XX P' }],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: parentOrig, newRoleCode: parentNew, newRoleName: 'XX P' },
      { operation: 'VERIFY_ROLE', originalRoleCode: parentOrig, roleCode: parentNew, roleName: 'XX P' },
      { operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', approved: true, employeeLogin: 'EMP_REUSE', originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentNew },
    ],
    assignmentChanges: [{ employeeLogin: 'EMP_REUSE', originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentNew }],
  };
  const res = await rpa.executeValidatedHierarchyPlan({
    jobId: 'wf_5',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan,
    approved: true,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: parentOrig, roleName: 'P' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => ({ roleCode: code, roleName: code }),
        verifyRoleCopy: async () => true,
        copyRole: async () => { copyCalls += 1; return { roleCode: parentNew, roleName: 'XX P' }; },
        stageUsersInCurrentRole: async () => { stageCalls += 1; return { stagedUsers: [], failedUsers: [] }; },
        verifyRole: async () => true,
        hasAssignment: async (u, r) => Boolean(userRoles[u]?.has(r)),
        addAssignment: async (u, r) => { addCalls += 1; userRoles[u].add(r); },
        removeAssignment: async (u, r) => { userRoles[u].delete(r); },
        hasCostedPrivilege: async () => false,
      }),
    },
  });
  assert.equal(copyCalls, 0, 'reused verified role must NOT copy again');
  assert.equal(stageCalls, 0, 'reused verified role must NOT reopen wizard');
  assert.equal(addCalls, 1, 'missing approved user must still be safely assigned post-reuse');
  assert.equal(res.status, 'COMPLETED');
  assert.deepEqual([...userRoles.EMP_REUSE], [parentNew]);
});

test('WizardFlow 6: Checkpoint resume from PENDING_CREATION preserves wizardAssignments without duplicate copy or duplicate addAssignment', async () => {
  const parentOrig = 'PER_EMPLOYEE_ABSTRACT_GSE';
  const parentNew = 'XX_PER_EMPLOYEE_ABSTRACT_GSE';
  let copyCalls = 0;
  let addCalls = 0;
  const userRoles = { EMP_RESUME: new Set([parentOrig, parentNew]) };
  const plan = {
    planId: 'plan_wf6',
    status: 'READY',
    privilegeCode: 'COSTED_PRIV',
    grantingRoleCode: parentOrig,
    assignedRoleCodes: [parentOrig],
    selectedPaths: [{ privilegeRoleCode: parentOrig, roleCodes: [parentOrig] }],
    approvedEmployeeLogins: ['EMP_RESUME'],
    roleCodeMap: { [parentOrig]: parentNew },
    proposedRoles: [{ originalRoleCode: parentOrig, originalRoleName: 'P', originalRoleType: 'ABSTRACT_ROLE', newRoleCode: parentNew, newRoleName: 'XX P' }],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: parentOrig, newRoleCode: parentNew, newRoleName: 'XX P' },
      { operation: 'VERIFY_ROLE', originalRoleCode: parentOrig, roleCode: parentNew, roleName: 'XX P' },
      { operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', approved: true, employeeLogin: 'EMP_RESUME', originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentNew },
    ],
    assignmentChanges: [{ employeeLogin: 'EMP_RESUME', originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentNew }],
  };
  const resumeJournal = {
    planId: 'plan_wf6',
    jobId: 'wf_6_prev',
    rootJobId: 'wf_6_prev',
    podUrl: 'https://demo.oracle.test',
    status: 'PENDING_CREATION',
    roleCodeMap: { [parentOrig]: parentNew },
    roleNameMap: { [parentOrig]: 'XX P' },
    pendingRoleCreations: {
      [parentNew.toUpperCase()]: { roleCode: parentNew, roleName: 'XX P', originalRoleCode: parentOrig, processId: 279584 },
    },
    wizardAssignments: {
      [parentNew.toUpperCase()]: { roleCode: parentNew, originalRoleCode: parentOrig, requestedUsers: ['EMP_RESUME'], stagedUsers: ['EMP_RESUME'], alreadyListedUsers: [], failedUsers: [], status: 'STAGED_PENDING_COMPLETE' },
    },
    operations: [
      { operationKey: JSON.stringify(['COPY_ROLE', parentOrig, undefined, undefined, undefined, undefined]), operation: 'COPY_ROLE', originalRoleCode: parentOrig, newRoleCode: parentNew, status: 'COMPLETED' },
    ],
  };
  const res = await rpa.executeValidatedHierarchyPlan({
    jobId: 'wf_6_resumed',
    resumedFromJobId: 'wf_6_prev',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan,
    resumeJournal,
    approved: true,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: parentOrig, roleName: 'P' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => ({ roleCode: code, roleName: code }),
        copyRole: async () => { copyCalls += 1; return { roleCode: parentNew, roleName: 'XX P' }; },
        stageUsersInCurrentRole: async () => { throw new Error('must not re-stage on resume'); },
        verifyRole: async () => true,
        hasAssignment: async (u, r) => Boolean(userRoles[u]?.has(r)),
        addAssignment: async (u, r) => { addCalls += 1; userRoles[u].add(r); },
        removeAssignment: async (u, r) => { userRoles[u].delete(r); },
        hasCostedPrivilege: async () => false,
      }),
    },
  });
  assert.equal(copyCalls, 0, 'resume must NOT create a duplicate role');
  assert.equal(addCalls, 0, 'resume must NOT repeat addAssignment for already wizard-staged user');
  assert.equal(res.status, 'COMPLETED');
  assert.deepEqual([...userRoles.EMP_RESUME], [parentNew]);
});

test('GapFix 1: Missing selectedGrantingRoleCode stops immediately without probing unrelated granting roles', async () => {
  const detected = [];
  const res = await rpa.executeOracleRoleRemediation({
    jobId: 'gf_1',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    privilegeToStrip: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    selectedGrantingRoleCode: 'ORA_MISSING_GRANTING_ROLE',
    employees: ['LISA.JONES'],
    hierarchyRows: [],
    approved: true,
    requireLiveDiscovery: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({
        privilegeMatched: true,
        foundInTable: true,
        indirectRelationships: { verified: true },
        roleCode: 'ORA_OTHER_ROLE',
        roleName: 'Other',
        discoveredRoles: [
          { roleCode: 'XX_UNRELATED_ROLE', roleName: 'Unrelated', roleType: 'DUTY_ROLE' },
          { roleCode: 'ORA_OTHER_ROLE', roleName: 'Other', roleType: 'DUTY_ROLE' },
        ],
      }),
      detectRoleType: async (_p, _n, code) => { detected.push(code); return 'DUTY_ROLE'; },
    },
  });
  assert.equal(res.status, 'MANUAL_REVIEW');
  assert.ok(['DISCOVERY_INCOMPLETE', 'DISCOVERY_MISMATCH'].includes(res.discoveryStatus), `expected stop discoveryStatus, got ${res.discoveryStatus}`);
  assert.deepEqual(detected, [], 'must NOT inspect unrelated granting roles when selectedGrantingRoleCode is absent');
});

test('GapFix 2: selectedParentRoleCode is forwarded and restricts parent-type and member discovery exclusively to that parent', async () => {
  let receivedSelectedParent = null;
  const detectTypes = [];
  const memberLookups = [];
  const res = await rpa.executeOracleRoleRemediation({
    jobId: 'gf_2',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    privilegeToStrip: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    selectedGrantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    selectedParentRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE',
    employees: ['LISA.JONES'],
    hierarchyRows: [],
    allowAbstractRoles: true,
    approved: true,
    requireLiveDiscovery: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({
        privilegeMatched: true,
        foundInTable: true,
        indirectRelationships: { verified: true },
        roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        roleName: 'Perf Worker',
        discoveredRoles: [{ roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', roleName: 'Perf Worker', roleType: 'DUTY_ROLE' }],
      }),
      detectRoleType: async (_p, _n, code) => { detectTypes.push(code); return code === 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY' ? 'DUTY_ROLE' : 'ABSTRACT_ROLE'; },
      inspectRoleContentsReadOnly: async () => ({ verified: true, uncertain: false, reasons: [] }),
      discoverCompleteHierarchyFromUi: async (_p, _u, _c, _n, _j, opts) => {
        receivedSelectedParent = opts?.selectedParentRoleCode || '';
        return {
          verified: true,
          discoveryStatus: 'PARENTS_FOUND',
          nodes: [
            { roleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', roleName: 'EmployeeGSE' },
            { roleCode: 'OTHER_IMMEDIATE_PARENT', roleName: 'Other Parent' },
            { roleCode: 'GRANDPARENT_ROLE', roleName: 'Grandparent' },
          ],
          paths: [
            { roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT_GSE', 'GRANDPARENT_ROLE'] },
            { roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'OTHER_IMMEDIATE_PARENT'] },
          ],
        };
      },
      discoverDirectRoleMembersReadOnly: async ({ roleCode }) => {
        memberLookups.push(roleCode);
        return { verified: true, activeDirectUsers: ['LISA.JONES'], suspendedDirectUsers: [], directEmployeeCount: 1 };
      },
    },
  });
  assert.equal(receivedSelectedParent, 'PER_EMPLOYEE_ABSTRACT_GSE', 'must forward selectedParentRoleCode to hierarchy discovery');
  assert.equal(detectTypes.includes('OTHER_IMMEDIATE_PARENT'), false, 'must NOT detect role type on unselected immediate parents');
  assert.equal(detectTypes.includes('GRANDPARENT_ROLE'), false, 'must NOT detect role type on grandparents');
  assert.deepEqual(memberLookups, ['PER_EMPLOYEE_ABSTRACT_GSE'], 'must run member discovery ONLY on the selected immediate parent');
  assert.equal(res.status, 'APPROVAL_REQUIRED');
});

test('GapFix 3: Dashboard employees are NEVER accepted as live membership proof when member discovery fails', async () => {
  let memberCalled = false;
  const res = await rpa.executeOracleRoleRemediation({
    jobId: 'gf_3',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    privilegeToStrip: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    selectedGrantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    selectedParentRoleCode: 'PER_EMPLOYEE_ABSTRACT_GSE',
    employees: ['UPLOADED_ONLY_USER'],
    hierarchyRows: [],
    allowAbstractRoles: true,
    approved: true,
    requireLiveDiscovery: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({
        privilegeMatched: true,
        foundInTable: true,
        indirectRelationships: { verified: true },
        roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
        roleName: 'Perf Worker',
        discoveredRoles: [{ roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', roleName: 'Perf Worker', roleType: 'DUTY_ROLE' }],
      }),
      detectRoleType: async (_p, _n, code) => code === 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY' ? 'DUTY_ROLE' : 'ABSTRACT_ROLE',
      inspectRoleContentsReadOnly: async () => ({ verified: true, uncertain: false, reasons: [] }),
      discoverCompleteHierarchyFromUi: async () => ({
        verified: true,
        discoveryStatus: 'PARENTS_FOUND',
        nodes: [{ roleCode: 'PER_EMPLOYEE_ABSTRACT_GSE', roleName: 'EmployeeGSE' }],
        paths: [{ roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT_GSE'] }],
      }),
      discoverDirectRoleMembersReadOnly: async () => {
        memberCalled = true;
        return { verified: false, activeDirectUsers: [], suspendedDirectUsers: [], directEmployeeCount: 0 };
      },
    },
  });
  assert.equal(memberCalled, true, 'must always verify live Oracle membership even when dashboard employees exist');
  assert.equal(res.status, 'MANUAL_REVIEW');
  assert.equal(res.discoveryStatus, 'DISCOVERY_INCOMPLETE');
  const excl = (res.excludedPaths || []).find(p => p.immediateParentCode === 'PER_EMPLOYEE_ABSTRACT_GSE');
  assert.ok(excl);
  assert.equal(excl.discoveryIncomplete, true);
  assert.deepEqual(excl.effectiveUsers, [], 'uploaded dashboard employees must NOT populate effectiveUsers');
});

test('GapFix 4: Bulk assignment is blocked after critical manualReview failure (never runs on hierarchy/scope/verify error)', async () => {
  const logins = Array.from({ length: 22 }, (_, i) => `BLK_${i + 1}`);
  const parentOrig = 'PER_EMPLOYEE_ABSTRACT_GSE';
  const parentNew = 'XX_PER_EMPLOYEE_ABSTRACT_GSE';
  let bulkCalls = 0;
  const plan = {
    planId: 'plan_gf4',
    status: 'READY',
    privilegeCode: 'COSTED_PRIV',
    grantingRoleCode: parentOrig,
    assignedRoleCodes: [parentOrig],
    selectedPaths: [{ privilegeRoleCode: parentOrig, roleCodes: [parentOrig] }],
    approvedEmployeeLogins: logins,
    roleCodeMap: { [parentOrig]: parentNew },
    proposedRoles: [{ originalRoleCode: parentOrig, originalRoleName: 'P', originalRoleType: 'ABSTRACT_ROLE', newRoleCode: parentNew, newRoleName: 'XX P' }],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: parentOrig, newRoleCode: parentNew, newRoleName: 'XX P' },
      { operation: 'VERIFY_ROLE', originalRoleCode: parentOrig, roleCode: parentNew, roleName: 'XX P' },
      ...logins.map(u => ({ operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', approved: true, employeeLogin: u, originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentNew })),
    ],
    assignmentChanges: logins.map(u => ({ employeeLogin: u, originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentNew })),
  };
  const resumeJournal = {
    planId: 'plan_gf4',
    jobId: 'gf_4_prev',
    rootJobId: 'gf_4_prev',
    podUrl: 'https://demo.oracle.test',
    status: 'PARTIAL',
    roleCodeMap: { [parentOrig]: parentNew },
    manualReview: [{ stage: 'LIVE_HIERARCHY_VERIFY', roleCode: parentOrig, reason: 'Critical hierarchy mismatch.' }],
    operations: [
      { operationKey: JSON.stringify(['COPY_ROLE', parentOrig, undefined, undefined, undefined, undefined]), operation: 'COPY_ROLE', originalRoleCode: parentOrig, newRoleCode: parentNew, status: 'COMPLETED' },
      { operationKey: JSON.stringify(['VERIFY_ROLE', parentOrig, undefined, undefined, undefined, undefined]), operation: 'VERIFY_ROLE', originalRoleCode: parentOrig, roleCode: parentNew, status: 'VERIFIED' },
    ],
  };
  const res = await rpa.executeValidatedHierarchyPlan({
    jobId: 'gf_4',
    resumedFromJobId: 'gf_4_prev',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan,
    resumeJournal,
    approved: true,
    bulkThreshold: 20,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: parentOrig, roleName: 'P' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      syncBulkUsersAfterRoleSubmit: async () => { bulkCalls += 1; return { verifiedAssignedLogins: [] }; },
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => ({ roleCode: code, roleName: code }),
        verifyRole: async () => true,
        hasAssignment: async () => true,
        addAssignment: async () => {},
        removeAssignment: async () => {},
        hasCostedPrivilege: async () => false,
      }),
    },
  });
  assert.equal(bulkCalls, 0, 'bulk assignment MUST NOT run when journal.manualReview contains a critical failure');
  assert.notEqual(res.status, 'COMPLETED');
});

test('FreshStart 1: freshStart=true NEVER reuses an existing optimized role — generates unique _01 suffix and copies fresh', async () => {
  const childOrig = 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY';
  const childProposed = 'XX_HRA_PERFORMANCE_MGT_WORKER';
  const parentOrig = 'PER_EMPLOYEE_ABSTRACT_GSE';
  const parentProposed = 'XX_PER_EMPLOYEE_ABSTRACT_GSE';
  const copiedPairs = [];
  let verifyCopyCalls = 0;

  const plan = {
    planId: 'plan_fs_1',
    status: 'READY',
    privilegeCode: 'COSTED_PRIV',
    addAlternativePrivilege: false,
    grantingRoleCode: childOrig,
    assignedRoleCodes: [parentOrig],
    selectedPaths: [{ privilegeRoleCode: childOrig, roleCodes: [childOrig, parentOrig] }],
    approvedEmployeeLogins: ['EMP_FS'],
    roleCodeMap: { [childOrig]: childProposed, [parentOrig]: parentProposed },
    proposedRoles: [
      { originalRoleCode: childOrig, originalRoleName: 'Perf Worker', originalRoleType: 'DUTY_ROLE', newRoleCode: childProposed, newRoleName: 'XX Perf Worker' },
      { originalRoleCode: parentOrig, originalRoleName: 'EmployeeGSE', originalRoleType: 'ABSTRACT_ROLE', newRoleCode: parentProposed, newRoleName: 'XX EmployeeGSE' },
    ],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: childOrig, newRoleCode: childProposed, newRoleName: 'XX Perf Worker' },
      { operation: 'REMOVE_PRIVILEGE', originalRoleCode: childOrig, roleCode: childProposed, privilegeCode: 'COSTED_PRIV' },
      { operation: 'VERIFY_ROLE', originalRoleCode: childOrig, roleCode: childProposed, roleName: 'XX Perf Worker' },
      { operation: 'COPY_ROLE', originalRoleCode: parentOrig, newRoleCode: parentProposed, newRoleName: 'XX EmployeeGSE' },
      { operation: 'REPLACE_CHILD_ROLE', parentOriginalCode: parentOrig, parentNewCode: parentProposed, removeChildCode: childOrig, addChildCode: childProposed },
      { operation: 'VERIFY_ROLE', originalRoleCode: parentOrig, roleCode: parentProposed, roleName: 'XX EmployeeGSE', requiredChildOriginalCodes: [childOrig], requiredChildCodes: [childProposed] },
      { operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', approved: true, employeeLogin: 'EMP_FS', originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentProposed },
    ],
    assignmentChanges: [{ employeeLogin: 'EMP_FS', originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentProposed }],
  };

  const existingCodes = new Set([childProposed, parentProposed, childOrig, parentOrig]);
  const userRoles = { EMP_FS: new Set([parentOrig]) };
  const res = await rpa.executeValidatedHierarchyPlan({
    jobId: 'fs_1',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan,
    approved: true,
    freshStart: true,
    allowRoleReuse: false,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: childOrig, roleName: 'Perf Worker' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => existingCodes.has(code) ? { roleCode: code, roleName: code } : null,
        verifyRoleCopy: async () => { verifyCopyCalls += 1; return true; },
        copyRole: async (orig, _name, targetCode) => {
          copiedPairs.push([orig, targetCode]);
          existingCodes.add(targetCode);
          return { roleCode: targetCode, roleName: targetCode };
        },
        removePrivilegeFromCurrentRole: async () => {},
        replaceChildRoleInCurrentRole: async () => {},
        verifyChildReplacement: async () => true,
        stageUsersInCurrentRole: async (users) => ({ requestedUsers: users, stagedUsers: [...users], alreadyListedUsers: [], failedUsers: [], totalStaged: users.length, totalFailed: 0 }),
        verifyRole: async (code) => { if (code.startsWith('XX_PER_')) userRoles.EMP_FS.add(code); return true; },
        hasAssignment: async (u, r) => Boolean(userRoles[u]?.has(r)),
        addAssignment: async (u, r) => { userRoles[u].add(r); },
        removeAssignment: async (u, r) => { userRoles[u].delete(r); },
        hasCostedPrivilege: async () => false,
      }),
    },
  });
  assert.equal(verifyCopyCalls, 0, 'freshStart MUST NEVER attempt to reuse previously created optimized roles');
  assert.equal(copiedPairs.length, 2, 'must copy both child and parent fresh');
  assert.notEqual(copiedPairs[0][1], childProposed, 'must generate unique suffix for conflicting child code');
  assert.match(copiedPairs[0][1], /^XX_[A-Z0-9_]+_\d{5}$/);
  assert.ok(copiedPairs[0][1].length <= 30, 'child code must obey Oracle 30-char limit');
  assert.notEqual(copiedPairs[1][1], parentProposed, 'must generate unique suffix for conflicting parent code');
  assert.match(copiedPairs[1][1], /^XX_[A-Z0-9_]+_\d{5}$/);
  assert.ok(copiedPairs[1][1].length <= 30, 'parent code must obey Oracle 30-char limit');
  assert.equal(res.status, 'COMPLETED');
});

test('FreshStart 2: freshStart=true ignores supplied resumeJournal and executes cleanly from scratch', async () => {
  const orig = 'PER_EMPLOYEE_ABSTRACT_GSE';
  const proposed = 'XX_PER_EMPLOYEE_ABSTRACT_GSE';
  let copyCalls = 0;
  const userRoles = { EMP_FS2: new Set([orig]) };
  const plan = {
    planId: 'plan_fs_2',
    status: 'READY',
    privilegeCode: 'COSTED_PRIV',
    grantingRoleCode: orig,
    assignedRoleCodes: [orig],
    selectedPaths: [{ privilegeRoleCode: orig, roleCodes: [orig] }],
    approvedEmployeeLogins: ['EMP_FS2'],
    roleCodeMap: { [orig]: proposed },
    proposedRoles: [{ originalRoleCode: orig, originalRoleName: 'P', originalRoleType: 'ABSTRACT_ROLE', newRoleCode: proposed, newRoleName: 'XX P' }],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: orig, newRoleCode: proposed, newRoleName: 'XX P' },
      { operation: 'VERIFY_ROLE', originalRoleCode: orig, roleCode: proposed, roleName: 'XX P' },
      { operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', approved: true, employeeLogin: 'EMP_FS2', originalAssignedRoleCode: orig, newAssignedRoleCode: proposed },
    ],
    assignmentChanges: [{ employeeLogin: 'EMP_FS2', originalAssignedRoleCode: orig, newAssignedRoleCode: proposed }],
  };
  const staleJournal = {
    planId: 'plan_fs_2',
    jobId: 'old_job',
    rootJobId: 'old_job',
    podUrl: 'https://demo.oracle.test',
    status: 'PENDING_CREATION',
    roleCodeMap: { [orig]: proposed },
    pendingRoleCreations: { [proposed]: { roleCode: proposed, originalRoleCode: orig, processId: 279999 } },
    operations: [{ operationKey: JSON.stringify(['COPY_ROLE', orig, undefined, undefined, undefined, undefined]), operation: 'COPY_ROLE', originalRoleCode: orig, newRoleCode: proposed, status: 'COMPLETED' }],
  };
  const res = await rpa.executeValidatedHierarchyPlan({
    jobId: 'fs_2_new',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan,
    resumeJournal: staleJournal,
    freshStart: true,
    allowRoleReuse: false,
    approved: true,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: orig, roleName: 'P' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => code === orig ? { roleCode: code, roleName: code } : null,
        copyRole: async (_o, _n, next) => { copyCalls += 1; return { roleCode: next, roleName: next }; },
        stageUsersInCurrentRole: async (users, op) => { userRoles.EMP_FS2.add(op?.roleCode || proposed); return { requestedUsers: users, stagedUsers: [...users], alreadyListedUsers: [], failedUsers: [], totalStaged: 1, totalFailed: 0 }; },
        verifyRole: async () => true,
        hasAssignment: async (u, r) => Boolean(userRoles[u]?.has(r)),
        addAssignment: async (u, r) => { userRoles[u].add(r); },
        removeAssignment: async (u, r) => { userRoles[u].delete(r); },
        hasCostedPrivilege: async () => false,
      }),
    },
  });
  assert.equal(copyCalls, 1, 'freshStart MUST ignore stale PENDING_CREATION journal and copy fresh');
  assert.equal(res.freshStart, true);
  assert.equal(res.status, 'COMPLETED');
});

test('FreshStart 3: Invalid/duty-role alternative privilege stops BEFORE copying when strict, and skips cleanly in optional mode', async () => {
  const dutyReject = await rpa.verifyAlternativePrivilegeCandidate({ alternativeCode: 'ORA_PER_EMPLOYEE_DUTY' });
  assert.equal(dutyReject.verified, false, 'must reject unverified candidate');

  // Strict opt-in (allowStripWithoutAlternative: false) blocks before copying
  let strictCopyCalls = 0;
  const strictRes = await rpa.executeOracleRoleRemediation({
    jobId: 'fs_3_bad_alt_strict',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    privilegeToStrip: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    selectedGrantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    addAlternativePrivilege: true,
    allowStripWithoutAlternative: false,
    replacementPrivilege: 'ORA_FAKE_UNVERIFIED_PRIV',
    employees: ['EMP_1'],
    hierarchyRows: [],
    approved: true,
    freshStart: true,
    allowRoleReuse: false,
    requireLiveDiscovery: true,
    _deps: {
      skipWriteGate: true,
      verifyAlternativePrivilege: async () => ({ verified: false, objectType: 'UNKNOWN', reason: 'Not found in Oracle' }),
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      createAdapter: () => ({ proofScreenshots: [], copyRole: async () => { strictCopyCalls += 1; } }),
    },
  });
  assert.equal(strictCopyCalls, 0, 'strict mode must NOT copy any role when alternative fails verification');
  assert.equal(strictRes.status, 'MANUAL_REVIEW');
  assert.equal(strictRes.discoveryStatus, 'ALTERNATIVE_PRIVILEGE_UNVERIFIED');

  // Default optional-alternative mode skips unverified alternative and continues discovery/remediation!
  let privSearchRan = false;
  const optRes = await rpa.executeOracleRoleRemediation({
    jobId: 'fs_3_bad_alt_optional',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    privilegeToStrip: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    selectedGrantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    addAlternativePrivilege: true,
    replacementPrivilege: 'ORA_FAKE_UNVERIFIED_PRIV',
    employees: ['EMP_1'],
    hierarchyRows: [],
    approved: true,
    freshStart: true,
    allowRoleReuse: false,
    requireLiveDiscovery: true,
    _deps: {
      skipWriteGate: true,
      verifyAlternativePrivilege: async () => ({ verified: false, objectType: 'UNKNOWN', reason: 'Not found in Oracle' }),
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => {
        privSearchRan = true;
        return { privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', roleName: 'Perf Worker' };
      },
      detectRoleType: async () => 'DUTY_ROLE',
      inspectRoleContentsReadOnly: async () => ({ verified: true, uncertain: false, reasons: [] }),
      discoverCompleteHierarchyFromUi: async () => ({ verified: true, discoveryStatus: 'NO_PARENTS_CONFIRMED', nodes: [], paths: [{ roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY'] }] }),
      discoverDirectRoleMembersReadOnly: async () => ({ verified: true, activeDirectUsers: ['EMP_1'], suspendedDirectUsers: [], directEmployeeCount: 1 }),
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (c) => c === 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY' ? { roleCode: c, roleName: c } : null,
        copyRole: async (_o, _n, next) => ({ roleCode: next, roleName: next }),
        removePrivilegeFromCurrentRole: async () => {},
        addPrivilegeToCurrentRole: async () => { throw new Error('must NOT attempt to add unverified alternative privilege'); },
        stageUsersInCurrentRole: async (users) => ({ requestedUsers: users, stagedUsers: [...users], alreadyListedUsers: [], failedUsers: [], totalStaged: 1, totalFailed: 0 }),
        verifyRole: async () => true,
        hasAssignment: async () => true,
        removeAssignment: async () => {},
        hasCostedPrivilege: async () => false,
      }),
    },
  });
  assert.equal(privSearchRan, true, 'optional mode MUST continue past unverified alternative into discovery');
  assert.notEqual(optRes.discoveryStatus, 'ALTERNATIVE_PRIVILEGE_UNVERIFIED');
});

test('OptionalAlt 1: EssentialExecutionSteps exposes all four exact alternative privilege statuses', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/EssentialExecutionSteps.tsx'), 'utf8');
  assert.ok(src.includes('Alternative privilege added'));
  assert.ok(src.includes('Alternative privilege skipped — unavailable'));
  assert.ok(src.includes('Alternative privilege skipped — verification unavailable'));
  assert.ok(src.includes('Alternative privilege skipped — not selected'));
});

test('LiveAltWire 1: createCacheLicenseEligibilityEvaluator requires explicit free classification (never assumes absence=free) and passes live probePage', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpCache = path.join(os.tmpdir(), `lic_cache_${Date.now()}.json`);
  fs.writeFileSync(tmpCache, JSON.stringify({
    services: [{ privileges: [{ name: 'HRA_COSTED_PRIV' }] }],
    freePrivileges: [{ code: 'HRA_VERIFIED_FREE_PRIV', isFree: true }],
  }));
  try {
    const evalFn = rpa.createCacheLicenseEligibilityEvaluator(tmpCache);
    const paid = await evalFn('HRA_COSTED_PRIV');
    assert.equal(paid.verified, true);
    assert.equal(paid.licenseEligible, false, 'costed privilege must NOT be marked eligible');

    const unknown = await evalFn('HRA_ABSENT_UNKNOWN_PRIV');
    assert.equal(unknown.verified, false, 'absence from incomplete costed catalog MUST NOT prove a privilege is free');
    assert.equal(unknown.licenseEligible, false);

    const free = await evalFn('HRA_VERIFIED_FREE_PRIV');
    assert.equal(free.verified, true);
    assert.equal(free.licenseEligible, true, 'explicitly classified free privilege confirmed eligible');
  } finally {
    fs.unlinkSync(tmpCache);
  }
  const rpaSrc = fs.readFileSync(path.join(__dirname, '../services/oracleSecurityRpa.js'), 'utf8');
  assert.ok(rpaSrc.includes('page: probePage,'), 'production alternative verifier must receive live authenticated probePage');
  assert.ok(rpaSrc.includes('createCacheLicenseEligibilityEvaluator()'), 'production alternative verifier must use real license eligibility evaluator');
  // Verify costed privilege discovery runs BEFORE alternative privilege verification in probeBrowser!
  const privIdx = rpaSrc.indexOf('const privDisc = await dPrivSearch(probePage, privilegeToStrip');
  const altIdx = rpaSrc.indexOf('if (shouldAddAlt && !altVerifiedInSession)', privIdx);
  assert.ok(privIdx > 0 && altIdx > privIdx, 'alternative privilege verification MUST run AFTER mandatory costed privilege discovery');
});

test('LiveAltWire 2: Uploaded-hierarchy flow verifies optional alternative AFTER costed discovery and skips unverified alternative without blocking', async () => {
  const events = [];
  const orig = 'JOB_ORIG_LA2';
  const proposed = 'XX_JOB_ORIG_LA2';
  const plan = {
    planId: 'plan_la_2',
    status: 'READY',
    privilegeCode: 'COSTED_PRIV',
    addAlternativePrivilege: true,
    alternativePrivilege: 'UNVERIFIED_ALT_PRIV',
    grantingRoleCode: orig,
    assignedRoleCodes: [orig],
    selectedPaths: [{ privilegeRoleCode: orig, roleCodes: [orig] }],
    approvedEmployeeLogins: [],
    roleCodeMap: { [orig]: proposed },
    proposedRoles: [{ originalRoleCode: orig, originalRoleName: 'Job', originalRoleType: 'JOB_ROLE', newRoleCode: proposed, newRoleName: 'XX Job' }],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: orig, newRoleCode: proposed, newRoleName: 'XX Job' },
      { operation: 'REMOVE_PRIVILEGE', originalRoleCode: orig, roleCode: proposed, privilegeCode: 'COSTED_PRIV' },
      { operation: 'ADD_PRIVILEGE', originalRoleCode: orig, roleCode: proposed, privilegeCode: 'UNVERIFIED_ALT_PRIV' },
      { operation: 'VERIFY_ROLE', originalRoleCode: orig, roleCode: proposed, roleName: 'XX Job' },
    ],
    assignmentChanges: [],
  };
  let addPrivCalled = false;
  const res = await rpa.executeValidatedHierarchyPlan({
    jobId: 'la_2',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan,
    approved: true,
    freshStart: true,
    allowRoleReuse: false,
    requireLiveHierarchyCheck: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async (_p, code) => {
        events.push(`COSTED_SEARCH:${code}`);
        return { privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: orig, roleName: 'Job' };
      },
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      discoverCompleteHierarchyFromUi: async () => ({ verified: true, discoveryStatus: 'NO_PARENTS_CONFIRMED', paths: [{ roleCodes: [orig] }] }),
      compareBiAndLiveHierarchies: () => ({ complete: true, status: 'COMPLETE' }),
      verifyAlternativePrivilege: async (code) => {
        events.push(`ALT_VERIFY:${code}`);
        return { verified: false, objectType: 'UNVERIFIED', reason: 'No reliable licensing classification evidence.' };
      },
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (c) => c === orig ? { roleCode: c, roleName: c } : null,
        copyRole: async (_o, _n, next) => { events.push(`COPY:${next}`); return { roleCode: next, roleName: next }; },
        removePrivilegeFromCurrentRole: async () => { events.push('RM_COSTED'); },
        addPrivilegeToCurrentRole: async () => { addPrivCalled = true; },
        verifyRole: async () => { events.push('VERIFY'); return true; },
      }),
    },
  });
  assert.equal(addPrivCalled, false, 'must NOT add unverified alternative privilege');
  assert.ok(events.indexOf('COSTED_SEARCH:COSTED_PRIV') < events.indexOf('ALT_VERIFY:UNVERIFIED_ALT_PRIV'), 'costed privilege MUST be searched BEFORE alternative verification');
  const copyIdx = events.findIndex(e => e.startsWith('COPY:XX_'));
  assert.ok(copyIdx >= 0, 'COPY event must occur for newly generated XX_ role');
  assert.ok(events.indexOf('ALT_VERIFY:UNVERIFIED_ALT_PRIV') < copyIdx, 'alternative verification MUST happen BEFORE role copying');
  assert.equal(res.status, 'COMPLETED', 'optional unverified alternative must NOT block approved strip-only remediation');
});

test('FreshStart 4: Approved alternative skipped by Oracle stops in MANUAL_REVIEW (never silently skipped)', async () => {
  const orig = 'JOB_ORIG_FS4';
  const proposed = 'XX_JOB_ORIG_FS4';
  const plan = {
    planId: 'plan_fs_4',
    status: 'READY',
    privilegeCode: 'COSTED_PRIV',
    addAlternativePrivilege: true,
    alternativePrivilege: 'APPROVED_ALT_PRIV',
    grantingRoleCode: orig,
    assignedRoleCodes: [orig],
    selectedPaths: [{ privilegeRoleCode: orig, roleCodes: [orig] }],
    approvedEmployeeLogins: [],
    roleCodeMap: { [orig]: proposed },
    proposedRoles: [{ originalRoleCode: orig, originalRoleName: 'Job', originalRoleType: 'JOB_ROLE', newRoleCode: proposed, newRoleName: 'XX Job' }],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: orig, newRoleCode: proposed, newRoleName: 'XX Job' },
      { operation: 'REMOVE_PRIVILEGE', originalRoleCode: orig, roleCode: proposed, privilegeCode: 'COSTED_PRIV' },
      { operation: 'ADD_PRIVILEGE', originalRoleCode: orig, roleCode: proposed, privilegeCode: 'APPROVED_ALT_PRIV' },
      { operation: 'VERIFY_ROLE', originalRoleCode: orig, roleCode: proposed, roleName: 'XX Job' },
    ],
    assignmentChanges: [],
  };
  const res = await rpa.executeValidatedHierarchyPlan({
    jobId: 'fs_4',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan,
    approved: true,
    freshStart: true,
    allowRoleReuse: false,
    requireApprovedAlternative: true,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: orig, roleName: 'Job' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => code === orig ? { roleCode: code, roleName: code } : null,
        copyRole: async (_o, _n, next) => ({ roleCode: next, roleName: next }),
        removePrivilegeFromCurrentRole: async () => {},
        addPrivilegeToCurrentRole: async () => ({ added: false, skipped: true, reason: 'Privilege not found in Oracle UI' }),
        verifyRole: async () => true,
      }),
    },
  });
  assert.equal(res.status, 'MANUAL_REVIEW');
  assert.match(String(res.error || ''), /APPROVED_ALT_PRIV|not found/i);
});

test('FreshStart 5: Remediation UI removes Resume From Checkpoint, always displays AI Method 2 recommendation, and sends freshStart=true', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const remSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/RemediationModal.tsx'), 'utf8');
  const hierSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/HierarchyRemediationModal.tsx'), 'utf8');
  const resSrc = fs.readFileSync(path.join(__dirname, '../../frontend/src/pages/ResultsPage.tsx'), 'utf8');

  assert.equal(remSrc.includes('>Resume From Checkpoint<') || remSrc.includes('\n                          Resume From Checkpoint\n'), false, 'RemediationModal must remove Resume From Checkpoint button');
  assert.equal(hierSrc.includes('\n                      Resume From Checkpoint\n'), false, 'HierarchyRemediationModal must remove Resume From Checkpoint button');
  assert.ok(remSrc.includes('freshStart: true'), 'RemediationModal must send freshStart: true');
  assert.ok(remSrc.includes('allowRoleReuse: false'), 'RemediationModal must send allowRoleReuse: false');
  assert.ok(remSrc.includes('AI Method 2 recommended:'), 'RemediationModal must display AI Method 2 recommendation even when unchecked');
  assert.ok(resSrc.includes('recommendedAlternativePrivilege={remediationTarget.recommendedAlternativePrivilege}'), 'ResultsPage must pass AI Method 2 recommendation to RemediationModal');
});

test('VerifyAlt 1: verifyAlternativePrivilegeCandidate fails closed without real Oracle verifier or explicit licenseEligible=true', async () => {
  // Missing verifyFn MUST fail closed (never returns verified:true or licenseEligible:true!)
  const noFn = await rpa.verifyAlternativePrivilegeCandidate({ alternativeCode: 'HRA_VIEW_PERFORMANCE_PRIV' });
  assert.equal(noFn.verified, false);
  assert.equal(noFn.licenseEligible, false);

  // Missing explicit objectType MUST fail closed
  const noType = await rpa.verifyAlternativePrivilegeCandidate({
    alternativeCode: 'HRA_VIEW_PERFORMANCE_PRIV',
    verifyFn: async (code) => ({ verified: true, code, licenseEligible: true }),
  });
  assert.equal(noType.verified, false);

  // Non-privilege objectType (DUTY_ROLE) MUST fail closed regardless of privilege-looking code
  const dutyType = await rpa.verifyAlternativePrivilegeCandidate({
    alternativeCode: 'HRA_LOOKS_LIKE_PRIV',
    verifyFn: async (code) => ({ verified: true, code, objectType: 'DUTY_ROLE', licenseEligible: true }),
  });
  assert.equal(dutyType.verified, false);

  // Missing explicit licenseEligible=true MUST fail closed
  const noElig = await rpa.verifyAlternativePrivilegeCandidate({
    alternativeCode: 'HRA_VIEW_PERFORMANCE_PRIV',
    verifyFn: async (code) => ({ verified: true, code, objectType: 'FUNCTION_PRIVILEGE' }),
  });
  assert.equal(noElig.verified, false);
  assert.equal(noElig.licenseEligible, false);

  // Code mismatch MUST fail closed
  const mismatch = await rpa.verifyAlternativePrivilegeCandidate({
    alternativeCode: 'HRA_VIEW_PERFORMANCE_PRIV',
    verifyFn: async () => ({ verified: true, code: 'DIFFERENT_PRIV', objectType: 'FUNCTION_PRIVILEGE', licenseEligible: true }),
  });
  assert.equal(mismatch.verified, false);

  // Full verified functional privilege + exact code + licenseEligible=true MUST pass
  const ok = await rpa.verifyAlternativePrivilegeCandidate({
    alternativeCode: 'HRA_VIEW_PERFORMANCE_PRIV',
    verifyFn: async (code) => ({ verified: true, code, objectType: 'FUNCTION_PRIVILEGE', licenseEligible: true }),
  });
  assert.equal(ok.verified, true);
  assert.equal(ok.objectType, 'FUNCTION_PRIVILEGE');
  assert.equal(ok.licenseEligible, true);
});

test('FreshJournalRef 1: freshStart=true cannot inherit old role mappings or skip mandatory hierarchy discovery from resumeJournal', async () => {
  const childOrig = 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY';
  const childNew = 'XX_HRA_PERFORMANCE_MGT_WORKER';
  const parentOrig = 'PER_EMPLOYEE_ABSTRACT_GSE';
  const parentNew = 'XX_PER_EMPLOYEE_ABSTRACT_GSE';
  let discoverHierCalled = false;
  const plan = {
    planId: 'plan_fjr_1',
    status: 'READY',
    privilegeCode: 'COSTED_PRIV',
    grantingRoleCode: childOrig,
    assignedRoleCodes: [parentOrig],
    selectedPaths: [{ privilegeRoleCode: childOrig, roleCodes: [childOrig, parentOrig] }],
    approvedEmployeeLogins: [],
    roleCodeMap: { [childOrig]: childNew, [parentOrig]: parentNew },
    proposedRoles: [
      { originalRoleCode: childOrig, originalRoleName: 'Perf Worker', originalRoleType: 'DUTY_ROLE', newRoleCode: childNew, newRoleName: 'XX Perf Worker' },
      { originalRoleCode: parentOrig, originalRoleName: 'EmployeeGSE', originalRoleType: 'ABSTRACT_ROLE', newRoleCode: parentNew, newRoleName: 'XX EmployeeGSE' },
    ],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: childOrig, newRoleCode: childNew, newRoleName: 'XX Perf Worker' },
      { operation: 'VERIFY_ROLE', originalRoleCode: childOrig, roleCode: childNew, roleName: 'XX Perf Worker' },
    ],
    assignmentChanges: [],
  };
  const oldJournal = {
    planId: 'plan_fjr_1',
    jobId: 'old_fjr',
    rootJobId: 'old_fjr',
    podUrl: 'https://demo.oracle.test',
    roleCodeMap: { [childOrig]: 'XX_STALE_OLD_MAPPING' },
    pendingRoleCreations: { XX_STALE_OLD_MAPPING: { roleCode: 'XX_STALE_OLD_MAPPING', originalRoleCode: childOrig, processId: 12345 } },
    operations: [{ operation: 'VERIFY_ROLE', originalRoleCode: childOrig, status: 'VERIFIED' }],
  };
  const res = await rpa.executeValidatedHierarchyPlan({
    jobId: 'fjr_fresh',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan,
    resumeJournal: oldJournal,
    freshStart: true,
    allowRoleReuse: false,
    approved: true,
    requireLiveHierarchyCheck: true,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: childOrig, roleName: 'Perf Worker' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      discoverCompleteHierarchyFromUi: async () => {
        discoverHierCalled = true;
        return { verified: true, discoveryStatus: 'PARENTS_FOUND', paths: [{ roleCodes: [childOrig, parentOrig] }] };
      },
      compareBiAndLiveHierarchies: () => ({ complete: true, status: 'COMPLETE' }),
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => code === childOrig ? { roleCode: code, roleName: code } : null,
        copyRole: async (_o, _n, next) => ({ roleCode: next, roleName: next }),
        verifyRole: async () => true,
      }),
    },
  });
  assert.equal(discoverHierCalled, true, 'freshStart MUST NOT skip mandatory live hierarchy discovery because of stale resumeJournal');
  assert.match(res.roleCodeMap[childOrig], /^XX_[A-Z0-9_]+_\d{5}$/, 'freshStart MUST generate unique run-specific numeric suffix');
  assert.ok(res.roleCodeMap[childOrig].length <= 30, 'generated code must obey Oracle 30-char limit');
  assert.notEqual(res.roleCodeMap[childOrig], 'XX_STALE_OLD_MAPPING');
});

test('SkipVerify 1: Runtime alternative skip (with dynamic child rename) clears requirePrivilege, verifies child removal + retained privs, copies parent, and preserves strict/uncertain fail-closed checks', async () => {
  const childOrig = 'ORA_HRA_PERF_WORKER_DUTY';
  const childProposed = 'XX_HRA_PERF_WORKER_DUTY';
  const childRenamed = 'XX_HRA_PERF_WORKER_DUTY_01';
  const parentOrig = 'PER_EMPLOYEE_ABSTRACT';
  const parentNew = 'XX_PER_EMPLOYEE_ABSTRACT';
  const costedPriv = 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV';
  const retainedPriv = 'HRA_VIEW_GOAL_PRIV';
  const altPriv = 'OPT_ALT_PRIV';

  const makePlan = (id) => ({
    planId: id,
    status: 'READY',
    privilegeCode: costedPriv,
    addAlternativePrivilege: true,
    alternativePrivilege: altPriv,
    grantingRoleCode: childOrig,
    assignedRoleCodes: [parentOrig],
    selectedPaths: [{ privilegeRoleCode: childOrig, roleCodes: [childOrig, parentOrig] }],
    approvedEmployeeLogins: [],
    roleCodeMap: { [childOrig]: childProposed, [parentOrig]: parentNew },
    proposedRoles: [
      { originalRoleCode: childOrig, originalRoleName: 'Perf Worker', originalRoleType: 'DUTY_ROLE', newRoleCode: childProposed, newRoleName: 'XX Perf Worker' },
      { originalRoleCode: parentOrig, originalRoleName: 'Employee Abstract', originalRoleType: 'ABSTRACT_ROLE', newRoleCode: parentNew, newRoleName: 'XX Employee Abstract' },
    ],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: childOrig, newRoleCode: childProposed, newRoleName: 'XX Perf Worker' },
      { operation: 'REMOVE_PRIVILEGE', originalRoleCode: childOrig, roleCode: childProposed, privilegeCode: costedPriv },
      { operation: 'ADD_PRIVILEGE', originalRoleCode: childOrig, roleCode: childProposed, privilegeCode: altPriv },
      { operation: 'VERIFY_ROLE', originalRoleCode: childOrig, roleCode: childProposed, roleName: 'XX Perf Worker', rejectPrivilege: costedPriv, requirePrivilege: altPriv },
      { operation: 'COPY_ROLE', originalRoleCode: parentOrig, newRoleCode: parentNew, newRoleName: 'XX Employee Abstract' },
      { operation: 'REPLACE_CHILD_ROLE', parentOriginalCode: parentOrig, parentNewCode: parentNew, removeChildCode: childOrig, addChildCode: childProposed },
      { operation: 'VERIFY_ROLE', originalRoleCode: parentOrig, roleCode: parentNew, roleName: 'XX Employee Abstract', requiredChildOriginalCodes: [childOrig], requiredChildCodes: [childProposed] },
    ],
    assignmentChanges: [],
  });

  // Case A: Strip-only approved + runtime skip + conflict rename -> verifies costed removed & retained kept, then copies parent!
  const callsA = [];
  const privsA = new Map([[childOrig, new Set([costedPriv, retainedPriv])]]);
  const childrenA = new Map([[parentOrig, new Set([childOrig])]]);
  let activeRoleA = null;
  const resA = await rpa.executeValidatedHierarchyPlan({
    jobId: 'sv_skip_ok',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan: makePlan('plan_sv_skip_ok'),
    approved: true,
    freshStart: true,
    allowRoleReuse: false,
    allowStripWithoutAlternative: true,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: childOrig, roleName: 'Perf Worker' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      verifyAlternativePrivilege: async (code) => ({ verified: true, exists: true, objectType: 'FUNCTION_PRIVILEGE', licenseEligible: true, code }),
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => (code === childOrig || code === parentOrig || code === childProposed) ? { roleCode: code, roleName: code } : null,
        copyRole: async (orig, _n, next) => {
          callsA.push({ fn: 'copyRole', orig, next });
          assert.equal(orig.startsWith('XX_'), false, 'copyRole MUST always search exact original granting/parent role, never XX_ conflict role');
          const actual = orig === childOrig ? childRenamed : next;
          activeRoleA = actual;
          privsA.set(actual, new Set(privsA.get(orig) || []));
          childrenA.set(actual, new Set(childrenA.get(orig) || []));
          return { roleCode: actual, roleName: actual };
        },
        removePrivilegeFromCurrentRole: async (priv) => {
          privsA.get(activeRoleA)?.delete(priv);
        },
        addPrivilegeToCurrentRole: async () => ({
          added: false,
          skipped: true,
          unavailable: true,
          reason: `Alternative privilege "${altPriv}" not available in Oracle wizard.`,
        }),
        replaceChildRoleInCurrentRole: async (rem, add) => {
          callsA.push({ fn: 'replaceChild', rem, add });
          childrenA.get(activeRoleA)?.delete(rem);
          childrenA.get(activeRoleA)?.add(add);
        },
        verifyChildReplacement: async (pCode, rem, add) => childrenA.get(pCode)?.has(add) && !childrenA.get(pCode)?.has(rem),
        verifyRole: async (rc, op) => {
          callsA.push({ fn: 'verifyRole', rc, requirePrivilege: op.requirePrivilege, rejectPrivilege: op.rejectPrivilege, skippedPrivileges: op.skippedPrivileges || [] });
          if (op.rejectPrivilege && privsA.get(rc)?.has(op.rejectPrivilege)) {
            return { verified: false, reason: `Costed privilege ${op.rejectPrivilege} still present` };
          }
          if (op.requirePrivilege && !privsA.get(rc)?.has(op.requirePrivilege)) {
            return { verified: false, reason: `Alternative privilege ${op.requirePrivilege} missing` };
          }
          if (rc === childRenamed) {
            assert.equal(privsA.get(rc)?.has(retainedPriv), true, 'Retained privilege must remain intact');
          }
          return { verified: true, status: 'COMPLETE', processId: 290001 };
        },
      }),
    },
  });

  assert.equal(resA.status, 'COMPLETED', `Expected COMPLETED after optional skip, got ${resA.status}: ${resA.error || ''}`);
  const childVerifyA = callsA.find(c => c.fn === 'verifyRole' && c.rc === childRenamed);
  assert.ok(childVerifyA, 'Child role verification must run for actual conflict-renamed code');
  assert.equal(childVerifyA.requirePrivilege, null, 'Skipped alternative must be cleared from verifyRole.requirePrivilege');
  assert.equal(childVerifyA.rejectPrivilege, costedPriv, 'Costed privilege removal check must remain enforced');
  assert.ok(callsA.some(c => c.fn === 'copyRole' && c.orig === parentOrig), 'Parent copy must run after child verified');
  assert.ok(callsA.some(c => c.fn === 'replaceChild' && c.rem === childOrig && c.add === childRenamed), 'Parent must replace original child with exact final renamed child code');

  // Case B: Uncertain add result MUST stop in MANUAL_REVIEW (never silently skipped)
  const resUncertain = await rpa.executeValidatedHierarchyPlan({
    jobId: 'sv_uncertain',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan: makePlan('plan_sv_uncertain'),
    approved: true,
    freshStart: true,
    allowRoleReuse: false,
    allowStripWithoutAlternative: true,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: childOrig, roleName: 'Perf Worker' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      verifyAlternativePrivilege: async (code) => ({ verified: true, exists: true, objectType: 'FUNCTION_PRIVILEGE', licenseEligible: true, code }),
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => (code === childOrig || code === parentOrig) ? { roleCode: code, roleName: code } : null,
        copyRole: async (_o, _n, next) => ({ roleCode: next, roleName: next }),
        removePrivilegeFromCurrentRole: async () => {},
        addPrivilegeToCurrentRole: async () => ({ added: false, uncertain: true, reason: 'ADF dialog timed out mid-add' }),
        verifyRole: async () => true,
      }),
    },
  });
  assert.equal(resUncertain.status, 'MANUAL_REVIEW');

  // Case C: Successfully added alternative MUST still be verified in saved XX_ role (fails if missing!)
  let verifySawReqPriv = null;
  const resAddedMissing = await rpa.executeValidatedHierarchyPlan({
    jobId: 'sv_added_missing',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan: makePlan('plan_sv_added_missing'),
    approved: true,
    freshStart: true,
    allowRoleReuse: false,
    allowStripWithoutAlternative: true,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: childOrig, roleName: 'Perf Worker' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      verifyAlternativePrivilege: async (code) => ({ verified: true, exists: true, objectType: 'FUNCTION_PRIVILEGE', licenseEligible: true, code }),
      createAdapter: () => ({
        proofScreenshots: [],
        findRoleByCode: async (code) => (code === childOrig || code === parentOrig) ? { roleCode: code, roleName: code } : null,
        copyRole: async (_o, _n, next) => ({ roleCode: next, roleName: next }),
        removePrivilegeFromCurrentRole: async () => {},
        addPrivilegeToCurrentRole: async () => ({ added: true }),
        verifyRole: async (_rc, op) => {
          verifySawReqPriv = op.requirePrivilege;
          return { verified: false, reason: `Added alternative ${op.requirePrivilege} did not persist` };
        },
      }),
    },
  });
  assert.equal(verifySawReqPriv, altPriv, 'Successfully added alternative MUST remain required during post-submit verification');
  assert.notEqual(resAddedMissing.status, 'COMPLETED');
});

test('StrictFlow 4: Locked scope blocks unrelated roles, unselected parents, grandparents, direct-flow parent ops, and freshStart clone reuse; allows derived conflict checks', () => {
  const hierScope = rpa.buildLockedRemediationScope({
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    assignedRoleCodes: ['PER_EMPLOYEE_ABSTRACT'],
    selectedPaths: [{ roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT'] }],
    proposedRoles: [
      { originalRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', newRoleCode: 'XX_HRA_PERF_MGT_WKR' },
      { originalRoleCode: 'PER_EMPLOYEE_ABSTRACT', newRoleCode: 'XX_PER_EMPLOYEE_ABS' },
    ],
    approvedEmployeeLogins: ['alice'],
  }, { freshStart: true, allowRoleReuse: false });

  // Blocked unrelated / grandparent / unselected parent / old XX_ reuse / source mismatch
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'READ_ONLY_ROLE_LOOKUP', expectedRoleCode: 'UNRELATED_ROLE', actualRoleCode: 'UNRELATED_ROLE', lockedScope: hierScope }).ok, false);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_PARENT', expectedRoleCode: 'GRANDPARENT_DATA_ROLE', actualRoleCode: 'GRANDPARENT_DATA_ROLE', lockedScope: hierScope }).ok, false);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_ROLE_CONFLICT_CHECK', expectedRoleCode: 'XX_UNRELATED_OLD_CLONE', actualRoleCode: 'XX_UNRELATED_OLD_CLONE', lockedScope: hierScope }).ok, false);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'VERIFY_EXISTING_CLONE', expectedRoleCode: 'XX_HRA_PERF_MGT_WKR', actualRoleCode: 'XX_HRA_PERF_MGT_WKR', lockedScope: hierScope }).ok, false);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_ROLE_SOURCE_CHECK', expectedRoleCode: 'XX_HRA_PERF_MGT_WKR', actualRoleCode: 'XX_HRA_PERF_MGT_WKR', lockedScope: hierScope }).ok, false);

  // Allowed derived conflict candidate ONLY when freshStart=false (never when freshStart=true!)
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_ROLE_CONFLICT_CHECK', expectedRoleCode: 'XX_HRA_PERF_MGT_WKR_01', actualRoleCode: 'XX_HRA_PERF_MGT_WKR_01', lockedScope: hierScope }).ok, false);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_ROLE_CONFLICT_CHECK', expectedRoleCode: 'XX_PER_EMPLOYEE_ABS_02', actualRoleCode: 'XX_PER_EMPLOYEE_ABS_02', lockedScope: hierScope }).ok, false);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_ROLE_CONFLICT_CHECK', expectedRoleCode: 'XX_HRA_PERF_MGT_WKR_01', actualRoleCode: 'XX_HRA_PERF_MGT_WKR_01', freshStart: true }).ok, false);
  const nonFreshScope = rpa.buildLockedRemediationScope({
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    assignedRoleCodes: ['PER_EMPLOYEE_ABSTRACT'],
    selectedPaths: [{ roleCodes: ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT'] }],
    proposedRoles: [
      { originalRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', newRoleCode: 'XX_HRA_PERF_MGT_WKR' },
      { originalRoleCode: 'PER_EMPLOYEE_ABSTRACT', newRoleCode: 'XX_PER_EMPLOYEE_ABS' },
    ],
  }, { freshStart: false, allowRoleReuse: false });
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_ROLE_CONFLICT_CHECK', expectedRoleCode: 'XX_HRA_PERF_MGT_WKR_01', actualRoleCode: 'XX_HRA_PERF_MGT_WKR_01', lockedScope: nonFreshScope }).ok, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_ROLE_CONFLICT_CHECK', expectedRoleCode: 'XX_PER_EMPLOYEE_ABS_02', actualRoleCode: 'XX_PER_EMPLOYEE_ABS_02', lockedScope: nonFreshScope }).ok, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_ROLE_CONFLICT_CHECK', expectedRoleCode: 'XX_UNRELATED_OLD_CLONE', actualRoleCode: 'XX_UNRELATED_OLD_CLONE', lockedScope: nonFreshScope }).ok, false);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_ROLE_SOURCE_CHECK', expectedRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', actualRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', lockedScope: hierScope }).ok, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'REFRESH_USERS_VIEW', expectedRoleCode: 'XX_PER_EMPLOYEE_ABS', actualRoleCode: 'XX_PER_EMPLOYEE_ABS', lockedScope: hierScope }).ok, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'REFRESH_USERS_VIEW', expectedRoleCode: 'XX_HRA_PERF_MGT_WKR', actualRoleCode: 'XX_HRA_PERF_MGT_WKR', lockedScope: hierScope }).ok, false);

  // Direct job-role flow blocks ALL parent operations
  const directScope = rpa.buildLockedRemediationScope({
    privilegeCode: 'HWM_MANAGE_TIME_WORK_AREA_PRIV',
    grantingRoleCode: 'ORA_HXT_TIME_LABOR_MGR_JOB',
    assignedRoleCodes: ['ORA_HXT_TIME_LABOR_MGR_JOB'],
    selectedPaths: [{ roleCodes: ['ORA_HXT_TIME_LABOR_MGR_JOB'] }],
    proposedRoles: [{ originalRoleCode: 'ORA_HXT_TIME_LABOR_MGR_JOB', newRoleCode: 'XX_HXT_TIME_LABOR_MGR' }],
  }, { freshStart: true });
  assert.equal(directScope.isDirectFlow, true);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'COPY_PARENT', expectedRoleCode: 'ANY_PARENT', actualRoleCode: 'ANY_PARENT', lockedScope: directScope }).ok, false);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'ADD_CHILD_MEMBERSHIP', expectedRoleCode: 'XX_HXT_TIME_LABOR_MGR', actualRoleCode: 'XX_HXT_TIME_LABOR_MGR', lockedScope: directScope }).ok, false);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'REMOVE_OLD_CHILD', expectedRoleCode: 'ORA_HXT_TIME_LABOR_MGR_JOB', actualRoleCode: 'ORA_HXT_TIME_LABOR_MGR_JOB', lockedScope: directScope }).ok, false);
  assert.equal(rpa.validateOperationRoleSearch({ operation: 'VERIFY_PARENT', expectedRoleCode: 'XX_ANY_PARENT', actualRoleCode: 'XX_ANY_PARENT', lockedScope: directScope }).ok, false);

  // Structured [SEARCH] log format check
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../services/oracleSecurityRpa.js'), 'utf8');
  assert.ok(src.includes('[SEARCH] stage=${operation} expected=${expectedRoleCode || \'ANY\'} actual=${actualRoleCode || \'NONE\'} purpose=${searchPurpose || operation}'));
});

test('ThreeDefects 1: No sequential XX_ probing, pre-check alt skip updates unified adapter+executor plan, parent copies and assigns wizard+bulk cleanly', async () => {
  const childOrig = 'ORA_HRA_PERF_WORKER_DUTY';
  const childProposed = 'XX_HRA_PERF_WORKER_DUTY';
  const parentOrig = 'PER_EMPLOYEE_ABSTRACT';
  const parentProposed = 'XX_PER_EMPLOYEE_ABSTRACT';
  const costedPriv = 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV';
  const altPriv = 'HRA_VIEW_GOAL_BY_WORKER_PRIV';
  const users = Array.from({ length: 24 }, (_, i) => `usr_${String(i + 1).padStart(2, '0')}`);

  const makeFullPlan = (id) => ({
    planId: id,
    status: 'READY',
    privilegeCode: costedPriv,
    addAlternativePrivilege: true,
    alternativePrivilege: altPriv,
    grantingRoleCode: childOrig,
    assignedRoleCodes: [parentOrig],
    selectedPaths: [{ privilegeRoleCode: childOrig, roleCodes: [childOrig, parentOrig] }],
    approvedEmployeeLogins: [...users],
    roleCodeMap: { [childOrig]: childProposed, [parentOrig]: parentProposed },
    proposedRoles: [
      { originalRoleCode: childOrig, originalRoleName: 'Perf Worker', originalRoleType: 'DUTY_ROLE', newRoleCode: childProposed, newRoleName: 'XX Perf Worker' },
      { originalRoleCode: parentOrig, originalRoleName: 'Employee Abstract', originalRoleType: 'ABSTRACT_ROLE', newRoleCode: parentProposed, newRoleName: 'XX Employee Abstract' },
    ],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: childOrig, newRoleCode: childProposed, newRoleName: 'XX Perf Worker' },
      { operation: 'REMOVE_PRIVILEGE', originalRoleCode: childOrig, roleCode: childProposed, privilegeCode: costedPriv },
      { operation: 'ADD_PRIVILEGE', originalRoleCode: childOrig, roleCode: childProposed, privilegeCode: altPriv },
      { operation: 'VERIFY_ROLE', originalRoleCode: childOrig, roleCode: childProposed, roleName: 'XX Perf Worker', rejectPrivilege: costedPriv, requirePrivilege: altPriv },
      { operation: 'COPY_ROLE', originalRoleCode: parentOrig, newRoleCode: parentProposed, newRoleName: 'XX Employee Abstract' },
      { operation: 'REPLACE_CHILD_ROLE', parentOriginalCode: parentOrig, parentNewCode: parentProposed, removeChildCode: childOrig, addChildCode: childProposed },
      { operation: 'VERIFY_ROLE', originalRoleCode: parentOrig, roleCode: parentProposed, roleName: 'XX Employee Abstract', requiredChildOriginalCodes: [childOrig], requiredChildCodes: [childProposed] },
      ...users.map(u => ({ operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', approved: true, employeeLogin: u, originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentProposed })),
    ],
    assignmentChanges: users.map(u => ({ employeeLogin: u, originalAssignedRoleCode: parentOrig, newAssignedRoleCode: parentProposed })),
  });

  // 1) Pre-check alt skip + multiple pre-existing XX_ roles + 24 users (20 wizard + 4 bulk)
  const conflictChecks = [];
  let adapterReceivedPlan = null;
  let wizardCount = 0;
  let bulkCount = 0;
  let replacedAddChild = '';
  let childVerifiedCode = '';
  const userRoles = new Map(users.map(u => [u, new Set([parentOrig])]));
  const existing = new Set([childOrig, parentOrig, childProposed, `${childProposed}_01`, `${childProposed}_02`, parentProposed, `${parentProposed}_01`]);

  const resPreSkip = await rpa.executeValidatedHierarchyPlan({
    jobId: 'td_preskip',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan: makeFullPlan('plan_td_preskip'),
    approved: true,
    freshStart: true,
    allowRoleReuse: false,
    allowStripWithoutAlternative: true,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: childOrig, roleName: 'Perf Worker' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      verifyAlternativePrivilege: async () => ({ verified: false, exists: false, reason: 'Alternative privilege not found in Oracle.' }),
      createAdapter: (_p, ctx) => {
        adapterReceivedPlan = ctx.plan;
        return {
          proofScreenshots: [],
          findRoleByCode: async (code, sctx = {}) => {
            if (sctx.operation === 'COPY_ROLE_CONFLICT_CHECK') conflictChecks.push(code);
            return existing.has(code) ? { roleCode: code, roleName: code } : null;
          },
          copyRole: async (_o, _n, next) => ({ roleCode: next, roleName: next }),
          removePrivilegeFromCurrentRole: async () => {},
          addPrivilegeToCurrentRole: async () => { throw new Error('ADD_PRIVILEGE must be removed from normalized plan on pre-check skip'); },
          replaceChildRoleInCurrentRole: async (_rem, add) => { replacedAddChild = add; },
          verifyChildReplacement: async () => true,
          stageUsersInCurrentRole: async (us, op) => {
            wizardCount += us.length;
            us.forEach(u => userRoles.get(u)?.add(op.roleCode));
            return { requestedUsers: us, stagedUsers: [...us], alreadyListedUsers: [], failedUsers: [], totalStaged: us.length, totalFailed: 0 };
          },
          verifyRole: async (rc, op) => {
            if (rc.includes('PERF_WORKER') || rc.includes('HRA_PERF')) {
              childVerifiedCode = rc;
              assert.equal(op.requirePrivilege, null, 'VERIFY_ROLE must NOT require skipped alt privilege');
              assert.equal(op.rejectPrivilege, costedPriv, 'VERIFY_ROLE must still enforce costed removal');
            }
            return { verified: true, status: 'COMPLETE', processId: 291000 };
          },
          hasAssignment: async (u, r) => Boolean(userRoles.get(u)?.has(r)),
          addAssignment: async (u, r) => { userRoles.get(u)?.add(r); },
          removeAssignment: async (u, r) => { userRoles.get(u)?.delete(r); },
          hasCostedPrivilege: async () => false,
        };
      },
      syncBulkUsersAfterRoleSubmit: async ({ roleEmployees, newRoleCode, oldRoleCode }) => {
        bulkCount += roleEmployees.length;
        roleEmployees.forEach(u => {
          userRoles.get(u)?.add(newRoleCode);
          userRoles.get(u)?.delete(oldRoleCode);
        });
        return { verifiedAssignedLogins: [...roleEmployees], unresolvedUsers: [], failedAssignUsers: [], unverifiedAssignUsers: [], failedRevokeUsers: [], unverifiedRevokeUsers: [] };
      },
    },
  });

  assert.equal(resPreSkip.status, 'COMPLETED');
  assert.equal(conflictChecks.length, 0, 'Fresh-start COPY_ROLE must NOT perform pre-creation XX_ COPY_ROLE_CONFLICT_CHECK lookups on Roles page (duplicates are handled inside Step 1 wizard)');
  assert.ok(/^XX_[A-Z0-9_]+_\d{5}$/.test(childVerifiedCode), `Expected 5-digit run-specific suffix on child code, got ${childVerifiedCode}`);
  assert.equal(adapterReceivedPlan.addAlternativePrivilege, false, 'Adapter MUST receive normalized plan with addAlternativePrivilege=false');
  assert.equal(adapterReceivedPlan.alternativePrivilege, null, 'Adapter MUST receive normalized plan with alternativePrivilege=null');
  assert.ok(Array.isArray(resPreSkip.skippedPrivileges) && resPreSkip.skippedPrivileges.length === 1, 'Structured skip evidence must be recorded in journal');
  assert.equal(replacedAddChild, childVerifiedCode, 'Parent hierarchy must attach exact dynamic final child code');
  assert.equal(wizardCount, 20, 'First 20 users must be staged in wizard');
  assert.equal(bulkCount, 4, 'Remaining 4 users must be assigned via bulk');

  // 2) Strict mode pre-check skip MUST fail safely in MANUAL_REVIEW (never convert to strip-only)
  const resStrictPre = await rpa.executeValidatedHierarchyPlan({
    jobId: 'td_strict_pre',
    podUrl: 'https://demo.oracle.test',
    username: 'u',
    password: 'p',
    plan: makeFullPlan('plan_td_strict_pre'),
    approved: true,
    freshStart: true,
    allowRoleReuse: false,
    allowStripWithoutAlternative: false,
    requireLiveHierarchyCheck: false,
    _deps: {
      skipWriteGate: true,
      launchBrowser: async () => makeMockBrowser(),
      loginToOracle: async () => {},
      searchPrivilegeAndExpandTowardsUsers: async () => ({ privilegeMatched: true, foundInTable: true, indirectRelationships: { verified: true }, roleCode: childOrig, roleName: 'Perf Worker' }),
      setShowRolesInHierarchy: async () => {},
      captureProof: async () => null,
      verifyAlternativePrivilege: async () => ({ verified: false, exists: false, reason: 'Alternative privilege not found in Oracle.' }),
      createAdapter: () => { throw new Error('Must NOT open copy adapter when strict alternative fails pre-check'); },
    },
  });
  assert.equal(resStrictPre.status, 'MANUAL_REVIEW');

  // 3) Static check: addAlternatePrivilege must NOT inject unrelated contextual candidates or return added:true without clicking & verifying
  const rpaSrc = require('node:fs').readFileSync(require('node:path').join(__dirname, '../services/oracleSecurityRpa.js'), 'utf8');
  const addFnStart = rpaSrc.indexOf('async function addAlternatePrivilege(');
  const addFnBody = rpaSrc.slice(addFnStart, rpaSrc.indexOf('async function navigateToUsersStep(', addFnStart));
  assert.equal(addFnBody.includes("'View Time Work Area'"), false, 'Must remove unrelated contextual candidates');
  assert.equal(addFnBody.includes("'AP_VIEW_PAYABLES_INVOICE_PRIV'"), false, 'Must remove unrelated contextual candidates');
  assert.ok(addFnBody.includes('if (!clickedAdd)'), 'Must fail closed if Add Privilege to Role button was not clicked');
  assert.ok(addFnBody.includes('verifiedInTable: true'), 'Must verify presence in Function Security Policies before submit');
});

test('TwoFixes 1: validateOperationRoleSearch blocks COPY_ROLE_CONFLICT_CHECK on freshStart & loginToOracle fails closed unless auth + Security Console readiness are verified', async () => {
  // 1) Explicit COPY_ROLE_CONFLICT_CHECK block when freshStart=true
  const scopeFresh = rpa.buildLockedRemediationScope({
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERF_WORKER_DUTY',
    assignedRoleCodes: ['PER_EMPLOYEE_ABSTRACT'],
    selectedPaths: [{ roleCodes: ['ORA_HRA_PERF_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT'] }],
    proposedRoles: [
      { originalRoleCode: 'ORA_HRA_PERF_WORKER_DUTY', newRoleCode: 'XX_HRA_PERF_WORKER_DUTY' },
      { originalRoleCode: 'PER_EMPLOYEE_ABSTRACT', newRoleCode: 'XX_PER_EMPLOYEE_ABSTRACT' },
    ],
  }, { freshStart: true, allowRoleReuse: false });
  const blk = rpa.validateOperationRoleSearch({
    operation: 'COPY_ROLE_CONFLICT_CHECK',
    expectedRoleCode: 'XX_HRA_PERF_WORKER_DUTY_12345',
    actualRoleCode: 'XX_HRA_PERF_WORKER_DUTY_12345',
    lockedScope: scopeFresh,
  });
  assert.equal(blk.ok, false);
  assert.match(blk.reason, /freshStart=true/i);
  assert.match(blk.reason, /wizard/i);

  // Direct flag without lockedScope must also block
  const blkDirect = rpa.validateOperationRoleSearch({
    operation: 'COPY_ROLE_CONFLICT_CHECK',
    expectedRoleCode: 'XX_ANY_12345',
    actualRoleCode: 'XX_ANY_12345',
    freshStart: true,
  });
  assert.equal(blkDirect.ok, false);

  const pod = 'https://mock-pod.oraclecloud.com';
  const makeState = (over = {}) => ({
    href: `${pod}/hcmUI/faces/FuseWelcome`,
    readyState: 'complete',
    bodyLen: 200,
    isBlankOrBrowserError: false,
    hostMismatch: false,
    onIdentityOrLoginUrl: false,
    hasLoginForm: false,
    mfaDetected: false,
    matchedError: '',
    errBannerText: '',
    isOnSecurityConsoleUrl: false,
    hasSecurityConsoleMarker: false,
    hasFusionShellMarker: true,
    ...over,
  });

  const makeMockPage = ({ gotoErr = null, waitErr = null, states = [], hasCredInputs = false } = {}) => {
    let evalIdx = 0;
    let currentUrl = `${pod}/hcmUI/faces/FuseWelcome`;
    return {
      goto: async (u) => {
        if (gotoErr) throw gotoErr;
        currentUrl = u;
      },
      waitForFunction: async () => {
        if (waitErr) throw waitErr;
        return true;
      },
      $: async () => (hasCredInputs ? { focus: async () => {}, click: async () => {}, type: async () => {} } : null),
      keyboard: { press: async () => {}, down: async () => {}, up: async () => {} },
      url: () => currentUrl,
      evaluate: async (_fn, arg) => {
        if (typeof arg === 'string') {
          const st = states[Math.min(evalIdx, states.length - 1)] || makeState();
          evalIdx++;
          return st;
        }
        return true;
      },
    };
  };

  // 2a) Navigation timeout MUST throw
  await assert.rejects(
    () => rpa.loginToOracle(makeMockPage({ gotoErr: new Error('Navigation timeout of 60000 ms exceeded') }), pod, 'u', 'p', 'tf_nav'),
    /Oracle Cloud Login Failed:.*timed out/i
  );

  // 2b) Incomplete page / waitForFunction timeout MUST throw
  await assert.rejects(
    () => rpa.loginToOracle(makeMockPage({ waitErr: new Error('Waiting failed: 20000ms exceeded') }), pod, 'u', 'p', 'tf_wait'),
    /Oracle Cloud Login Failed:.*did not finish loading/i
  );

  // 2c) Blank page (no login form) MUST throw — NEVER report "Already authenticated"
  await assert.rejects(
    () => rpa.loginToOracle(makeMockPage({ states: [makeState({ bodyLen: 0, hasFusionShellMarker: false, hasSecurityConsoleMarker: false })] }), pod, 'u', 'p', 'tf_blank'),
    /Oracle Cloud Login Failed:.*blank or incomplete/i
  );

  // 2d) Auth error banner MUST throw
  await assert.rejects(
    () => rpa.loginToOracle(makeMockPage({ states: [makeState({ onIdentityOrLoginUrl: true, hasLoginForm: true, matchedError: 'invalid credentials', errBannerText: 'Invalid username or password.' })] }), pod, 'u', 'p', 'tf_badcred'),
    /Oracle Cloud Login Failed:.*Invalid username or password/i
  );

  // 2e) MFA prompt MUST throw
  await assert.rejects(
    () => rpa.loginToOracle(makeMockPage({ states: [makeState({ mfaDetected: true, hasFusionShellMarker: false })] }), pod, 'u', 'p', 'tf_mfa'),
    /Oracle Cloud Login Failed:.*Multi-factor authentication/i
  );

  // 2f) Authenticated shell, but Security Console fails readiness (Access Denied) MUST throw
  await assert.rejects(
    () => rpa.loginToOracle(
      makeMockPage({
        states: [
          makeState({ hasFusionShellMarker: true, hasSecurityConsoleMarker: false }),
          makeState({ hasFusionShellMarker: true, hasSecurityConsoleMarker: false }),
          makeState({ href: `${pod}/hcmUI/faces/FndOverview?fndGlobalItemNodeId=ASE_FUSE_SECURITY_CONSOLE`, isOnSecurityConsoleUrl: true, hasSecurityConsoleMarker: false, matchedError: 'access denied', errBannerText: 'Access Denied' }),
        ],
      }),
      pod, 'u', 'p', 'tf_sc_deny'
    ),
    /Oracle Cloud Login Failed:.*Access Denied/i
  );

  // 2g) Positively verified auth + Security Console readiness SUCCEEDS
  await rpa.loginToOracle(
    makeMockPage({
      states: [
        makeState({ hasFusionShellMarker: true, hasSecurityConsoleMarker: false }),
        makeState({ hasFusionShellMarker: true, hasSecurityConsoleMarker: false }),
        makeState({ href: `${pod}/hcmUI/faces/FndOverview?fndGlobalItemNodeId=ASE_FUSE_SECURITY_CONSOLE`, isOnSecurityConsoleUrl: true, hasSecurityConsoleMarker: true }),
      ],
    }),
    pod, 'u', 'p', 'tf_ok'
  );

  // 2h) Login failure inside executeValidatedHierarchyPlan stops safely BEFORE privilege discovery
  let privSearchCalled = false;
  const mockFailPage = makeMockPage({ gotoErr: new Error('Auth timeout') });
  const planMin = {
    planId: 'p_login_fail',
    status: 'READY',
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    selectedPaths: [{ roleCodes: ['ORA_HRA_PERF_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT'], employeeLogins: ['u1'] }],
    proposedRoles: [
      { originalRoleCode: 'ORA_HRA_PERF_WORKER_DUTY', newRoleCode: 'XX_HRA_PERF_WORKER_DUTY', newRoleName: 'XX Duty' },
      { originalRoleCode: 'PER_EMPLOYEE_ABSTRACT', newRoleCode: 'XX_PER_EMPLOYEE_ABSTRACT', newRoleName: 'XX Parent' },
    ],
    operations: [
      { operation: 'COPY_ROLE', originalRoleCode: 'ORA_HRA_PERF_WORKER_DUTY', newRoleCode: 'XX_HRA_PERF_WORKER_DUTY', newRoleName: 'XX Duty' },
    ],
  };
  const prevRo = process.env.REMEDIATION_READ_ONLY;
  const prevLive = process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED;
  process.env.REMEDIATION_READ_ONLY = 'false';
  process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED = 'true';
  try {
    await assert.rejects(
      () => rpa.executeValidatedHierarchyPlan({
        jobId: 'tf_exec_fail',
        podUrl: pod,
        username: 'u',
        password: 'p',
        plan: planMin,
        approved: true,
        freshStart: true,
        allowRoleReuse: false,
        _deps: {
          launchBrowser: async () => ({ newPage: async () => mockFailPage, close: async () => {} }),
          searchPrivilegeAndExpandTowardsUsers: async () => { privSearchCalled = true; return { found: true }; },
        },
      }),
      /Oracle Cloud Login Failed:/i
    );
  } finally {
    if (prevRo === undefined) delete process.env.REMEDIATION_READ_ONLY;
    else process.env.REMEDIATION_READ_ONLY = prevRo;
    if (prevLive === undefined) delete process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED;
    else process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED = prevLive;
  }
  assert.equal(privSearchCalled, false, 'Privilege discovery MUST NOT run after loginToOracle fails');
});

test('RenderHeadless 1: Forces headless on RENDER or RPA_FORCE_HEADLESS while preserving visible mode locally and 20-wizard/bulk split', async () => {
  const origRender = process.env.RENDER;
  const origForce = process.env.RPA_FORCE_HEADLESS;
  const origRo = process.env.REMEDIATION_READ_ONLY;
  const origLive = process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED;

  const restoreEnv = () => {
    if (origRender === undefined) delete process.env.RENDER; else process.env.RENDER = origRender;
    if (origForce === undefined) delete process.env.RPA_FORCE_HEADLESS; else process.env.RPA_FORCE_HEADLESS = origForce;
    if (origRo === undefined) delete process.env.REMEDIATION_READ_ONLY; else process.env.REMEDIATION_READ_ONLY = origRo;
    if (origLive === undefined) delete process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED; else process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED = origLive;
  };

  let capturedLaunchOpts = null;
  const mockLauncher = async (opts) => {
    capturedLaunchOpts = opts;
    return { close: async () => {} };
  };

  try {
    // 1) Local mode (no RENDER / RPA_FORCE_HEADLESS) preserves visible Chrome
    delete process.env.RENDER;
    delete process.env.RPA_FORCE_HEADLESS;
    assert.equal(rpa.isCloudHeadlessForced(), false);
    assert.equal(rpa.resolveEffectiveHeadless(false), false);
    assert.equal(rpa.resolveEffectiveHeadless(true), true);
    await rpa.launchBrowser(false, mockLauncher);
    assert.equal(capturedLaunchOpts.headless, false);
    assert.equal(capturedLaunchOpts.defaultViewport, null);
    assert.equal(capturedLaunchOpts.args.includes('--disable-gpu'), false);

    // 2) RENDER=false & RPA_FORCE_HEADLESS=false stays visible locally
    process.env.RENDER = 'false';
    process.env.RPA_FORCE_HEADLESS = 'false';
    assert.equal(rpa.isCloudHeadlessForced(), false);
    assert.equal(rpa.resolveEffectiveHeadless(false), false);

    // 3) RENDER=true forces headless even when caller requests false
    process.env.RENDER = 'true';
    delete process.env.RPA_FORCE_HEADLESS;
    assert.equal(rpa.isCloudHeadlessForced(), true);
    assert.equal(rpa.resolveEffectiveHeadless(false), true);
    await rpa.launchBrowser(false, mockLauncher);
    assert.equal(capturedLaunchOpts.headless, 'new');
    assert.deepEqual(capturedLaunchOpts.defaultViewport, { width: 1920, height: 1080 });
    assert.equal(capturedLaunchOpts.args.includes('--disable-gpu'), true);

    // 4) Explicit RPA_FORCE_HEADLESS=true forces headless even without RENDER
    delete process.env.RENDER;
    process.env.RPA_FORCE_HEADLESS = 'true';
    assert.equal(rpa.isCloudHeadlessForced(), true);
    await rpa.launchBrowser(false, mockLauncher);
    assert.equal(capturedLaunchOpts.headless, 'new');

    // 5) Full executeValidatedHierarchyPlan with 24 users (20 wizard + 4 bulk)
    process.env.REMEDIATION_READ_ONLY = 'false';
    process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED = 'true';
    const users = Array.from({ length: 24 }, (_, i) => `rh_u${String(i + 1).padStart(2, '0')}`);
    const makePlan = (id) => ({
      planId: id,
      status: 'READY',
      privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
      addAlternativePrivilege: false,
      alternativePrivilege: null,
      grantingRoleCode: 'ORA_HRA_PERF_WORKER_DUTY',
      assignedRoleCodes: ['PER_EMPLOYEE_ABSTRACT'],
      selectedPaths: [{ privilegeRoleCode: 'ORA_HRA_PERF_WORKER_DUTY', roleCodes: ['ORA_HRA_PERF_WORKER_DUTY', 'PER_EMPLOYEE_ABSTRACT'] }],
      approvedEmployeeLogins: [...users],
      proposedRoles: [
        { originalRoleCode: 'ORA_HRA_PERF_WORKER_DUTY', originalRoleName: 'Perf Worker', originalRoleType: 'DUTY_ROLE', newRoleCode: 'XX_HRA_PERF_WORKER_DUTY', newRoleName: 'XX Perf Worker' },
        { originalRoleCode: 'PER_EMPLOYEE_ABSTRACT', originalRoleName: 'Employee Abstract', originalRoleType: 'ABSTRACT_ROLE', newRoleCode: 'XX_PER_EMPLOYEE_ABSTRACT', newRoleName: 'XX Employee Abstract' },
      ],
      operations: [
        { operation: 'COPY_ROLE', originalRoleCode: 'ORA_HRA_PERF_WORKER_DUTY', newRoleCode: 'XX_HRA_PERF_WORKER_DUTY', newRoleName: 'XX Perf Worker' },
        { operation: 'REMOVE_PRIVILEGE', originalRoleCode: 'ORA_HRA_PERF_WORKER_DUTY', roleCode: 'XX_HRA_PERF_WORKER_DUTY', privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV' },
        { operation: 'VERIFY_ROLE', originalRoleCode: 'ORA_HRA_PERF_WORKER_DUTY', roleCode: 'XX_HRA_PERF_WORKER_DUTY', roleName: 'XX Perf Worker', rejectPrivilege: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV' },
        { operation: 'COPY_ROLE', originalRoleCode: 'PER_EMPLOYEE_ABSTRACT', newRoleCode: 'XX_PER_EMPLOYEE_ABSTRACT', newRoleName: 'XX Employee Abstract' },
        { operation: 'REPLACE_CHILD_ROLE', parentOriginalCode: 'PER_EMPLOYEE_ABSTRACT', parentNewCode: 'XX_PER_EMPLOYEE_ABSTRACT', removeChildCode: 'ORA_HRA_PERF_WORKER_DUTY', addChildCode: 'XX_HRA_PERF_WORKER_DUTY' },
        { operation: 'VERIFY_ROLE', originalRoleCode: 'PER_EMPLOYEE_ABSTRACT', roleCode: 'XX_PER_EMPLOYEE_ABSTRACT', roleName: 'XX Employee Abstract', requiredChildOriginalCodes: ['ORA_HRA_PERF_WORKER_DUTY'], requiredChildCodes: ['XX_HRA_PERF_WORKER_DUTY'] },
        ...users.map(u => ({ operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', approved: true, employeeLogin: u, originalAssignedRoleCode: 'PER_EMPLOYEE_ABSTRACT', newAssignedRoleCode: 'XX_PER_EMPLOYEE_ABSTRACT' })),
      ],
      assignmentChanges: users.map(u => ({ employeeLogin: u, originalAssignedRoleCode: 'PER_EMPLOYEE_ABSTRACT', newAssignedRoleCode: 'XX_PER_EMPLOYEE_ABSTRACT' })),
    });

    const runScenario = async (jobId, renderEnv) => {
      if (renderEnv) process.env.RENDER = renderEnv; else delete process.env.RENDER;
      delete process.env.RPA_FORCE_HEADLESS;
      let launchedWith = null;
      let wizardCount = 0;
      let bulkCount = 0;
      const userRoles = new Map(users.map(u => [u, new Set(['PER_EMPLOYEE_ABSTRACT'])]));
      const mockPage = { close: async () => {}, url: () => 'https://mock.oraclecloud.com', goto: async () => {}, evaluate: async () => null };
      const res = await rpa.executeValidatedHierarchyPlan({
        jobId,
        podUrl: 'https://mock.oraclecloud.com',
        username: 'mock_user',
        password: 'mock_password',
        plan: makePlan(`plan_${jobId}`),
        headless: false,
        approved: true,
        freshStart: true,
        allowRoleReuse: false,
        requireLiveHierarchyCheck: false,
        _deps: {
          launchBrowser: async (h) => { launchedWith = h; return { newPage: async () => mockPage, close: async () => {} }; },
          loginToOracle: async () => {},
          searchPrivilegeAndExpandTowardsUsers: async () => ({ foundInTable: true, matchedColumn: 'ROLE_CODE', roleCode: 'ORA_HRA_PERF_WORKER_DUTY', privilegeMatched: true, indirectRelationships: { verified: true } }),
          setShowRolesInHierarchy: async () => {},
          captureProof: async () => null,
          createAdapter: () => ({
            proofScreenshots: [],
            findRoleByCode: async (c) => (c === 'ORA_HRA_PERF_WORKER_DUTY' || c === 'PER_EMPLOYEE_ABSTRACT' ? { roleCode: c, roleName: c } : null),
            copyRole: async (_o, _n, next) => ({ roleCode: next, roleName: next }),
            removePrivilegeFromCurrentRole: async () => {},
            addPrivilegeToCurrentRole: async () => {},
            replaceChildRoleInCurrentRole: async () => {},
            verifyChildReplacement: async () => true,
            stageUsersInCurrentRole: async (us, op) => { wizardCount += us.length; us.forEach(u => userRoles.get(u)?.add(op.roleCode)); },
            submitCurrentRole: async () => ({ processId: '888001', submitted: true }),
            verifyRole: async (c) => ({ verified: true, roleCode: c, hasCostedPrivilege: false, missingRequiredChildren: [], remainingForbiddenChildren: [] }),
            hasAssignment: async (u, r) => Boolean(userRoles.get(u)?.has(r)),
            addAssignment: async (u, r) => { userRoles.get(u)?.add(r); },
            removeAssignment: async (u, r) => { userRoles.get(u)?.delete(r); },
            hasCostedPrivilege: async () => false,
          }),
          syncBulkUsersAfterRoleSubmit: async ({ roleEmployees, newRoleCode, oldRoleCode }) => {
            bulkCount += roleEmployees.length;
            roleEmployees.forEach(u => { userRoles.get(u)?.add(newRoleCode); userRoles.get(u)?.delete(oldRoleCode); });
            return { verifiedAssignedLogins: [...roleEmployees], unresolvedUsers: [], failedAssignUsers: [], unverifiedAssignUsers: [], failedRevokeUsers: [], unverifiedRevokeUsers: [] };
          },
        },
      });
      const job = rpa.getJobStatus(jobId);
      return { res, launchedWith, wizardCount, bulkCount, job };
    };

    const localRun = await runScenario('rh_local', null);
    assert.equal(localRun.res.status, 'COMPLETED');
    assert.equal(localRun.launchedWith, false, 'Local run must stay visible when hasVisible=true');
    assert.equal(localRun.job.browserMode, 'VISIBLE');
    assert.equal(localRun.wizardCount, 20);
    assert.equal(localRun.bulkCount, 4);

    const renderRun = await runScenario('rh_render', 'true');
    assert.equal(renderRun.res.status, 'COMPLETED');
    assert.equal(renderRun.launchedWith, true, 'Render run MUST force headless even when hasVisible=true');
    assert.equal(renderRun.job.browserMode, 'HEADLESS');
    assert.equal(renderRun.job.headless, true);
    assert.ok((renderRun.job.logs || []).some(l => l.includes('Headless (Render/Cloud Enforced)')), 'Must report effective cloud-enforced headless browser mode');
    assert.equal(renderRun.wizardCount, 20);
    assert.equal(renderRun.bulkCount, 4);
  } finally {
    restoreEnv();
  }
});
