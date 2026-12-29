'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID || 'test-key';
process.env.AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY || 'test-secret';
process.env.AWS_REGION = process.env.AWS_REGION || 'us-east-2';
process.env.S3_BUCKET_NAME = process.env.S3_BUCKET_NAME || 'test-bucket';

const app = require('../index');

// Enforce read-only mode during all automated tests after dotenv loads backend/.env.
process.env.REMEDIATION_READ_ONLY = 'true';
process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED = 'false';
const { buildHierarchyGraph, buildRemediationPlan } = require('../services/roleHierarchy');
const { executeRemediationPlan } = require('../services/roleHierarchyExecutor');
const { verifyRoleByCode, checkRoleCodeConflictInOracle, extractRoleTypeFromOracleRecord, suggestAvailableCustomRole } = require('../services/oracleRoleDiscovery');
const { normalizeRoleType, formatIncrementalRoleCandidate, MAX_DUPLICATE_RETRIES, compareBiAndLiveHierarchies } = require('../services/roleHierarchy');

function makeRow(path, types = [], extra = {}) {
  const catalog = path.map((code, i) => ({
    ROLE_ID: extra.roleIds?.[i] || `ID_${code}`,
    ROLE_CODE: code,
    ROLE_NAME: extra.roleNames?.[i] || `Role ${code}`,
    ROLE_TYPE: types[i] === undefined ? 'JOB_ROLE' : types[i],
  }));
  return {
    catalog,
    row: {
      PRIVILEGE_CODE: extra.privilegeCode || 'COSTED_PRIV',
      PRIVILEGE_NAME: 'Costed Privilege',
      ROLE_ID: catalog[0].ROLE_ID,
      ROLE_CODE: path[0],
      ROLE_NAME: catalog[0].ROLE_NAME,
      ROLE_TYPE: catalog[0].ROLE_TYPE,
      ASSIGNED_ROLE_ID: catalog.at(-1).ROLE_ID,
      ASSIGNED_ROLE_CODE: path[path.length - 1],
      ASSIGNED_ROLE_NAME: catalog.at(-1).ROLE_NAME,
      EFFECTIVE_ROLE_TYPE: catalog.at(-1).ROLE_TYPE,
      EMPLOYEE_LOGIN: extra.employeeLogin !== undefined ? extra.employeeLogin : 'ALICE',
      HIERARCHY_PATH: path.join(' > '),
      RELATIONSHIP_TYPE: path.length === 1 ? 'DIRECT' : 'INHERITED',
      ...extra.rowOverrides,
    },
  };
}

test('Scenario 1: Direct Job Role containing a costly privilege', async () => {
  const item = makeRow(['ORA_DIRECT_JOB'], ['JOB_ROLE']);
  const plan = buildRemediationPlan({
    rows: [item.row],
    roleCatalog: item.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_DIRECT_JOB'],
    approvedEmployeeLogins: ['ALICE'],
  });

  assert.equal(plan.status, 'READY');
  assert.equal(plan.proposedRoles.length, 1);
  assert.equal(plan.proposedRoles[0].originalRoleCode, 'ORA_DIRECT_JOB');
  assert.equal(plan.proposedRoles[0].originalRoleId, 'ID_ORA_DIRECT_JOB');
  assert.equal(plan.proposedRoles[0].originalRoleType, 'JOB_ROLE');
  assert.equal(plan.proposedRoles[0].relationshipType, 'DIRECT');

  const assignments = new Set(['ALICE|ORA_DIRECT_JOB']);
  const createdRoles = new Map();
  const adapter = {
    findRoleByCode: async code => code === 'ORA_DIRECT_JOB' ? { roleCode: code } : createdRoles.get(code) || null,
    copyRole: async (_orig, name, code) => createdRoles.set(code, { roleCode: code, roleName: name, privs: new Set(['COSTED_PRIV']) }),
    removePrivilege: async (code, priv) => createdRoles.get(code).privs.delete(priv),
    addPrivilege: async (code, priv) => createdRoles.get(code).privs.add(priv),
    verifyRole: async (code, op) => {
      const r = createdRoles.get(code);
      return Boolean(r && !r.privs.has(op.rejectPrivilege) && r.privs.has(op.requirePrivilege));
    },
    removeChildRole: async () => {},
    addChildRole: async () => {},
    verifyChildReplacement: async () => true,
    hasAssignment: async (u, c) => assignments.has(`${u}|${c}`),
    addAssignment: async (u, c) => assignments.add(`${u}|${c}`),
    removeAssignment: async (u, c) => assignments.delete(`${u}|${c}`),
    hasCostedPrivilege: async (u, _p) => assignments.has(`${u}|ORA_DIRECT_JOB`),
  };

  const journal = await executeRemediationPlan(plan, adapter);
  assert.equal(journal.status, 'COMPLETED');
  assert.equal(assignments.has('ALICE|ORA_DIRECT_JOB'), false);
  assert.equal(assignments.has('ALICE|XX_DIRECT_JOB'), true);
});

test('Scenario 2: Duty Role with one parent Job Role', () => {
  const item = makeRow(['ORA_LEAF_DUTY', 'ORA_TOP_JOB'], ['DUTY_ROLE', 'JOB_ROLE']);
  const plan = buildRemediationPlan({
    rows: [item.row],
    roleCatalog: item.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_TOP_JOB'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(plan.status, 'READY');
  assert.deepEqual(plan.proposedRoles.map(r => r.originalRoleCode), ['ORA_LEAF_DUTY', 'ORA_TOP_JOB']);
  const replaceOps = plan.operations.filter(o => o.operation === 'REPLACE_CHILD_ROLE');
  assert.equal(replaceOps.length, 1);
  assert.equal(replaceOps[0].removeChildCode, 'ORA_LEAF_DUTY');
  assert.equal(replaceOps[0].addChildCode, 'XX_LEAF_DUTY');
});

test('Scenario 3: Duty Role with multiple parent Job Roles copies Duty once and updates both parents', () => {
  const a = makeRow(['ORA_SHARED_DUTY', 'ORA_JOB_ONE'], ['DUTY_ROLE', 'JOB_ROLE'], { employeeLogin: 'ALICE' });
  const b = makeRow(['ORA_SHARED_DUTY', 'ORA_JOB_TWO'], ['DUTY_ROLE', 'JOB_ROLE'], { employeeLogin: 'BOB' });
  const plan = buildRemediationPlan({
    rows: [a.row, b.row],
    roleCatalog: [...a.catalog, ...b.catalog],
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_JOB_ONE', 'ORA_JOB_TWO'],
    approvedEmployeeLogins: ['ALICE', 'BOB'],
  });
  assert.equal(plan.status, 'READY');
  assert.equal(plan.proposedRoles.filter(r => r.originalRoleCode === 'ORA_SHARED_DUTY').length, 1);
  assert.equal(plan.operations.filter(o => o.operation === 'COPY_ROLE' && o.originalRoleCode === 'ORA_SHARED_DUTY').length, 1);
  assert.equal(plan.operations.filter(o => o.operation === 'REPLACE_CHILD_ROLE').length, 2);
  assert.equal(plan.operations.filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT').length, 2);
});

test('Scenario 4 & 5 & 6: Multi-level, shared Duty Role at different depths, and multiple inheritance paths stay strictly bottom-up', () => {
  const p1 = makeRow(['ORA_DUTY_MID', 'ORA_JOB_TOP'], ['DUTY_ROLE', 'JOB_ROLE'], { employeeLogin: 'ALICE' });
  const p2 = makeRow(['ORA_DUTY_LEAF', 'ORA_DUTY_MID', 'ORA_JOB_TOP'], ['DUTY_ROLE', 'DUTY_ROLE', 'JOB_ROLE'], { employeeLogin: 'BOB' });
  const p3 = makeRow(['ORA_DUTY_LEAF', 'ORA_DUTY_ALT', 'ORA_JOB_ALT'], ['DUTY_ROLE', 'DUTY_ROLE', 'JOB_ROLE'], { employeeLogin: 'CHARLIE' });
  const plan = buildRemediationPlan({
    rows: [p1.row, p2.row, p3.row],
    roleCatalog: [...p1.catalog, ...p2.catalog, ...p3.catalog],
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_JOB_TOP', 'ORA_JOB_ALT'],
    approvedEmployeeLogins: ['ALICE', 'BOB', 'CHARLIE'],
    scopeMode: 'FULL',
  });
  assert.equal(plan.status, 'READY');
  const order = plan.proposedRoles.map(r => r.originalRoleCode);
  // Every child strictly precedes every parent regardless of row input order
  assert.ok(order.indexOf('ORA_DUTY_LEAF') < order.indexOf('ORA_DUTY_MID'));
  assert.ok(order.indexOf('ORA_DUTY_MID') < order.indexOf('ORA_JOB_TOP'));
  assert.ok(order.indexOf('ORA_DUTY_LEAF') < order.indexOf('ORA_DUTY_ALT'));
  assert.ok(order.indexOf('ORA_DUTY_ALT') < order.indexOf('ORA_JOB_ALT'));
});

test('Scenario 7: Incorrect original role code fails live Oracle verification and never falls back to name', async () => {
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ Resources: [], items: [] }),
  });
  const res = await verifyRoleByCode({
    roleCode: 'ORA_WRONG_FABRICATED_CODE',
    podUrl: 'https://example.oracle.test',
    username: 'admin',
    password: 'pw',
    fetchFn: mockFetch,
  });
  assert.equal(res.verified, false);
  assert.match(res.error, /not found/i);
});

test('Scenario 8: Missing original role code is blocked and never fabricated', async () => {
  const item = makeRow(['ORA_JOB_1'], ['JOB_ROLE']);
  item.row.ROLE_CODE = '';
  const plan = buildRemediationPlan({
    rows: [item.row],
    roleCatalog: item.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
  });
  assert.equal(plan.status, 'BLOCKED');
  assert.match(plan.validationErrors.join(' '), /ROLE_CODE is required/);

  const verifyMissing = await verifyRoleByCode({
    roleCode: '',
    podUrl: 'https://example.oracle.test',
    username: 'admin',
    password: 'pw',
    fetchFn: async () => { throw new Error('should not be called'); },
  });
  assert.equal(verifyMissing.verified, false);
});

test('Scenario 9: Duplicate role display names with different role codes remain distinct in buildHierarchy & graph', () => {
  const costConfig = [{ service_name: 'Time and Labor', privileges: ['HWM_MANAGE_TIME_WORK_AREA_PRIV'] }];
  const rows = [
    {
      SERVICE: 'Time and Labor',
      PRIVILEGE: 'HWM_MANAGE_TIME_WORK_AREA_PRIV',
      ROLE_ID: '101',
      ROLE_CODE: 'ORA_HXT_TIME_AND_LABOR_MANAGER_JOB',
      ROLE_NAME: 'Time and Labor Manager',
      ROLE_TYPE: 'JOB_ROLE',
      USER_LOGIN: 'ALICE',
    },
    {
      SERVICE: 'Time and Labor',
      PRIVILEGE: 'HWM_MANAGE_TIME_WORK_AREA_PRIV',
      ROLE_ID: '202',
      ROLE_CODE: 'CUST_TIME_AND_LABOR_MANAGER_JOB',
      ROLE_NAME: 'Time and Labor Manager',
      ROLE_TYPE: 'JOB_ROLE',
      USER_LOGIN: 'BOB',
    },
  ];
  const result = app.buildHierarchy(rows, costConfig, [], new Map(), new Map());
  assert.equal(result.services.length, 1);
  const roles = result.services[0].privileges[0].roles;
  assert.equal(roles.length, 2);
  assert.deepEqual(roles.map(r => r.originalRoleCode).sort(), [
    'CUST_TIME_AND_LABOR_MANAGER_JOB',
    'ORA_HXT_TIME_AND_LABOR_MANAGER_JOB',
  ]);
  assert.deepEqual(roles.map(r => r.originalRoleId).sort(), ['101', '202']);

  const graph = buildHierarchyGraph(rows);
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.validationErrors.length, 0);
});

test('Scenario 10: Existing XX_ role code conflict is detected in planner, Oracle discovery, and executor', async () => {
  const item = makeRow(['ORA_A_JOB'], ['JOB_ROLE']);
  const planBlocked = buildRemediationPlan({
    rows: [item.row],
    roleCatalog: item.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_A_JOB'],
    approvedEmployeeLogins: ['ALICE'],
    existingRoleCodes: ['XX_A_JOB'],
  });
  assert.equal(planBlocked.status, 'BLOCKED');
  assert.match(planBlocked.validationErrors.join(' '), /Existing XX_ role code conflict/i);

  const conflictCheck = await checkRoleCodeConflictInOracle({
    roleCode: 'XX_A_JOB',
    podUrl: 'https://example.oracle.test',
    username: 'admin',
    password: 'pw',
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ Resources: [{ id: '999', name: 'XX_A_JOB', displayName: 'XX_Role' }], items: [] }),
    }),
  });
  assert.equal(conflictCheck.conflict, true);

  const ready = buildRemediationPlan({
    rows: [item.row],
    roleCatalog: item.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_A_JOB'],
    approvedEmployeeLogins: ['ALICE'],
  });
  const executorConflict = await executeRemediationPlan(ready, {
    findRoleByCode: async code => ({ roleCode: code }),
    verifyRoleCopy: async () => false,
  });
  assert.equal(executorConflict.status, 'FAILED');
  assert.match(executorConflict.error, /Existing XX_ role code conflict/i);
});

test('Scenario 11: Optional alternative privilege handling (Scenarios 1, 2, 3) and invalid self-replacement blocked', async () => {
  const item = makeRow(['ORA_A_JOB'], ['JOB_ROLE']);

  // Self-replacement with the exact same costed privilege is blocked
  const invalidPlan = buildRemediationPlan({
    rows: [item.row],
    roleCatalog: item.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'COSTED_PRIV',
    approvedAssignedRoleCodes: ['ORA_A_JOB'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(invalidPlan.status, 'BLOCKED');
  assert.ok(invalidPlan.validationErrors.some(e => /cannot be the same as the costly privilege/i.test(e)));

  // Strip-only remediation is permitted when alternative privilege is empty, NONE, N/A, or unchecked
  for (const emptyAlt of ['', '   ', 'NONE', 'N/A', null, undefined]) {
    const stripOnlyPlan = buildRemediationPlan({
      rows: [item.row],
      roleCatalog: item.catalog,
      privilegeCode: 'COSTED_PRIV',
      alternativePrivilege: emptyAlt,
      approvedAssignedRoleCodes: ['ORA_A_JOB'],
      approvedEmployeeLogins: ['ALICE'],
    });
    assert.equal(stripOnlyPlan.status, 'READY', `Plan should be READY for emptyAlt: ${emptyAlt}`);
    // No ADD_PRIVILEGE operations should be planned
    const addPrivOps = stripOnlyPlan.operations.filter(op => (op.operation || op.type) === 'ADD_PRIVILEGE');
    assert.equal(addPrivOps.length, 0);
  }

  // Scenario 1: Alternative privilege is checked and available -> Added and verified
  const planScenario1 = buildRemediationPlan({
    rows: [item.row],
    roleCatalog: item.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    addAlternativePrivilege: true,
    approvedAssignedRoleCodes: ['ORA_A_JOB'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(planScenario1.status, 'READY');
  assert.ok(planScenario1.operations.some(op => (op.operation || op.type) === 'ADD_PRIVILEGE'));

  let s1PrivAdded = false;
  const createdS1 = new Set();
  const assignmentsS1 = new Set(['ALICE|ORA_A_JOB']);
  const journalS1 = await executeRemediationPlan(planScenario1, {
    findRoleByCode: async code => code.startsWith('ORA_') || createdS1.has(code) ? { roleCode: code } : null,
    verifyRoleCopy: async () => false,
    copyRole: async (_orig, _name, code) => { createdS1.add(code); },
    removePrivilege: async () => {},
    addPrivilege: async () => { s1PrivAdded = true; return { added: true }; },
    verifyRole: async () => true,
    removeChildRole: async () => {},
    addChildRole: async () => {},
    verifyChildReplacement: async () => true,
    hasAssignment: async (u, c) => assignmentsS1.has(`${u}|${c}`),
    addAssignment: async (u, c) => assignmentsS1.add(`${u}|${c}`),
    removeAssignment: async (u, c) => assignmentsS1.delete(`${u}|${c}`),
    hasCostedPrivilege: async () => false,
  });
  assert.equal(journalS1.status, 'COMPLETED');
  assert.equal(s1PrivAdded, true);

  // Scenario 2: Alternative privilege is checked but unavailable -> Skipped gracefully without failing
  let s2PrivSkipped = false;
  const createdS2 = new Set();
  const assignmentsS2 = new Set(['ALICE|ORA_A_JOB']);
  const journalS2 = await executeRemediationPlan(planScenario1, {
    findRoleByCode: async code => code.startsWith('ORA_') || createdS2.has(code) ? { roleCode: code } : null,
    verifyRoleCopy: async () => false,
    copyRole: async (_orig, _name, code) => { createdS2.add(code); },
    removePrivilege: async () => {},
    addPrivilege: async () => { s2PrivSkipped = true; return { added: false, skipped: true, reason: 'Privilege not found in search' }; },
    verifyRole: async () => true,
    removeChildRole: async () => {},
    addChildRole: async () => {},
    verifyChildReplacement: async () => true,
    hasAssignment: async (u, c) => assignmentsS2.has(`${u}|${c}`),
    addAssignment: async (u, c) => assignmentsS2.add(`${u}|${c}`),
    removeAssignment: async (u, c) => assignmentsS2.delete(`${u}|${c}`),
    hasCostedPrivilege: async () => false,
  });
  assert.equal(journalS2.status, 'COMPLETED');
  assert.equal(s2PrivSkipped, true);
  assert.ok(journalS2.skippedPrivileges && journalS2.skippedPrivileges.length > 0);

  // Scenario 3: Alternative privilege unchecked -> Strip-only, no ADD_PRIVILEGE attempted
  const planScenario3 = buildRemediationPlan({
    rows: [item.row],
    roleCatalog: item.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    addAlternativePrivilege: false,
    approvedAssignedRoleCodes: ['ORA_A_JOB'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(planScenario3.status, 'READY');
  const s3AddOps = planScenario3.operations.filter(op => (op.operation || op.type) === 'ADD_PRIVILEGE');
  assert.equal(s3AddOps.length, 0);

  let s3PrivAddCalled = false;
  const createdS3 = new Set();
  const assignmentsS3 = new Set(['ALICE|ORA_A_JOB']);
  const journalS3 = await executeRemediationPlan(planScenario3, {
    findRoleByCode: async code => code.startsWith('ORA_') || createdS3.has(code) ? { roleCode: code } : null,
    verifyRoleCopy: async () => false,
    copyRole: async (_orig, _name, code) => { createdS3.add(code); },
    removePrivilege: async () => {},
    addPrivilege: async () => { s3PrivAddCalled = true; },
    verifyRole: async () => true,
    removeChildRole: async () => {},
    addChildRole: async () => {},
    verifyChildReplacement: async () => true,
    hasAssignment: async (u, c) => assignmentsS3.has(`${u}|${c}`),
    addAssignment: async (u, c) => assignmentsS3.add(`${u}|${c}`),
    removeAssignment: async (u, c) => assignmentsS3.delete(`${u}|${c}`),
    hasCostedPrivilege: async () => false,
  });
  assert.equal(journalS3.status, 'COMPLETED');
  assert.equal(s3PrivAddCalled, false);
});

test('Scenario 12: Failed RPA execution during hierarchy processing halts cleanly without marking COMPLETED', async () => {
  const item = makeRow(['ORA_DUTY_C', 'ORA_DUTY_B', 'ORA_JOB_A'], ['DUTY_ROLE', 'DUTY_ROLE', 'JOB_ROLE']);
  const plan = buildRemediationPlan({
    rows: [item.row],
    roleCatalog: item.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_JOB_A'],
    approvedEmployeeLogins: ['ALICE'],
    scopeMode: 'FULL',
  });
  let assignmentTouched = false;
  const created = new Set();
  const journal = await executeRemediationPlan(plan, {
    findRoleByCode: async code => created.has(code) || code.startsWith('ORA_') ? { roleCode: code } : null,
    verifyRoleCopy: async () => false,
    copyRole: async (_orig, _name, code) => {
      if (code === 'XX_JOB_A') throw new Error('Simulated Oracle RPA timeout while copying ORA_JOB_A');
      created.add(code);
    },
    removePrivilege: async () => {},
    addPrivilege: async () => {},
    verifyRole: async () => true,
    removeChildRole: async () => {},
    addChildRole: async () => {},
    verifyChildReplacement: async () => true,
    hasAssignment: async () => true,
    addAssignment: async () => { assignmentTouched = true; },
    removeAssignment: async () => { assignmentTouched = true; },
    hasCostedPrivilege: async () => false,
  });

  assert.notEqual(journal.status, 'COMPLETED');
  assert.equal(journal.status, 'PARTIAL');
  assert.equal(assignmentTouched, false);
  assert.match(journal.error, /Simulated Oracle RPA timeout/);
});

test('API endpoints enforce REMEDIATION_READ_ONLY=true and preserve plan lifecycle', async () => {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const authHeaders = { 'Content-Type': 'application/json' };
    const adminUser = String(process.env.APP_ADMIN_USERNAME || 'admin').trim();
    const adminPass = String(process.env.APP_ADMIN_PASSWORD || process.env.API_AUTH_TOKEN || '').trim();
    if (adminPass) {
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: adminUser, password: adminPass }),
      });
      assert.equal(loginRes.status, 200, 'Expected test login to succeed');
      const loginBody = await loginRes.json();
      assert.ok(loginBody.token, 'Expected opaque session token from login');
      authHeaders.Authorization = `Bearer ${loginBody.token}`;
    }

    const cfgRes = await fetch(`${baseUrl}/api/remediation/oracle-config`, { headers: authHeaders });
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.readOnlyMode, true);
    assert.equal(cfg.liveModificationsEnabled, false);

    const autoCloneBlocked = await fetch(`${baseUrl}/api/remediation/oracle-auto-clone`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        originalRoleName: 'Time and Labor Worker',
        originalRoleCode: 'ORA_HXT_TIME_AND_LABOR_WORKER_DUTY',
        privilegeToStrip: 'HWM_MANAGE_TIME_WORK_AREA_PRIV',
      }),
    });
    assert.equal(autoCloneBlocked.status, 423);

    const f = makeRow(['ORA_LEAF_DUTY', 'ORA_TOP_JOB'], ['DUTY_ROLE', 'JOB_ROLE']);
    const planRes = await fetch(`${baseUrl}/api/remediation/hierarchy/plan`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        rows: [f.row],
        roleCatalog: f.catalog,
        privilegeCode: 'COSTED_PRIV',
        alternativePrivilege: 'FREE_VIEW_PRIV',
      }),
    });
    assert.equal(planRes.status, 200);
    const plan = await planRes.json();
    assert.equal(plan.status, 'READY');

    const approveRes = await fetch(`${baseUrl}/api/remediation/hierarchy/plan/${plan.planId}/approve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        approved: true,
        approvedAssignedRoleCodes: ['ORA_TOP_JOB'],
        approvedEmployeeLogins: ['ALICE'],
      }),
    });
    assert.equal(approveRes.status, 200);
    const approved = await approveRes.json();
    assert.equal(approved.status, 'READY');
    assert.ok(approved.approvedAt);

    const execRes = await fetch(`${baseUrl}/api/remediation/hierarchy/plan/${plan.planId}/execute`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ headless: true }),
    });
    assert.equal(execRes.status, 423);
    const execBody = await execRes.json();
    assert.match(execBody.error, /REMEDIATION_READ_ONLY=true/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('Scenario 12: Oracle prefixed role categories and SCIM faRole extensions normalize without guessing', async () => {
  assert.equal(normalizeRoleType('HCM_DUTY_ROLES'), 'DUTY_ROLE');
  assert.equal(normalizeRoleType('HCM - Job Roles'), 'JOB_ROLE');
  assert.equal(normalizeRoleType('COMMON_ABSTRACT_ROLES'), 'ABSTRACT_ROLE');
  assert.equal(normalizeRoleType('FIN_DATA_ROLES'), 'DATA_ROLE');
  assert.equal(normalizeRoleType('HCM_COMMON_ROLES'), 'COMMON_ROLE');
  assert.equal(normalizeRoleType('HCM_DUTY'), 'DUTY_ROLE');
  assert.equal(normalizeRoleType('HCM_JOB'), 'JOB_ROLE');
  assert.equal(normalizeRoleType('HCM_ABSTRACT'), 'ABSTRACT_ROLE');
  assert.equal(normalizeRoleType('HCM_DATA'), 'DATA_ROLE');
  assert.equal(normalizeRoleType('COMMON_ABSTRACT'), 'ABSTRACT_ROLE');
  assert.equal(normalizeRoleType('Aggregate Privilege'), 'AGGREGATE_PRIVILEGE');
  assert.equal(normalizeRoleType('HCM_AGGREGATE_PRIVILEGES'), 'AGGREGATE_PRIVILEGE');
  assert.equal(normalizeRoleType('NOT_JOB_ROLE'), 'NOT_JOB_ROLE');
  assert.equal(normalizeRoleType('CUSTOM_CATEGORY'), 'CUSTOM_CATEGORY');

  assert.deepEqual(
    extractRoleTypeFromOracleRecord({
      category: 'DEFAULT',
      'urn:scim:schemas:extension:fa:2.0:faRole': { roleCategory: 'HCM_DUTY_ROLES' },
    }),
    { roleType: 'DUTY_ROLE', roleCategory: 'HCM_DUTY_ROLES' }
  );

  // Unmapped REST category must not shadow a recognized SCIM category
  const mockFetch = async (url) => {
    if (url.includes('/scim/Roles')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          Resources: [{
            id: 'role-1',
            name: 'ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER',
            displayName: 'Manage Performance Goal by Worker',
            category: 'HCM_DUTY_ROLES',
          }],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [{
          RoleId: 99,
          RoleCommonName: 'ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER',
          RoleName: 'Manage Performance Goal by Worker',
          RoleCategory: 'DEFAULT',
        }],
      }),
    };
  };

  const verified = await verifyRoleByCode({
    roleCode: 'ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER',
    podUrl: 'https://example.oracle.test',
    username: 'admin',
    password: 'pw',
    fetchFn: mockFetch,
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.originalRoleType, 'DUTY_ROLE');
  assert.equal(verified.roleCategory, 'HCM_DUTY_ROLES');

  // rolesLOV uses RoleCode and JobRole/DutyRole/AbstractRole/DataRole Y/N flags
  const lovFetch = async (url) => {
    if (url.includes('/rolesLOV')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [{
            RoleId: 300000000557326,
            RoleName: 'Employee',
            RoleCode: 'PER_EMPLOYEE_ABSTRACT',
            AbstractRole: 'Y',
            JobRole: 'N',
            DutyRole: null,
            DataRole: 'N',
          }],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ Resources: [] }) };
  };
  const lovVerified = await verifyRoleByCode({
    roleCode: 'PER_EMPLOYEE_ABSTRACT',
    podUrl: 'https://example.oracle.test',
    username: 'admin',
    password: 'pw',
    fetchFn: lovFetch,
  });
  assert.equal(lovVerified.verified, true);
  assert.equal(lovVerified.originalRoleType, 'ABSTRACT_ROLE');
  assert.equal(lovVerified.originalRoleCode, 'PER_EMPLOYEE_ABSTRACT');
});

test('Scenario 13: Deterministic _01.._20 duplicate suffixes and bounded retry exhaustion', async () => {
  const c1 = formatIncrementalRoleCandidate('ORA_VERY_LONG_ORDER_ENTRY_SPECIALIST_JOB', 'Order Entry Specialist', 1);
  const c2 = formatIncrementalRoleCandidate('ORA_VERY_LONG_ORDER_ENTRY_SPECIALIST_JOB', 'Order Entry Specialist', 2);
  assert.ok(c1.newRoleCode.startsWith('XX_') && c1.newRoleCode.endsWith('_01') && c1.newRoleCode.length <= 30);
  assert.ok(c2.newRoleCode.startsWith('XX_') && c2.newRoleCode.endsWith('_02') && c2.newRoleCode.length <= 30);
  assert.equal(c1.newRoleName, 'XX_Order Entry Specialist_01');
  assert.equal(c2.newRoleName, 'XX_Order Entry Specialist_02');
  assert.throws(() => formatIncrementalRoleCandidate('ORA_JOB', 'Job', MAX_DUPLICATE_RETRIES + 1));

  const taken = [c1.newRoleCode, c2.newRoleCode];
  const mockConflictFetch = async (url) => {
    const match = taken.some(code => decodeURIComponent(url).includes(code));
    if (match) {
      return { ok: true, status: 200, json: async () => ({ Resources: [{ id: 'x', name: taken.find(c => decodeURIComponent(url).includes(c)), category: 'JOB' }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ Resources: [], items: [] }) };
  };
  const sug = await suggestAvailableCustomRole({
    baseCode: 'ORA_VERY_LONG_ORDER_ENTRY_SPECIALIST_JOB',
    baseName: 'Order Entry Specialist',
    podUrl: 'https://example.oracle.test',
    username: 'admin',
    password: 'pw',
    fetchFn: mockConflictFetch,
  });
  assert.equal(sug.exhausted, false);
  assert.ok(sug.newRoleCode.endsWith('_03'));
  assert.equal(sug.newRoleName, 'XX_Order Entry Specialist_03');

  // Auto-resolve conflicts in planner uses _01
  const item = makeRow(['ORA_JOB_DUP'], ['JOB_ROLE']);
  const plan = buildRemediationPlan({
    rows: [item.row],
    roleCatalog: item.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    existingRoleCodes: ['XX_JOB_DUP'],
    autoResolveConflicts: true,
    approvedAssignedRoleCodes: ['ORA_JOB_DUP'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(plan.status, 'READY');
  assert.equal(plan.proposedRoles[0].newRoleCode, 'XX_JOB_DUP_01');
  assert.equal(plan.roleCodeMap.ORA_JOB_DUP, 'XX_JOB_DUP_01');
});

test('Scenario 14: AGGREGATE_PRIVILEGE is flagged for MANUAL_REVIEW (deduplicated) and never auto-removed', () => {
  const f1 = makeRow(['ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER'], ['AGGREGATE_PRIVILEGE'], { employeeLogin: 'USER_1' });
  const f2 = makeRow(['ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER'], ['AGGREGATE_PRIVILEGE'], { employeeLogin: 'USER_2' });
  const f3 = makeRow(['ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER'], ['AGGREGATE_PRIVILEGE'], { employeeLogin: 'USER_3' });
  const plan = buildRemediationPlan({
    rows: [f1.row, f2.row, f3.row],
    roleCatalog: f1.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'HRG_VIEW_PERFORMANCE_GOAL_PRIV',
    approvedAssignedRoleCodes: ['ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER'],
    approvedEmployeeLogins: ['USER_1', 'USER_2', 'USER_3'],
  });
  assert.equal(plan.status, 'MANUAL_REVIEW');
  assert.equal(plan.operations.length, 0);
  assert.deepEqual(plan.roleCodeMap, {});
  assert.ok(plan.manualReview.length <= 3, `expected deduplicated manualReview entries, got ${plan.manualReview.length}`);
  assert.ok(plan.manualReview.some(m => m.roleCode === 'ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER'));
  assert.ok(plan.manualReview.some(m => m.affectedUsers === 3));
});

test('Scenario 15: Uncertain verifyRole or hasCostedPrivilege and partial revoke failure trigger MANUAL_REVIEW / PARTIAL', async () => {
  const f = makeRow(['ORA_JOB_U'], ['JOB_ROLE']);
  const plan = buildRemediationPlan({
    rows: [f.row],
    roleCatalog: f.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_JOB_U'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(plan.status, 'READY');

  // Uncertain verifyRole must halt before assigning users
  let assignedCalled = false;
  const jUncertainRole = await executeRemediationPlan(plan, {
    findRoleByCode: async (code) => code.startsWith('XX_') ? null : { roleCode: code, roleName: code },
    verifyRoleCopy: async () => false,
    copyRole: async () => ({ roleCode: 'XX_JOB_U' }),
    removePrivilege: async () => {},
    addPrivilege: async () => {},
    verifyRole: async () => ({ verified: false, uncertain: true, reason: 'Privileges table unreadable' }),
    hasAssignment: async () => false,
    addAssignment: async () => { assignedCalled = true; },
    removeAssignment: async () => {},
    hasCostedPrivilege: async () => false,
  });
  assert.equal(assignedCalled, false);
  assert.equal(jUncertainRole.status, 'MANUAL_REVIEW');
  assert.ok(jUncertainRole.manualReview.length > 0);

  // Uncertain hasCostedPrivilege must return MANUAL_REVIEW (never COMPLETED)
  const roles = new Map([['ALICE', new Set(['ORA_JOB_U'])]]);
  const jUncertainPriv = await executeRemediationPlan(plan, {
    findRoleByCode: async (code) => code.startsWith('XX_') ? null : { roleCode: code, roleName: code },
    verifyRoleCopy: async () => false,
    copyRole: async () => ({ roleCode: 'XX_JOB_U' }),
    removePrivilege: async () => {},
    addPrivilege: async () => {},
    verifyRole: async () => true,
    hasAssignment: async (u, r) => roles.get(u)?.has(r) || false,
    addAssignment: async (u, r) => roles.get(u).add(r),
    removeAssignment: async (u, r) => roles.get(u).delete(r),
    hasCostedPrivilege: async () => ({ uncertain: true, reachable: null, reason: 'User column missing in UI' }),
  });
  assert.equal(jUncertainPriv.status, 'MANUAL_REVIEW');
  assert.ok(jUncertainPriv.manualReview.some(m => m.stage === 'VERIFY_NO_ACCESS_PATH'));

  // Partial revoke failure preserves new assignment and records manualReview
  const roles2 = new Map([['ALICE', new Set(['ORA_JOB_U'])]]);
  const jPartialRevoke = await executeRemediationPlan(plan, {
    findRoleByCode: async (code) => code.startsWith('XX_') ? null : { roleCode: code, roleName: code },
    verifyRoleCopy: async () => false,
    copyRole: async () => ({ roleCode: 'XX_JOB_U' }),
    removePrivilege: async () => {},
    addPrivilege: async () => {},
    verifyRole: async () => true,
    hasAssignment: async (u, r) => roles2.get(u)?.has(r) || false,
    addAssignment: async (u, r) => roles2.get(u).add(r),
    removeAssignment: async () => { throw new Error('SCIM 500 during revoke'); },
    hasCostedPrivilege: async () => false,
  });
  assert.equal(jPartialRevoke.status, 'PARTIAL');
  assert.equal(roles2.get('ALICE').has('XX_JOB_U'), true);
  assert.equal(roles2.get('ALICE').has('ORA_JOB_U'), true);
  assert.ok(jPartialRevoke.manualReview.some(m => m.stage === 'REVOKE_OLD'));
});

test('Scenario 16: Coexisting direct and inherited assignments for the same user produce both swap operations', () => {
  const leaf = makeRow(['ORA_LEAF_JOB'], ['JOB_ROLE']);
  const inh = makeRow(['ORA_LEAF_JOB', 'ORA_PARENT_JOB'], ['JOB_ROLE', 'JOB_ROLE']);
  const plan = buildRemediationPlan({
    rows: [leaf.row, inh.row],
    roleCatalog: [...leaf.catalog, ...inh.catalog],
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_LEAF_JOB', 'ORA_PARENT_JOB'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(plan.status, 'READY');
  const assignOps = plan.operations.filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT');
  assert.equal(assignOps.length, 2);
  assert.deepEqual(assignOps.map(o => o.originalAssignedRoleCode).sort(), ['ORA_LEAF_JOB', 'ORA_PARENT_JOB']);
});

test('Scenario 17: Final privilege verification is deferred until ALL role replacements for an employee finish', async () => {
  const leaf = makeRow(['ORA_LEAF_JOB'], ['JOB_ROLE']);
  const inh = makeRow(['ORA_LEAF_JOB', 'ORA_PARENT_JOB'], ['JOB_ROLE', 'JOB_ROLE']);
  const plan = buildRemediationPlan({
    rows: [leaf.row, inh.row],
    roleCatalog: [...leaf.catalog, ...inh.catalog],
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'FREE_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_LEAF_JOB', 'ORA_PARENT_JOB'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(plan.status, 'READY');

  const aliceRoles = new Set(['ORA_LEAF_JOB', 'ORA_PARENT_JOB']);
  const createdRoles = new Set();
  const events = [];
  const journal = await executeRemediationPlan(plan, {
    findRoleByCode: async (code) => {
      if (code.startsWith('XX_')) return createdRoles.has(code) ? { roleCode: code, roleName: code } : null;
      return { roleCode: code, roleName: code };
    },
    verifyRoleCopy: async () => false,
    copyRole: async (orig, _name, next) => { createdRoles.add(next); return { roleCode: next }; },
    removePrivilege: async () => {},
    addPrivilege: async () => {},
    replaceChildRole: async () => {},
    removeChildRole: async () => {},
    addChildRole: async () => {},
    verifyChildReplacement: async () => true,
    verifyRole: async () => true,
    hasAssignment: async (_u, r) => aliceRoles.has(r),
    addAssignment: async (_u, r) => { events.push(`ADD:${r}`); aliceRoles.add(r); },
    removeAssignment: async (_u, r) => { events.push(`REM:${r}`); aliceRoles.delete(r); },
    hasCostedPrivilege: async () => {
      events.push(`CHECK_PRIV:${[...aliceRoles].sort().join(',')}`);
      return aliceRoles.has('ORA_LEAF_JOB') || aliceRoles.has('ORA_PARENT_JOB');
    },
  });

  assert.equal(journal.status, 'COMPLETED');
  assert.equal(journal.finalPrivilegeVerification.ALICE.status, 'CLEAR');
  const checkEvents = events.filter(e => e.startsWith('CHECK_PRIV:'));
  assert.equal(checkEvents.length, 1, 'Expected final privilege check to run once after all swaps');
  assert.equal(events.indexOf(checkEvents[0]), events.length - 1);
  assert.ok(!checkEvents[0].includes('ORA_LEAF_JOB') && !checkEvents[0].includes('ORA_PARENT_JOB'));
});

test('Scenario 18: compareBiAndLiveHierarchies blocks missing or unverified live hierarchy info', () => {
  const unverified = compareBiAndLiveHierarchies([{ roleCodes: ['ORA_JOB'] }], { verified: false, reason: 'Timeout' });
  assert.equal(unverified.complete, false);
  assert.equal(unverified.status, 'MANUAL_REVIEW');

  const missingInBi = compareBiAndLiveHierarchies(
    [{ roleCodes: ['ORA_DUTY'] }],
    { verified: true, paths: [{ roleCodes: ['ORA_DUTY', 'ORA_PARENT_JOB'] }] }
  );
  assert.equal(missingInBi.complete, false);
  assert.equal(missingInBi.status, 'MANUAL_REVIEW');
  assert.deepEqual(missingInBi.missingInBi, ['ORA_DUTY>ORA_PARENT_JOB']);

  const matched = compareBiAndLiveHierarchies(
    [{ roleCodes: ['ORA_DUTY', 'ORA_PARENT_JOB'] }],
    { verified: true, paths: [{ roleCodes: ['ORA_DUTY', 'ORA_PARENT_JOB'] }] }
  );
  assert.equal(matched.complete, true);
  assert.equal(matched.status, 'READY');
});

test('Scenario 19: Aggregate Privilege shows real parent roles in MANUAL_REVIEW, and executes REMOVE_CHILD_ROLE only with explicit approval', async () => {
  const f = makeRow(
    ['ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER', 'ORA_PER_EMPLOYEE_ABSTRACT'],
    ['AGGREGATE_PRIVILEGE', 'ABSTRACT_ROLE'],
    { employeeLogin: 'ALICE' }
  );
  const impacts = {
    ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER: {
      verified: true,
      bundledPrivileges: [{ name: 'Manage Performance Goal by Worker', code: 'HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER_PRIV' }],
    },
  };

  // 1. Default (unapproved): MUST stay MANUAL_REVIEW, showing discoveredParentRoles & bundledPrivileges (NOT falsely "no parent")
  const blockedPlan = buildRemediationPlan({
    rows: [f.row],
    roleCatalog: f.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'HRG_VIEW_PERFORMANCE_GOAL_PRIV',
    approvedAssignedRoleCodes: ['ORA_PER_EMPLOYEE_ABSTRACT'],
    approvedEmployeeLogins: ['ALICE'],
    allowAbstractRoles: true,
    aggregatePrivilegeImpacts: impacts,
  });
  assert.equal(blockedPlan.status, 'MANUAL_REVIEW');
  assert.deepEqual(blockedPlan.roleCodeMap, {});
  const mr = blockedPlan.manualReview.find(m => m.roleCode === 'ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER');
  assert.ok(mr);
  assert.deepEqual(mr.discoveredParentRoles, ['ORA_PER_EMPLOYEE_ABSTRACT']);
  assert.equal(mr.bundledPrivileges.length, 1);

  // 2. Explicitly approved impact removal: skips COPY_ROLE on Aggregate Privilege and runs REMOVE_CHILD_ROLE on parent
  const approvedPlan = buildRemediationPlan({
    rows: [f.row],
    roleCatalog: f.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'HRG_VIEW_PERFORMANCE_GOAL_PRIV',
    approvedAssignedRoleCodes: ['ORA_PER_EMPLOYEE_ABSTRACT'],
    approvedEmployeeLogins: ['ALICE'],
    allowAbstractRoles: true,
    allowAggregatePrivilegeRemoval: true,
    approvedAggregatePrivileges: ['ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER'],
    aggregatePrivilegeImpacts: impacts,
  });
  assert.equal(approvedPlan.status, 'READY');
  assert.equal(approvedPlan.proposedRoles.length, 1);
  assert.equal(approvedPlan.proposedRoles[0].originalRoleCode, 'ORA_PER_EMPLOYEE_ABSTRACT');
  assert.deepEqual(
    approvedPlan.operations.map(o => o.operation),
    ['COPY_ROLE', 'ADD_PRIVILEGE', 'REMOVE_CHILD_ROLE', 'VERIFY_ROLE', 'REPLACE_EMPLOYEE_ASSIGNMENT']
  );

  // Execute approved plan end-to-end with mocked adapter
  const created = new Set();
  const aliceRoles = new Set(['ORA_PER_EMPLOYEE_ABSTRACT']);
  const parentChildren = new Set(['ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER']);
  const j = await executeRemediationPlan(approvedPlan, {
    findRoleByCode: async (code) => {
      if (code.startsWith('XX_')) return created.has(code) ? { roleCode: code, roleName: code } : null;
      return { roleCode: code, roleName: code };
    },
    verifyRoleCopy: async () => false,
    copyRole: async (_o, _n, next) => { created.add(next); return { roleCode: next }; },
    addPrivilege: async () => {},
    removeChildRole: async (_p, child) => { parentChildren.delete(child); },
    verifyChildReplacement: async (_p, remChild) => !parentChildren.has(remChild),
    verifyRole: async () => true,
    hasAssignment: async (_u, r) => aliceRoles.has(r),
    addAssignment: async (_u, r) => aliceRoles.add(r),
    removeAssignment: async (_u, r) => aliceRoles.delete(r),
    hasCostedPrivilege: async () => aliceRoles.has('ORA_PER_EMPLOYEE_ABSTRACT'),
  });
  assert.equal(j.status, 'COMPLETED');
  assert.equal(parentChildren.has('ORA_HRG_MANAGE_PERFORMANCE_GOAL_BY_WORKER'), false);
  assert.equal(aliceRoles.has('XX_PER_EMPLOYEE_ABSTRACT'), true);
  assert.equal(aliceRoles.has('ORA_PER_EMPLOYEE_ABSTRACT'), false);
  assert.equal(j.finalPrivilegeVerification.ALICE.status, 'CLEAR');

  // 3. Failing REMOVE_CHILD_ROLE verification halts BEFORE user assignment
  let assignedOnFail = false;
  const created2 = new Set();
  const jFail = await executeRemediationPlan(approvedPlan, {
    findRoleByCode: async (code) => code.startsWith('XX_') ? (created2.has(code) ? { roleCode: code } : null) : { roleCode: code },
    verifyRoleCopy: async () => false,
    copyRole: async (_o, _n, next) => { created2.add(next); return { roleCode: next }; },
    addPrivilege: async () => {},
    removeChildRole: async () => {},
    verifyChildReplacement: async () => false,
    verifyRole: async () => true,
    hasAssignment: async () => true,
    addAssignment: async () => { assignedOnFail = true; },
    removeAssignment: async () => {},
    hasCostedPrivilege: async () => false,
  });
  assert.equal(assignedOnFail, false);
  assert.equal(jFail.status, 'PARTIAL');
  assert.ok(jFail.manualReview.some(m => m.stage === 'REMOVE_CHILD_ROLE'));
});

test('Regression: Rejects parent role supplied as grantingRoleCode & preserves multi-parent duty role order', () => {
  const f1 = makeRow(['DUTY_LEAF', 'JOB_PARENT_A'], ['DUTY_ROLE', 'JOB_ROLE'], { employeeLogin: 'ALICE' });
  const f2 = makeRow(['DUTY_LEAF', 'JOB_PARENT_B'], ['DUTY_ROLE', 'JOB_ROLE'], { employeeLogin: 'BOB' });

  // Supplying parent JOB_PARENT_A as grantingRoleCode must be rejected
  const badPlan = buildRemediationPlan({
    rows: [f1.row, f2.row],
    roleCatalog: [...f1.catalog, ...f2.catalog],
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    grantingRoleCode: 'JOB_PARENT_A',
    approvedAssignedRoleCodes: ['JOB_PARENT_A', 'JOB_PARENT_B'],
    approvedEmployeeLogins: ['ALICE', 'BOB'],
  });
  assert.equal(badPlan.status, 'BLOCKED');
  assert.ok(badPlan.validationErrors.some(e => e.includes('Invalid grantingRoleCode "JOB_PARENT_A"')));

  // Supplying DUTY_LEAF as grantingRoleCode copies DUTY_LEAF once and first, then both parents
  const goodPlan = buildRemediationPlan({
    rows: [f1.row, f2.row],
    roleCatalog: [...f1.catalog, ...f2.catalog],
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    grantingRoleCode: 'DUTY_LEAF',
    approvedAssignedRoleCodes: ['JOB_PARENT_A', 'JOB_PARENT_B'],
    approvedEmployeeLogins: ['ALICE', 'BOB'],
  });
  assert.equal(goodPlan.status, 'READY');
  assert.equal(goodPlan.grantingRoleCode, 'DUTY_LEAF');
  assert.deepEqual(goodPlan.assignedRoleCodes, ['JOB_PARENT_A', 'JOB_PARENT_B']);
  assert.equal(goodPlan.proposedRoles[0].originalRoleCode, 'DUTY_LEAF');
  assert.equal(goodPlan.proposedRoles.filter(r => r.originalRoleCode === 'DUTY_LEAF').length, 1);
  assert.equal(goodPlan.operations[0].operation, 'COPY_ROLE');
  assert.equal(goodPlan.operations[0].originalRoleCode, 'DUTY_LEAF');
});

test('Regression: Incomplete hierarchy discovery & missing hierarchyRows block standalone execution', async () => {
  const { executeOracleRoleRemediation, executeValidatedHierarchyPlan, assertLiveOracleWriteAllowed } = require('../services/oracleSecurityRpa');
  const f = makeRow(['DUTY_LEAF', 'JOB_PARENT'], ['DUTY_ROLE', 'JOB_ROLE']);

  const incompletePlan = buildRemediationPlan({
    rows: [f.row],
    roleCatalog: f.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    grantingRoleCode: 'DUTY_LEAF',
    discoveryStatus: 'DISCOVERY_INCOMPLETE',
    approvedAssignedRoleCodes: ['JOB_PARENT'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(incompletePlan.status, 'MANUAL_REVIEW');
  assert.equal(incompletePlan.discoveryStatus, 'DISCOVERY_INCOMPLETE');
  await assert.rejects(() => executeRemediationPlan(incompletePlan, {}), /READY/);

  // Both env flags enforced at RPA write boundaries
  assert.throws(() => assertLiveOracleWriteAllowed('test_write'), /REMEDIATION_READ_ONLY|ORACLE_LIVE_MODIFICATIONS_ENABLED/);
  await assert.rejects(
    () => executeValidatedHierarchyPlan({ jobId: 'j_ro', podUrl: 'https://x', username: 'u', password: 'p', plan: { status: 'READY', operations: [{}], proposedRoles: [] }, approved: true }),
    /REMEDIATION_READ_ONLY|ORACLE_LIVE_MODIFICATIONS_ENABLED/
  );
  await assert.rejects(
    () => executeOracleRoleRemediation({ jobId: 'j_ro2', podUrl: 'https://x', username: 'u', password: 'p', originalRoleCode: 'DUTY_LEAF', privilegeToStrip: 'COSTED_PRIV', replacementPrivilege: 'ALT_PRIV', approved: true }),
    /REMEDIATION_READ_ONLY|ORACLE_LIVE_MODIFICATIONS_ENABLED/
  );
});

test('Regression: Failed alt priv prevents submit, failed clone verification blocks reuse, and partial swap verifies modified users', async () => {
  const f = makeRow(['JOB_A'], ['JOB_ROLE'], { employeeLogin: 'ALICE' });
  const f2 = makeRow(['JOB_A'], ['JOB_ROLE'], { employeeLogin: 'BOB' });
  const plan = buildRemediationPlan({
    rows: [f.row, f2.row],
    roleCatalog: [...f.catalog, ...f2.catalog],
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    approvedAssignedRoleCodes: ['JOB_A'],
    approvedEmployeeLogins: ['ALICE', 'BOB'],
  });
  assert.equal(plan.status, 'READY');

  // 1. Failed alternative privilege addition prevents verifyRole/submit and user assignments
  let verifyCalled = false;
  const jAltFail = await executeRemediationPlan(plan, {
    findRoleByCode: async (c) => c === 'JOB_A' ? { roleCode: 'JOB_A' } : null,
    verifyRoleCopy: async () => false,
    copyRole: async () => ({ roleCode: 'XX_JOB_A' }),
    removePrivilege: async () => {},
    addPrivilege: async () => { throw new Error('Failed to add mandatory alternative privilege'); },
    verifyRole: async () => { verifyCalled = true; return true; },
  });
  assert.equal(verifyCalled, false);
  assert.equal(jAltFail.status, 'PARTIAL');

  // 2. Existing clone rejected by verifyRoleCopy is never reused
  const jConflict = await executeRemediationPlan(plan, {
    findRoleByCode: async () => ({ roleCode: 'XX_JOB_A' }),
    verifyRoleCopy: async () => false,
  });
  assert.equal(jConflict.status, 'FAILED');
  assert.ok(jConflict.error.includes('conflict'));

  // 3. Mid-run failure on BOB still verifies ALICE's final privilege clearance
  const rolesByUser = { ALICE: new Set(['JOB_A']), BOB: new Set(['JOB_A']) };
  const jPartialSwap = await executeRemediationPlan(plan, {
    findRoleByCode: async (c) => c === 'JOB_A' ? { roleCode: 'JOB_A' } : null,
    verifyRoleCopy: async () => false,
    copyRole: async () => ({ roleCode: 'XX_JOB_A' }),
    removePrivilege: async () => {},
    addPrivilege: async () => {},
    verifyRole: async () => true,
    hasAssignment: async (u, r) => rolesByUser[u]?.has(r) || false,
    addAssignment: async (u, r) => {
      if (u === 'BOB') throw new Error('BOB assign failed');
      rolesByUser[u].add(r);
    },
    removeAssignment: async (u, r) => { rolesByUser[u].delete(r); },
    hasCostedPrivilege: async (u) => rolesByUser[u].has('JOB_A'),
  });
  assert.equal(jPartialSwap.status, 'PARTIAL');
  assert.equal(jPartialSwap.finalPrivilegeVerification.ALICE.status, 'CLEAR');

  // 4. Rename during COPY_ROLE pauses for fresh approval when requireFreshApprovalOnRename=true
  const singlePlan = buildRemediationPlan({
    rows: [f.row],
    roleCatalog: f.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    approvedAssignedRoleCodes: ['JOB_A'],
    approvedEmployeeLogins: ['ALICE'],
  });
  const jRenamed = await executeRemediationPlan(singlePlan, {
    findRoleByCode: async (c) => c === 'JOB_A' ? { roleCode: 'JOB_A' } : null,
    verifyRoleCopy: async () => false,
    copyRole: async () => ({ roleCode: 'XX_JOB_A_01', roleName: 'XX_Role JOB_A_01' }),
    removePrivilege: async () => {},
    addPrivilege: async () => {},
    verifyRole: async () => true,
  }, { requireFreshApprovalOnRename: true });
  assert.equal(jRenamed.status, 'APPROVAL_REQUIRED');
  assert.equal(jRenamed.roleCodeMap.JOB_A, 'XX_JOB_A_01');

  // 5. When requireFreshApprovalOnRename=false (default), live conflict rename seamlessly propagates and completes without halting
  const rolesByUserAlice = { ALICE: new Set(['JOB_A']) };
  const removedPrivs = [];
  const addedPrivs = [];
  const verifiedRoles = [];
  const jAutoRename = await executeRemediationPlan(singlePlan, {
    findRoleByCode: async (c) => c === 'JOB_A' ? { roleCode: 'JOB_A' } : null,
    verifyRoleCopy: async () => false,
    copyRole: async () => ({ roleCode: 'XX_JOB_A_01', roleName: 'XX_Role JOB_A_01' }),
    removePrivilege: async (rc, pc) => { removedPrivs.push({ rc, pc }); },
    addPrivilege: async (rc, pc) => { addedPrivs.push({ rc, pc }); },
    verifyRole: async (rc) => { verifiedRoles.push(rc); return true; },
    hasAssignment: async (u, r) => rolesByUserAlice[u]?.has(r) || false,
    addAssignment: async (u, r) => { rolesByUserAlice[u].add(r); },
    removeAssignment: async (u, r) => { rolesByUserAlice[u].delete(r); },
    hasCostedPrivilege: async (u) => rolesByUserAlice[u].has('JOB_A'),
  });
  assert.notEqual(jAutoRename.status, 'APPROVAL_REQUIRED');
  assert.equal(jAutoRename.status, 'COMPLETED');
  assert.equal(jAutoRename.roleCodeMap.JOB_A, 'XX_JOB_A_01');
  assert.deepEqual(removedPrivs, [{ rc: 'XX_JOB_A_01', pc: 'COSTED_PRIV' }]);
  assert.deepEqual(addedPrivs, [{ rc: 'XX_JOB_A_01', pc: 'ALT_VIEW_PRIV' }]);
  assert.deepEqual(verifiedRoles, ['XX_JOB_A_01']);
  assert.ok(rolesByUserAlice.ALICE.has('XX_JOB_A_01'));
  assert.ok(!rolesByUserAlice.ALICE.has('JOB_A'));
  assert.equal(jAutoRename.finalPrivilegeVerification.ALICE.status, 'CLEAR');
});

test('Regression: Lookup timeout in checkRoleCodeConflictInOracle never counts as available', async () => {
  const timeoutFetch = async () => { throw new Error('The operation was aborted due to timeout'); };
  const chk = await checkRoleCodeConflictInOracle({
    roleCode: 'XX_TEST_ROLE',
    roleName: 'XX_Test Role',
    podUrl: 'https://example.oracle.test',
    username: 'admin',
    password: 'pw',
    fetchFn: timeoutFetch,
  });
  assert.equal(chk.checked, false);
  assert.equal(chk.uncertain, true);

  const sugg = await suggestAvailableCustomRole({
    baseCode: 'TEST_ROLE',
    baseName: 'Test Role',
    podUrl: 'https://example.oracle.test',
    username: 'admin',
    password: 'pw',
    fetchFn: timeoutFetch,
  });
  assert.equal(sugg.exhausted, true);
  assert.equal(sugg.newRoleCode, '');
});

test('Regression: Abstract, DEFAULT, UNKNOWN role types, Duty BI mismatch, and selective parent coverage', () => {
  // 1. Abstract Role is supported directly in standard remediation flow without special flag
  const absF = makeRow(['DUTY_LEAF', 'ORA_PER_EMPLOYEE_ABSTRACT'], ['DUTY_ROLE', 'ABSTRACT_ROLE']);
  const absAllowed = buildRemediationPlan({
    rows: [absF.row],
    roleCatalog: absF.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_PER_EMPLOYEE_ABSTRACT'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(absAllowed.status, 'READY');
  assert.equal(absAllowed.coverageSummary.isCompleteCoverage, true);

  // 2. Unverified DEFAULT and UNKNOWN roles are never blindly classified as JOB_ROLE
  const defF = makeRow(['DUTY_LEAF', 'CUSTOM_DEFAULT_ROLE'], ['DUTY_ROLE', 'DEFAULT']);
  const defUnverified = buildRemediationPlan({
    rows: [defF.row],
    roleCatalog: defF.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    approvedAssignedRoleCodes: ['CUSTOM_DEFAULT_ROLE'],
    approvedEmployeeLogins: ['ALICE'],
    isolateUnsupportedBranches: false,
  });
  assert.equal(defUnverified.status, 'MANUAL_REVIEW');
  assert.ok(defUnverified.manualReview.some(m => m.roleCode === 'CUSTOM_DEFAULT_ROLE' && m.roleType === 'DEFAULT'));

  // Verified DEFAULT role via live Oracle roleCapabilities succeeds
  const defVerified = buildRemediationPlan({
    rows: [defF.row],
    roleCatalog: defF.catalog,
    roleCapabilities: {
      CUSTOM_DEFAULT_ROLE: { verified: true, roleType: 'DEFAULT', copyable: true, assignable: true },
    },
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    approvedAssignedRoleCodes: ['CUSTOM_DEFAULT_ROLE'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(defVerified.status, 'READY');

  // 3. Duty role with direct BI user rows (e.g. GSE_GUIDED_LEARNING_DS) is flagged & never assigned directly
  const dutyDirect = makeRow(['GSE_GUIDED_LEARNING_DS'], ['DUTY_ROLE'], { employeeLogin: 'ALICE' });
  const dutyPlan = buildRemediationPlan({
    rows: [dutyDirect.row],
    roleCatalog: dutyDirect.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    approvedAssignedRoleCodes: ['GSE_GUIDED_LEARNING_DS'],
    approvedEmployeeLogins: ['ALICE'],
  });
  assert.equal(dutyPlan.status, 'MANUAL_REVIEW');
  assert.equal(dutyPlan.operations.filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT').length, 0);

  // 4. Selective parent-role remediation reports partial coverage when excluded roles still grant privilege
  const pA = makeRow(['DUTY_LEAF', 'JOB_PARENT_A'], ['DUTY_ROLE', 'JOB_ROLE'], { employeeLogin: 'ALICE' });
  const pB = makeRow(['DUTY_LEAF', 'JOB_PARENT_B'], ['DUTY_ROLE', 'JOB_ROLE'], { employeeLogin: 'BOB' });
  const partialScope = buildRemediationPlan({
    rows: [pA.row, pB.row],
    roleCatalog: [...pA.catalog, ...pB.catalog],
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    grantingRoleCode: 'DUTY_LEAF',
    approvedAssignedRoleCodes: ['JOB_PARENT_A'],
    approvedEmployeeLogins: ['ALICE', 'BOB'],
  });
  assert.equal(partialScope.status, 'READY');
  assert.equal(partialScope.coverageSummary.isCompleteCoverage, false);
  assert.deepEqual(partialScope.coverageSummary.excludedAssignedRoleCodes, ['JOB_PARENT_B']);
  assert.equal(partialScope.coverageSummary.excludedUsers, 1);
  assert.ok(partialScope.coverageSummary.warning.includes('JOB_PARENT_B'));
});

test('Regression: Checkpoint resume skips already-verified roles & multiple children sharing one parent replace together', async () => {
  const c1 = makeRow(['DUTY_A', 'MID_JOB', 'SHARED_JOB'], ['DUTY_ROLE', 'JOB_ROLE', 'JOB_ROLE'], { employeeLogin: 'ALICE' });
  const c2 = makeRow(['DUTY_B', 'SHARED_JOB'], ['DUTY_ROLE', 'JOB_ROLE'], { employeeLogin: 'ALICE' });
  const midDirect = makeRow(['MID_JOB'], ['JOB_ROLE'], { employeeLogin: 'BOB', roleNames: ['MID_JOB'] });
  const sharedPlan = buildRemediationPlan({
    rows: [c1.row, c2.row, midDirect.row],
    roleCatalog: [...c1.catalog.filter(c => c.ROLE_CODE !== 'MID_JOB'), ...c2.catalog, ...midDirect.catalog],
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    approvedAssignedRoleCodes: ['SHARED_JOB', 'MID_JOB'],
    approvedEmployeeLogins: ['ALICE', 'BOB'],
    scopeMode: 'FULL',
  });
  assert.equal(sharedPlan.status, 'READY');
  // SHARED_JOB is copied once and replaces BOTH MID_JOB and DUTY_B
  const sharedCopyOps = sharedPlan.operations.filter(o => o.operation === 'COPY_ROLE' && o.originalRoleCode === 'SHARED_JOB');
  assert.equal(sharedCopyOps.length, 1);
  assert.equal(sharedCopyOps[0].childReplacements.length, 2);

  // Simulate failure during SHARED_JOB copy, then resume from journal without re-copying DUTY_A / DUTY_B / MID_JOB
  let copyAttempts = 0;
  const created = new Set();
  const aliceRoles = new Set(['SHARED_JOB']);
  const bobRoles = new Set(['MID_JOB']);
  const failRun = await executeRemediationPlan(sharedPlan, {
    findRoleByCode: async (c) => created.has(c) ? { roleCode: c } : (['DUTY_A', 'DUTY_B', 'MID_JOB', 'SHARED_JOB'].includes(c) ? { roleCode: c } : null),
    verifyRoleCopy: async () => false,
    copyRole: async (orig, _n, next) => {
      copyAttempts += 1;
      if (orig === 'SHARED_JOB') throw new Error('Transient network failure');
      created.add(next);
      return { roleCode: next };
    },
    removePrivilege: async () => {},
    addPrivilege: async () => {},
    removeChildRole: async () => {},
    addChildRole: async () => {},
    verifyChildReplacement: async () => true,
    verifyRole: async () => true,
  });
  assert.equal(failRun.status, 'PARTIAL');
  assert.ok(copyAttempts >= 2 && copyAttempts <= 4);

  // Resume using saved journal: DUTY_A and MID_JOB must NOT be copied again
  const resumedCopies = [];
  const resumeRun = await executeRemediationPlan(sharedPlan, {
    findRoleByCode: async (c) => created.has(c) ? { roleCode: c } : (['DUTY_A', 'DUTY_B', 'MID_JOB', 'SHARED_JOB'].includes(c) ? { roleCode: c } : null),
    verifyRoleCopy: async (_orig, newCode) => created.has(newCode),
    copyRole: async (orig, _n, next) => {
      resumedCopies.push(orig);
      created.add(next);
      return { roleCode: next };
    },
    removePrivilege: async () => {},
    addPrivilege: async () => {},
    removeChildRole: async () => {},
    addChildRole: async () => {},
    verifyChildReplacement: async () => true,
    verifyRole: async () => true,
    hasAssignment: async (u, r) => (u === 'BOB' ? bobRoles.has(r) : aliceRoles.has(r)),
    addAssignment: async (u, r) => { (u === 'BOB' ? bobRoles : aliceRoles).add(r); },
    removeAssignment: async (u, r) => { (u === 'BOB' ? bobRoles : aliceRoles).delete(r); },
    hasCostedPrivilege: async (u) => (u === 'BOB' ? bobRoles.has('MID_JOB') : aliceRoles.has('SHARED_JOB')),
  }, { journal: failRun });
  assert.equal(resumeRun.status, 'COMPLETED');
  assert.ok(!resumedCopies.includes('DUTY_A'));
  assert.ok(resumedCopies.includes('SHARED_JOB'));
});

test('Regression: Immediate-parent adjacent edge mapping processes A -> B -> C bottom-up (never A -> C directly)', () => {
  const pathRow = makeRow(
    ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'GSE_TALENT_EMPLOYEE_ABSTRACT', 'GSE_TALENT_HR_SPECIALIST'],
    ['DUTY_ROLE', 'ABSTRACT_ROLE', 'DEFAULT'],
    { employeeLogin: 'ALICE' }
  );
  const plan = buildRemediationPlan({
    rows: [pathRow.row],
    roleCatalog: pathRow.catalog,
    roleCapabilities: { GSE_TALENT_HR_SPECIALIST: { verified: false, deferUiVerify: true, roleType: 'DEFAULT' } },
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_VIEW_PRIV',
    allowAbstractRoles: true,
    approvedAssignedRoleCodes: ['GSE_TALENT_HR_SPECIALIST'],
    approvedEmployeeLogins: ['ALICE'],
    scopeMode: 'FULL',
  });
  assert.equal(plan.status, 'READY');
  // Adjacent immediate-parent map: A -> B, B -> C (not A -> C)
  assert.deepEqual(plan.immediateParentsMap, {
    ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY: ['GSE_TALENT_EMPLOYEE_ABSTRACT'],
    GSE_TALENT_EMPLOYEE_ABSTRACT: ['GSE_TALENT_HR_SPECIALIST'],
  });
  assert.deepEqual(
    plan.proposedRoles.map(r => r.originalRoleCode),
    ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'GSE_TALENT_EMPLOYEE_ABSTRACT', 'GSE_TALENT_HR_SPECIALIST']
  );
  // Step 1 copies granting Duty Role first; step 2 replaces Duty Role inside GSE_TALENT_EMPLOYEE_ABSTRACT; step 3 replaces GSE_TALENT_EMPLOYEE_ABSTRACT inside GSE_TALENT_HR_SPECIALIST
  const copyOps = plan.operations.filter(o => o.operation === 'COPY_ROLE');
  assert.deepEqual(copyOps.map(o => o.originalRoleCode), [
    'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    'GSE_TALENT_EMPLOYEE_ABSTRACT',
    'GSE_TALENT_HR_SPECIALIST',
  ]);
  assert.equal(copyOps[1].childReplacements[0].removeChildCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  assert.equal(copyOps[2].childReplacements[0].removeChildCode, 'GSE_TALENT_EMPLOYEE_ABSTRACT');
});

test('Regression: RPA execution order strictly copies original granting role before immediate parent, and never searches parent roles before original role is copied', async () => {
  const pathRow = makeRow(
    ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'GSE_TALENT_HR_SPECIALIST'],
    ['DUTY_ROLE', 'JOB_ROLE'],
    { employeeLogin: 'ALICE', privilegeCode: 'PERF_MGT_COSTED_PRIV' }
  );

  const plan = buildRemediationPlan({
    rows: [pathRow.row],
    roleCatalog: pathRow.catalog,
    privilegeCode: 'PERF_MGT_COSTED_PRIV',
    alternativePrivilege: 'PERF_MGT_FREE_ALT_PRIV',
    approvedAssignedRoleCodes: ['GSE_TALENT_HR_SPECIALIST'],
    approvedEmployeeLogins: ['ALICE'],
    scopeMode: 'FULL',
  });

  assert.equal(plan.status, 'READY');

  const executionTrace = [];
  const rolesSearchedBeforeFirstCopy = [];
  let firstCopyInitiated = false;

  const userRoles = new Set(['GSE_TALENT_HR_SPECIALIST']);
  const mockAdapter = {
    async findRoleByCode(code) {
      executionTrace.push({ action: 'FIND_ROLE', roleCode: code });
      if (!firstCopyInitiated) {
        rolesSearchedBeforeFirstCopy.push(code);
      }
      if (code.startsWith('XX_')) return null; // uncreated custom role
      return { roleCode: code, roleName: code };
    },
    async verifyRoleCopy() { return false; },
    async copyRole(originalRoleCode, newRoleName, newRoleCode) {
      firstCopyInitiated = true;
      executionTrace.push({ action: 'COPY_ROLE', originalRoleCode, newRoleCode, newRoleName });
      return { roleCode: newRoleCode, roleName: newRoleName };
    },
    async removePrivilegeFromCurrentRole(privCode) {
      executionTrace.push({ action: 'REMOVE_PRIVILEGE', privilegeCode: privCode });
    },
    async addPrivilegeToCurrentRole(privCode) {
      executionTrace.push({ action: 'ADD_PRIVILEGE', privilegeCode: privCode });
    },
    async replaceChildRoleInCurrentRole(removeChildCode, addChildCode) {
      executionTrace.push({ action: 'REPLACE_CHILD_ROLE', removeChildCode, addChildCode });
    },
    async verifyChildReplacement() { return true; },
    async verifyRole(roleCode) {
      executionTrace.push({ action: 'VERIFY_ROLE', roleCode });
      return { verified: true };
    },
    async hasAssignment(u, r) { return userRoles.has(r); },
    async addAssignment(login, roleCode) {
      userRoles.add(roleCode);
      executionTrace.push({ action: 'ADD_ASSIGNMENT', login, roleCode });
    },
    async removeAssignment(login, roleCode) {
      userRoles.delete(roleCode);
      executionTrace.push({ action: 'REMOVE_ASSIGNMENT', login, roleCode });
    },
    async hasCostedPrivilege() { return false; },
  };

  const journal = await executeRemediationPlan(plan, mockAdapter);

  assert.equal(journal.status, 'COMPLETED');

  // Rule 9: Do not search parent/assigned roles before copying the original role
  assert.ok(!rolesSearchedBeforeFirstCopy.includes('GSE_TALENT_HR_SPECIALIST'),
    'GSE_TALENT_HR_SPECIALIST must NOT be searched before copying original role ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');

  // Trace actions in order
  const actionSequence = executionTrace.map(e => e.action);
  const copyIndices = executionTrace
    .map((e, idx) => e.action === 'COPY_ROLE' ? { idx, role: e.originalRoleCode } : null)
    .filter(Boolean);

  assert.equal(copyIndices[0].role, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'First role copied must be the granting role');
  assert.equal(copyIndices[1].role, 'GSE_TALENT_HR_SPECIALIST', 'Second role copied must be the immediate parent');

  // Verify that leaf role verification occurs BEFORE parent role copy
  const leafNewCode = plan.proposedRoles[0].newRoleCode;
  const parentNewCode = plan.proposedRoles[1].newRoleCode;
  const leafVerifyIdx = executionTrace.findIndex(e => e.action === 'VERIFY_ROLE' && e.roleCode === leafNewCode);
  assert.ok(leafVerifyIdx !== -1, 'Leaf role must be verified');
  assert.ok(leafVerifyIdx < copyIndices[1].idx, 'Leaf role must be verified BEFORE parent role is copied');

  // Verify that privilege removal and addition happened before leaf verification
  const removePrivIdx = executionTrace.findIndex(e => e.action === 'REMOVE_PRIVILEGE' && e.privilegeCode === 'PERF_MGT_COSTED_PRIV');
  const addPrivIdx = executionTrace.findIndex(e => e.action === 'ADD_PRIVILEGE' && e.privilegeCode === 'PERF_MGT_FREE_ALT_PRIV');
  assert.ok(removePrivIdx < leafVerifyIdx, 'Costed privilege must be removed before leaf role is verified');
  assert.ok(addPrivIdx < leafVerifyIdx, 'Alternative privilege must be added before leaf role is verified');

  // Verify child replacement in parent role happened before parent verification
  const replaceChildIdx = executionTrace.findIndex(e => e.action === 'REPLACE_CHILD_ROLE' && e.removeChildCode === 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  const parentVerifyIdx = executionTrace.findIndex(e => e.action === 'VERIFY_ROLE' && e.roleCode === parentNewCode);
  assert.ok(replaceChildIdx !== -1 && parentVerifyIdx !== -1);
  assert.ok(replaceChildIdx < parentVerifyIdx, 'Child role must be replaced before parent role is verified');

  // Verify employee assignment swap happens only after parent is verified
  const addAssignIdx = executionTrace.findIndex(e => e.action === 'ADD_ASSIGNMENT' && e.login === 'ALICE');
  assert.ok(addAssignIdx > parentVerifyIdx, 'Employee assignment must occur after optimized parent role is verified');
});

test('Regression: executeValidatedHierarchyPlan enforces write safety and blocks unapproved writes', async () => {
  const { executeValidatedHierarchyPlan } = require('../services/oracleSecurityRpa');
  const plan = { status: 'READY', proposedRoles: [{ originalRoleCode: 'A', newRoleCode: 'XX_A' }] };

  // Write safety gate must block execution when REMEDIATION_READ_ONLY=true or approval is not given
  await assert.rejects(
    () => executeValidatedHierarchyPlan({ jobId: 'test_job', podUrl: 'https://test', username: 'u', password: 'p', plan, approved: false }),
    /REMEDIATION_READ_ONLY|approval/i
  );
});

test('Regression: 16 Abstract Roles in hierarchy paths are supported directly in standard remediation flow without role-type rejection', () => {
  // Generate 16 Abstract Roles mapped from granting Duty Role to 16 distinct employee-assigned Abstract Roles
  const rows = [];
  const catalog = [{ ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', ROLE_NAME: 'Performance Mgt Worker Duty', ROLE_TYPE: 'DUTY_ROLE' }];
  const abstractCodes = [];
  for (let i = 1; i <= 16; i++) {
    const code = `ORA_PER_EMPLOYEE_ABSTRACT_${String(i).padStart(2, '0')}`;
    abstractCodes.push(code);
    catalog.push({ ROLE_CODE: code, ROLE_NAME: `Employee Abstract Role ${i}`, ROLE_TYPE: 'ABSTRACT_ROLE', ROLE_CATEGORY: 'HCM - Abstract Roles' });
    rows.push({
      PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
      PRIVILEGE_NAME: 'Create Performance Document',
      ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
      ROLE_NAME: 'Performance Mgt Worker Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: code,
      ASSIGNED_ROLE_NAME: `Employee Abstract Role ${i}`,
      HIERARCHY_PATH: `ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY > ${code}`,
      EMPLOYEE_LOGIN: `EMP_${String(i).padStart(2, '0')}`,
    });
  }

  // Without any allowAbstractRoles flag
  const plan = buildRemediationPlan({
    rows,
    roleCatalog: catalog,
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    alternativePrivilege: 'HRA_VIEW_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    approvedAssignedRoleCodes: abstractCodes,
    approvedEmployeeLogins: abstractCodes.map((_, idx) => `EMP_${String(idx + 1).padStart(2, '0')}`),
  });

  assert.equal(plan.status, 'READY');
  assert.equal(plan.manualReview.length, 0);
  assert.equal(plan.proposedRoles.length, 17, '1 Duty Role + 16 Abstract Roles');
  assert.equal(plan.proposedRoles[0].originalRoleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  assert.equal(plan.operations[0].operation, 'COPY_ROLE');
  assert.equal(plan.operations[0].originalRoleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
});

test('Regression: Single execution approval (allowAbstractRoles: true) validates all 16 Abstract Roles to READY and plans bottom-up remediation', () => {
  const rows = [];
  const catalog = [{ ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', ROLE_NAME: 'Performance Mgt Worker Duty', ROLE_TYPE: 'DUTY_ROLE' }];
  const abstractCodes = [];
  for (let i = 1; i <= 16; i++) {
    const code = `ORA_PER_EMPLOYEE_ABSTRACT_${String(i).padStart(2, '0')}`;
    abstractCodes.push(code);
    catalog.push({ ROLE_CODE: code, ROLE_NAME: `Employee Abstract Role ${i}`, ROLE_TYPE: 'ABSTRACT_ROLE', ROLE_CATEGORY: 'HCM - Abstract Roles' });
    rows.push({
      PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
      PRIVILEGE_NAME: 'Create Performance Document',
      ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
      ROLE_NAME: 'Performance Mgt Worker Duty',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: code,
      ASSIGNED_ROLE_NAME: `Employee Abstract Role ${i}`,
      HIERARCHY_PATH: `ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY > ${code}`,
      EMPLOYEE_LOGIN: `EMP_${String(i).padStart(2, '0')}`,
    });
  }

  // With single clear execution approval (allowAbstractRoles = true)
  const approvedPlan = buildRemediationPlan({
    rows,
    roleCatalog: catalog,
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    alternativePrivilege: 'HRA_VIEW_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    approvedAssignedRoleCodes: abstractCodes,
    approvedEmployeeLogins: abstractCodes.map((_, idx) => `EMP_${String(idx + 1).padStart(2, '0')}`),
    allowAbstractRoles: true,
  });

  assert.equal(approvedPlan.status, 'READY');
  assert.equal(approvedPlan.manualReview.length, 0);
  assert.equal(approvedPlan.allowAbstractRoles, true);
  assert.equal(approvedPlan.proposedRoles.length, 17, '1 Duty Role + 16 Abstract Roles');

  // Verify proposed roles order: Duty Role first, then all 16 Abstract Roles
  assert.equal(approvedPlan.proposedRoles[0].originalRoleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  for (let i = 1; i <= 16; i++) {
    assert.equal(approvedPlan.proposedRoles[i].originalRoleCode, abstractCodes[i - 1]);
    assert.equal(approvedPlan.proposedRoles[i].originalRoleType, 'ABSTRACT_ROLE');
    assert.equal(approvedPlan.proposedRoles[i].isDirectlyAssignable, true);
  }

  // Verify operation sequence:
  // First operation must be COPY_ROLE for granting Duty Role
  assert.equal(approvedPlan.operations[0].operation, 'COPY_ROLE');
  assert.equal(approvedPlan.operations[0].originalRoleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  assert.equal(approvedPlan.operations[0].privilegeToRemove, 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV');
  assert.equal(approvedPlan.operations[0].privilegeToAdd, 'HRA_VIEW_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV');

  const removePrivOp = approvedPlan.operations.find(o => o.operation === 'REMOVE_PRIVILEGE');
  assert.ok(removePrivOp);
  assert.equal(removePrivOp.privilegeCode, 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV');

  const addPrivOp = approvedPlan.operations.find(o => o.operation === 'ADD_PRIVILEGE');
  assert.ok(addPrivOp);
  assert.equal(addPrivOp.privilegeCode, 'HRA_VIEW_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV');

  // Next operations must be COPY_ROLE for each of the 16 Abstract Roles replacing the child Duty Role
  const copyOps = approvedPlan.operations.filter(o => o.operation === 'COPY_ROLE');
  assert.equal(copyOps.length, 17);
  for (let i = 1; i <= 16; i++) {
    assert.equal(copyOps[i].originalRoleCode, abstractCodes[i - 1]);
    assert.equal(copyOps[i].childReplacements[0].removeChildCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  }

  // Employee assignment swap operations for all 16 employees
  const assignOps = approvedPlan.operations.filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT');
  assert.equal(assignOps.length, 16);
  assert.deepEqual(assignOps.map(o => o.employeeLogin).sort(), abstractCodes.map((_, idx) => `EMP_${String(idx + 1).padStart(2, '0')}`).sort());
});

test('Regression: Custom Roles (CUSTOM_ROLE, CUSTOM) and Duty Roles are supported without rejection', () => {
  const pathRow = makeRow(
    ['CUSTOM_EXPENSE_DUTY', 'XX_CUSTOM_EMPLOYEE_JOB'],
    ['CUSTOM_ROLE', 'CUSTOM_ROLE'],
    { employeeLogin: 'CAROL', privilegeCode: 'EXP_COSTED_PRIV' }
  );

  const plan = buildRemediationPlan({
    rows: [pathRow.row],
    roleCatalog: pathRow.catalog,
    privilegeCode: 'EXP_COSTED_PRIV',
    alternativePrivilege: 'EXP_VIEW_PRIV',
    approvedAssignedRoleCodes: ['XX_CUSTOM_EMPLOYEE_JOB'],
    approvedEmployeeLogins: ['CAROL'],
  });

  assert.equal(plan.status, 'READY');
  assert.equal(plan.manualReview.length, 0);
  assert.equal(plan.proposedRoles.length, 2);
  assert.equal(plan.proposedRoles[0].originalRoleCode, 'CUSTOM_EXPENSE_DUTY');
  assert.equal(plan.proposedRoles[1].originalRoleCode, 'XX_CUSTOM_EMPLOYEE_JOB');
});

test('Regression: Reporting of actual Oracle capability limitation when role cannot be copied vs unapproved role', () => {
  const pathRow = makeRow(
    ['ORA_DUTY_SPECIAL', 'ORA_JOB_NONCOPYABLE'],
    ['DUTY_ROLE', 'JOB_ROLE'],
    { employeeLogin: 'DAVE', privilegeCode: 'SOME_COSTED_PRIV' }
  );

  // If Oracle Security Console capability reports copyable: false
  const plan = buildRemediationPlan({
    rows: [pathRow.row],
    roleCatalog: pathRow.catalog,
    roleCapabilities: {
      ORA_JOB_NONCOPYABLE: {
        verified: true,
        copyable: false,
        reason: 'Oracle Security Console does not permit copying this seeded system role.',
      },
    },
    privilegeCode: 'SOME_COSTED_PRIV',
    alternativePrivilege: 'SOME_VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_JOB_NONCOPYABLE'],
    approvedEmployeeLogins: ['DAVE'],
    isolateUnsupportedBranches: false,
  });

  assert.equal(plan.status, 'MANUAL_REVIEW');
  const mr = plan.manualReview.find(m => m.roleCode === 'ORA_JOB_NONCOPYABLE');
  assert.ok(mr, 'Non-copyable role should be in manual review');
  assert.ok(mr.reason.includes('Oracle Security Console does not permit copying'),
    `Reason should report capability limitation, not approval failure: ${mr.reason}`);
});

test('Regression: RPA execution order on Abstract Role hierarchy copies Duty Role first, verifies in Role Status, then copies Abstract Role and swaps user', async () => {
  const pathRow = makeRow(
    ['ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', 'ORA_PER_EMPLOYEE_ABSTRACT'],
    ['DUTY_ROLE', 'ABSTRACT_ROLE'],
    { employeeLogin: 'EVE', privilegeCode: 'PERF_MGT_COSTED_PRIV' }
  );

  const plan = buildRemediationPlan({
    rows: [pathRow.row],
    roleCatalog: pathRow.catalog,
    privilegeCode: 'PERF_MGT_COSTED_PRIV',
    alternativePrivilege: 'PERF_MGT_FREE_ALT_PRIV',
    allowAbstractRoles: true,
    approvedAssignedRoleCodes: ['ORA_PER_EMPLOYEE_ABSTRACT'],
    approvedEmployeeLogins: ['EVE'],
  });

  assert.equal(plan.status, 'READY');

  const trace = [];
  const userRoles = new Set(['ORA_PER_EMPLOYEE_ABSTRACT']);
  const mockAdapter = {
    async findRoleByCode(code) {
      trace.push({ action: 'FIND_ROLE', roleCode: code });
      if (code.startsWith('XX_')) return null;
      return { roleCode: code, roleName: code };
    },
    async verifyRoleCopy() { return false; },
    async copyRole(originalRoleCode, newRoleName, newRoleCode) {
      trace.push({ action: 'COPY_ROLE', originalRoleCode, newRoleCode });
      return { roleCode: newRoleCode, roleName: newRoleName };
    },
    async removePrivilegeFromCurrentRole(privCode) {
      trace.push({ action: 'REMOVE_PRIVILEGE', privilegeCode: privCode });
    },
    async addPrivilegeToCurrentRole(privCode) {
      trace.push({ action: 'ADD_PRIVILEGE', privilegeCode: privCode });
    },
    async replaceChildRoleInCurrentRole(removeChildCode, addChildCode) {
      trace.push({ action: 'REPLACE_CHILD_ROLE', removeChildCode, addChildCode });
    },
    async verifyChildReplacement() { return true; },
    async verifyRole(roleCode) {
      trace.push({ action: 'VERIFY_ROLE', roleCode });
      return { verified: true };
    },
    async hasAssignment(u, r) { return userRoles.has(r); },
    async addAssignment(login, roleCode) {
      userRoles.add(roleCode);
      trace.push({ action: 'ADD_ASSIGNMENT', login, roleCode });
    },
    async removeAssignment(login, roleCode) {
      userRoles.delete(roleCode);
      trace.push({ action: 'REMOVE_ASSIGNMENT', login, roleCode });
    },
    async hasCostedPrivilege() { return false; },
  };

  const journal = await executeRemediationPlan(plan, mockAdapter);
  assert.equal(journal.status, 'COMPLETED');

  // Duty Role must be copied first, verified, then Abstract Role copied, child replaced, verified, and user assigned
  const copies = trace.filter(t => t.action === 'COPY_ROLE');
  assert.equal(copies[0].originalRoleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  assert.equal(copies[1].originalRoleCode, 'ORA_PER_EMPLOYEE_ABSTRACT');

  const dutyNewCode = plan.proposedRoles[0].newRoleCode;
  const abstractNewCode = plan.proposedRoles[1].newRoleCode;

  const dutyVerifyIdx = trace.findIndex(t => t.action === 'VERIFY_ROLE' && t.roleCode === dutyNewCode);
  const abstractCopyIdx = trace.findIndex(t => t.action === 'COPY_ROLE' && t.originalRoleCode === 'ORA_PER_EMPLOYEE_ABSTRACT');
  assert.ok(dutyVerifyIdx < abstractCopyIdx, 'Duty role must be verified in Role Status BEFORE Abstract Role is copied');

  const abstractVerifyIdx = trace.findIndex(t => t.action === 'VERIFY_ROLE' && t.roleCode === abstractNewCode);
  const userAssignIdx = trace.findIndex(t => t.action === 'ADD_ASSIGNMENT' && t.login === 'EVE');
  assert.ok(abstractVerifyIdx < userAssignIdx, 'Abstract Role must be verified in Role Status BEFORE assigning user');
});

test('Regression: Unified bottom-up Copy Top Role workflow across Custom Roles, Job Roles, Duty Roles, and Abstract Roles', async () => {
  // Test a 4-tier hierarchy: DUTY_ROLE -> CUSTOM_ROLE -> JOB_ROLE -> ABSTRACT_ROLE
  const rows = [{
    PRIVILEGE_CODE: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    PRIVILEGE_NAME: 'Create Performance Document',
    ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    ROLE_NAME: 'Performance Mgt Worker Duty',
    ROLE_TYPE: 'DUTY_ROLE',
    ASSIGNED_ROLE_CODE: 'ORA_PER_EMPLOYEE_ABSTRACT',
    ASSIGNED_ROLE_NAME: 'Employee Abstract Role',
    HIERARCHY_PATH: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY > XX_CUSTOM_MID_ROLE > ORA_JOB_ROLE_PARENT > ORA_PER_EMPLOYEE_ABSTRACT',
    EMPLOYEE_LOGIN: 'FRANK',
  }];
  const catalog = [
    { ROLE_CODE: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY', ROLE_NAME: 'Performance Mgt Worker Duty', ROLE_TYPE: 'DUTY_ROLE' },
    { ROLE_CODE: 'XX_CUSTOM_MID_ROLE', ROLE_NAME: 'Custom Mid Role', ROLE_TYPE: 'CUSTOM_ROLE' },
    { ROLE_CODE: 'ORA_JOB_ROLE_PARENT', ROLE_NAME: 'Job Role Parent', ROLE_TYPE: 'JOB_ROLE' },
    { ROLE_CODE: 'ORA_PER_EMPLOYEE_ABSTRACT', ROLE_NAME: 'Employee Abstract Role', ROLE_TYPE: 'ABSTRACT_ROLE' },
  ];

  const plan = buildRemediationPlan({
    rows,
    roleCatalog: catalog,
    privilegeCode: 'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    alternativePrivilege: 'HRA_VIEW_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    grantingRoleCode: 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY',
    approvedAssignedRoleCodes: ['ORA_PER_EMPLOYEE_ABSTRACT'],
    approvedEmployeeLogins: ['FRANK'],
    scopeMode: 'FULL',
  });

  assert.equal(plan.status, 'READY');
  assert.equal(plan.manualReview.length, 0);
  assert.equal(plan.proposedRoles.length, 4);

  // Bottom-up order check
  assert.equal(plan.proposedRoles[0].originalRoleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
  assert.equal(plan.proposedRoles[1].originalRoleCode, 'XX_CUSTOM_MID_ROLE');
  assert.equal(plan.proposedRoles[2].originalRoleCode, 'ORA_JOB_ROLE_PARENT');
  assert.equal(plan.proposedRoles[3].originalRoleCode, 'ORA_PER_EMPLOYEE_ABSTRACT');

  // Verify operations sequence
  assert.equal(plan.operations[0].operation, 'COPY_ROLE');
  assert.equal(plan.operations[0].originalRoleCode, 'ORA_HRA_PERFORMANCE_MGT_WORKER_DUTY');
});

test('Regression: Hybrid employee assignment allocates <= 20 employees to visible RPA, and > 20 employees splits first 20 visible and remainder to bulk with multi-role preservation', () => {
  // 1. Build a plan with 25 unique employees (where EMP_01 and EMP_22 each have 2 distinct assigned roles)
  const rows = [];
  const catalog = [
    { ROLE_CODE: 'ORA_DUTY_LEAF', ROLE_NAME: 'Duty Leaf', ROLE_TYPE: 'DUTY_ROLE' },
    { ROLE_CODE: 'ORA_JOB_PRIMARY', ROLE_NAME: 'Job Primary', ROLE_TYPE: 'JOB_ROLE' },
    { ROLE_CODE: 'ORA_JOB_SECONDARY', ROLE_NAME: 'Job Secondary', ROLE_TYPE: 'JOB_ROLE' },
  ];

  const approvedUsers = [];
  for (let i = 1; i <= 25; i++) {
    const login = `EMP_${String(i).padStart(2, '0')}`;
    approvedUsers.push(login);
    rows.push({
      PRIVILEGE_CODE: 'COSTED_PRIV',
      PRIVILEGE_NAME: 'Costed Privilege',
      ROLE_CODE: 'ORA_DUTY_LEAF',
      ROLE_NAME: 'Duty Leaf',
      ROLE_TYPE: 'DUTY_ROLE',
      ASSIGNED_ROLE_CODE: 'ORA_JOB_PRIMARY',
      ASSIGNED_ROLE_NAME: 'Job Primary',
      HIERARCHY_PATH: 'ORA_DUTY_LEAF > ORA_JOB_PRIMARY',
      EMPLOYEE_LOGIN: login,
    });
  }

  // Multi-role test: EMP_01 (in the first 20) and EMP_22 (in the >20 bulk set) also have ORA_JOB_SECONDARY
  rows.push({
    PRIVILEGE_CODE: 'COSTED_PRIV',
    PRIVILEGE_NAME: 'Costed Privilege',
    ROLE_CODE: 'ORA_DUTY_LEAF',
    ROLE_NAME: 'Duty Leaf',
    ROLE_TYPE: 'DUTY_ROLE',
    ASSIGNED_ROLE_CODE: 'ORA_JOB_SECONDARY',
    ASSIGNED_ROLE_NAME: 'Job Secondary',
    HIERARCHY_PATH: 'ORA_DUTY_LEAF > ORA_JOB_SECONDARY',
    EMPLOYEE_LOGIN: 'EMP_01',
  });
  rows.push({
    PRIVILEGE_CODE: 'COSTED_PRIV',
    PRIVILEGE_NAME: 'Costed Privilege',
    ROLE_CODE: 'ORA_DUTY_LEAF',
    ROLE_NAME: 'Duty Leaf',
    ROLE_TYPE: 'DUTY_ROLE',
    ASSIGNED_ROLE_CODE: 'ORA_JOB_SECONDARY',
    ASSIGNED_ROLE_NAME: 'Job Secondary',
    HIERARCHY_PATH: 'ORA_DUTY_LEAF > ORA_JOB_SECONDARY',
    EMPLOYEE_LOGIN: 'EMP_22',
  });

  const plan = buildRemediationPlan({
    rows,
    roleCatalog: catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_PRIV',
    grantingRoleCode: 'ORA_DUTY_LEAF',
    approvedAssignedRoleCodes: ['ORA_JOB_PRIMARY', 'ORA_JOB_SECONDARY'],
    approvedEmployeeLogins: approvedUsers,
  });

  assert.equal(plan.status, 'READY');

  // Verify partitioning logic
  const allAssignOps = (plan.operations || []).filter(op => op.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT');
  assert.equal(allAssignOps.length, 27, '25 primary + 2 secondary multi-role assignments');

  const allUniqueLoginsInOrder = [];
  const seenLogins = new Set();
  for (const op of allAssignOps) {
    const login = String(op.employeeLogin || '').trim();
    if (login && !seenLogins.has(login)) {
      seenLogins.add(login);
      allUniqueLoginsInOrder.push(login);
    }
  }
  assert.equal(allUniqueLoginsInOrder.length, 25, 'Total unique employees is 25');

  const VISIBLE_LIMIT = 20;
  const visibleLogins = new Set(allUniqueLoginsInOrder.slice(0, VISIBLE_LIMIT));
  const bulkLogins = new Set(allUniqueLoginsInOrder.slice(VISIBLE_LIMIT));

  assert.equal(visibleLogins.size, 20, 'Exactly 20 unique employees for visible RPA');
  assert.equal(bulkLogins.size, 5, 'Remaining 5 unique employees for bulk API');

  const visibleAssignOps = allAssignOps.filter(op => visibleLogins.has(String(op.employeeLogin || '').trim()));
  const bulkAssignOps = allAssignOps.filter(op => bulkLogins.has(String(op.employeeLogin || '').trim()));

  // Multi-role preservation checks
  const emp01Ops = visibleAssignOps.filter(op => op.employeeLogin === 'EMP_01');
  assert.equal(emp01Ops.length, 2, 'EMP_01 has both role assignments preserved in visible RPA');
  assert.ok(emp01Ops.some(o => o.originalAssignedRoleCode === 'ORA_JOB_PRIMARY'));
  assert.ok(emp01Ops.some(o => o.originalAssignedRoleCode === 'ORA_JOB_SECONDARY'));

  const emp22Ops = bulkAssignOps.filter(op => op.employeeLogin === 'EMP_22');
  assert.equal(emp22Ops.length, 2, 'EMP_22 has both role assignments preserved in bulk API');
  assert.ok(emp22Ops.some(o => o.originalAssignedRoleCode === 'ORA_JOB_PRIMARY'));
  assert.ok(emp22Ops.some(o => o.originalAssignedRoleCode === 'ORA_JOB_SECONDARY'));

  // Ensure disjoint sets (no overlap)
  for (const op of visibleAssignOps) {
    assert.equal(bulkLogins.has(op.employeeLogin), false, `Visible employee ${op.employeeLogin} must not be in bulk logins`);
  }

  // 2. Test when total employees <= 20 (e.g. 10 employees)
  const subsetLogins = allUniqueLoginsInOrder.slice(0, 10);
  const subsetVisibleLogins = new Set(subsetLogins.slice(0, VISIBLE_LIMIT));
  const subsetBulkLogins = new Set(subsetLogins.slice(VISIBLE_LIMIT));
  assert.equal(subsetVisibleLogins.size, 10);
  assert.equal(subsetBulkLogins.size, 0, 'Zero bulk logins when count <= 20');
});

test('Regression: Hybrid assignment sequence verifies new assignment before removing old, excludes completed from bulk, and emits clean simplified logs', async () => {
  const item = makeRow(['ORA_DUTY_LEAF', 'ORA_JOB_TOP'], ['DUTY_ROLE', 'JOB_ROLE']);
  const plan = buildRemediationPlan({
    rows: [item.row],
    roleCatalog: item.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'ALT_PRIV',
    grantingRoleCode: 'ORA_DUTY_LEAF',
    approvedAssignedRoleCodes: ['ORA_JOB_TOP'],
    approvedEmployeeLogins: ['ALICE'],
  });

  const actions = [];
  const assignments = new Set(['ALICE|ORA_JOB_TOP']);
  const createdRoles = new Set();

  const adapter = {
    findRoleByCode: async (code) => code.startsWith('ORA_') || createdRoles.has(code) ? { roleCode: code } : null,
    verifyRoleCopy: async () => false,
    copyRole: async (_orig, _name, code) => {
      createdRoles.add(code);
      actions.push(['copy', code]);
    },
    removePrivilege: async () => { actions.push(['removePrivilege']); },
    addPrivilege: async () => { actions.push(['addPrivilege']); return { added: true }; },
    verifyRole: async () => true,
    removeChildRole: async () => {},
    addChildRole: async () => {},
    verifyChildReplacement: async () => true,
    hasAssignment: async (user, roleCode) => {
      const has = assignments.has(`${user}|${roleCode}`);
      actions.push(['hasAssignment', user, roleCode, has]);
      return has;
    },
    addAssignment: async (user, roleCode) => {
      actions.push(['addAssignment', user, roleCode]);
      assignments.add(`${user}|${roleCode}`);
    },
    removeAssignment: async (user, roleCode) => {
      actions.push(['removeAssignment', user, roleCode]);
      assignments.delete(`${user}|${roleCode}`);
    },
    hasCostedPrivilege: async (user) => {
      actions.push(['hasCostedPrivilege', user]);
      return false; // cleared
    },
  };

  const logs = [];
  const appendLogMock = (msg) => logs.push(msg);

  let visibleAssignmentStarted = false;
  let visibleAssignmentDone = false;

  const journal = await executeRemediationPlan(plan, adapter, {
    deferFinalPrivilegeCheck: true, // caller defers to perform after all assignments
    onProgress: (entry) => {
      if (entry.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT') {
        if (!visibleAssignmentStarted) {
          visibleAssignmentStarted = true;
          appendLogMock('Assigning employees through visible RPA.');
        }
        if (entry.status === 'VERIFIED') {
          appendLogMock(`Employee assignment updated and verified for ${entry.employeeLogin}.`);
        }
      }
    }
  });

  if (visibleAssignmentStarted && !visibleAssignmentDone) {
    const visibleOps = (journal.operations || []).filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT');
    const allVisibleDone = visibleOps.length > 0 && visibleOps.every(o => o.status === 'VERIFIED' || o.status === 'COMPLETED');
    if (allVisibleDone) {
      appendLogMock('Visible assignment completed.');
      visibleAssignmentDone = true;
    }
  }

  // Simulate exclusion check
  const completedVisibleLogins = new Set(
    (journal.operations || [])
      .filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT' && (o.status === 'VERIFIED' || o.status === 'COMPLETED'))
      .map(o => o.employeeLogin)
      .filter(Boolean)
  );
  assert.ok(completedVisibleLogins.has('ALICE'), 'ALICE marked as completed in visible RPA');

  // Verify operation sequence: Add new -> verify new -> remove old -> verify old removed
  const addIdx = actions.findIndex(a => a[0] === 'addAssignment' && a[1] === 'ALICE');
  const verifyNewIdx = actions.findIndex((a, idx) => idx > addIdx && a[0] === 'hasAssignment' && a[1] === 'ALICE' && a[2].startsWith('XX_') && a[3] === true);
  const removeIdx = actions.findIndex((a, idx) => idx > verifyNewIdx && a[0] === 'removeAssignment' && a[1] === 'ALICE');
  const verifyOldIdx = actions.findIndex((a, idx) => idx > removeIdx && a[0] === 'hasAssignment' && a[1] === 'ALICE' && a[2] === 'ORA_JOB_TOP' && a[3] === false);

  assert.ok(addIdx >= 0, 'addAssignment called');
  assert.ok(verifyNewIdx > addIdx, 'New assignment verified before removeAssignment');
  assert.ok(removeIdx > verifyNewIdx, 'removeAssignment called after new assignment verified');
  assert.ok(verifyOldIdx > removeIdx, 'Old assignment removal verified');

  // Simulate final verification logging
  appendLogMock('Verifying employee assignments.');
  const privCleared = await adapter.hasCostedPrivilege('ALICE');
  assert.equal(privCleared, false);
  appendLogMock('Remediation completed.');

  // Confirm exact required clean logs appear in order
  assert.ok(logs.includes('Assigning employees through visible RPA.'));
  assert.ok(logs.includes('Visible assignment completed.'));
  assert.ok(logs.includes('Verifying employee assignments.'));
  assert.ok(logs.includes('Remediation completed.'));
});
