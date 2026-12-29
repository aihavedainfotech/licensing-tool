'use strict';

const { getOracleConfig, buildAuthHeaders } = require('./oracleRoleDiscovery');

function assertLiveOracleWriteAllowed(actionLabel = 'Oracle bulk write') {
  if (process.env.REMEDIATION_READ_ONLY === 'true') {
    throw new Error(`BLOCKED: REMEDIATION_READ_ONLY=true is active; "${actionLabel}" is disabled.`);
  }
  if (process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED !== 'true') {
    throw new Error(`BLOCKED: ORACLE_LIVE_MODIFICATIONS_ENABLED=true is required before "${actionLabel}" can execute.`);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeEmployeeLogin(emp) {
  if (!emp) return '';
  if (typeof emp === 'string') return emp.trim();
  return String(emp.username || emp.userLogin || emp.login || emp.id || emp.name || '').trim();
}

function extractTargetLogins(employees = []) {
  const seen = new Map();
  for (const emp of Array.isArray(employees) ? employees : []) {
    const raw = normalizeEmployeeLogin(emp);
    if (!raw) continue;
    const key = raw.toUpperCase();
    if (!seen.has(key)) seen.set(key, raw);
  }
  return Array.from(seen.entries()).map(([upper, raw]) => ({ upper, raw }));
}

async function requestOracle(url, options = {}, fetchFn = fetch, timeoutMs = 20000) {
  const response = await fetchFn(url, {
    ...options,
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  const text = await response.text().catch(() => '');
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  if (!response.ok) {
    const detail = json?.detail || json?.title || json?.['o:errorDetails']?.[0]?.detail || text.slice(0, 240);
    const err = new Error(`Oracle API ${response.status}: ${detail || response.statusText}`);
    err.status = response.status;
    err.body = text;
    err.json = json;
    throw err;
  }
  return { status: response.status, json, text };
}

async function findRoleRecord(cfg, headers, roleCode, fetchFn = fetch, roleName = '') {
  const exactCode = String(roleCode || '').trim();
  const cleanName = String(roleName || '').trim();
  if (!exactCode) return null;

  let scimRole = null;
  let lastError = '';
  try {
    const scimUrl = `${cfg.cleanBase}/hcmRestApi/scim/Roles?filter=${encodeURIComponent(`name eq "${exactCode}"`)}`;
    const { json } = await requestOracle(scimUrl, { method: 'GET', headers }, fetchFn, 15000);
    const items = Array.isArray(json?.Resources) ? json.Resources : [];
    scimRole = items.find(r => String(r?.name || '').trim().toUpperCase() === exactCode.toUpperCase()) || null;
  } catch (err) {
    lastError = err.message;
  }

  if (!scimRole && cleanName) {
    try {
      const scimByNameUrl = `${cfg.cleanBase}/hcmRestApi/scim/Roles?filter=${encodeURIComponent(`displayName eq "${cleanName}"`)}`;
      const { json } = await requestOracle(scimByNameUrl, { method: 'GET', headers }, fetchFn, 15000);
      const items = Array.isArray(json?.Resources) ? json.Resources : [];
      scimRole = items.find(r => String(r?.name || '').trim().toUpperCase() === exactCode.toUpperCase())
        || (items.length === 1 && String(items[0]?.displayName || '').trim().toLowerCase() === cleanName.toLowerCase() ? items[0] : null);
    } catch (err) {
      if (!lastError) lastError = err.message;
    }
  }

  let restRole = null;
  try {
    const lovUrl = `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/rolesLOV?q=${encodeURIComponent(`RoleCode=${exactCode}`)}`;
    const { json } = await requestOracle(lovUrl, { method: 'GET', headers }, fetchFn, 15000);
    const items = Array.isArray(json?.items) ? json.items : [];
    restRole = items.find(r => String(r?.RoleCode || r?.RoleCommonName || '').trim().toUpperCase() === exactCode.toUpperCase()) || null;
  } catch (err) {
    if (!lastError) lastError = err.message;
  }

  if (!restRole) {
    try {
      const restUrl = `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/roles?q=${encodeURIComponent(`RoleCommonName=${exactCode}`)}`;
      const { json } = await requestOracle(restUrl, { method: 'GET', headers }, fetchFn, 15000);
      const items = Array.isArray(json?.items) ? json.items : [];
      restRole = items.find(r => String(r?.RoleCommonName || r?.RoleCode || r?.Code || '').trim().toUpperCase() === exactCode.toUpperCase()) || null;
    } catch (err) {
      if (!lastError) lastError = err.message;
    }
  }

  if (!scimRole && !restRole) return lastError ? { error: lastError } : null;
  return {
    roleCode: restRole?.RoleCommonName || restRole?.RoleCode || scimRole?.name || exactCode,
    scimGuid: scimRole?.id || null,
    restRoleId: restRole?.RoleId ?? null,
    members: Array.isArray(scimRole?.members) ? scimRole.members : [],
  };
}

async function waitForRoleRecord(cfg, headers, roleCode, fetchFn = fetch, attempts = 36, delayMs = 5000, onWait = () => {}, roleName = '') {
  let restFallback = null;
  let lastError = '';
  for (let i = 0; i < attempts; i++) {
    const rec = await findRoleRecord(cfg, headers, roleCode, fetchFn, roleName);
    if (rec?.error) {
      lastError = rec.error;
    } else if (rec?.scimGuid) {
      return rec;
    } else if (rec && rec.restRoleId !== null) {
      restFallback = rec;
      // Give SCIM up to 3 extra polls to index the newly submitted role so batched SCIM PATCH can be used
      if (i >= 3) return rec;
    }
    if (i < attempts - 1) {
      onWait(i + 1, attempts, lastError);
      await sleep(delayMs);
    }
  }
  if (restFallback) return restFallback;
  return lastError ? { error: lastError } : null;
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const count = Math.max(1, Math.min(concurrency, items.length || 1));
  const runners = Array.from({ length: count }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Resolves target employee logins to Oracle User GUIDs using paginated SCIM /Users,
 * paginated HCM REST userAccounts, and targeted per-user lookup for any stragglers.
 */
function formatBatchSample(users = []) {
  if (!Array.isArray(users) || users.length === 0) return '';
  const names = users.map(u => u.raw || u.userName || u).filter(Boolean);
  if (names.length <= 4) return names.join(', ');
  return `${names.slice(0, 3).join(', ')} … ${names[names.length - 1]}`;
}

async function resolveUserGuids({
  cfg,
  headers,
  targetLogins,
  oldRoleMembers = [],
  concurrency = 8,
  onProgress = () => {},
  fetchFn = fetch,
}) {
  const resolved = new Map(); // upperLogin -> { upper, raw, guid, userName }
  const needed = new Set(targetLogins.map(t => t.upper));

  const recordMatch = (candidateKey, guid, canonicalName) => {
    const key = String(candidateKey || '').trim().toUpperCase();
    if (!key || !guid || !needed.has(key) || resolved.has(key)) return;
    resolved.set(key, {
      upper: key,
      raw: targetLogins.find(t => t.upper === key)?.raw || canonicalName || key,
      guid: String(guid),
      userName: canonicalName || key,
    });
  };

  // Seed from old role's SCIM members if displayName matches login
  for (const m of oldRoleMembers) {
    if (m?.value && m?.displayName) {
      recordMatch(m.displayName, m.value, m.displayName);
    }
  }

  // 1. Bulk paginate SCIM Users (500/page) until all targetLogins resolved or exhausted
  if (resolved.size < needed.size) {
    let startIndex = 1;
    const pageSize = 500;
    for (let page = 0; page < 80 && resolved.size < needed.size; page++) {
      let json = null;
      try {
        const url = `${cfg.cleanBase}/hcmRestApi/scim/Users?attributes=id,userName,emails&startIndex=${startIndex}&count=${pageSize}`;
        ({ json } = await requestOracle(url, { method: 'GET', headers }, fetchFn, 20000));
      } catch {
        break;
      }
      const resources = Array.isArray(json?.Resources) ? json.Resources : [];
      if (resources.length === 0) break;

      for (const u of resources) {
        if (!u?.id) continue;
        recordMatch(u.userName, u.id, u.userName);
        if (Array.isArray(u.emails)) {
          for (const e of u.emails) {
            if (e?.value) recordMatch(e.value, u.id, u.userName);
          }
        }
      }
      onProgress({ phase: 'RESOLVING_USERS', resolved: resolved.size, total: needed.size, page: page + 1 });

      const totalResults = Number(json?.totalResults);
      startIndex += resources.length;
      if ((Number.isFinite(totalResults) && startIndex > totalResults) || resources.length < pageSize) {
        break;
      }
    }
  }

  // 2. Fallback bulk paginate HCM REST userAccounts if any remain unresolved
  if (resolved.size < needed.size) {
    let offset = 0;
    const limit = 500;
    for (let page = 0; page < 80 && resolved.size < needed.size; page++) {
      let json = null;
      try {
        const url = `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/userAccounts?fields=GUID,Username,PersonNumber&onlyData=true&limit=${limit}&offset=${offset}`;
        ({ json } = await requestOracle(url, { method: 'GET', headers }, fetchFn, 20000));
      } catch {
        break;
      }
      const items = Array.isArray(json?.items) ? json.items : [];
      if (items.length === 0) break;

      for (const u of items) {
        if (!u?.GUID) continue;
        recordMatch(u.Username, u.GUID, u.Username);
        if (u.PersonNumber) recordMatch(u.PersonNumber, u.GUID, u.Username || String(u.PersonNumber));
      }
      onProgress({ phase: 'RESOLVING_USERS', resolved: resolved.size, total: needed.size, page: page + 1 });

      offset += items.length;
      if (!json?.hasMore) break;
    }
  }

  // 3. Targeted lookup for any remaining stragglers (capped to avoid 7,460 serial calls if pod blocked bulk list)
  const missing = targetLogins.filter(t => !resolved.has(t.upper));
  if (missing.length > 0 && missing.length <= 250) {
    await runWithConcurrency(missing, concurrency, async (t) => {
      try {
        const scimUrl = `${cfg.cleanBase}/hcmRestApi/scim/Users?filter=${encodeURIComponent(`userName eq "${t.raw}"`)}`;
        const { json } = await requestOracle(scimUrl, { method: 'GET', headers }, fetchFn, 12000);
        const match = (json?.Resources || []).find(u => String(u?.userName || '').trim().toUpperCase() === t.upper);
        if (match?.id) {
          recordMatch(t.upper, match.id, match.userName || t.raw);
          return;
        }
      } catch { /* try userAccounts below */ }

      try {
        const restUrl = `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/userAccounts?q=${encodeURIComponent(`Username=${t.raw}`)}&fields=GUID,Username&onlyData=true`;
        const { json } = await requestOracle(restUrl, { method: 'GET', headers }, fetchFn, 12000);
        const match = (json?.items || []).find(u => String(u?.Username || '').trim().toUpperCase() === t.upper);
        if (match?.GUID) {
          recordMatch(t.upper, match.GUID, match.Username || t.raw);
        }
      } catch { /* remain unresolved */ }
    });
  }

  const resolvedList = targetLogins
    .filter(t => resolved.has(t.upper))
    .map(t => resolved.get(t.upper));
  const unresolvedUsers = targetLogins
    .filter(t => !resolved.has(t.upper))
    .map(t => t.raw);

  return { resolvedList, unresolvedUsers };
}

function buildScimPatchPayload(format, operation, users) {
  const opLower = operation === 'REMOVE' ? 'remove' : 'add';
  if (format === 'patch_op') {
    return {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{
        op: opLower,
        path: 'members',
        value: users.map(u => ({ value: u.guid })),
      }],
    };
  }
  return {
    members: users.map(u => ({ value: u.guid, operation })),
  };
}

function isIdempotentMembershipError(err, operation) {
  const msg = String(err?.message || err?.body || '').toLowerCase();
  if (operation === 'ADD') {
    return err?.status === 409 || msg.includes('already a member') || msg.includes('already exists') || msg.includes('already assigned');
  }
  return msg.includes('not a member') || msg.includes('does not exist') || msg.includes('not assigned');
}

function isUnsupportedPatchEndpointError(err) {
  return err?.status === 403 || err?.status === 404 || err?.status === 405 || err?.status === 501;
}

async function patchScimRoleMembersWithBisect({
  cfg,
  headers,
  roleGuid,
  operation,
  users,
  scimFormatRef,
  onBatchSucceeded = null,
  fetchFn = fetch,
}) {
  if (!users || users.length === 0) return { succeeded: [], failed: [], unsupported: false };

  const scimHeaders = { ...headers, 'Content-Type': 'application/scim+json' };
  const url = `${cfg.cleanBase}/hcmRestApi/scim/Roles/${encodeURIComponent(roleGuid)}`;

  const sendBatch = async (batch) => {
    const formatsToTry = scimFormatRef.format
      ? [scimFormatRef.format]
      : ['patch_op', 'oracle_members'];

    let lastErr = null;
    for (const fmt of formatsToTry) {
      try {
        await requestOracle(url, {
          method: 'PATCH',
          headers: scimHeaders,
          body: JSON.stringify(buildScimPatchPayload(fmt, operation, batch)),
        }, fetchFn, 30000);
        scimFormatRef.format = fmt;
        return { ok: true };
      } catch (err) {
        lastErr = err;
        // Retry with alternate payload shape only when format isn't locked yet and error looks like schema/media mismatch
        if (!scimFormatRef.format && (err.status === 400 || err.status === 415 || err.status === 500)) {
          continue;
        }
        break;
      }
    }
    return { ok: false, error: lastErr };
  };

  const attempt = await sendBatch(users);
  if (attempt.ok) {
    if (onBatchSucceeded) onBatchSucceeded(users);
    return { succeeded: users, failed: [], unsupported: false };
  }

  if (isUnsupportedPatchEndpointError(attempt.error)) {
    return { succeeded: [], failed: users, unsupported: true, error: attempt.error };
  }

  if (users.length === 1) {
    if (isIdempotentMembershipError(attempt.error, operation)) {
      if (onBatchSucceeded) onBatchSucceeded(users);
      return { succeeded: users, failed: [], unsupported: false };
    }
    return {
      succeeded: [],
      failed: [{ user: users[0].raw, error: attempt.error?.message || 'SCIM PATCH failed' }],
      unsupported: false,
    };
  }

  const mid = Math.ceil(users.length / 2);
  const left = await patchScimRoleMembersWithBisect({
    cfg, headers, roleGuid, operation, users: users.slice(0, mid), scimFormatRef, onBatchSucceeded, fetchFn,
  });
  if (left.unsupported) return left;
  const right = await patchScimRoleMembersWithBisect({
    cfg, headers, roleGuid, operation, users: users.slice(mid), scimFormatRef, onBatchSucceeded, fetchFn,
  });
  if (right.unsupported) return right;

  return {
    succeeded: [...left.succeeded, ...right.succeeded],
    failed: [...left.failed, ...right.failed],
    unsupported: false,
  };
}

async function assignViaHcmRest({
  cfg,
  headers,
  newRoleRec,
  users,
  concurrency = 8,
  onChunkDone = () => {},
  fetchFn = fetch,
}) {
  const succeeded = [];
  const failed = [];
  const recentChunk = [];
  let done = 0;

  await runWithConcurrency(users, concurrency, async (u) => {
    const url = `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/userAccounts/${encodeURIComponent(u.guid)}/child/userAccountRoles`;
    const payload = newRoleRec.restRoleId !== null && newRoleRec.restRoleId !== undefined
      ? { RoleId: newRoleRec.restRoleId }
      : { RoleCommonName: newRoleRec.roleCode };
    try {
      await requestOracle(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      }, fetchFn, 15000);
      succeeded.push(u);
      recentChunk.push(u);
    } catch (err) {
      if (isIdempotentMembershipError(err, 'ADD')) {
        succeeded.push(u);
        recentChunk.push(u);
      } else {
        failed.push({ user: u.raw, error: err.message });
      }
    }
    done += 1;
    if (done % 10 === 0 || done === users.length) {
      const batchUsers = recentChunk.splice(0, recentChunk.length);
      onChunkDone(succeeded.length, users.length, batchUsers);
    }
  });

  return { succeeded, failed };
}

async function verifyRoleMemberships({
  cfg,
  headers,
  roleCode,
  roleRec,
  users = [],
  expectPresent = true,
  concurrency = 10,
  fetchFn = fetch,
}) {
  const verifiedUsers = [];
  const failedUsers = [];
  const uncertainUsers = [];
  if (!Array.isArray(users) || users.length === 0) {
    return { verifiedUsers, failedUsers, uncertainUsers, source: 'none' };
  }

  // Primary read-back: fetch fresh role record from SCIM (single batched read).
  // Never treat an empty members array (e.g. truncated/omitted SCIM response) as proof of removal.
  let freshRole = null;
  let readBackSource = 'scim_role_members';
  try {
    freshRole = await findRoleRecord(cfg, headers, roleCode, fetchFn);
  } catch {
    freshRole = null;
  }

  const hasAuthoritativeMembers = Boolean(
    freshRole && freshRole.scimGuid && Array.isArray(freshRole.members) &&
    freshRole.members.length > 0
  );

  if (hasAuthoritativeMembers) {
    const memberIds = new Set();
    const memberDisplays = new Set();
    for (const m of freshRole.members) {
      if (m?.value) memberIds.add(String(m.value).trim().toUpperCase());
      if (m?.display) memberDisplays.add(String(m.display).trim().toUpperCase());
      if (m?.userName) memberDisplays.add(String(m.userName).trim().toUpperCase());
    }
    for (const u of users) {
      const idMatch = u.guid && memberIds.has(String(u.guid).trim().toUpperCase());
      const nameMatch = u.raw && memberDisplays.has(String(u.raw).trim().toUpperCase());
      const present = Boolean(idMatch || nameMatch);
      if ((expectPresent && present) || (!expectPresent && !present)) {
        verifiedUsers.push(u);
      } else {
        failedUsers.push({
          user: u.raw,
          error: expectPresent
            ? `Read-back verification failed: "${u.raw}" not found in "${roleCode}" members.`
            : `Read-back verification failed: "${u.raw}" still present in "${roleCode}" members.`,
        });
      }
    }
    return { verifiedUsers, failedUsers, uncertainUsers, source: readBackSource, memberCount: freshRole.members.length };
  }

  // Fallback read-back: query userAccounts?q=Username=...&expand=userAccountRoles per user.
  readBackSource = 'hcm_rest_user_account_roles';
  const codeUpper = String(roleCode || '').trim().toUpperCase();
  await runWithConcurrency(users, concurrency, async (u) => {
    try {
      const url = `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/userAccounts?q=${encodeURIComponent(`Username=${u.raw}`)}&expand=userAccountRoles&onlyData=true`;
      const { json } = await requestOracle(url, { method: 'GET', headers }, fetchFn, 15000);
      const accounts = Array.isArray(json?.items) ? json.items : [];
      if (accounts.length === 0) {
        uncertainUsers.push({ user: u.raw, error: `Read-back could not locate userAccount "${u.raw}".` });
        return;
      }
      const hasExpandedRoles = accounts.some(a => Array.isArray(a?.userAccountRoles));
      if (!hasExpandedRoles) {
        uncertainUsers.push({ user: u.raw, error: `Read-back omitted userAccountRoles for "${u.raw}"; verification uncertain.` });
        return;
      }
      const roles = accounts.flatMap(a => Array.isArray(a?.userAccountRoles) ? a.userAccountRoles : []);
      if (roles.length === 0 && expectPresent) {
        // An account endpoint that omits expanded roles is treated as uncertain instead of silently passing.
        uncertainUsers.push({ user: u.raw, error: `Read-back returned no role entries for "${u.raw}"; verification uncertain.` });
        return;
      }
      const present = roles.some(r => String(r?.RoleCommonName || r?.RoleCode || '').trim().toUpperCase() === codeUpper);
      if ((expectPresent && present) || (!expectPresent && !present)) {
        verifiedUsers.push(u);
      } else {
        failedUsers.push({
          user: u.raw,
          error: expectPresent
            ? `Read-back verification failed: "${u.raw}" missing "${roleCode}" in userAccountRoles.`
            : `Read-back verification failed: "${u.raw}" still holds "${roleCode}" in userAccountRoles.`,
        });
      }
    } catch (err) {
      uncertainUsers.push({ user: u.raw, error: `Read-back error for "${u.raw}": ${err.message}` });
    }
  });

  return { verifiedUsers, failedUsers, uncertainUsers, source: readBackSource, memberCount: null };
}

async function revokeViaHcmRest({
  cfg,
  headers,
  oldRoleCode,
  users,
  concurrency = 8,
  onChunkDone = () => {},
  fetchFn = fetch,
}) {
  const succeeded = [];
  const failed = [];
  const recentChunk = [];
  let done = 0;

  await runWithConcurrency(users, concurrency, async (u) => {
    const listUrl = `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/userAccounts/${encodeURIComponent(u.guid)}/child/userAccountRoles?q=${encodeURIComponent(`RoleCommonName=${oldRoleCode}`)}&limit=10`;
    try {
      const { json } = await requestOracle(listUrl, { method: 'GET', headers }, fetchFn, 15000);
      const items = Array.isArray(json?.items) ? json.items : [];
      const match = items.find(r => String(r?.RoleCommonName || r?.RoleCode || '').trim().toUpperCase() === oldRoleCode.toUpperCase());
      if (!match) {
        succeeded.push(u);
        recentChunk.push(u);
      } else {
        const selfHref = match.links?.find(l => l.rel === 'self')?.href;
        const roleMapId = match.UserRoleId ?? match.RoleMappingId ?? match.Id;
        const delUrl = selfHref
          || (roleMapId ? `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/userAccounts/${encodeURIComponent(u.guid)}/child/userAccountRoles/${encodeURIComponent(roleMapId)}` : null);
        if (!delUrl) {
          throw new Error(`Missing userAccountRoles delete identifier for ${u.raw}`);
        }
        await requestOracle(delUrl, { method: 'DELETE', headers }, fetchFn, 15000);
        succeeded.push(u);
        recentChunk.push(u);
      }
    } catch (err) {
      failed.push({ user: u.raw, error: err.message });
    }
    done += 1;
    if (done % 10 === 0 || done === users.length) {
      const batchUsers = recentChunk.splice(0, recentChunk.length);
      onChunkDone(succeeded.length, users.length, batchUsers);
    }
  });

  return { succeeded, failed };
}

/**
 * Automates bulk user-role assignment (and optional old-role revocation) for >20 users
 * via Oracle SCIM Roles PATCH (batched) with automatic fallback to HCM REST userAccountRoles.
 */
async function bulkSwapRoleMembersViaApi({
  podUrl,
  username,
  password,
  oldRoleCode,
  newRoleCode,
  newRoleName = '',
  employees = [],
  removeOriginalRole = true,
  batchSize = 100,
  concurrency = 8,
  jobId = null,
  onProgress = () => {},
  onCheckpoint = null,
  appendLog = () => {},
  fetchFn = fetch,
  respectReadOnlyFlags = false,
}) {
  if (fetchFn === fetch || respectReadOnlyFlags) {
    assertLiveOracleWriteAllowed(`bulkSwapRoleMembersViaApi(${oldRoleCode} -> ${newRoleCode})`);
  }
  const targetLogins = extractTargetLogins(employees);
  if (targetLogins.length === 0) {
    return {
      attempted: 0,
      resolved: 0,
      assigned: 0,
      revoked: 0,
      unresolvedUsers: [],
      failedAssignUsers: [],
      failedRevokeUsers: [],
      method: 'none',
    };
  }

  const cfg = getOracleConfig({ podUrl, username, password });
  if (!cfg.cleanBase || !cfg.username || !cfg.password) {
    throw new Error('Oracle credentials are not configured in backend .env for bulk user sync.');
  }
  const headers = buildAuthHeaders(cfg.username, cfg.password);

  appendLog(jobId, `\n👥 [BULK USER SYNC] Automating role swap for ${targetLogins.length} user(s): "${oldRoleCode}" → "${newRoleCode}"...`);
  onProgress({ phase: 'LOOKUP_ROLES', assigned: 0, revoked: 0, total: targetLogins.length, message: `Looking up "${newRoleCode}" in Oracle SCIM/REST...` });

  const newRoleRec = await waitForRoleRecord(cfg, headers, newRoleCode, fetchFn, 36, 5000, (attempt, total, errMsg) => {
    appendLog(jobId, `  ⏳ Waiting for "${newRoleCode}" to finish indexing in Oracle SCIM/REST (${attempt}/${total})${errMsg ? ` [${errMsg}]` : ''}...`);
    onProgress({
      phase: 'LOOKUP_ROLES',
      assigned: 0,
      revoked: 0,
      total: targetLogins.length,
      message: `Waiting for "${newRoleCode}" in Oracle SCIM/REST (${attempt}/${total})...`,
    });
  }, newRoleName);
  if (!newRoleRec || (!newRoleRec.scimGuid && newRoleRec.restRoleId === null)) {
    const detail = newRoleRec?.error ? ` (${newRoleRec.error})` : '';
    throw new Error(`New custom role "${newRoleCode}" could not be found in Oracle SCIM/REST after submission${detail}.`);
  }

  const rawOldRole = oldRoleCode ? await findRoleRecord(cfg, headers, oldRoleCode, fetchFn) : null;
  const oldRoleRec = rawOldRole && !rawOldRole.error ? rawOldRole : null;

  appendLog(jobId, `  🔍 Resolving Oracle user GUIDs for ${targetLogins.length} user(s)...`);
  let lastLoggedResolved = 0;
  const { resolvedList, unresolvedUsers } = await resolveUserGuids({
    cfg,
    headers,
    targetLogins,
    oldRoleMembers: oldRoleRec?.members || [],
    concurrency,
    onProgress: (p) => {
      if (p.resolved - lastLoggedResolved >= 1000 || p.resolved === p.total) {
        lastLoggedResolved = p.resolved;
        appendLog(jobId, `  🔎 [GUID Lookup] Resolved ${p.resolved}/${p.total} Oracle user GUID(s)...`);
      }
      onProgress({
        phase: 'RESOLVING_USERS',
        assigned: 0,
        revoked: 0,
        resolved: p.resolved,
        attempted: targetLogins.length,
        total: targetLogins.length,
        message: `Resolving Oracle users (${p.resolved}/${p.total})...`,
      });
    },
    fetchFn,
  });

  appendLog(jobId, `  ✅ Resolved ${resolvedList.length}/${targetLogins.length} Oracle user GUID(s)${unresolvedUsers.length > 0 ? ` (${unresolvedUsers.length} unresolved)` : ''}.`);
  if (resolvedList.length === 0) {
    throw new Error(`Could not resolve any of the ${targetLogins.length} user logins to Oracle user accounts.`);
  }

  let assignedUsers = [];
  let failedAssignUsers = [];
  let usedMethod = newRoleRec.scimGuid ? 'scim_patch' : 'hcm_rest';
  const scimFormatRef = { format: null };
  const batchLog = [];

  // Assign newRoleCode
  if (newRoleRec.scimGuid) {
    const totalBatches = Math.ceil(resolvedList.length / batchSize);
    appendLog(jobId, `  ➕ Assigning "${newRoleCode}" to ${resolvedList.length} user(s) via batched SCIM PATCH (${totalBatches} batches of up to ${batchSize})...`);
    let scimUnsupported = false;
    for (let i = 0; i < resolvedList.length; i += batchSize) {
      const batchIdx = Math.floor(i / batchSize) + 1;
      const chunk = resolvedList.slice(i, i + batchSize);
      const currentBatchUsers = chunk.map(u => u.raw);
      onProgress({
        phase: 'ASSIGNING_USERS',
        assigned: assignedUsers.length,
        revoked: 0,
        resolved: resolvedList.length,
        attempted: targetLogins.length,
        total: resolvedList.length,
        method: usedMethod,
        batchIndex: batchIdx,
        totalBatches,
        currentBatchUsers,
        message: `Adding users to "${newRoleCode}" (${assignedUsers.length}/${resolvedList.length}, batch ${batchIdx}/${totalBatches})...`,
      });
      const res = await patchScimRoleMembersWithBisect({
        cfg,
        headers,
        roleGuid: newRoleRec.scimGuid,
        operation: 'ADD',
        users: chunk,
        scimFormatRef,
        onBatchSucceeded: (leafUsers) => {
          assignedUsers.push(...leafUsers);
          if (leafUsers.length < chunk.length) {
            const leafSample = formatBatchSample(leafUsers);
            appendLog(jobId, `    ↳ [Added] +${leafUsers.length} user(s) to "${newRoleCode}" (${assignedUsers.length}/${resolvedList.length}) [${leafSample}]`);
            onProgress({
              phase: 'ASSIGNING_USERS',
              assigned: assignedUsers.length,
              revoked: 0,
              resolved: resolvedList.length,
              attempted: targetLogins.length,
              total: resolvedList.length,
              method: usedMethod,
              batchIndex: batchIdx,
              totalBatches,
              currentBatchUsers,
              addedUsers: leafUsers.map(u => u.raw),
              message: `Adding users to "${newRoleCode}" (${assignedUsers.length}/${resolvedList.length}, batch ${batchIdx}/${totalBatches})...`,
            });
          }
        },
        fetchFn,
      });
      if (res.unsupported) {
        scimUnsupported = true;
        appendLog(jobId, `  ⚠ SCIM Role PATCH not permitted (${res.error?.message || 'unsupported'}); switching to HCM REST userAccountRoles...`);
        break;
      }
      failedAssignUsers.push(...res.failed);
      const sample = formatBatchSample(res.succeeded.length > 0 ? res.succeeded : chunk);
      const entry = `ADD Batch ${batchIdx}/${totalBatches}: +${res.succeeded.length} (${assignedUsers.length}/${resolvedList.length}) [${sample}]`;
      batchLog.push(entry);
      appendLog(jobId, `    ↳ [Batch ${batchIdx}/${totalBatches}] Added ${res.succeeded.length} user(s) to "${newRoleCode}" (${assignedUsers.length}/${resolvedList.length}) [${sample}]`);
      onProgress({
        phase: 'ASSIGNING_USERS',
        assigned: assignedUsers.length,
        revoked: 0,
        resolved: resolvedList.length,
        attempted: targetLogins.length,
        total: resolvedList.length,
        method: usedMethod,
        batchIndex: batchIdx,
        totalBatches,
        currentBatchUsers: [],
        addedUsers: res.succeeded.map(u => u.raw),
        batchEntry: entry,
        message: `Assigning "${newRoleCode}" (${assignedUsers.length}/${resolvedList.length} users, batch ${batchIdx}/${totalBatches})...`,
      });
      if (
        onCheckpoint &&
        assignedUsers.length > 0 &&
        totalBatches >= 2 &&
        batchIdx < totalBatches &&
        (batchIdx === 1 || batchIdx % 20 === 0)
      ) {
        await onCheckpoint({
          phase: 'ASSIGNING_USERS',
          batchIdx,
          totalBatches,
          assigned: assignedUsers.length,
          resolved: resolvedList.length,
        });
      }
    }

    if (scimUnsupported) {
      assignedUsers = [];
      failedAssignUsers = [];
      usedMethod = 'hcm_rest';
      let lastRestAssignLog = 0;
      onProgress({
        phase: 'ASSIGNING_USERS',
        assigned: 0,
        revoked: 0,
        resolved: resolvedList.length,
        attempted: targetLogins.length,
        total: resolvedList.length,
        method: usedMethod,
        currentBatchUsers: resolvedList.slice(0, concurrency).map(u => u.raw),
        message: `Adding users to "${newRoleCode}" via HCM REST (0/${resolvedList.length} users)...`,
      });
      const restRes = await assignViaHcmRest({
        cfg,
        headers,
        newRoleRec,
        users: resolvedList,
        concurrency,
        onChunkDone: (count, total, batchUsers = []) => {
          let batchEntry = null;
          if (batchUsers.length > 0) {
            appendLog(jobId, `    ↳ [HCM REST] Added ${batchUsers.length} user(s) to "${newRoleCode}" (${count}/${total}) [${formatBatchSample(batchUsers)}]`);
          }
          if (count - lastRestAssignLog >= 100 || count === total) {
            lastRestAssignLog = count;
            batchEntry = `REST ADD: ${count}/${total} users assigned`;
            batchLog.push(batchEntry);
          }
          onProgress({
            phase: 'ASSIGNING_USERS',
            assigned: count,
            revoked: 0,
            resolved: resolvedList.length,
            attempted: targetLogins.length,
            total,
            method: usedMethod,
            addedUsers: batchUsers.map(u => u.raw),
            batchEntry,
            message: `Assigning "${newRoleCode}" via HCM REST (${count}/${total} users)...`,
          });
        },
        fetchFn,
      });
      assignedUsers = restRes.succeeded;
      failedAssignUsers = restRes.failed;
    }
  } else {
    usedMethod = 'hcm_rest';
    appendLog(jobId, `  ➕ Assigning "${newRoleCode}" to ${resolvedList.length} user(s) via HCM REST userAccountRoles...`);
    onProgress({
      phase: 'ASSIGNING_USERS',
      assigned: 0,
      revoked: 0,
      resolved: resolvedList.length,
      attempted: targetLogins.length,
      total: resolvedList.length,
      method: usedMethod,
      currentBatchUsers: resolvedList.slice(0, concurrency).map(u => u.raw),
      message: `Adding users to "${newRoleCode}" via HCM REST (0/${resolvedList.length} users)...`,
    });
    let lastRestAssignLog = 0;
    const restRes = await assignViaHcmRest({
      cfg,
      headers,
      newRoleRec,
      users: resolvedList,
      concurrency,
      onChunkDone: (count, total, batchUsers = []) => {
        let batchEntry = null;
        if (batchUsers.length > 0) {
          appendLog(jobId, `    ↳ [HCM REST] Added ${batchUsers.length} user(s) to "${newRoleCode}" (${count}/${total}) [${formatBatchSample(batchUsers)}]`);
        }
        if (count - lastRestAssignLog >= 100 || count === total) {
          lastRestAssignLog = count;
          batchEntry = `REST ADD: ${count}/${total} users assigned`;
          batchLog.push(batchEntry);
        }
        onProgress({
          phase: 'ASSIGNING_USERS',
          assigned: count,
          revoked: 0,
          resolved: resolvedList.length,
          attempted: targetLogins.length,
          total,
          method: usedMethod,
          addedUsers: batchUsers.map(u => u.raw),
          batchEntry,
          message: `Assigning "${newRoleCode}" via HCM REST (${count}/${total} users)...`,
        });
      },
      fetchFn,
    });
    assignedUsers = restRes.succeeded;
    failedAssignUsers = restRes.failed;
  }

  appendLog(jobId, `  ✅ Assign requests succeeded for "${newRoleCode}": ${assignedUsers.length}/${resolvedList.length} user(s)${failedAssignUsers.length > 0 ? ` (${failedAssignUsers.length} failed)` : ''}.`);
  if (assignedUsers.length === 0) {
    const firstErr = failedAssignUsers[0]?.error || 'No users assigned';
    throw new Error(`Bulk assignment of "${newRoleCode}" failed for all ${resolvedList.length} resolved users: ${firstErr}`);
  }

  // Separate Oracle read-back verification BEFORE revoking any old role!
  let verifiedAssignedUsers = [];
  let unverifiedAssignUsers = [];
  let assignReadBackSource = 'skipped';
  onProgress({
    phase: 'VERIFYING_ASSIGNMENTS',
    assigned: assignedUsers.length,
    verified: 0,
    revoked: 0,
    pending: assignedUsers.length,
    failedCount: failedAssignUsers.length,
    resolved: resolvedList.length,
    attempted: targetLogins.length,
    method: usedMethod,
    message: `Verifying persisted "${newRoleCode}" assignments via Oracle read-back (${assignedUsers.length} user(s))...`,
  });
  const assignCheck = await verifyRoleMemberships({
    cfg,
    headers,
    roleCode: newRoleCode,
    roleRec: newRoleRec,
    users: assignedUsers,
    expectPresent: true,
    concurrency,
    fetchFn,
  });
  verifiedAssignedUsers = assignCheck.verifiedUsers;
  unverifiedAssignUsers = [...assignCheck.failedUsers, ...assignCheck.uncertainUsers];
  assignReadBackSource = assignCheck.source;
  if (unverifiedAssignUsers.length > 0) {
    appendLog(jobId, `  ⚠ Read-back verification: ${verifiedAssignedUsers.length}/${assignedUsers.length} persisted; ${unverifiedAssignUsers.length} unverified (original role preserved for unverified users).`);
  } else {
    appendLog(jobId, `  ✅ Read-back verification confirmed ${verifiedAssignedUsers.length}/${assignedUsers.length} assignment(s) persisted in Oracle (${assignReadBackSource}).`);
  }
  onProgress({
    phase: 'VERIFYING_ASSIGNMENTS',
    assigned: assignedUsers.length,
    verified: verifiedAssignedUsers.length,
    revoked: 0,
    pending: Math.max(0, resolvedList.length - verifiedAssignedUsers.length),
    failedCount: failedAssignUsers.length + unverifiedAssignUsers.length,
    resolved: resolvedList.length,
    attempted: targetLogins.length,
    method: usedMethod,
    verifiedUsers: verifiedAssignedUsers.map(u => u.raw),
    failedUsers: [...failedAssignUsers, ...unverifiedAssignUsers],
    message: `Verified ${verifiedAssignedUsers.length}/${assignedUsers.length} "${newRoleCode}" assignment(s) persisted (${assignReadBackSource}).`,
  });

  if (onCheckpoint) {
    await onCheckpoint({
      phase: 'ASSIGN_COMPLETE',
      assigned: assignedUsers.length,
      verified: verifiedAssignedUsers.length,
      resolved: resolvedList.length,
    });
  }

  // Revoke oldRoleCode ONLY for users whose newRoleCode assignment was READ-BACK VERIFIED
  let revokedUsers = [];
  let failedRevokeUsers = [];
  let verifiedRevokedUsers = [];
  let unverifiedRevokeUsers = [];
  if (removeOriginalRole && oldRoleCode && verifiedAssignedUsers.length > 0) {
    if (usedMethod === 'scim_patch' && oldRoleRec?.scimGuid) {
      const totalRevokeBatches = Math.ceil(verifiedAssignedUsers.length / batchSize);
      appendLog(jobId, `  ➖ Revoking "${oldRoleCode}" from ${verifiedAssignedUsers.length} verified user(s) via batched SCIM PATCH (${totalRevokeBatches} batches)...`);
      let revokeUnsupported = false;
      for (let i = 0; i < verifiedAssignedUsers.length; i += batchSize) {
        const batchIdx = Math.floor(i / batchSize) + 1;
        const chunk = verifiedAssignedUsers.slice(i, i + batchSize);
        const currentBatchUsers = chunk.map(u => u.raw);
        onProgress({
          phase: 'REVOKING_OLD_ROLE',
          assigned: assignedUsers.length,
          verified: verifiedAssignedUsers.length,
          revoked: revokedUsers.length,
          pending: Math.max(0, verifiedAssignedUsers.length - revokedUsers.length),
          failedCount: failedAssignUsers.length + unverifiedAssignUsers.length + failedRevokeUsers.length,
          resolved: resolvedList.length,
          attempted: targetLogins.length,
          total: verifiedAssignedUsers.length,
          method: usedMethod,
          batchIndex: batchIdx,
          totalBatches: totalRevokeBatches,
          currentBatchUsers,
          message: `Removing "${oldRoleCode}" (${revokedUsers.length}/${verifiedAssignedUsers.length} users, batch ${batchIdx}/${totalRevokeBatches})...`,
        });
        const res = await patchScimRoleMembersWithBisect({
          cfg,
          headers,
          roleGuid: oldRoleRec.scimGuid,
          operation: 'REMOVE',
          users: chunk,
          scimFormatRef,
          onBatchSucceeded: (leafUsers) => {
            revokedUsers.push(...leafUsers);
            if (leafUsers.length < chunk.length) {
              appendLog(jobId, `    ↳ [Revoked] -${leafUsers.length} user(s) from "${oldRoleCode}" (${revokedUsers.length}/${verifiedAssignedUsers.length}) [${formatBatchSample(leafUsers)}]`);
            }
          },
          fetchFn,
        });
        if (res.unsupported) {
          revokeUnsupported = true;
          break;
        }
        failedRevokeUsers.push(...res.failed);
        const sample = formatBatchSample(res.succeeded.length > 0 ? res.succeeded : chunk);
        const entry = `REMOVE Batch ${batchIdx}/${totalRevokeBatches}: -${res.succeeded.length} (${revokedUsers.length}/${verifiedAssignedUsers.length}) [${sample}]`;
        batchLog.push(entry);
        appendLog(jobId, `    ↳ [Batch ${batchIdx}/${totalRevokeBatches}] Revoked "${oldRoleCode}" from ${res.succeeded.length} user(s) (${revokedUsers.length}/${verifiedAssignedUsers.length}) [${sample}]`);
        onProgress({
          phase: 'REVOKING_OLD_ROLE',
          assigned: assignedUsers.length,
          verified: verifiedAssignedUsers.length,
          revoked: revokedUsers.length,
          pending: Math.max(0, verifiedAssignedUsers.length - revokedUsers.length),
          failedCount: failedAssignUsers.length + unverifiedAssignUsers.length + failedRevokeUsers.length,
          resolved: resolvedList.length,
          attempted: targetLogins.length,
          total: verifiedAssignedUsers.length,
          method: usedMethod,
          batchIndex: batchIdx,
          totalBatches: totalRevokeBatches,
          currentBatchUsers: [],
          revokedUsers: res.succeeded.map(u => u.raw),
          batchEntry: entry,
          message: `Removing "${oldRoleCode}" (${revokedUsers.length}/${verifiedAssignedUsers.length} users, batch ${batchIdx}/${totalRevokeBatches})...`,
        });
      }
      if (revokeUnsupported) {
        revokedUsers = [];
        failedRevokeUsers = [];
        let lastRestRevokeLog = 0;
        const restRevoke = await revokeViaHcmRest({
          cfg,
          headers,
          oldRoleCode,
          users: verifiedAssignedUsers,
          concurrency,
          onChunkDone: (count, total, batchUsers = []) => {
            let batchEntry = null;
            if (count - lastRestRevokeLog >= 100 || count === total) {
              lastRestRevokeLog = count;
              batchEntry = `REST REMOVE: ${count}/${total} users revoked`;
              batchLog.push(batchEntry);
              appendLog(jobId, `    ↳ [HCM REST] Revoked "${oldRoleCode}" from ${count}/${total} user(s)...`);
            }
            onProgress({
              phase: 'REVOKING_OLD_ROLE',
              assigned: assignedUsers.length,
              verified: verifiedAssignedUsers.length,
              revoked: count,
              resolved: resolvedList.length,
              attempted: targetLogins.length,
              total,
              method: 'hcm_rest',
              revokedUsers: batchUsers.map(u => u.raw),
              batchEntry,
              message: `Removing "${oldRoleCode}" via HCM REST (${count}/${total} users)...`,
            });
          },
          fetchFn,
        });
        revokedUsers = restRevoke.succeeded;
        failedRevokeUsers = restRevoke.failed;
      }
    } else {
      appendLog(jobId, `  ➖ Revoking "${oldRoleCode}" from ${verifiedAssignedUsers.length} verified user(s) via HCM REST...`);
      let lastRestRevokeLog = 0;
      const restRevoke = await revokeViaHcmRest({
        cfg,
        headers,
        oldRoleCode,
        users: verifiedAssignedUsers,
        concurrency,
        onChunkDone: (count, total, batchUsers = []) => {
          let batchEntry = null;
          if (count - lastRestRevokeLog >= 100 || count === total) {
            lastRestRevokeLog = count;
            batchEntry = `REST REMOVE: ${count}/${total} users revoked`;
            batchLog.push(batchEntry);
            appendLog(jobId, `    ↳ [HCM REST] Revoked "${oldRoleCode}" from ${count}/${total} user(s)...`);
          }
          onProgress({
            phase: 'REVOKING_OLD_ROLE',
            assigned: assignedUsers.length,
            verified: verifiedAssignedUsers.length,
            revoked: count,
            resolved: resolvedList.length,
            attempted: targetLogins.length,
            total,
            method: 'hcm_rest',
            revokedUsers: batchUsers.map(u => u.raw),
            batchEntry,
            message: `Removing "${oldRoleCode}" via HCM REST (${count}/${total} users)...`,
          });
        },
        fetchFn,
      });
      revokedUsers = restRevoke.succeeded;
      failedRevokeUsers = restRevoke.failed;
    }

    // Separate read-back verification confirming oldRoleCode was actually removed
    if (revokedUsers.length > 0) {
      const revokeCheck = await verifyRoleMemberships({
        cfg,
        headers,
        roleCode: oldRoleCode,
        roleRec: oldRoleRec,
        users: revokedUsers,
        expectPresent: false,
        concurrency,
        fetchFn,
      });
      verifiedRevokedUsers = revokeCheck.verifiedUsers;
      unverifiedRevokeUsers = [...revokeCheck.failedUsers, ...revokeCheck.uncertainUsers];
      if (unverifiedRevokeUsers.length > 0) {
        appendLog(jobId, `  ⚠ Removal read-back: ${verifiedRevokedUsers.length}/${revokedUsers.length} confirmed removed; ${unverifiedRevokeUsers.length} still present or uncertain.`);
      } else {
        appendLog(jobId, `  ✅ Removal read-back confirmed "${oldRoleCode}" removed from ${verifiedRevokedUsers.length}/${revokedUsers.length} user(s).`);
      }
    }
    appendLog(jobId, `  ✅ Revoked "${oldRoleCode}" from ${verifiedRevokedUsers.length}/${verifiedAssignedUsers.length} user(s)${failedRevokeUsers.length + unverifiedRevokeUsers.length > 0 ? ` (${failedRevokeUsers.length + unverifiedRevokeUsers.length} failed/unverified)` : ''}.`);
  }

  // Post-sync member count snapshot
  const verifiedRole = await findRoleRecord(cfg, headers, newRoleCode, fetchFn).catch(() => null);
  const verifiedMemberCount = Array.isArray(verifiedRole?.members) && verifiedRole.members.length > 0
    ? verifiedRole.members.length
    : null;
  if (verifiedMemberCount !== null) {
    appendLog(jobId, `  🔎 Verified "${newRoleCode}" SCIM member count: ${verifiedMemberCount}.`);
  }

  return {
    oldRoleCode,
    newRoleCode,
    attempted: targetLogins.length,
    resolved: resolvedList.length,
    assigned: assignedUsers.length,
    verifiedAssigned: verifiedAssignedUsers.length,
    revoked: removeOriginalRole ? revokedUsers.length : 0,
    verifiedRevoked: removeOriginalRole ? verifiedRevokedUsers.length : 0,
    verifiedMemberCount,
    assignReadBackSource,
    unresolvedUsers,
    failedAssignUsers,
    unverifiedAssignUsers,
    failedRevokeUsers,
    unverifiedRevokeUsers,
    verifiedAssignedLogins: verifiedAssignedUsers.map(u => u.raw),
    verifiedRevokedLogins: verifiedRevokedUsers.map(u => u.raw),
    batchLog: batchLog.slice(-50),
    sampleUsers: verifiedAssignedUsers.slice(0, 15).map(u => u.raw),
    method: usedMethod,
  };
}

module.exports = {
  bulkSwapRoleMembersViaApi,
  verifyRoleMemberships,
  extractTargetLogins,
  resolveUserGuids,
};
