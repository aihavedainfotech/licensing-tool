'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bulkSwapRoleMembersViaApi } = require('../services/oracleBulkUserSync');

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

test('bulkSwapRoleMembersViaApi resolves 7,460 users via paginated SCIM and swaps via batched SCIM PATCH', async () => {
  const totalUsers = 7460;
  const allUsers = Array.from({ length: totalUsers }, (_, i) => ({
    id: `GUID_${i + 1}`,
    userName: `USER_${i + 1}`,
  }));

  const patchCalls = [];
  const persistedNew = new Set();
  const persistedOld = new Set(allUsers.map(u => u.id));
  const mockFetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    if (method === 'GET' && url.includes('/hcmRestApi/scim/Roles?filter=')) {
      if (url.includes('XX_EMPLOYEE_CUSTOM')) {
        return makeJsonResponse(200, {
          Resources: [{ id: 'ROLE_NEW_GUID', name: 'XX_EMPLOYEE_CUSTOM', members: [...persistedNew].map(id => ({ value: id })) }],
        });
      }
      return makeJsonResponse(200, {
        Resources: [{ id: 'ROLE_OLD_GUID', name: 'ORA_PER_EMPLOYEE_ABSTRACT', members: [...persistedOld].map(id => ({ value: id })) }],
      });
    }
    if (method === 'GET' && url.includes('/hcmRestApi/resources/11.13.18.05/roles?')) {
      return makeJsonResponse(200, { items: [{ RoleId: 9001, RoleCommonName: 'XX_EMPLOYEE_CUSTOM' }] });
    }
    if (method === 'GET' && url.includes('/hcmRestApi/scim/Users?attributes=')) {
      const u = new URL(url);
      const startIndex = Number(u.searchParams.get('startIndex') || '1');
      const count = Number(u.searchParams.get('count') || '500');
      const slice = allUsers.slice(startIndex - 1, startIndex - 1 + count);
      return makeJsonResponse(200, { totalResults: totalUsers, Resources: slice });
    }
    if (method === 'PATCH' && url.includes('/hcmRestApi/scim/Roles/')) {
      const body = JSON.parse(opts.body);
      patchCalls.push({ url, body });
      for (const op of (body.Operations || [])) {
        if (url.includes('ROLE_NEW_GUID') && op.op === 'add') {
          for (const m of (op.value || [])) persistedNew.add(m.value);
        }
        if (url.includes('ROLE_OLD_GUID') && op.op === 'remove') {
          for (const m of (op.value || [])) persistedOld.delete(m.value);
        }
      }
      return makeJsonResponse(200, { status: 'ok' });
    }
    throw new Error(`Unexpected call: ${method} ${url}`);
  };

  const employees = allUsers.map(u => ({ id: u.userName, name: u.userName }));
  const summary = await bulkSwapRoleMembersViaApi({
    podUrl: 'https://example.oraclecloud.com',
    username: 'admin',
    password: 'secret',
    oldRoleCode: 'ORA_PER_EMPLOYEE_ABSTRACT',
    newRoleCode: 'XX_EMPLOYEE_CUSTOM',
    employees,
    batchSize: 500,
    fetchFn: mockFetch,
  });

  assert.equal(summary.attempted, totalUsers);
  assert.equal(summary.resolved, totalUsers);
  assert.equal(summary.assigned, totalUsers);
  assert.equal(summary.revoked, totalUsers);
  assert.equal(summary.method, 'scim_patch');
  assert.equal(summary.unresolvedUsers.length, 0);
  // 15 add batches + 15 remove batches = 30 PATCH requests for 7,460 users
  assert.equal(patchCalls.length, 30);
  assert.equal(patchCalls[0].body.Operations[0].op, 'add');
  assert.equal(patchCalls[15].body.Operations[0].op, 'remove');
});

test('bulkSwapRoleMembersViaApi falls back to Oracle SCIM members format and bisects failing batch without revoking failed user', async () => {
  const users = [
    { id: 'G1', userName: 'U1' },
    { id: 'G2', userName: 'U2' },
    { id: 'G3', userName: 'U3' },
  ];

  const addedGuids = new Set();
  const removedGuids = new Set();

  const mockFetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    if (method === 'GET' && url.includes('/hcmRestApi/scim/Roles?')) {
      const isNew = url.includes('XX_NEW');
      const set = isNew ? addedGuids : new Set(['G1', 'G2', 'G3'].filter(g => !removedGuids.has(g)));
      return makeJsonResponse(200, {
        Resources: [{ id: isNew ? 'NEW_G' : 'OLD_G', name: isNew ? 'XX_NEW' : 'OLD_R', members: [...set].map(value => ({ value })) }],
      });
    }
    if (method === 'GET' && url.includes('/hcmRestApi/resources/11.13.18.05/roles?')) {
      return makeJsonResponse(200, { items: [{ RoleId: 10, RoleCommonName: 'XX_NEW' }] });
    }
    if (method === 'GET' && url.includes('/hcmRestApi/scim/Users?attributes=')) {
      return makeJsonResponse(200, { totalResults: 3, Resources: users });
    }
    if (method === 'PATCH' && url.includes('/hcmRestApi/scim/Roles/')) {
      const body = JSON.parse(opts.body);
      if (body.Operations) {
        return makeJsonResponse(400, { detail: 'Unsupported PatchOp format' });
      }
      const members = body.members || [];
      if (members.some(m => m.value === 'G2' && m.operation === 'ADD')) {
        return makeJsonResponse(422, { detail: 'User G2 is locked' });
      }
      for (const m of members) {
        if (m.operation === 'ADD') addedGuids.add(m.value);
        if (m.operation === 'REMOVE') removedGuids.add(m.value);
      }
      return makeJsonResponse(200, {});
    }
    throw new Error(`Unexpected call: ${method} ${url}`);
  };

  const summary = await bulkSwapRoleMembersViaApi({
    podUrl: 'https://example.oraclecloud.com',
    username: 'admin',
    password: 'secret',
    oldRoleCode: 'OLD_R',
    newRoleCode: 'XX_NEW',
    employees: users.map(u => u.userName),
    batchSize: 10,
    fetchFn: mockFetch,
  });

  assert.equal(summary.assigned, 2);
  assert.equal(summary.revoked, 2);
  assert.deepEqual([...addedGuids].sort(), ['G1', 'G3']);
  // G2 failed assignment so old role MUST NOT be revoked from G2
  assert.deepEqual([...removedGuids].sort(), ['G1', 'G3']);
  assert.equal(summary.failedAssignUsers.length, 1);
  assert.equal(summary.failedAssignUsers[0].user, 'U2');
});

test('bulkSwapRoleMembersViaApi falls back to HCM REST userAccountRoles when SCIM PATCH returns 403', async () => {
  const users = [
    { GUID: 'GUID_A', Username: 'ALICE' },
    { GUID: 'GUID_B', Username: 'BOB' },
  ];
  const restAdded = [];
  const restDeleted = [];
  const newRoleMembers = new Set();
  const oldRoleMembers = new Set(['GUID_A', 'GUID_B']);

  const mockFetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    if (method === 'GET' && url.includes('/hcmRestApi/scim/Roles?')) {
      const isNew = url.includes('XX_NEW');
      const mem = isNew ? newRoleMembers : oldRoleMembers;
      return makeJsonResponse(200, {
        Resources: [{ id: isNew ? 'NEW_G' : 'OLD_G', name: isNew ? 'XX_NEW' : 'OLD_R', members: [...mem].map(value => ({ value })) }],
      });
    }
    if (method === 'GET' && url.includes('/hcmRestApi/resources/11.13.18.05/roles?')) {
      return makeJsonResponse(200, { items: [{ RoleId: 555, RoleCommonName: 'XX_NEW' }] });
    }
    if (method === 'GET' && url.includes('/hcmRestApi/scim/Users?')) {
      return makeJsonResponse(403, { detail: 'SCIM Users disabled' });
    }
    if (method === 'GET' && url.includes('/userAccounts?fields=')) {
      return makeJsonResponse(200, { items: users, hasMore: false });
    }
    if (method === 'PATCH' && url.includes('/hcmRestApi/scim/Roles/')) {
      return makeJsonResponse(403, { detail: 'SCIM Role PATCH forbidden' });
    }
    if (method === 'POST' && url.includes('/child/userAccountRoles')) {
      restAdded.push(url);
      const guid = url.split('/userAccounts/')[1].split('/')[0];
      newRoleMembers.add(guid);
      return makeJsonResponse(201, { UserRoleId: 1 });
    }
    if (method === 'GET' && url.includes('/child/userAccountRoles?q=')) {
      const guid = url.split('/userAccounts/')[1].split('/')[0];
      return makeJsonResponse(200, {
        items: [{ UserRoleId: `MAP_${guid}`, RoleCommonName: 'OLD_R' }],
      });
    }
    if (method === 'DELETE' && url.includes('/child/userAccountRoles/MAP_')) {
      restDeleted.push(url);
      const guid = url.split('/userAccounts/')[1].split('/')[0];
      oldRoleMembers.delete(guid);
      return makeJsonResponse(204, '');
    }
    throw new Error(`Unexpected call: ${method} ${url}`);
  };

  const summary = await bulkSwapRoleMembersViaApi({
    podUrl: 'https://example.oraclecloud.com',
    username: 'admin',
    password: 'secret',
    oldRoleCode: 'OLD_R',
    newRoleCode: 'XX_NEW',
    employees: ['ALICE', 'BOB'],
    fetchFn: mockFetch,
  });

  assert.equal(summary.method, 'hcm_rest');
  assert.equal(summary.assigned, 2);
  assert.equal(summary.revoked, 2);
  assert.equal(restAdded.length, 2);
  assert.equal(restDeleted.length, 2);
});

test('bulkSwapRoleMembersViaApi streams currentBatchUsers before batch 1 and addedUsers/revokedUsers after each batch', async () => {
  const users = [
    { id: 'G1', userName: 'ALICE' },
    { id: 'G2', userName: 'BOB' },
    { id: 'G3', userName: 'CHARLIE' },
  ];
  const events = [];
  const pNew = new Set();
  const pOld = new Set(['G1', 'G2', 'G3']);

  const mockFetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    if (method === 'GET' && url.includes('/hcmRestApi/scim/Roles?')) {
      const isNew = url.includes('XX_NEW');
      const set = isNew ? pNew : pOld;
      return makeJsonResponse(200, {
        Resources: [{ id: isNew ? 'NEW_G' : 'OLD_G', name: isNew ? 'XX_NEW' : 'OLD_R', members: [...set].map(value => ({ value })) }],
      });
    }
    if (method === 'GET' && url.includes('/hcmRestApi/resources/11.13.18.05/roles?')) {
      return makeJsonResponse(200, { items: [{ RoleId: 11, RoleCommonName: 'XX_NEW' }] });
    }
    if (method === 'GET' && url.includes('/hcmRestApi/scim/Users?attributes=')) {
      return makeJsonResponse(200, { totalResults: 3, Resources: users });
    }
    if (method === 'PATCH' && url.includes('/hcmRestApi/scim/Roles/')) {
      const body = JSON.parse(opts.body);
      for (const op of (body.Operations || [])) {
        if (url.includes('NEW_G') && op.op === 'add') (op.value || []).forEach(m => pNew.add(m.value));
        if (url.includes('OLD_G') && op.op === 'remove') (op.value || []).forEach(m => pOld.delete(m.value));
      }
      return makeJsonResponse(200, {});
    }
    throw new Error(`Unexpected call: ${method} ${url}`);
  };

  await bulkSwapRoleMembersViaApi({
    podUrl: 'https://example.oraclecloud.com',
    username: 'admin',
    password: 'secret',
    oldRoleCode: 'OLD_R',
    newRoleCode: 'XX_NEW',
    employees: ['ALICE', 'BOB', 'CHARLIE'],
    batchSize: 2,
    onProgress: (p) => events.push(p),
    fetchFn: mockFetch,
  });

  const assignEvents = events.filter(e => e.phase === 'ASSIGNING_USERS');
  assert.ok(assignEvents.length >= 4);
  // First ASSIGNING_USERS event fires before batch 1 completes with currentBatchUsers populated
  assert.equal(assignEvents[0].assigned, 0);
  assert.equal(assignEvents[0].batchIndex, 1);
  assert.equal(assignEvents[0].totalBatches, 2);
  assert.deepEqual(assignEvents[0].currentBatchUsers, ['ALICE', 'BOB']);

  // Batch 1 completion streams addedUsers
  assert.equal(assignEvents[1].assigned, 2);
  assert.deepEqual(assignEvents[1].addedUsers, ['ALICE', 'BOB']);

  // Batch 2 completion streams remaining user
  const lastAssign = assignEvents[assignEvents.length - 1];
  assert.equal(lastAssign.assigned, 3);
  assert.deepEqual(lastAssign.addedUsers, ['CHARLIE']);

  const revokeDone = events.filter(e => e.phase === 'REVOKING_OLD_ROLE' && Array.isArray(e.revokedUsers));
  assert.equal(revokeDone.length, 2);
  assert.deepEqual(revokeDone[0].revokedUsers, ['ALICE', 'BOB']);
  assert.deepEqual(revokeDone[1].revokedUsers, ['CHARLIE']);
});

test('bulkSwapRoleMembersViaApi logs bisected sub-batches immediately and invokes onCheckpoint', async () => {
  const users = [
    { id: 'G1', userName: 'U1' },
    { id: 'G2', userName: 'U2' },
    { id: 'G3', userName: 'U3' },
  ];
  const logs = [];
  const checkpoints = [];
  const pNew2 = new Set();
  const pOld2 = new Set(['G1', 'G2', 'G3']);

  const mockFetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    if (method === 'GET' && url.includes('/hcmRestApi/scim/Roles?')) {
      const isNew = url.includes('XX_NEW');
      const set = isNew ? pNew2 : pOld2;
      return makeJsonResponse(200, {
        Resources: [{ id: isNew ? 'NEW_G' : 'OLD_G', name: isNew ? 'XX_NEW' : 'OLD_R', members: [...set].map(value => ({ value })) }],
      });
    }
    if (method === 'GET' && url.includes('/hcmRestApi/resources/11.13.18.05/roles?')) {
      return makeJsonResponse(200, { items: [{ RoleId: 12, RoleCommonName: 'XX_NEW' }] });
    }
    if (method === 'GET' && url.includes('/hcmRestApi/scim/Users?attributes=')) {
      return makeJsonResponse(200, { totalResults: 3, Resources: users });
    }
    if (method === 'PATCH' && url.includes('/hcmRestApi/scim/Roles/')) {
      const body = JSON.parse(opts.body);
      const op = body.Operations?.[0]?.op;
      const members = body.Operations?.[0]?.value || [];
      if (op === 'add' && members.some(m => m.value === 'G2')) {
        return makeJsonResponse(422, { detail: 'Locked user G2' });
      }
      if (op === 'remove' && members.some(m => m.value === 'G3')) {
        return makeJsonResponse(422, { detail: 'Protected revoke G3' });
      }
      if (op === 'add') members.forEach(m => pNew2.add(m.value));
      if (op === 'remove') members.forEach(m => pOld2.delete(m.value));
      return makeJsonResponse(200, {});
    }
    throw new Error(`Unexpected call: ${method} ${url}`);
  };

  await bulkSwapRoleMembersViaApi({
    podUrl: 'https://example.oraclecloud.com',
    username: 'admin',
    password: 'secret',
    oldRoleCode: 'OLD_R',
    newRoleCode: 'XX_NEW',
    employees: ['U1', 'U2', 'U3'],
    batchSize: 2,
    appendLog: (_id, msg) => logs.push(msg),
    onCheckpoint: async (cp) => checkpoints.push(cp),
    fetchFn: mockFetch,
  });

  assert.ok(logs.some(l => l.includes('[Added] +1 user(s) to "XX_NEW"') && l.includes('U1')));
  assert.ok(logs.some(l => l.includes('[Revoked] -1 user(s) from "OLD_R"') && l.includes('U1')));
  assert.deepEqual(checkpoints.map(c => c.phase), ['ASSIGNING_USERS', 'ASSIGN_COMPLETE']);
  assert.equal(checkpoints[0].batchIdx, 1);
  assert.equal(checkpoints[1].assigned, 2);
});

test('bulkSwapRoleMembersViaApi resolves role via rolesLOV when SCIM misses it and never falls back to legacy /roles 404', async () => {
  const seenUrls = [];
  const mockFetch = async (url, opts = {}) => {
    seenUrls.push(String(url));
    if (url.includes('/hcmRestApi/scim/Roles?filter=')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ Resources: [] }) };
    }
    if (url.includes('/hcmRestApi/resources/11.13.18.05/rolesLOV?q=')) {
      const code = url.includes('XX_ROLE') ? 'XX_ROLE' : 'ORA_ROLE';
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ items: [{ RoleId: code === 'XX_ROLE' ? 202 : 101, RoleCode: code, RoleName: code }] }),
      };
    }
    if (url.includes('/hcmRestApi/resources/11.13.18.05/roles?q=')) {
      return { ok: false, status: 404, text: async () => 'Not Found' };
    }
    if (url.includes('/hcmRestApi/scim/Users?filter=')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ Resources: [{ id: 'u1', userName: 'ALICE' }] }) };
    }
    if (url.includes('/userAccounts')) {
      if (opts.method === 'POST') return { ok: true, status: 201, text: async () => '{}' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ items: [{ UserAccountId: 'ua1', Username: 'ALICE' }] }) };
    }
    return { ok: true, status: 200, text: async () => '{}' };
  };

  const res = await bulkSwapRoleMembersViaApi({
    podUrl: 'https://example.oracle.test',
    username: 'admin',
    password: 'pw',
    oldRoleCode: 'ORA_ROLE',
    newRoleCode: 'XX_ROLE',
    employees: ['ALICE'],
    removeOriginalRole: false,
    fetchFn: mockFetch,
  });
  assert.ok(seenUrls.some(u => u.includes('/rolesLOV?q=')));
  assert.ok(!seenUrls.some(u => u.includes('/resources/11.13.18.05/roles?q=')));
  assert.equal(res.assigned, 1);
  assert.equal(res.method, 'hcm_rest');
});

test('bulkSwapRoleMembersViaApi read-back verification preserves original role for unverified user', async () => {
  const newMembers = new Set(); // Only U1 will persist; U2 will be silently dropped by mock Oracle PATCH
  const oldMembers = new Set(['id1', 'id2']);
  const revokedIds = [];

  const mockFetch = async (url, opts = {}) => {
    if (url.includes('/scim/Roles?filter=')) {
      const isNew = decodeURIComponent(url).includes('XX_NEW');
      const members = [...(isNew ? newMembers : oldMembers)].map(id => ({ value: id, display: id === 'id1' ? 'U1' : 'U2' }));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          Resources: [{
            id: isNew ? 'guid-new' : 'guid-old',
            name: isNew ? 'XX_NEW' : 'OLD_R',
            members,
          }],
        }),
      };
    }
    if (url.includes('/scim/Users?filter=') || url.includes('/scim/Users?startIndex=')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          totalResults: 2,
          Resources: [{ id: 'id1', userName: 'U1' }, { id: 'id2', userName: 'U2' }],
        }),
      };
    }
    if (opts.method === 'PATCH') {
      const body = JSON.parse(opts.body);
      const ops = body.Operations || [];
      if (url.includes('guid-new')) {
        // Simulate Oracle accepting PATCH 200 OK but persisting ONLY U1 (id1), silently dropping U2 (id2)
        for (const op of ops) {
          for (const m of (op.value || [])) {
            if (m.value === 'id1') newMembers.add('id1');
          }
        }
      } else if (url.includes('guid-old')) {
        for (const op of ops) {
          const vals = Array.isArray(op.value) ? op.value : [];
          for (const m of vals) {
            revokedIds.push(m.value);
            oldMembers.delete(m.value);
          }
          if (op.path && op.path.includes('value eq')) {
            const match = op.path.match(/"([^"]+)"/);
            if (match) { revokedIds.push(match[1]); oldMembers.delete(match[1]); }
          }
        }
      }
      return { ok: true, status: 200, text: async () => '{}' };
    }
    return { ok: true, status: 200, text: async () => '{}' };
  };

  const res = await bulkSwapRoleMembersViaApi({
    podUrl: 'https://example.oracle.test',
    username: 'admin',
    password: 'pw',
    oldRoleCode: 'OLD_R',
    newRoleCode: 'XX_NEW',
    employees: ['U1', 'U2'],
    removeOriginalRole: true,
    batchSize: 10,
    fetchFn: mockFetch,
  });

  assert.equal(res.assigned, 2);
  assert.equal(res.verifiedAssigned, 1);
  assert.equal(res.unverifiedAssignUsers.length, 1);
  assert.equal(res.unverifiedAssignUsers[0].user, 'U2');
  assert.deepEqual(revokedIds, ['id1']); // U2 MUST keep OLD_R!
  assert.equal(oldMembers.has('id2'), true);
  assert.equal(oldMembers.has('id1'), false);
  assert.equal(res.verifiedRevoked, 1);
});

test('Regression: resolveUserGuids never falls back to first result on non-matching username and reports unresolved', async () => {
  const { resolveUserGuids } = require('../services/oracleBulkUserSync');
  const mockFetch = async (url) => {
    if (url.includes('attributes=')) return makeJsonResponse(200, { totalResults: 0, Resources: [] });
    if (url.includes('onlyData=true&limit=')) return makeJsonResponse(200, { hasMore: false, items: [] });
    if (url.includes('scim/Users?filter=')) {
      return makeJsonResponse(200, { Resources: [{ id: 'WRONG_GUID', userName: 'OTHER_PERSON' }] });
    }
    if (url.includes('userAccounts?q=')) {
      return makeJsonResponse(200, { items: [{ GUID: 'WRONG_GUID_2', Username: 'OTHER_PERSON_2' }] });
    }
    return makeJsonResponse(200, {});
  };

  const out = await resolveUserGuids({
    cfg: { cleanBase: 'https://example.oracle.test' },
    headers: {},
    targetLogins: [{ upper: 'REAL_USER', raw: 'REAL_USER' }],
    fetchFn: mockFetch,
  });
  assert.equal(out.resolvedList.length, 0);
  assert.deepEqual(out.unresolvedUsers, ['REAL_USER']);
});

test('Regression: bulkSwapRoleMembersViaApi enforces read-only flags when respectReadOnlyFlags=true', async () => {
  const prevRO = process.env.REMEDIATION_READ_ONLY;
  const prevLive = process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED;
  process.env.REMEDIATION_READ_ONLY = 'true';
  process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED = 'false';
  try {
    await assert.rejects(
      () => bulkSwapRoleMembersViaApi({
        podUrl: 'https://example.oracle.test',
        username: 'u',
        password: 'p',
        oldRoleCode: 'OLD',
        newRoleCode: 'XX_NEW',
        employees: ['ALICE'],
        respectReadOnlyFlags: true,
        fetchFn: async () => makeJsonResponse(200, {}),
      }),
      /REMEDIATION_READ_ONLY|ORACLE_LIVE_MODIFICATIONS_ENABLED/
    );
  } finally {
    process.env.REMEDIATION_READ_ONLY = prevRO;
    process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED = prevLive;
  }
});
