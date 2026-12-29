'use strict';

const { normalizeRoleType, formatIncrementalRoleCandidate, MAX_DUPLICATE_RETRIES } = require('./roleHierarchy');

const ROLE_EXTENSION_KEY = 'urn:ietf:params:scim:schemas:oracle:idcs:extension:role:Role';
const FA_ROLE_EXTENSION_KEY = 'urn:scim:schemas:extension:fa:2.0:faRole';
const KNOWN_ROLE_TYPES = new Set(['JOB_ROLE', 'DUTY_ROLE', 'ABSTRACT_ROLE', 'DATA_ROLE', 'COMMON_ROLE']);

function getOracleConfig(overrides = {}) {
  const rawHost = overrides.podUrl || process.env.ORACLE_HOST || process.env.ORACLE_POD_URL || '';
  const cleanBase = rawHost.trim().replace(/\/+$/, '');
  const username = (overrides.username || process.env.ORACLE_USERNAME || '').trim();
  const password = overrides.password || process.env.ORACLE_PASSWORD || '';
  return { cleanBase, username, password };
}

function buildAuthHeaders(username, password) {
  const token = Buffer.from(`${username}:${password}`).toString('base64');
  return {
    Authorization: `Basic ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
}

function extractRoleTypeFromOracleRecord(record) {
  if (!record || typeof record !== 'object') return { roleType: 'UNKNOWN', roleCategory: '' };

  const ext = record[ROLE_EXTENSION_KEY] || {};
  const faExt = record[FA_ROLE_EXTENSION_KEY] || {};
  const candidates = [
    record.RoleCategory,
    record.roleCategory,
    record.RoleCategoryCode,
    record.roleCategoryCode,
    record.RoleCategoryName,
    record.roleCategoryName,
    record.RoleType,
    record.roleType,
    record.RoleTypeCode,
    record.roleTypeCode,
    record.RoleTypeName,
    record.roleTypeName,
    record.category,
    record.Category,
    ext.category,
    ext.roleCategory,
    ext.RoleCategory,
    ext.roleType,
    faExt.category,
    faExt.roleCategory,
    faExt.RoleCategory,
    faExt.roleType,
  ]
    .map(v => String(v || '').trim())
    .filter(Boolean);

  const firstRaw = candidates[0] || '';
  const isTruthyFlag = (v) => v === true || v === 'Y' || v === 'y' || v === 'true' || v === 1 || v === '1';

  if (
    isTruthyFlag(record.JobRoleFlag) || isTruthyFlag(record.jobRoleFlag) ||
    isTruthyFlag(record.JobRole) || isTruthyFlag(record.jobRole)
  ) {
    return { roleType: 'JOB_ROLE', roleCategory: firstRaw || 'JOB_ROLE' };
  }
  if (
    isTruthyFlag(record.DutyRoleFlag) || isTruthyFlag(record.dutyRoleFlag) ||
    isTruthyFlag(record.DutyRole) || isTruthyFlag(record.dutyRole)
  ) {
    return { roleType: 'DUTY_ROLE', roleCategory: firstRaw || 'DUTY_ROLE' };
  }
  if (
    isTruthyFlag(record.AbstractRoleFlag) || isTruthyFlag(record.abstractRoleFlag) ||
    isTruthyFlag(record.AbstractRole) || isTruthyFlag(record.abstractRole)
  ) {
    return { roleType: 'ABSTRACT_ROLE', roleCategory: firstRaw || 'ABSTRACT_ROLE' };
  }
  if (
    isTruthyFlag(record.DataRoleFlag) || isTruthyFlag(record.dataRoleFlag) ||
    isTruthyFlag(record.DataRole) || isTruthyFlag(record.dataRole)
  ) {
    return { roleType: 'DATA_ROLE', roleCategory: firstRaw || 'DATA_ROLE' };
  }

  for (const raw of candidates) {
    const normalized = normalizeRoleType(raw);
    if (KNOWN_ROLE_TYPES.has(normalized)) {
      return { roleType: normalized, roleCategory: raw };
    }
  }

  return {
    roleType: firstRaw ? normalizeRoleType(firstRaw) : 'UNKNOWN',
    roleCategory: firstRaw,
  };
}

async function fetchJsonSafe(url, headers, fetchFn = fetch, timeoutMs = 12000) {
  const response = await fetchFn(url, {
    method: 'GET',
    headers,
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const err = new Error(`Oracle REST ${response.status}: ${body.slice(0, 160)}`);
    err.status = response.status;
    throw err;
  }
  return await response.json();
}

/**
 * Verifies an exact role code against live Oracle Fusion SCIM / HCM REST APIs (read-only).
 * Never fabricates role codes and never guesses role types from naming conventions.
 */
async function verifyRoleByCode({ roleCode, podUrl, username, password, fetchFn = fetch }) {
  const exactCode = String(roleCode || '').trim();
  if (!exactCode) {
    return { verified: false, error: 'Exact original Oracle role code is required for verification.' };
  }

  const cfg = getOracleConfig({ podUrl, username, password });
  if (!cfg.cleanBase || !cfg.username || !cfg.password) {
    return { verified: false, error: 'Oracle credentials are not configured in backend .env.' };
  }

  const headers = buildAuthHeaders(cfg.username, cfg.password);
  const scimFilter = encodeURIComponent(`name eq "${exactCode}"`);
  const scimUrl = `${cfg.cleanBase}/hcmRestApi/scim/Roles?filter=${scimFilter}`;

  let scimItems = [];
  let restItems = [];
  let scimError = null;
  let restError = null;

  try {
    const scimRes = await fetchJsonSafe(scimUrl, headers, fetchFn);
    scimItems = Array.isArray(scimRes?.Resources) ? scimRes.Resources : [];
  } catch (err) {
    scimError = err;
  }

  const exactScimMatches = scimItems.filter(item =>
    String(item?.name || '').trim().toUpperCase() === exactCode.toUpperCase()
  );

  // Check HCM REST rolesLOV endpoint (uses RoleCode + JobRole/DutyRole/AbstractRole/DataRole flags).
  // Fall back to legacy /roles endpoint only for older pods/mocks that expose it.
  const rolesLovUrl = `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/rolesLOV?q=${encodeURIComponent(`RoleCode=${exactCode}`)}`;
  try {
    const lovRes = await fetchJsonSafe(rolesLovUrl, headers, fetchFn);
    if (Array.isArray(lovRes?.items) && lovRes.items.length > 0) {
      restItems = lovRes.items;
    }
  } catch (err) {
    restError = err;
  }

  if (restItems.length === 0) {
    const restUrl = `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/roles?q=${encodeURIComponent(`RoleCommonName=${exactCode}`)}`;
    try {
      const restRes = await fetchJsonSafe(restUrl, headers, fetchFn);
      restItems = Array.isArray(restRes?.items) ? restRes.items : [];
      if (restItems.length > 0) restError = null;
    } catch (err) {
      if (!restError || restError.status === 404) restError = err;
    }
  }

  const exactRestMatches = restItems.filter(item =>
    String(item?.RoleCommonName || item?.RoleCode || item?.Code || '').trim().toUpperCase() === exactCode.toUpperCase()
  );

  if (exactScimMatches.length > 1 || exactRestMatches.length > 1) {
    return {
      verified: false,
      error: `Ambiguous Oracle verification: multiple roles matched code "${exactCode}".`,
    };
  }

  const scimRole = exactScimMatches[0] || null;
  const restRole = exactRestMatches[0] || null;
  if (!scimRole && !restRole) {
    const non404Err = [scimError, restError].find(e => e && (!e.status || e.status !== 404));
    if (non404Err) {
      return {
        verified: false,
        lookupFailed: true,
        requiresUiVerification: true,
        error: `Oracle verification failed for "${exactCode}": ${non404Err.message}`,
      };
    }
    return {
      verified: false,
      requiresUiVerification: true,
      error: `Role code "${exactCode}" was not found in live Oracle SCIM/rolesLOV (Duty Roles and Aggregate Privileges require UI verification).`,
    };
  }

  const restType = extractRoleTypeFromOracleRecord(restRole);
  const scimType = extractRoleTypeFromOracleRecord(scimRole);
  const originalRoleType = KNOWN_ROLE_TYPES.has(restType.roleType)
    ? restType.roleType
    : KNOWN_ROLE_TYPES.has(scimType.roleType)
      ? scimType.roleType
      : (restType.roleType !== 'UNKNOWN' ? restType.roleType : scimType.roleType);
  const roleCategory = (KNOWN_ROLE_TYPES.has(restType.roleType) ? restType.roleCategory : '')
    || (KNOWN_ROLE_TYPES.has(scimType.roleType) ? scimType.roleCategory : '')
    || restType.roleCategory
    || scimType.roleCategory
    || '';

  const originalRoleName = String(
    restRole?.RoleName || scimRole?.displayName || scimRole?.name || exactCode
  ).trim();
  const originalRoleCode = String(
    restRole?.RoleCommonName || restRole?.RoleCode || scimRole?.name || exactCode
  ).trim();
  const originalRoleId = String(
    restRole?.RoleId ?? scimRole?.id ?? ''
  ).trim();

  const members = Array.isArray(scimRole?.members)
    ? scimRole.members.map(m => ({
      id: String(m.value || '').trim(),
      display: String(m.display || '').trim(),
      type: String(m.type || '').trim(),
    }))
    : [];

  return {
    verified: true,
    originalRoleName,
    originalRoleCode,
    originalRoleId,
    originalRoleType,
    roleCategory,
    requiresUiVerification: !KNOWN_ROLE_TYPES.has(originalRoleType),
    members,
    source: restRole ? 'oracle_hcm_rest' : 'oracle_scim',
  };
}

/**
 * Checks whether a proposed custom XX_ role code or role name already exists in live Oracle.
 * Never treats a network timeout, incomplete lookup, or error as available.
 */
async function checkRoleCodeConflictInOracle({ roleCode, roleName = '', podUrl, username, password, fetchFn = fetch }) {
  const code = String(roleCode || '').trim();
  const cleanName = String(roleName || '').trim();
  if (!code) {
    return { checked: false, conflict: false, error: 'Role code is empty.' };
  }

  const lookup = await verifyRoleByCode({ roleCode: code, podUrl, username, password, fetchFn });
  if (lookup.verified) {
    return {
      checked: true,
      conflict: true,
      conflictField: 'roleCode',
      existingRole: {
        originalRoleName: lookup.originalRoleName,
        originalRoleCode: lookup.originalRoleCode,
        originalRoleId: lookup.originalRoleId,
        originalRoleType: lookup.originalRoleType,
      },
    };
  }

  if (lookup.lookupFailed) {
    return {
      checked: false,
      conflict: false,
      uncertain: true,
      error: lookup.error,
    };
  }

  // Also check roleName uniqueness in SCIM if a roleName was provided
  if (cleanName) {
    const cfg = getOracleConfig({ podUrl, username, password });
    if (cfg.cleanBase && cfg.username && cfg.password) {
      try {
        const headers = buildAuthHeaders(cfg.username, cfg.password);
        const nameUrl = `${cfg.cleanBase}/hcmRestApi/scim/Roles?filter=${encodeURIComponent(`displayName eq "${cleanName}"`)}`;
        const nameRes = await fetchJsonSafe(nameUrl, headers, fetchFn);
        const nameMatches = (Array.isArray(nameRes?.Resources) ? nameRes.Resources : []).filter(
          item => String(item?.displayName || '').trim().toUpperCase() === cleanName.toUpperCase()
        );
        if (nameMatches.length > 0) {
          return {
            checked: true,
            conflict: true,
            conflictField: 'roleName',
            existingRole: {
              originalRoleName: String(nameMatches[0].displayName || cleanName).trim(),
              originalRoleCode: String(nameMatches[0].name || '').trim(),
              originalRoleId: String(nameMatches[0].id || '').trim(),
              originalRoleType: extractRoleTypeFromOracleRecord(nameMatches[0]).roleType,
            },
          };
        }
      } catch (err) {
        if (!err.status || err.status !== 404) {
          return {
            checked: false,
            conflict: false,
            uncertain: true,
            error: `Oracle role name conflict check failed for "${cleanName}": ${err.message}`,
          };
        }
      }
    }
  }

  const notFound = !lookup.lookupFailed && (lookup.error || '').toLowerCase().includes('not found');
  return {
    checked: notFound,
    conflict: false,
    error: notFound ? null : lookup.error,
  };
}

/**
 * Enriches and verifies a list of roles (and optional proposed XX_ codes) against live Oracle.
 */
async function verifyRolesBatch({ roles = [], podUrl, username, password, fetchFn = fetch }) {
  const results = [];
  for (const item of roles) {
    const sourceCode = String(item.originalRoleCode || item.roleCode || '').trim();
    const proposedCode = String(item.newRoleCode || item.customRoleCode || '').trim();
    const sourceCheck = await verifyRoleByCode({ roleCode: sourceCode, podUrl, username, password, fetchFn });
    const conflictCheck = proposedCode
      ? await checkRoleCodeConflictInOracle({ roleCode: proposedCode, podUrl, username, password, fetchFn })
      : { checked: false, conflict: false };

    results.push({
      originalRoleCode: sourceCode,
      newRoleCode: proposedCode,
      sourceCheck,
      conflictCheck,
    });
  }
  return results;
}

/**
 * Suggests a non-conflicting XX_ role name and code (<= 30 chars) using deterministic
 * incremental suffixes _01 through _20 (bounded retries, never random, never overwrites).
 */
async function suggestAvailableCustomRole({ baseCode, baseName, existingCodes = [], podUrl, username, password, fetchFn = fetch }) {
  const taken = new Set((existingCodes || []).map(c => String(c || '').trim().toUpperCase()).filter(Boolean));
  let lastError = null;
  for (let i = 1; i <= MAX_DUPLICATE_RETRIES; i++) {
    const cand = formatIncrementalRoleCandidate(baseCode || baseName, baseName, i);
    if (taken.has(cand.newRoleCode.toUpperCase())) continue;

    // If no Oracle credentials are supplied, return the first locally unique candidate.
    if (!podUrl && !process.env.ORACLE_HOST && !process.env.ORACLE_POD_URL) {
      return { ...cand, attempt: i, exhausted: false };
    }

    const chk = await checkRoleCodeConflictInOracle({
      roleCode: cand.newRoleCode,
      roleName: cand.newRoleName,
      podUrl,
      username,
      password,
      fetchFn,
    });
    if (chk.checked && !chk.conflict) {
      return { ...cand, attempt: i, exhausted: false };
    }
    if (!chk.checked && chk.error) {
      lastError = chk.error;
    }
  }
  return {
    newRoleCode: '',
    newRoleName: '',
    exhausted: true,
    error: lastError
      ? `Unable to verify unique role code within _01.._${String(MAX_DUPLICATE_RETRIES).padStart(2, '0')} (${lastError}). Manual review required.`
      : `All incremental role code suffixes _01.._${String(MAX_DUPLICATE_RETRIES).padStart(2, '0')} already exist for "${baseCode || baseName}". Manual review required.`,
  };
}

/**
 * Dynamically retrieves ALL active employees directly assigned to the exact roleCode
 * using paginated Oracle SCIM Roles or paginated HCM REST userAccounts.
 * - Handles pagination (startIndex/count for SCIM, offset/limit/hasMore for HCM REST).
 * - Filters out suspended/inactive users (SuspendedFlag === true or SCIM active === false).
 * - Never samples a small subset (e.g. 15 users) or returns placeholder/hardcoded users.
 * - Fails closed (verified: false) if Oracle cannot confirm membership or errors out.
 */
async function discoverDirectRoleMembersReadOnly({
  roleCode,
  podUrl,
  username,
  password,
  fetchFn = fetch,
  pageSize = 100,
  maxPages = 50,
  concurrency = 6,
  timeoutMs = 20000,
} = {}) {
  const exactCode = String(roleCode || '').trim();
  if (!exactCode) {
    return {
      roleCode: '',
      verified: false,
      activeDirectUsers: [],
      suspendedDirectUsers: [],
      directEmployeeCount: 0,
      totalAccountsScanned: 0,
      pagesScanned: 0,
      truncated: false,
      method: 'NONE',
      reason: 'Exact roleCode is required for direct employee discovery.',
    };
  }
  const cfg = getOracleConfig({ podUrl, username, password });
  if (!cfg.cleanBase || !cfg.username || !cfg.password) {
    return {
      roleCode: exactCode,
      verified: false,
      activeDirectUsers: [],
      suspendedDirectUsers: [],
      directEmployeeCount: 0,
      totalAccountsScanned: 0,
      pagesScanned: 0,
      truncated: false,
      method: 'NONE',
      reason: 'Oracle credentials are not configured.',
    };
  }
  const headers = buildAuthHeaders(cfg.username, cfg.password);
  const exactUpper = exactCode.toUpperCase();

  const fetchJson = async (url, extraHeaders = {}) => {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const resp = await fetchFn(url, {
        method: 'GET',
        headers: { ...headers, ...extraHeaders },
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      if (!resp.ok) {
        const err = new Error(`HTTP ${resp.status}`);
        err.status = resp.status;
        throw err;
      }
      return await resp.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  // Strategy 1: Oracle SCIM Roles (paginated via startIndex + count when supported)
  let scimMatchedRole = null;
  let scimMemberIds = new Set();
  let scimMemberDisplayById = new Map();
  let scimPages = 0;
  try {
    let startIndex = 1;
    let totalResults = null;
    while (scimPages < maxPages) {
      const url = `${cfg.cleanBase}/hcmRestApi/scim/Roles?filter=${encodeURIComponent(`name eq "${exactCode}"`)}&startIndex=${startIndex}&count=${pageSize}`;
      const json = await fetchJson(url, { Accept: 'application/scim+json' });
      scimPages += 1;
      const resources = Array.isArray(json?.Resources) ? json.Resources : [];
      if (totalResults === null && Number.isFinite(Number(json?.totalResults))) {
        totalResults = Number(json.totalResults);
      }
      const exact = resources.find(r => String(r?.name || '').trim().toUpperCase() === exactUpper);
      if (exact) {
        scimMatchedRole = exact;
        const members = Array.isArray(exact.members) ? exact.members : [];
        for (const m of members) {
          const val = String(m?.value || '').trim();
          const disp = String(m?.display || '').trim();
          if (val) {
            scimMemberIds.add(val);
            if (disp) scimMemberDisplayById.set(val, disp);
          } else if (disp) {
            scimMemberIds.add(disp);
            scimMemberDisplayById.set(disp, disp);
          }
        }
        // Check if SCIM itself paginated the member list (uncommon, usually all returned on matched role)
        break;
      }
      if (resources.length < pageSize || (totalResults !== null && startIndex + resources.length > totalResults)) {
        break;
      }
      startIndex += resources.length;
    }
  } catch {
    // Fall through to paginated HCM REST userAccounts below
  }

  if (scimMatchedRole && scimMemberIds.size > 0) {
    // Resolve active status + login name via SCIM Users (skip inactive users!)
    const activeDirectUsers = [];
    const suspendedDirectUsers = [];
    const activeSeen = new Set();
    const suspendedSeen = new Set();
    const ids = [...scimMemberIds];
    let idx = 0;
    const worker = async () => {
      while (idx < ids.length) {
        const cur = ids[idx++];
        let login = scimMemberDisplayById.get(cur) || cur;
        let isActive = true;
        try {
          const uJson = await fetchJson(`${cfg.cleanBase}/hcmRestApi/scim/Users/${encodeURIComponent(cur)}`, { Accept: 'application/scim+json' });
          if (uJson && typeof uJson === 'object') {
            login = String(uJson.userName || login).trim();
            if (uJson.active === false) isActive = false;
          }
        } catch {
          // If user detail lookup fails (e.g., cur is already username), keep fallback display name
        }
        const key = login.toUpperCase();
        if (isActive) {
          if (!activeSeen.has(key)) { activeSeen.add(key); activeDirectUsers.push(login); }
        } else {
          if (!suspendedSeen.has(key)) { suspendedSeen.add(key); suspendedDirectUsers.push(login); }
        }
      }
    };
    const pool = Array.from({ length: Math.min(concurrency, ids.length) }, () => worker());
    await Promise.all(pool);
    return {
      roleCode: exactCode,
      roleName: String(scimMatchedRole.displayName || exactCode).trim(),
      verified: true,
      activeDirectUsers,
      suspendedDirectUsers,
      directEmployeeCount: activeDirectUsers.length,
      totalAccountsScanned: ids.length,
      pagesScanned: scimPages,
      truncated: false,
      method: 'SCIM_ROLES',
      reason: '',
    };
  }

  // Strategy 2: Paginated HCM REST userAccounts + child/userAccountRoles (follows hasMore across ALL pages!)
  const activeDirectUsers = [];
  const suspendedDirectUsers = [];
  const activeSeen = new Set();
  const suspendedSeen = new Set();
  let offset = 0;
  let pagesScanned = 0;
  let totalAccountsScanned = 0;
  let truncated = false;
  let lastErr = null;

  try {
    while (pagesScanned < maxPages) {
      const listUrl = `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/userAccounts?onlyData=true&limit=${pageSize}&offset=${offset}`;
      const json = await fetchJson(listUrl);
      pagesScanned += 1;
      const items = Array.isArray(json?.items) ? json.items : [];
      if (items.length === 0) break;
      totalAccountsScanned += items.length;

      let cursor = 0;
      const checkWorker = async () => {
        while (cursor < items.length) {
          const u = items[cursor++];
          const usernameStr = String(u?.Username || '').trim();
          const guid = String(u?.GUID || '').trim();
          if (!usernameStr || !guid) continue;
          const isSuspended = u?.SuspendedFlag === true || u?.SuspendedFlag === 'Y';
          // Query ALL pages of userAccountRoles for this exact role code (Oracle HCM REST requires string filter quotes, or unfiltered client-side match)
          let hasDirect = false;
          let rOffset = 0;
          let rPages = 0;
          while (rPages < 10) {
            const rUrl = `${cfg.cleanBase}/hcmRestApi/resources/11.13.18.05/userAccounts/${encodeURIComponent(guid)}/child/userAccountRoles?onlyData=true&limit=200&offset=${rOffset}`;
            const rJson = await fetchJson(rUrl);
            rPages += 1;
            const rItems = Array.isArray(rJson?.items) ? rJson.items : [];
            if (rItems.some(rr => String(rr?.RoleCommonName || rr?.RoleCode || '').trim().toUpperCase() === exactUpper)) {
              hasDirect = true;
              break;
            }
            if (!rJson?.hasMore || rItems.length === 0) break;
            rOffset += rItems.length;
          }
          if (hasDirect) {
            const key = usernameStr.toUpperCase();
            if (isSuspended) {
              if (!suspendedSeen.has(key)) { suspendedSeen.add(key); suspendedDirectUsers.push(usernameStr); }
            } else {
              if (!activeSeen.has(key)) { activeSeen.add(key); activeDirectUsers.push(usernameStr); }
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => checkWorker()));

      if (!json?.hasMore) {
        truncated = false;
        break;
      }
      offset += items.length;
      if (pagesScanned >= maxPages) {
        truncated = true;
      }
    }
  } catch (err) {
    lastErr = err;
  }

  if (lastErr && pagesScanned === 0) {
    return {
      roleCode: exactCode,
      verified: false,
      activeDirectUsers: [],
      suspendedDirectUsers: [],
      directEmployeeCount: 0,
      totalAccountsScanned: 0,
      pagesScanned: 0,
      truncated: false,
      method: 'HCM_REST_USER_ACCOUNTS',
      reason: `Direct employee discovery failed for "${exactCode}": ${lastErr.message}`,
    };
  }

  return {
    roleCode: exactCode,
    verified: !lastErr && !truncated,
    activeDirectUsers,
    suspendedDirectUsers,
    directEmployeeCount: activeDirectUsers.length,
    totalAccountsScanned,
    pagesScanned,
    truncated,
    method: 'HCM_REST_USER_ACCOUNTS',
    reason: lastErr
      ? `Partial scan interrupted for "${exactCode}": ${lastErr.message}`
      : (truncated ? `Scan reached maxPages=${maxPages} (${totalAccountsScanned} accounts scanned) with additional pages remaining.` : ''),
  };
}

module.exports = {
  getOracleConfig,
  buildAuthHeaders,
  extractRoleTypeFromOracleRecord,
  verifyRoleByCode,
  checkRoleCodeConflictInOracle,
  verifyRolesBatch,
  suggestAvailableCustomRole,
  discoverDirectRoleMembersReadOnly,
};
