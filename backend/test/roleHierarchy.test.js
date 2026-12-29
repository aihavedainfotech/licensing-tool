'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildHierarchyGraph, buildRemediationPlan, summarizeExecutionStatus } = require('../services/roleHierarchy');
const { executeRemediationPlan } = require('../services/roleHierarchyExecutor');

function fixture(path, types = [], extra = {}) {
  const catalog = path.map((code, i) => ({ ROLE_CODE: code, ROLE_NAME: `Role ${i}`, ROLE_TYPE: types[i] === undefined ? 'JOB_ROLE' : types[i] }));
  return {
    catalog,
    row: {
      PRIVILEGE_CODE: 'COSTED_PRIV', ROLE_CODE: path[0], ROLE_NAME: catalog[0].ROLE_NAME,
      ROLE_TYPE: catalog[0].ROLE_TYPE, ASSIGNED_ROLE_CODE: path[path.length - 1],
      ASSIGNED_ROLE_NAME: catalog.at(-1).ROLE_NAME, EMPLOYEE_LOGIN: 'ALICE',
      HIERARCHY_PATH: path.join(' > '), RELATIONSHIP_TYPE: path.length === 1 ? 'DIRECT' : 'INHERITED',
      ...extra,
    },
  };
}

function readyPlan(paths, options = {}) {
  const rows = paths.map(p => p.row);
  const roleCatalog = paths.flatMap(p => p.catalog);
  const users = options.users || paths.map(p => p.row.EMPLOYEE_LOGIN).filter(Boolean);
  const roleCodes = options.assignedRoleCodes || paths.map(p => p.row.ASSIGNED_ROLE_CODE).filter(Boolean);
  return buildRemediationPlan({
    rows, roleCatalog, privilegeCode: 'COSTED_PRIV', alternativePrivilege: 'VIEW_PRIV',
    approvedAssignedRoleCodes: roleCodes, approvedEmployeeLogins: users,
    ...(options.planOptions || {}),
  });
}

test('01 direct Job Role is a single-node bottom-up plan', () => {
  const plan = readyPlan([fixture(['ORA_A_JOB'])]);
  assert.equal(plan.status, 'READY');
  assert.deepEqual(plan.proposedRoles.map(r => r.originalRoleCode), ['ORA_A_JOB']);
  assert.equal(plan.operations[0].operation, 'COPY_ROLE');
});

test('02 Duty Role inherited by a Job Role creates two clones and an edge replacement', () => {
  const f = fixture(['ORA_DUTY', 'ORA_JOB'], ['DUTY_ROLE', 'JOB_ROLE']);
  const plan = readyPlan([f]);
  assert.equal(plan.status, 'READY');
  assert.equal(plan.proposedRoles.length, 2);
  assert.ok(plan.operations.some(o => o.operation === 'REPLACE_CHILD_ROLE'));
});

test('03 arbitrary multilevel Duty Role paths are planned bottom-up', () => {
  const f = fixture(['ORA_DUTY_C', 'ORA_DUTY_B', 'ORA_DUTY_A_JOB'], ['DUTY_ROLE', 'DUTY_ROLE', 'JOB_ROLE']);
  const plan = readyPlan([f], { planOptions: { scopeMode: 'FULL' } });
  assert.deepEqual(plan.proposedRoles.map(r => r.originalRoleCode), ['ORA_DUTY_C', 'ORA_DUTY_B', 'ORA_DUTY_A_JOB']);
});

test('04 Job Role inheriting another Job Role is supported', () => {
  const f = fixture(['ORA_JOB_B', 'ORA_JOB_A'], ['JOB_ROLE', 'JOB_ROLE']);
  assert.equal(readyPlan([f]).status, 'READY');
});

test('05 shared Duty Role can be reused across two approved parents', () => {
  const a = fixture(['ORA_DUTY', 'ORA_PARENT_A'], ['DUTY_ROLE', 'JOB_ROLE'], { EMPLOYEE_LOGIN: 'ALICE' });
  const b = fixture(['ORA_DUTY', 'ORA_PARENT_B'], ['DUTY_ROLE', 'JOB_ROLE'], { EMPLOYEE_LOGIN: 'BOB' });
  const plan = readyPlan([a, b]);
  assert.equal(plan.proposedRoles.filter(r => r.originalRoleCode === 'ORA_DUTY').length, 1);
  assert.equal(plan.operations.filter(o => o.operation === 'REPLACE_CHILD_ROLE').length, 2);
});

test('06 multiple inheritance paths remain distinct', () => {
  const a = fixture(['ORA_COSTED', 'ORA_PARENT_A'], ['DUTY_ROLE', 'JOB_ROLE'], { EMPLOYEE_LOGIN: 'ALICE' });
  const b = fixture(['ORA_COSTED', 'ORA_PARENT_B'], ['DUTY_ROLE', 'JOB_ROLE'], { EMPLOYEE_LOGIN: 'BOB' });
  assert.equal(buildHierarchyGraph([a.row, b.row], { roleCatalog: [...a.catalog, ...b.catalog] }).paths.length, 2);
});

test('07 Data Role requires manual review', () => {
  const f = fixture(['ORA_DUTY', 'ORA_DATA'], ['DUTY_ROLE', 'DATA_ROLE']);
  assert.equal(readyPlan([f], { planOptions: { isolateUnsupportedBranches: false } }).status, 'MANUAL_REVIEW');
});

test('08 Abstract Role is supported directly in standard remediation flow', () => {
  const f = fixture(['ORA_DUTY', 'ORA_ABSTRACT'], ['DUTY_ROLE', 'ABSTRACT_ROLE']);
  const plan = readyPlan([f]);
  assert.equal(plan.status, 'READY');
  assert.equal(plan.proposedRoles.length, 2);
});

test('08b Uncopyable role capability limitation reports actual Oracle limitation', () => {
  const f = fixture(['ORA_DUTY', 'ORA_ABSTRACT'], ['DUTY_ROLE', 'ABSTRACT_ROLE']);
  const plan = buildRemediationPlan({
    rows: [f.row],
    roleCatalog: f.catalog,
    privilegeCode: 'COSTED_PRIV',
    alternativePrivilege: 'VIEW_PRIV',
    approvedAssignedRoleCodes: ['ORA_ABSTRACT'],
    approvedEmployeeLogins: ['ALICE'],
    roleCapabilities: {
      ORA_ABSTRACT: { verified: true, copyable: false, reason: 'Oracle Security Console Copy Top Role action is disabled for ORA_ABSTRACT.' },
    },
    isolateUnsupportedBranches: false,
  });
  assert.equal(plan.status, 'MANUAL_REVIEW');
  assert.ok(plan.manualReview.some(m => m.roleCode === 'ORA_ABSTRACT' && m.reason.includes('Copy Top Role action is disabled')));
});

test('09 unknown role category requires manual review', () => {
  const f = fixture(['ORA_DUTY', 'CUSTOM_NODE'], ['DUTY_ROLE', '']);
  assert.equal(readyPlan([f], { planOptions: { isolateUnsupportedBranches: false } }).status, 'MANUAL_REVIEW');
});

test('10 missing employee assignment identity requires manual review', () => {
  const f = fixture(['ORA_JOB'], ['JOB_ROLE'], { EMPLOYEE_LOGIN: '' });
  assert.equal(readyPlan([f], { users: [], assignedRoleCodes: [] }).status, 'MANUAL_REVIEW');
});

test('a single explicitly approved employee can fill a missing report login during approval', () => {
  const f = fixture(['ORA_JOB'], ['JOB_ROLE'], { EMPLOYEE_LOGIN: '' });
  const preview = buildRemediationPlan({ rows: [f.row], roleCatalog: f.catalog, privilegeCode: 'COSTED_PRIV', alternativePrivilege: 'VIEW_PRIV' });
  assert.equal(preview.status, 'MANUAL_REVIEW');
  const approved = buildRemediationPlan({ rows: [f.row], roleCatalog: f.catalog, privilegeCode: 'COSTED_PRIV', alternativePrivilege: 'VIEW_PRIV', approvedAssignedRoleCodes: ['ORA_JOB'], approvedEmployeeLogins: ['ALICE'] });
  assert.equal(approved.status, 'READY');
  assert.equal(approved.assignmentChanges[0].employeeLogin, 'ALICE');
});

test('11 path beginning with a different original role code is blocked', () => {
  const f = fixture(['ORA_A_JOB']);
  f.row.HIERARCHY_PATH = 'ORA_OTHER_JOB';
  assert.equal(readyPlan([f]).status, 'BLOCKED');
});

test('12 assigned role endpoint mismatch is blocked', () => {
  const f = fixture(['ORA_DUTY', 'ORA_JOB']);
  f.row.ASSIGNED_ROLE_CODE = 'ORA_OTHER_JOB';
  assert.equal(readyPlan([f]).status, 'BLOCKED');
});

test('13 missing exact original code never fabricates a code', () => {
  const f = fixture(['ORA_A_JOB']);
  f.row.ROLE_CODE = '';
  assert.equal(readyPlan([f]).status, 'BLOCKED');
  assert.match(readyPlan([f]).validationErrors.join(' '), /ROLE_CODE is required/);
});

test('14 proposed codes preserve XX convention and source codes remain distinct', () => {
  const plan = readyPlan([fixture(['ORA_HXT_TIME_AND_LABOR_MANAGER_JOB'])]);
  const role = plan.proposedRoles[0];
  assert.equal(role.originalRoleCode, 'ORA_HXT_TIME_AND_LABOR_MANAGER_JOB');
  assert.ok(role.newRoleCode.startsWith('XX_'));
  assert.notEqual(role.originalRoleCode, role.newRoleCode);
  assert.ok(role.newRoleCode.length <= 30);
});

test('15 repeated path node is rejected as a cycle', () => {
  const f = fixture(['ORA_A', 'ORA_B', 'ORA_A']);
  assert.equal(readyPlan([f]).status, 'BLOCKED');
  assert.ok(readyPlan([f]).hierarchy.cycles.length > 0);
});

test('16 duplicate edges are deduplicated without dropping paths', () => {
  const a = fixture(['ORA_CHILD', 'ORA_PARENT'], ['DUTY_ROLE', 'JOB_ROLE'], { EMPLOYEE_LOGIN: 'ALICE' });
  const b = fixture(['ORA_CHILD', 'ORA_PARENT'], ['DUTY_ROLE', 'JOB_ROLE'], { EMPLOYEE_LOGIN: 'BOB' });
  const graph = buildHierarchyGraph([a.row, b.row], { roleCatalog: [...a.catalog, ...b.catalog] });
  assert.equal(graph.paths.length, 2);
  assert.equal(graph.edges.length, 1);
});

test('17 executor reuses an existing verified clone', async () => {
  const plan = readyPlan([fixture(['ORA_A_JOB'])]);
  const calls = [];
  const assignments = new Set(['ALICE|ORA_A_JOB']);
  const adapter = {
    findRoleByCode: async code => ({ roleCode: code }),
    verifyRoleCopy: async () => true,
    verifyRole: async () => true,
    removePrivilege: async (...a) => calls.push(['remove', ...a]),
    addPrivilege: async (...a) => calls.push(['add', ...a]),
    removeChildRole: async () => {}, addChildRole: async () => {}, verifyChildReplacement: async () => true,
    hasAssignment: async (user, code) => assignments.has(`${user}|${code}`), addAssignment: async (user, code) => assignments.add(`${user}|${code}`), removeAssignment: async (user, code) => assignments.delete(`${user}|${code}`), hasCostedPrivilege: async () => false,
    copyRole: async () => calls.push(['copy']),
  };
  const result = await executeRemediationPlan(plan, adapter);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(calls.some(c => c[0] === 'copy'), false);
});

test('18 failed relationship replacement halts before employee assignment', async () => {
  const plan = readyPlan([fixture(['ORA_DUTY', 'ORA_JOB'], ['DUTY_ROLE', 'JOB_ROLE'])]);
  let assigned = false;
  const originalCodes = new Set(['ORA_DUTY', 'ORA_JOB']);
  const adapter = {
    findRoleByCode: async code => originalCodes.has(code) ? ({ roleCode: code }) : null, verifyRoleCopy: async () => false,
    copyRole: async () => {}, removePrivilege: async () => {}, addPrivilege: async () => {}, verifyRole: async () => true,
    removeChildRole: async () => {}, addChildRole: async () => {}, verifyChildReplacement: async () => false,
    hasAssignment: async () => true, addAssignment: async () => { assigned = true; }, removeAssignment: async () => {}, hasCostedPrivilege: async () => false,
  };
  const result = await executeRemediationPlan(plan, adapter);
  assert.equal(result.status, 'PARTIAL');
  assert.equal(assigned, false);
});

test('19 assignment executor changes only explicitly approved users and role codes', async () => {
  const plan = readyPlan([fixture(['ORA_JOB'], ['JOB_ROLE'])]);
  const actions = [];
  const assignments = new Set(['ALICE|ORA_JOB']);
  const adapter = {
    findRoleByCode: async code => ({ roleCode: code }), verifyRoleCopy: async () => true,
    copyRole: async () => {}, removePrivilege: async () => {}, addPrivilege: async () => {}, verifyRole: async () => true,
    removeChildRole: async () => {}, addChildRole: async () => {}, verifyChildReplacement: async () => true,
    hasAssignment: async (user, code) => { actions.push(['check', user, code]); return assignments.has(`${user}|${code}`); },
    addAssignment: async (user, code) => { actions.push(['add', user, code]); assignments.add(`${user}|${code}`); },
    removeAssignment: async (user, code) => { actions.push(['remove', user, code]); assignments.delete(`${user}|${code}`); },
    hasCostedPrivilege: async () => false,
  };
  const result = await executeRemediationPlan(plan, adapter);
  assert.equal(result.status, 'COMPLETED');
  assert.ok(actions.some(a => a[0] === 'add' && a[1] === 'ALICE'));
  assert.ok(actions.some(a => a[0] === 'remove' && a[2] === 'ORA_JOB'));
});

test('20 remaining costed privilege prevents a completed result', async () => {
  const plan = readyPlan([fixture(['ORA_JOB'], ['JOB_ROLE'])]);
  const assignments = new Set(['ALICE|ORA_JOB']);
  const adapter = {
    findRoleByCode: async code => ({ roleCode: code }), verifyRoleCopy: async () => true,
    copyRole: async () => {}, removePrivilege: async () => {}, addPrivilege: async () => {}, verifyRole: async () => true,
    removeChildRole: async () => {}, addChildRole: async () => {}, verifyChildReplacement: async () => true,
    hasAssignment: async (user, code) => assignments.has(`${user}|${code}`), addAssignment: async (user, code) => assignments.add(`${user}|${code}`), removeAssignment: async (user, code) => assignments.delete(`${user}|${code}`), hasCostedPrivilege: async () => true,
  };
  const result = await executeRemediationPlan(plan, adapter);
  assert.equal(result.status, 'PARTIAL');
  assert.match(result.error, /remains reachable/);
});

test('hierarchy supports arbitrary depth beyond legacy five-level recursion', () => {
  const codes = Array.from({ length: 12 }, (_, i) => `ROLE_${i}`);
  const f = fixture(codes, codes.map((_, i) => i === 0 ? 'DUTY_ROLE' : 'JOB_ROLE'));
  const plan = readyPlan([f], { planOptions: { scopeMode: 'FULL' } });
  assert.equal(plan.proposedRoles.length, 12);
});

test('execution completion status distinguishes complete, partial, and failed', () => {
  assert.equal(summarizeExecutionStatus(['VERIFIED', 'COMPLETED']), 'COMPLETED');
  assert.equal(summarizeExecutionStatus(['VERIFIED', 'FAILED']), 'PARTIAL');
  assert.equal(summarizeExecutionStatus(['FAILED', 'BLOCKED']), 'FAILED');
});

test('Time and Labor regression fixture preserves exact path direction pending live role-type verification', () => {
  const fixturePath = path.join(__dirname, '..', 'fixtures', 'roleHierarchy', 'time-and-labor-manager.mock.json');
  const fixtureData = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const graph = buildHierarchyGraph(fixtureData.rows, { roleCatalog: fixtureData.roleCatalog });
  assert.deepEqual(graph.paths[0].roleCodes, [
    'ORA_HXT_TIME_AND_LABOR_MANAGER_JOB',
    'HXT_TIME_AND_LABOR_MANAGER_JOB',
    'TIME_AND_LABOR_MANAGER_-_VIEW_ALL_DATA',
  ]);
  const plan = buildRemediationPlan({ ...fixtureData, alternativePrivilege: 'HWM_VIEW_TIME_WORK_AREA_PRIV' });
  assert.equal(plan.status, 'MANUAL_REVIEW');
});
