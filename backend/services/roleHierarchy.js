'use strict';

const SUPPORTED_ROLE_TYPES = new Set(['JOB_ROLE', 'DUTY_ROLE', 'ABSTRACT_ROLE', 'CUSTOM_ROLE', 'CUSTOM']);
const ASSIGNABLE_ROLE_TYPES = new Set(['JOB_ROLE', 'ABSTRACT_ROLE', 'DATA_ROLE', 'CUSTOM_ROLE', 'CUSTOM']);
const BLOCKED_ROLE_CATEGORIES = new Set(['COMMON_ROLE', 'AGGREGATE_PRIVILEGE', 'UNKNOWN']);
const INVALID_ALT_PRIVILEGES = new Set(['NONE', 'N/A', 'NA', 'NULL', 'UNDEFINED', 'TODO', 'TBD']);
const MAX_DUPLICATE_RETRIES = 20;

/**
 * Generates a deterministic XX_-prefixed incremental role name and code (<= 30 chars)
 * using zero-padded suffixes _01 through _20. Never uses random suffixes.
 */
function formatIncrementalRoleCandidate(baseCode, baseName = '', attemptIndex = 1) {
  const idx = Number(attemptIndex);
  if (!Number.isInteger(idx) || idx < 1 || idx > MAX_DUPLICATE_RETRIES) {
    throw new Error(`Duplicate suffix index ${attemptIndex} is outside bounded range 1..${MAX_DUPLICATE_RETRIES} (_01.._20).`);
  }
  const suffix = `_${String(idx).padStart(2, '0')}`;
  const cleanCodeBase = String(baseCode || baseName || 'ROLE')
    .trim()
    .toUpperCase()
    .replace(/^ORA_/, '')
    .replace(/^XX_/, '')
    .replace(/_[0-9]{2}$/, '')
    .replace(/[^A-Z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/_+$/, '') || 'ROLE';
  const maxSlugLen = Math.max(4, 30 - 3 - suffix.length); // XX_ (3) + slug + _01 (3) <= 30
  const slug = cleanCodeBase.slice(0, maxSlugLen).replace(/_+$/, '') || 'ROLE';
  const newRoleCode = `XX_${slug}${suffix}`.slice(0, 30);

  const cleanNameBase = String(baseName || cleanCodeBase || 'Custom Role')
    .trim()
    .replace(/^XX_/i, '')
    .replace(/(?:_[0-9]{2}|\s+[0-9]{1,2})$/, '')
    .trim() || 'Custom Role';
  const newRoleName = `XX_${cleanNameBase}${suffix}`;
  return { newRoleCode, newRoleName, suffix };
}

/**
 * Generates a unique 5-digit numeric suffixed XX_ role code (<= 30 chars) and name (<= 80 chars)
 * (e.g. XX_REQUEST_FEEDBACK_58321 or XX_REQUEST_FEEDBACK_72946).
 */
function generateUniqueNumericRoleCandidate(baseCode, baseName = '', usedSuffixes = new Set()) {
  let suffixNum;
  let attempts = 0;
  do {
    suffixNum = Math.floor(10000 + Math.random() * 90000);
    attempts++;
  } while (usedSuffixes && usedSuffixes.has(suffixNum) && attempts < 100);

  if (usedSuffixes) usedSuffixes.add(suffixNum);
  const suffix = `_${suffixNum}`;

  const cleanCodeBase = String(baseCode || baseName || 'ROLE')
    .trim()
    .toUpperCase()
    .replace(/^ORA_/, '')
    .replace(/^XX_/, '')
    .replace(/_[0-9]{2,6}$/, '')
    .replace(/[^A-Z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/_+$/, '') || 'ROLE';

  // Oracle Role Code maximum length is strictly 30 characters
  // Prefix "XX_" is 3 chars, suffix "_XXXXX" is 6 chars. Max base slug length = 30 - 3 - 6 = 21 chars.
  const maxSlugLen = Math.max(4, 30 - 3 - suffix.length);
  const slug = cleanCodeBase.slice(0, maxSlugLen).replace(/_+$/, '') || 'ROLE';
  const newRoleCode = `XX_${slug}${suffix}`.slice(0, 30);

  // Oracle Role Name maximum length is 80 characters
  const cleanNameBase = String(baseName || cleanCodeBase || 'Custom Role')
    .trim()
    .replace(/^XX_/i, '')
    .replace(/(?:_[0-9]{2,6}|\s+[0-9]{1,6})$/, '')
    .trim() || 'Custom Role';
  const maxNameLen = Math.max(10, 80 - 3 - suffix.length);
  const nameSlug = cleanNameBase.slice(0, maxNameLen).trim();
  const newRoleName = `XX_${nameSlug}${suffix}`.slice(0, 80);

  return { newRoleCode, newRoleName, suffix };
}

function normalizeRoleType(value) {
  const normalized = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!normalized || ['NONE', 'N_A', 'NA', 'NULL', 'UNDEFINED'].includes(normalized)) return 'UNKNOWN';
  if (['JOB', 'JOBROLE', 'JOB_ROLE', 'HCM_JOB_ROLE', 'JOB_ROLES'].includes(normalized)) return 'JOB_ROLE';
  if (['DUTY', 'DUTYROLE', 'DUTY_ROLE', 'HCM_DUTY_ROLE', 'DUTY_ROLES'].includes(normalized)) return 'DUTY_ROLE';
  if (['DATA', 'DATA_ROLE', 'HCM_DATA_ROLE', 'DATA_ROLES'].includes(normalized)) return 'DATA_ROLE';
  if (['ABSTRACT', 'ABSTRACT_ROLE', 'HCM_ABSTRACT_ROLE', 'ABSTRACT_ROLES'].includes(normalized)) return 'ABSTRACT_ROLE';
  if (['COMMON', 'COMMON_ROLE', 'HCM_COMMON_ROLE', 'COMMON_ROLES'].includes(normalized)) return 'COMMON_ROLE';
  if (['AGGREGATE', 'AGGREGATE_PRIVILEGE', 'AGGREGATE_PRIVILEGES', 'AGG_PRIVILEGE'].includes(normalized)) return 'AGGREGATE_PRIVILEGE';
  if (['CUSTOM', 'CUSTOM_ROLE', 'CUSTOM_ROLES', 'HCM_CUSTOM_ROLE'].includes(normalized)) return 'CUSTOM_ROLE';
  if (!/^(NOT|NON)_/.test(normalized)) {
    if (/^(?:[A-Z0-9]+_)+JOB(?:_ROLES?)?$/.test(normalized)) return 'JOB_ROLE';
    if (/^(?:[A-Z0-9]+_)+DUTY(?:_ROLES?)?$/.test(normalized)) return 'DUTY_ROLE';
    if (/^(?:[A-Z0-9]+_)+DATA(?:_ROLES?)?$/.test(normalized)) return 'DATA_ROLE';
    if (/^(?:[A-Z0-9]+_)+ABSTRACT(?:_ROLES?)?$/.test(normalized)) return 'ABSTRACT_ROLE';
    if (/^(?:[A-Z0-9]+_)+COMMON(?:_ROLES?)?$/.test(normalized)) return 'COMMON_ROLE';
    if (/^(?:[A-Z0-9]+_)+AGGREGATE(?:_PRIVILEGES?)?$/.test(normalized)) return 'AGGREGATE_PRIVILEGE';
    if (/^(?:[A-Z0-9]+_)+CUSTOM(?:_ROLES?)?$/.test(normalized)) return 'CUSTOM_ROLE';
  }
  return normalized;
}

function splitPath(value, separator = '>') {
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
  if (value == null || value === '') return [];
  return String(value).split(separator).map(v => v.trim()).filter(Boolean);
}

function makeRoleName(originalName, fallbackCode = '') {
  const clean = String(originalName || fallbackCode || 'Custom Role').trim().replace(/^XX_/, '');
  return `XX_${clean}`;
}

function makeRoleCode(originalCode, usedCodes = new Set()) {
  const base = String(originalCode || '').trim().toUpperCase();
  if (!base) throw new Error('Cannot generate a clone code without an exact original role code.');
  const withoutOraclePrefix = base.replace(/^ORA_/, '');
  const fit = value => value.slice(0, 30).replace(/_+$/, '');

  // If the original role already legitimately starts with XX_, NEVER prepend XX_XX_
  // and NEVER return a code identical to the original role code. Use deterministic _01.._20 suffixes.
  if (withoutOraclePrefix.startsWith('XX_')) {
    for (let attempt = 1; attempt <= MAX_DUPLICATE_RETRIES; attempt += 1) {
      const { newRoleCode } = formatIncrementalRoleCandidate(withoutOraclePrefix, '', attempt);
      if (newRoleCode.toUpperCase() !== base && !usedCodes.has(newRoleCode)) {
        usedCodes.add(newRoleCode);
        return newRoleCode;
      }
    }
    throw new Error(`Could not generate a unique XX_ role code for "${originalCode}" after ${MAX_DUPLICATE_RETRIES} incremental attempts (_01.._20). Manual review required.`);
  }

  const prefix = 'XX_';
  const plain = `${prefix}${withoutOraclePrefix}`.replace(/[^A-Z0-9_]/g, '_').replace(/_+/g, '_').replace(/_+$/, '');
  const candidate = fit(plain);
  if (candidate.toUpperCase() !== base && !usedCodes.has(candidate)) {
    usedCodes.add(candidate);
    return candidate;
  }

  for (let attempt = 1; attempt <= MAX_DUPLICATE_RETRIES; attempt += 1) {
    const { newRoleCode } = formatIncrementalRoleCandidate(base, '', attempt);
    if (newRoleCode.toUpperCase() !== base && !usedCodes.has(newRoleCode)) {
      usedCodes.add(newRoleCode);
      return newRoleCode;
    }
  }
  throw new Error(`Could not generate a unique XX_ role code for "${originalCode}" after ${MAX_DUPLICATE_RETRIES} incremental attempts (_01.._20). Manual review required.`);
}

function normalizeHierarchyRow(row, separator = '>') {
  const roleId = String(row.ROLE_ID ?? row.roleId ?? row.ORIGINAL_ROLE_ID ?? row.originalRoleId ?? '').trim();
  const roleCode = String(row.ROLE_CODE || row.roleCode || row.ORIGINAL_ROLE_CODE || row.originalRoleCode || '').trim();
  const roleName = String(row.ROLE_NAME || row.roleName || row.ORIGINAL_ROLE_NAME || row.originalRoleName || '').trim();
  const assignedRoleId = String(row.ASSIGNED_ROLE_ID ?? row.assignedRoleId ?? '').trim();
  const assignedRoleCode = String(row.ASSIGNED_ROLE_CODE || row.assignedRoleCode || '').trim();
  const assignedRoleName = String(row.ASSIGNED_ROLE_NAME || row.assignedRoleName || '').trim();
  const path = splitPath(row.HIERARCHY_PATH ?? row.hierarchyPath, separator);
  if (path.length === 0 && roleCode) path.push(roleCode);
  let type = normalizeRoleType(row.ROLE_TYPE || row.roleType || row.ORIGINAL_ROLE_TYPE || row.originalRoleType);
  if (['UNKNOWN', 'DEFAULT'].includes(type)) {
    const codeUpper = roleCode.toUpperCase();
    if (codeUpper.endsWith('_ABSTRACT') || codeUpper.includes('_ABSTRACT_')) {
      type = 'ABSTRACT_ROLE';
    } else if (codeUpper.endsWith('_DUTY') || codeUpper.includes('_DUTY_')) {
      type = 'DUTY_ROLE';
    } else if (codeUpper.endsWith('_JOB') || codeUpper.includes('_JOB_')) {
      type = 'JOB_ROLE';
    }
  }
  let effectiveRoleType = normalizeRoleType(row.EFFECTIVE_ROLE_TYPE || row.effectiveRoleType);
  if (['UNKNOWN', 'DEFAULT'].includes(effectiveRoleType)) {
    const assignedUpper = assignedRoleCode.toUpperCase();
    if (assignedUpper.endsWith('_ABSTRACT') || assignedUpper.includes('_ABSTRACT_')) {
      effectiveRoleType = 'ABSTRACT_ROLE';
    } else if (assignedUpper.endsWith('_DUTY') || assignedUpper.includes('_DUTY_')) {
      effectiveRoleType = 'DUTY_ROLE';
    } else if (assignedUpper.endsWith('_JOB') || assignedUpper.includes('_JOB_')) {
      effectiveRoleType = 'JOB_ROLE';
    }
  }
  const cycleValue = row.CYCLE_DETECTED ?? row.cycleDetected;
  const cycleDetected = cycleValue === true || ['Y', 'YES', 'TRUE', '1'].includes(String(cycleValue || '').trim().toUpperCase());
  return {
    privilegeCode: String(row.PRIVILEGE_CODE || row.privilegeCode || row.PRIVILEGE || '').trim(),
    privilegeName: String(row.PRIVILEGE_NAME || row.privilegeName || '').trim(),
    roleId,
    roleCode,
    roleName,
    roleType: type,
    roleCategory: String(row.ROLE_CATEGORY || row.roleCategory || '').trim(),
    relationshipType: String(row.RELATIONSHIP_TYPE || row.relationshipType || '').trim().toUpperCase(),
    assignedRoleId,
    assignedRoleCode,
    assignedRoleName,
    effectiveRoleType,
    hierarchyPath: path,
    cycleDetected,
    employeeLogin: String(row.EMPLOYEE_LOGIN || row.employeeLogin || row.USER_LOGIN || row.userLogin || '').trim(),
  };
}

function expandCompactHierarchyRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const expanded = [];
  for (const raw of rows) {
    if (raw && Array.isArray(raw.EMPLOYEE_LOGINS)) {
      const { EMPLOYEE_LOGINS, ...base } = raw;
      if (EMPLOYEE_LOGINS.length === 0) {
        expanded.push({ ...base, EMPLOYEE_LOGIN: base.EMPLOYEE_LOGIN || '' });
      } else {
        for (const login of EMPLOYEE_LOGINS) {
          expanded.push({ ...base, EMPLOYEE_LOGIN: login });
        }
      }
    } else {
      expanded.push(raw);
    }
  }
  return expanded;
}

function buildHierarchyGraph(rows, options = {}) {
  const separator = options.pathSeparator || '>';
  const nodes = new Map();
  const edges = new Map();
  const paths = [];
  const validationErrors = [];
  const cycleRows = [];

  for (const [index, raw] of expandCompactHierarchyRows(rows).entries()) {
    const row = normalizeHierarchyRow(raw, separator);
    if (!row.roleCode) {
      validationErrors.push(`Row ${index + 1}: ROLE_CODE is required.`);
      continue;
    }
    const current = nodes.get(row.roleCode);
    if (current && current.roleId && row.roleId && current.roleId !== row.roleId) {
      validationErrors.push(`Role code ${row.roleCode} has conflicting role IDs: "${current.roleId}" and "${row.roleId}".`);
    }
    if (current && current.roleName && row.roleName && current.roleName !== row.roleName) {
      validationErrors.push(`Role code ${row.roleCode} has conflicting names: "${current.roleName}" and "${row.roleName}".`);
    }
    if (current && current.roleType !== 'UNKNOWN' && row.roleType !== 'UNKNOWN' && current.roleType !== row.roleType) {
      validationErrors.push(`Role code ${row.roleCode} has conflicting role types: ${current.roleType} and ${row.roleType}.`);
    }
    nodes.set(row.roleCode, {
      roleId: row.roleId || current?.roleId || '',
      roleCode: row.roleCode,
      roleName: row.roleName || current?.roleName || row.roleCode,
      roleType: row.roleType !== 'UNKNOWN' ? row.roleType : (current?.roleType || 'UNKNOWN'),
      roleCategory: row.roleCategory || current?.roleCategory || '',
      assigned: Boolean(current?.assigned || row.assignedRoleCode === row.roleCode),
      assignedRoleNames: [...new Set([...(current?.assignedRoleNames || []), ...(row.assignedRoleCode === row.roleCode && row.assignedRoleName ? [row.assignedRoleName] : [])])],
    });

    const path = row.hierarchyPath;
    if (path[0] !== row.roleCode) {
      validationErrors.push(`Row ${index + 1}: hierarchy path must begin with privilege role code ${row.roleCode}.`);
    }
    if (row.assignedRoleCode && path[path.length - 1] !== row.assignedRoleCode) {
      validationErrors.push(`Row ${index + 1}: assigned role ${row.assignedRoleCode} does not match the hierarchy path endpoint ${path[path.length - 1] || '(empty)'}.`);
    }
    if (row.cycleDetected) cycleRows.push({ row: index + 1, roleCode: row.roleCode });
    if (new Set(path).size !== path.length) cycleRows.push({ row: index + 1, roleCode: row.roleCode, path });

    for (const code of path) {
      if (!nodes.has(code)) {
        nodes.set(code, {
          roleId: code === row.assignedRoleCode ? row.assignedRoleId : '',
          roleCode: code,
          roleName: (code === row.assignedRoleCode && row.assignedRoleName) ? row.assignedRoleName : code,
          roleType: (code === row.assignedRoleCode && row.effectiveRoleType !== 'UNKNOWN') ? row.effectiveRoleType : 'UNKNOWN',
          roleCategory: '',
          assigned: code === row.assignedRoleCode,
          assignedRoleNames: code === row.assignedRoleCode && row.assignedRoleName ? [row.assignedRoleName] : [],
        });
      } else if (code === row.assignedRoleCode) {
        const existing = nodes.get(code);
        nodes.set(code, {
          ...existing,
          roleId: existing.roleId || row.assignedRoleId || '',
          roleName: (existing.roleName === code && row.assignedRoleName) ? row.assignedRoleName : existing.roleName,
          roleType: (existing.roleType === 'UNKNOWN' && row.effectiveRoleType !== 'UNKNOWN') ? row.effectiveRoleType : existing.roleType,
          assigned: true,
        });
      }
    }
    for (let i = 0; i < path.length - 1; i += 1) {
      // Report order is privilege owner -> inheriting parent -> assigned endpoint.
      const childRoleCode = path[i];
      const parentRoleCode = path[i + 1];
      const key = `${parentRoleCode}\u0000${childRoleCode}`;
      if (!edges.has(key)) edges.set(key, { parentRoleCode, childRoleCode, relationshipType: row.relationshipType || 'INHERITS' });
    }
    paths.push({
      privilegeCode: row.privilegeCode,
      privilegeName: row.privilegeName,
      privilegeRoleCode: row.roleCode,
      assignedRoleCode: row.assignedRoleCode || path[path.length - 1] || row.roleCode,
      assignedRoleName: row.assignedRoleName,
      employeeLogin: row.employeeLogin,
      relationshipType: row.relationshipType || (path.length === 1 ? 'DIRECT' : 'INHERITED'),
      roleCodes: path,
    });
  }

  // Optional verified role catalog fills intermediate node metadata that the
  // report may omit from a path record.
  for (const raw of options.roleCatalog || []) {
    const code = String(raw.ROLE_CODE || raw.roleCode || raw.originalRoleCode || '').trim();
    if (!code) continue;
    const prior = nodes.get(code) || { roleId: '', roleCode: code, roleName: code, roleType: 'UNKNOWN', roleCategory: '', assigned: false, assignedRoleNames: [] };
    const roleId = String(raw.ROLE_ID ?? raw.roleId ?? raw.originalRoleId ?? '').trim();
    const name = String(raw.ROLE_NAME || raw.roleName || raw.originalRoleName || '').trim();
    const type = normalizeRoleType(raw.ROLE_TYPE || raw.roleType || raw.originalRoleType || raw.EFFECTIVE_ROLE_TYPE || raw.effectiveRoleType);
    const isVerified = Boolean(raw.verified === true || raw.VERIFIED === true);
    if (prior.roleId && roleId && prior.roleId !== roleId && !isVerified) validationErrors.push(`Role code ${code} has conflicting role IDs: "${prior.roleId}" and "${roleId}".`);
    if (prior.roleName && prior.roleName !== code && name && prior.roleName !== name && !isVerified) validationErrors.push(`Role code ${code} has conflicting names: "${prior.roleName}" and "${name}".`);
    if (prior.roleType !== 'UNKNOWN' && type !== 'UNKNOWN' && prior.roleType !== type && !isVerified) validationErrors.push(`Role code ${code} has conflicting role types: ${prior.roleType} and ${type}.`);
    nodes.set(code, {
      ...prior,
      roleId: roleId || prior.roleId || '',
      roleName: name || (prior.roleName === code ? code : prior.roleName),
      roleType: type !== 'UNKNOWN' ? type : prior.roleType,
      roleCategory: String(raw.ROLE_CATEGORY || raw.roleCategory || prior.roleCategory || ''),
    });
  }

  const adjacency = new Map();
  for (const edge of edges.values()) {
    if (!adjacency.has(edge.parentRoleCode)) adjacency.set(edge.parentRoleCode, []);
    adjacency.get(edge.parentRoleCode).push(edge.childRoleCode);
  }
  const visiting = new Set();
  const visited = new Set();
  const cycleCodes = new Set(cycleRows.map(r => r.roleCode));
  function visit(code) {
    if (visiting.has(code)) { cycleCodes.add(code); return; }
    if (visited.has(code)) return;
    visiting.add(code);
    for (const child of adjacency.get(code) || []) {
      if (visiting.has(child)) { cycleCodes.add(code); cycleCodes.add(child); }
      else visit(child);
    }
    visiting.delete(code);
    visited.add(code);
  }
  for (const code of nodes.keys()) visit(code);

  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    paths,
    validationErrors: [...new Set(validationErrors)],
    cycles: [...cycleCodes],
    cycleRows,
  };
}

/**
 * Computes a deterministic bottom-up topological order across selected paths
 * so every child role always appears before all of its parent roles.
 */
function topologicalOrderBottomUp(selectedPaths) {
  const orderedSeed = [];
  const nodeSet = new Set();
  const parentsOf = new Map();
  const inDegree = new Map();

  for (const path of selectedPaths) {
    for (const code of path.roleCodes) {
      if (!nodeSet.has(code)) {
        nodeSet.add(code);
        orderedSeed.push(code);
        parentsOf.set(code, new Set());
        inDegree.set(code, 0);
      }
    }
    for (let i = 0; i < path.roleCodes.length - 1; i += 1) {
      const child = path.roleCodes[i];
      const parent = path.roleCodes[i + 1];
      if (!parentsOf.get(child).has(parent)) {
        parentsOf.get(child).add(parent);
        inDegree.set(parent, (inDegree.get(parent) || 0) + 1);
      }
    }
  }

  const queue = orderedSeed.filter(code => (inDegree.get(code) || 0) === 0);
  const result = [];
  const seen = new Set();

  while (queue.length > 0) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    result.push(current);
    for (const parent of parentsOf.get(current) || []) {
      const nextDeg = (inDegree.get(parent) || 0) - 1;
      inDegree.set(parent, nextDeg);
      if (nextDeg <= 0) queue.push(parent);
    }
  }

  // Append any remaining nodes (e.g. if a cycle existed; cycles still block READY)
  for (const code of orderedSeed) {
    if (!seen.has(code)) result.push(code);
  }
  return result;
}

function buildRemediationPlan({
  rows,
  privilegeCode,
  alternativePrivilege = '',
  addAlternativePrivilege = true,
  grantingRoleCode = '',
  approvedAssignedRoleCodes = [],
  approvedEmployeeLogins = [],
  roleCatalog = [],
  roleCapabilities = {},
  proposedRoleEdits = {},
  existingRoleCodes = [],
  failedRoleCodes = [],
  autoResolveConflicts = false,
  allowAbstractRoles = true,
  allowAggregatePrivilegeRemoval = false,
  approvedAggregatePrivileges = [],
  aggregatePrivilegeImpacts = {},
  aggregateApprovalBindings = [],
  discoveryStatus = '',
  pathSeparator = '>',
  scopeMode = 'IMMEDIATE_PARENTS',
  maxHierarchyDepth,
  selectedParentRoleCode = '',
  maxImmediateParents = null,
  isolateUnsupportedBranches = true,
  planId = `plan_${Date.now()}`,
}) {
  const effectiveScopeMode = String(scopeMode || 'IMMEDIATE_PARENTS').toUpperCase() === 'FULL' ? 'FULL' : 'IMMEDIATE_PARENTS';
  const effectiveMaxDepth = Number.isFinite(Number(maxHierarchyDepth))
    ? Math.max(0, Number(maxHierarchyDepth))
    : (effectiveScopeMode === 'FULL' ? Infinity : 1);
  const shouldIsolateBranches = isolateUnsupportedBranches !== false;

  const graph = buildHierarchyGraph(rows, { pathSeparator, roleCatalog });
  const targetPrivUpper = String(privilegeCode || '').trim().toUpperCase();
  const matchingPaths = graph.paths.filter(p => !targetPrivUpper || p.privilegeCode.toUpperCase() === targetPrivUpper || p.privilegeName.toUpperCase() === targetPrivUpper);
  const usedCodes = new Set(graph.nodes.map(n => n.roleCode));
  const existingOracleCodes = new Set((existingRoleCodes || []).map(c => String(c || '').trim().toUpperCase()).filter(Boolean));
  const failedOracleCodes = new Set((failedRoleCodes || []).map(c => String(c || '').trim().toUpperCase()).filter(Boolean));
  const reservedCodes = new Set([...usedCodes, ...failedOracleCodes, ...(autoResolveConflicts ? existingOracleCodes : [])]);
  const approvedRoleSet = new Set(approvedAssignedRoleCodes.map(String));
  const approvedUsers = new Set(approvedEmployeeLogins.map(String));
  const errors = [...graph.validationErrors];
  const manualReview = [];
  const manualReviewKeys = new Set();
  const unsupportedBranches = [];
  const unsupportedBranchKeys = new Set();
  const addManualReview = (entry) => {
    const key = `${entry.roleCode || ''}|${entry.roleType || ''}|${entry.employeeLogin || ''}|${entry.reason || ''}|${entry.blocking === false ? 'NB' : 'B'}`;
    if (manualReviewKeys.has(key)) return;
    manualReviewKeys.add(key);
    manualReview.push({ blocking: true, ...entry });
  };
  const addUnsupportedBranch = (entry) => {
    const key = `${entry.roleCode || ''}|${entry.parentRoleCode || ''}|${entry.branch || ''}|${entry.reason || ''}`;
    if (unsupportedBranchKeys.has(key)) return;
    unsupportedBranchKeys.add(key);
    unsupportedBranches.push(entry);
  };
  const approvedRoleFilterUpper = new Set([...approvedRoleSet].map(c => String(c || '').trim().toUpperCase()).filter(Boolean));
  const approvedUsersFilterUpper = new Set([...approvedUsers].map(u => String(u || '').trim().toUpperCase()).filter(Boolean));
  const rawSelectedPaths = matchingPaths.filter(p =>
    (approvedRoleFilterUpper.size === 0 || approvedRoleFilterUpper.has(String(p.assignedRoleCode || '').trim().toUpperCase())) &&
    // A hierarchy report may identify the assigned role but omit the login.
    // An explicit single-user approval can safely supply that missing identity.
    (approvedUsersFilterUpper.size === 0 || !p.employeeLogin || approvedUsersFilterUpper.has(String(p.employeeLogin || '').trim().toUpperCase()))
  );

  // Limit execution scope to the exact privilege-granting role and its genuine immediate parents
  // (depth <= effectiveMaxDepth) BEFORE validating role capabilities.
  // Higher-level ancestors (grandparents, great-grandparents, etc.) are never queued for copying
  // and never block execution of the granting role or eligible immediate parents.
  const unresolvedHigherLevelRolesSet = new Set();
  const unresolvedHigherLevelUsersSet = new Set();
  const directlyCoveredUsersSet = new Set();
  const selectedPaths = [];
  const seenScopedPathKeys = new Set();

  for (const p of rawSelectedPaths) {
    const hasHigherLevel = p.roleCodes.length > effectiveMaxDepth + 1;
    const scopedRoleCodes = hasHigherLevel ? p.roleCodes.slice(0, effectiveMaxDepth + 1) : [...p.roleCodes];
    if (hasHigherLevel) {
      for (const anc of p.roleCodes.slice(effectiveMaxDepth + 1)) {
        if (anc) unresolvedHigherLevelRolesSet.add(anc);
      }
      if (p.employeeLogin) unresolvedHigherLevelUsersSet.add(p.employeeLogin);
    } else if (p.employeeLogin) {
      directlyCoveredUsersSet.add(p.employeeLogin);
    }

    const scopedAssignedCode = scopedRoleCodes[scopedRoleCodes.length - 1] || p.privilegeRoleCode;
    const scopedKey = `${p.privilegeCode}|${p.privilegeRoleCode}|${scopedAssignedCode}|${p.employeeLogin || ''}|${scopedRoleCodes.join('>')}`;
    if (seenScopedPathKeys.has(scopedKey)) continue;
    seenScopedPathKeys.add(scopedKey);

    selectedPaths.push({
      ...p,
      originalAssignedRoleCode: p.assignedRoleCode,
      originalRoleCodes: p.roleCodes,
      truncatedHigherLevel: hasHigherLevel,
      higherLevelAncestors: hasHigherLevel ? p.roleCodes.slice(effectiveMaxDepth + 1) : [],
      assignedRoleCode: scopedAssignedCode,
      assignedRoleName: hasHigherLevel ? scopedAssignedCode : p.assignedRoleName,
      roleCodes: scopedRoleCodes,
      relationshipType: scopedRoleCodes.length === 1 ? 'DIRECT' : 'INHERITED',
    });
  }
  // An employee who has a full in-scope assignment is not solely blocked at a higher level
  for (const login of directlyCoveredUsersSet) {
    unresolvedHigherLevelUsersSet.delete(login);
  }

  // Optional strict single immediate-parent limit:
  // When selectedParentRoleCode is explicitly chosen (or maxImmediateParents is set in IMMEDIATE_PARENTS mode),
  // keep ONLY the original granting role and the selected immediate parent(s); exclude all other parents.
  const selectedParentUpper = String(selectedParentRoleCode || '').trim().toUpperCase();
  const limitParentsCount = selectedParentUpper
    ? 1
    : (effectiveScopeMode === 'IMMEDIATE_PARENTS' && Number.isInteger(Number(maxImmediateParents)) && Number(maxImmediateParents) > 0
      ? Number(maxImmediateParents)
      : null);

  let allowedImmediateParentsSet = null;
  if (effectiveScopeMode === 'IMMEDIATE_PARENTS' && limitParentsCount !== null) {
    if (selectedParentUpper) {
      allowedImmediateParentsSet = new Set([selectedParentUpper]);
    } else {
      const parentCounts = new Map();
      const parentAnyCounts = new Map();
      for (const sp of selectedPaths) {
        if (sp.roleCodes.length > 1 && sp.roleCodes[1]) {
          const pUpper = sp.roleCodes[1].toUpperCase();
          if (!parentCounts.has(pUpper)) parentCounts.set(pUpper, new Set());
          if (!parentAnyCounts.has(pUpper)) parentAnyCounts.set(pUpper, new Set());
          if (sp.employeeLogin) {
            parentAnyCounts.get(pUpper).add(sp.employeeLogin);
            // Rank by DIRECT (non-truncated) employee assignments only — never rank a 0-direct parent
            // ahead of active direct parents just because a grandparent row references it!
            if (!sp.truncatedHigherLevel) parentCounts.get(pUpper).add(sp.employeeLogin);
          }
        }
      }
      const rankedParents = [...parentCounts.entries()]
        .sort((a, b) =>
          b[1].size - a[1].size ||
          (parentAnyCounts.get(b[0])?.size || 0) - (parentAnyCounts.get(a[0])?.size || 0) ||
          a[0].localeCompare(b[0])
        )
        .slice(0, limitParentsCount)
        .map(([code]) => code);
      allowedImmediateParentsSet = new Set(rankedParents);
    }

    const filteredByParent = [];
    const excludedParentUsers = new Set();
    for (const sp of selectedPaths) {
      if (sp.roleCodes.length <= 1) {
        filteredByParent.push(sp);
        continue;
      }
      const immParent = sp.roleCodes[1];
      if (allowedImmediateParentsSet.has(String(immParent || '').toUpperCase())) {
        filteredByParent.push(sp);
      } else {
        unresolvedHigherLevelRolesSet.add(immParent);
        if (sp.employeeLogin) excludedParentUsers.add(sp.employeeLogin);
      }
    }
    if (filteredByParent.length > 0) {
      const keptUsers = new Set(
        filteredByParent.filter(p => !p.truncatedHigherLevel && p.employeeLogin).map(p => p.employeeLogin)
      );
      for (const login of excludedParentUsers) {
        if (!keptUsers.has(login)) unresolvedHigherLevelUsersSet.add(login);
      }
      selectedPaths.length = 0;
      selectedPaths.push(...filteredByParent);
    }
  }
  const altPrivTrimmed = String(alternativePrivilege || '').trim();
  const shouldAddAltPriv = Boolean(addAlternativePrivilege !== false && altPrivTrimmed && !INVALID_ALT_PRIVILEGES.has(altPrivTrimmed.toUpperCase()));
  if (!privilegeCode) errors.push('A privilege code must be selected.');
  if (shouldAddAltPriv && targetPrivUpper && altPrivTrimmed.toUpperCase() === targetPrivUpper) {
    errors.push('The alternative privilege cannot be the same as the costly privilege being removed.');
  }
  if (matchingPaths.length === 0) errors.push(`No hierarchy rows match privilege ${privilegeCode || '(missing)'}.`);
  if (selectedPaths.length === 0 && matchingPaths.length > 0) errors.push('No privilege paths match the approved assigned-role scope.');
  if (graph.cycles.length > 0) errors.push(`Circular role inheritance detected for ${graph.cycles.join(', ')}.`);

  const grantingCodeTrimmed = String(grantingRoleCode || '').trim().toUpperCase();
  if (grantingCodeTrimmed && selectedPaths.length > 0) {
    const nonMatchingGranting = selectedPaths.filter(p => String(p.privilegeRoleCode || '').trim().toUpperCase() !== grantingCodeTrimmed);
    const appearsAsParent = selectedPaths.some(p => {
      const idx = p.roleCodes.findIndex(c => String(c).toUpperCase() === grantingCodeTrimmed);
      return idx > 0;
    });
    if (nonMatchingGranting.length > 0 || appearsAsParent) {
      errors.push(`Invalid grantingRoleCode "${grantingRoleCode}": privilege "${privilegeCode}" is directly granted to ${[...new Set(selectedPaths.map(p => p.privilegeRoleCode))].join(', ')}, not "${grantingRoleCode}".`);
    }
  }

  if (discoveryStatus === 'DISCOVERY_INCOMPLETE') {
    addManualReview({
      roleCode: grantingRoleCode || selectedPaths[0]?.privilegeRoleCode || '',
      blocking: true,
      reason: 'Live Oracle hierarchy discovery was incomplete. Remediation blocked until complete hierarchy is verified.',
    });
  }

  const allowedTypes = new Set(SUPPORTED_ROLE_TYPES);
  if (allowAbstractRoles !== false) allowedTypes.add('ABSTRACT_ROLE');
  const blockedCategories = new Set(BLOCKED_ROLE_CATEGORIES);
  if (allowAbstractRoles !== false) blockedCategories.delete('ABSTRACT_ROLE');
  const approvedAggSet = new Set(
    (Array.isArray(approvedAggregatePrivileges) ? approvedAggregatePrivileges : [])
      .map(c => String(c || '').trim().toUpperCase())
      .filter(Boolean)
  );
  const bindingsArr = Array.isArray(aggregateApprovalBindings) ? aggregateApprovalBindings : [];
  const normList = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map(x => String(x || '').trim().toUpperCase()).filter(Boolean))].sort();
  const isBindingMatchForAggregate = (aggCode, parentCodes) => {
    if (bindingsArr.length === 0) return true; // Backward-compatible when caller uses approvedAggregatePrivileges without bindings
    const aggUpper = String(aggCode || '').trim().toUpperCase();
    const impact = aggregatePrivilegeImpacts?.[aggCode] || aggregatePrivilegeImpacts?.[aggUpper] || {};
    const discoveredBundled = normList(impact.bundledPrivileges);
    return parentCodes.every(parentCode => {
      const parentUpper = String(parentCode || '').trim().toUpperCase();
      return bindingsArr.some(b => {
        if (!b || b.approved !== true) return false;
        if (String(b.aggregateRoleCode || '').trim().toUpperCase() !== aggUpper) return false;
        if (String(b.parentRoleCode || '').trim().toUpperCase() !== parentUpper) return false;
        const boundBundled = normList(b.bundledPrivileges);
        if (discoveredBundled.length > 0 && boundBundled.length !== discoveredBundled.length) return false;
        return discoveredBundled.every((p, idx) => boundBundled[idx] === p);
      });
    });
  };
  const isApprovedAggRemoval = (node) => {
    if (!node || node.roleType !== 'AGGREGATE_PRIVILEGE' || allowAggregatePrivilegeRemoval !== true) return false;
    const aggUpper = String(node.roleCode || '').toUpperCase();
    if (approvedAggSet.size > 0 && !approvedAggSet.has(aggUpper)) return false;
    if (bindingsArr.length > 0) {
      const parents = [...new Set(
        selectedPaths
          .filter(p => {
            const idx = p.roleCodes.indexOf(node.roleCode);
            return idx !== -1 && idx < p.roleCodes.length - 1;
          })
          .map(p => p.roleCodes[p.roleCodes.indexOf(node.roleCode) + 1])
      )];
      if (parents.length === 0) return false;
      return isBindingMatchForAggregate(node.roleCode, parents);
    }
    return true;
  };

  const nodeByCode = new Map(graph.nodes.map(n => [n.roleCode, n]));
  const selectedCodes = new Set(selectedPaths.flatMap(p => p.roleCodes));
  const selectedNodes = [...selectedCodes].map(code => nodeByCode.get(code)).filter(Boolean);
  const approvedAggCodes = new Set(selectedNodes.filter(isApprovedAggRemoval).map(n => n.roleCode));

  // Only allow opt-in Aggregate Privilege removal when it has at least one parent role in selectedPaths
  for (const aggCode of [...approvedAggCodes]) {
    const hasParent = selectedPaths.some(p => {
      const idx = p.roleCodes.indexOf(aggCode);
      return idx !== -1 && idx < p.roleCodes.length - 1;
    });
    if (!hasParent) approvedAggCodes.delete(aggCode);
  }

  const getCap = (code) => roleCapabilities?.[code] || roleCapabilities?.[String(code || '').toUpperCase()] || null;
  const isVerifiedCopyableDefaultOrUnknown = (node) => {
    const cap = getCap(node.roleCode);
    return Boolean(
      cap &&
      ['DEFAULT', 'UNKNOWN'].includes(node.roleType) &&
      ((cap.verified === true && cap.copyable === true) || cap.deferUiVerify === true)
    );
  };
  const isNodeAssignable = (node) => {
    if (!node) return false;
    const cap = getCap(node.roleCode);
    if (cap && typeof cap.assignable === 'boolean' && (cap.verified === true || cap.assignable === false)) return cap.assignable;
    if (node.roleType === 'DATA_ROLE') {
      // Never assume a DATA_ROLE is assignable without explicit Oracle capability verification.
      return Boolean(cap && cap.verified === true && cap.assignable === true);
    }
    if (cap && cap.deferUiVerify === true && ['DEFAULT', 'UNKNOWN'].includes(node.roleType)) return true;
    if (cap && cap.assignable === true) return true;
    if (autoResolveConflicts && node.roleType === 'DUTY_ROLE') return true;
    return ASSIGNABLE_ROLE_TYPES.has(node.roleType);
  };

  const evaluateUnsupportedReason = (node) => {
    const cap = getCap(node.roleCode);
    const parentHint = [...new Set(selectedPaths.flatMap(p => {
      const idx = p.roleCodes.indexOf(node.roleCode);
      return (idx !== -1 && idx < p.roleCodes.length - 1) ? [p.roleCodes[idx + 1]] : [];
    }))];
    if (approvedAggCodes.has(node.roleCode)) return null;
    if (cap && cap.verified === true && cap.copyable === false) {
      return {
        parentHint,
        reason: cap.reason || `Oracle does not support copying role "${node.roleCode}" (${node.roleType}): copying is not permitted by Oracle Security Console for this role.`,
      };
    }
    if (node.roleType === 'DATA_ROLE') {
      if (cap && cap.verified === true) {
        if (cap.dataSecurityPreserved === false || cap.dataSecurityPoliciesPreserved === false) {
          return {
            parentHint,
            reason: cap.reason || `Data security policies cannot be preserved automatically for DATA_ROLE "${node.roleCode}". Manual review required.`,
          };
        }
        if (cap.copyable === true) return null;
      }
      return {
        parentHint,
        reason: cap?.reason || `DATA_ROLE "${node.roleCode}" requires Oracle verification of copyability, assignability, and data security policy preservation before processing.`,
      };
    }
    if (isVerifiedCopyableDefaultOrUnknown(node)) return null;
    if (cap && cap.verified === true && cap.copyable === true) return null;
    const category = normalizeRoleType(node.roleCategory);
    const isBlockedByType = !allowedTypes.has(node.roleType) || (node.roleCategory && blockedCategories.has(category));
    if (!isBlockedByType) return null;

    let reason;
    if (node.roleType === 'AGGREGATE_PRIVILEGE') {
      reason = parentHint.length > 0
        ? `Oracle Aggregate Privilege cannot be copied directly. Discovered parent role(s): ${parentHint.join(', ')}. Review bundled permissions and explicitly approve removal (allowAggregatePrivilegeRemoval) to proceed.`
        : 'Oracle Aggregate Privileges cannot be copied directly and will not be automatically removed as a whole. Manual review required.';
    } else if (['DEFAULT', 'UNKNOWN'].includes(node.roleType)) {
      reason = cap?.reason || `Role "${node.roleCode}" (${node.roleType}) requires live read-only Oracle verification to confirm copyability and assignment eligibility before remediation.`;
    } else {
      reason = cap?.reason || `Automatic copying is not supported for ${node.roleType}${node.roleCategory ? ` (${node.roleCategory})` : ''}.`;
    }
    return { parentHint, reason };
  };

  const unsupportedEntries = [];
  const unsupportedCodeSet = new Set();
  for (const n of selectedNodes) {
    const evalRes = evaluateUnsupportedReason(n);
    if (evalRes) {
      unsupportedEntries.push({ node: n, ...evalRes });
      unsupportedCodeSet.add(n.roleCode);
    }
  }

  const grantingRoleCodesAll = new Set(selectedPaths.map(p => p.privilegeRoleCode).filter(Boolean));
  const hasEligibleGrantingRole = [...grantingRoleCodesAll].some(code => !unsupportedCodeSet.has(code) || approvedAggCodes.has(code));
  const skippedParentCodes = new Set();
  const unresolvedUnsupportedBranchUsersSet = new Set();
  const unresolvedUnsupportedBranchRolesSet = new Set();

  for (const { node, parentHint, reason } of unsupportedEntries) {
    const impact = aggregatePrivilegeImpacts?.[node.roleCode] || null;
    const isParentOnly = !grantingRoleCodesAll.has(node.roleCode);
    const canIsolate = Boolean(
      shouldIsolateBranches &&
      isParentOnly &&
      (hasEligibleGrantingRole || selectedNodes.some(sn => !unsupportedCodeSet.has(sn.roleCode) && !approvedAggCodes.has(sn.roleCode)))
    );
    if (canIsolate) {
      skippedParentCodes.add(node.roleCode);
      unresolvedUnsupportedBranchRolesSet.add(node.roleCode);
      const branchUsers = [...new Set(selectedPaths.filter(p => p.roleCodes.includes(node.roleCode)).map(p => p.employeeLogin).filter(Boolean))];
      branchUsers.forEach(u => unresolvedUnsupportedBranchUsersSet.add(u));
      const branchLabel = [...new Set(selectedPaths.filter(p => p.roleCodes.includes(node.roleCode)).map(p => p.roleCodes.join(' > ')))].join('; ');
      addUnsupportedBranch({
        roleCode: node.roleCode,
        roleName: node.roleName,
        roleType: node.roleType,
        branch: branchLabel,
        affectedUsers: branchUsers.length,
        reason,
      });
      addManualReview({
        roleCode: node.roleCode,
        roleName: node.roleName,
        roleType: node.roleType,
        blocking: false,
        branch: branchLabel,
        affectedUsers: branchUsers.length,
        ...(parentHint.length > 0 ? { discoveredParentRoles: parentHint } : {}),
        ...(impact ? { bundledPrivileges: impact.bundledPrivileges || [], impactVerified: Boolean(impact.verified) } : {}),
        reason,
      });
    } else {
      addManualReview({
        roleCode: node.roleCode,
        roleName: node.roleName,
        roleType: node.roleType,
        blocking: true,
        ...(parentHint.length > 0 ? { discoveredParentRoles: parentHint } : {}),
        ...(impact ? { bundledPrivileges: impact.bundledPrivileges || [], impactVerified: Boolean(impact.verified) } : {}),
        reason,
      });
    }
  }

  // Active execution paths exclude isolated unsupported immediate-parent branches so eligible branches proceed cleanly
  const activeExecutionPaths = selectedPaths
    .map(p => {
      if (skippedParentCodes.size === 0) return p;
      const eligibleIdx = p.roleCodes.findIndex(c => skippedParentCodes.has(c));
      if (eligibleIdx === -1) return p;
      if (eligibleIdx === 0) return null; // Granting role itself was unsupported
      // Keep the eligible prefix (e.g. the original granting role) so it still gets optimized first!
      const prefix = p.roleCodes.slice(0, eligibleIdx);
      return {
        ...p,
        roleCodes: prefix,
        assignedRoleCode: prefix[prefix.length - 1],
        skippedParentRoleCode: p.roleCodes[eligibleIdx],
        relationshipType: prefix.length === 1 ? 'DIRECT' : 'INHERITED',
      };
    })
    .filter(Boolean);

  for (const p of activeExecutionPaths) {
    if (p.skippedParentRoleCode) continue; // User belongs to skipped unsupported branch, already recorded
    if (!p.assignedRoleCode) {
      addManualReview({ roleCode: p.privilegeRoleCode, roleName: nodeByCode.get(p.privilegeRoleCode)?.roleName, blocking: true, reason: 'The actual employee-assigned role is missing.' });
    } else {
      const assignedNode = nodeByCode.get(p.assignedRoleCode);
      if (assignedNode && p.roleCodes.length === 1 && !p.truncatedHigherLevel && !isNodeAssignable(assignedNode) && assignedNode.roleType !== 'UNKNOWN') {
        const directBlocked = !shouldIsolateBranches || !hasEligibleGrantingRole || activeExecutionPaths.every(ap => ap.roleCodes.length === 1 && ap.assignedRoleCode === p.assignedRoleCode);
        addManualReview({
          roleCode: p.assignedRoleCode,
          roleName: assignedNode.roleName,
          roleType: assignedNode.roleType,
          blocking: directBlocked,
          reason: `Role "${p.assignedRoleCode}" (${assignedNode.roleType}) is not directly assignable to users and has no parent assignable role in the hierarchy.`,
        });
      }
    }
    if (!p.truncatedHigherLevel && !p.employeeLogin && approvedUsers.size !== 1) {
      addManualReview({
        roleCode: p.assignedRoleCode,
        roleName: p.assignedRoleName,
        blocking: true,
        reason: 'Exactly one explicitly approved employee is required when the hierarchy report omits the login.',
      });
    }
  }

  const orderedCodes = topologicalOrderBottomUp(activeExecutionPaths);
  const proposedByCode = new Map();
  const usedNewCodes = new Set();

  for (let idx = 0; idx < orderedCodes.length; idx += 1) {
    const code = orderedCodes[idx];
    // Approved non-copyable Aggregate Privileges are never copied directly; they are removed from their parent role(s)
    if (approvedAggCodes.has(code)) continue;
    const node = nodeByCode.get(code);
    if (!node) continue;
    const edit = proposedRoleEdits[code] || {};
    let newRoleName = String(edit.newRoleName || edit.customRoleName || makeRoleName(node.roleName, code)).trim();
    const rawNewCode = String(edit.newRoleCode || edit.customRoleCode || '').trim().toUpperCase();
    let newRoleCode = '';
    try {
      if (rawNewCode) {
        newRoleCode = rawNewCode;
        const collidesWithSourceOrExisting =
          newRoleCode === code.toUpperCase() ||
          usedCodes.has(newRoleCode) ||
          existingOracleCodes.has(newRoleCode) ||
          usedNewCodes.has(newRoleCode) ||
          failedOracleCodes.has(newRoleCode);
        if (autoResolveConflicts && collidesWithSourceOrExisting) {
          let resolved = null;
          for (let attempt = 1; attempt <= MAX_DUPLICATE_RETRIES; attempt += 1) {
            const cand = formatIncrementalRoleCandidate(rawNewCode, newRoleName, attempt);
            if (
              cand.newRoleCode !== code.toUpperCase() &&
              !usedCodes.has(cand.newRoleCode) &&
              !existingOracleCodes.has(cand.newRoleCode) &&
              !usedNewCodes.has(cand.newRoleCode) &&
              !failedOracleCodes.has(cand.newRoleCode) &&
              !reservedCodes.has(cand.newRoleCode)
            ) {
              resolved = cand;
              break;
            }
          }
          if (!resolved) {
            manualReview.push({
              roleCode: code,
              roleName: node.roleName,
              roleType: node.roleType,
              reason: `Exhausted incremental duplicate suffixes _01.._${String(MAX_DUPLICATE_RETRIES).padStart(2, '0')} for "${rawNewCode}".`,
            });
          } else {
            newRoleCode = resolved.newRoleCode;
            newRoleName = resolved.newRoleName;
          }
        }
      } else {
        newRoleCode = makeRoleCode(code, reservedCodes);
        // Align name suffix with code suffix when incremental suffix was applied
        const sufMatch = newRoleCode.match(/(_[0-9]{2})$/);
        if (sufMatch && !newRoleName.endsWith(sufMatch[1])) {
          newRoleName = `${newRoleName}${sufMatch[1]}`;
        }
      }
    } catch (genErr) {
      newRoleCode = rawNewCode || `XX_${code}`.slice(0, 30);
      manualReview.push({
        roleCode: code,
        roleName: node.roleName,
        roleType: node.roleType,
        reason: genErr.message,
      });
    }

    if (rawNewCode) {
      if (!newRoleCode.startsWith('XX_')) {
        errors.push(`Proposed role code "${newRoleCode}" for ${code} must start with XX_.`);
      }
      if (newRoleCode.length > 30) {
        errors.push(`Proposed role code "${newRoleCode}" for ${code} exceeds Oracle's 30-character limit.`);
      }
      if (!/^[A-Z0-9_]+$/.test(newRoleCode)) {
        errors.push(`Proposed role code "${newRoleCode}" for ${code} contains invalid characters.`);
      }
      if (newRoleCode === code.toUpperCase()) {
        errors.push(`Proposed role code "${newRoleCode}" must not be identical to original role code "${code}".`);
      } else if (usedCodes.has(newRoleCode)) {
        errors.push(`Proposed role code "${newRoleCode}" for ${code} conflicts with an existing original role code in the hierarchy.`);
      }
      if (usedNewCodes.has(newRoleCode)) {
        errors.push(`Duplicate proposed XX_ role code "${newRoleCode}" in hierarchy plan.`);
      }
      usedCodes.add(newRoleCode);
      reservedCodes.add(newRoleCode);
    }
    usedNewCodes.add(newRoleCode);

    if (newRoleCode === code.toUpperCase() && !errors.some(e => e.includes('must not be identical'))) {
      errors.push(`Proposed role code "${newRoleCode}" must not be identical to original role code "${code}".`);
    }
    if (existingOracleCodes.has(newRoleCode)) {
      errors.push(`Existing XX_ role code conflict: "${newRoleCode}" already exists in Oracle.`);
    }
    if (failedOracleCodes.has(newRoleCode)) {
      errors.push(`Previously failed XX_ role code "${newRoleCode}" must not be reused.`);
    }
    if (!newRoleName) {
      errors.push(`Proposed role name for ${code} cannot be empty.`);
    }

    const childRoleCodes = [...new Set(
      activeExecutionPaths
        .map(p => {
          const pos = p.roleCodes.indexOf(code);
          return pos > 0 ? p.roleCodes[pos - 1] : null;
        })
        .filter(Boolean)
    )];
    const parentRoleCodes = [...new Set(
      activeExecutionPaths
        .map(p => {
          const pos = p.roleCodes.indexOf(code);
          return (pos !== -1 && pos < p.roleCodes.length - 1) ? p.roleCodes[pos + 1] : null;
        })
        .filter(Boolean)
    )];
    const isPrivilegeOwner = activeExecutionPaths.some(p => p.privilegeRoleCode === code);

    let minLevel = Infinity;
    for (const p of activeExecutionPaths) {
      const pIdx = p.roleCodes.indexOf(code);
      if (pIdx !== -1 && pIdx < minLevel) {
        minLevel = pIdx;
        if (minLevel === 0) break;
      }
    }
    const hierarchyLevel = minLevel === Infinity ? 0 : minLevel;

    proposedByCode.set(code, {
      executionSequence: idx + 1,
      originalRoleId: node.roleId || '',
      originalRoleCode: code,
      originalRoleName: node.roleName,
      originalRoleType: node.roleType,
      isDirectlyAssignable: isNodeAssignable(node),
      newRoleName,
      newRoleCode,
      relationshipType: isPrivilegeOwner ? 'DIRECT' : 'INHERITED',
      parentRoleCodes,
      childRoleCodes,
      hierarchyLevel,
    });
  }

  const roleCodeMap = {};
  for (const [origCode, proposed] of proposedByCode.entries()) {
    roleCodeMap[origCode] = proposed.newRoleCode;
  }

  const operations = [];
  const relationshipOps = new Set();
  const aggregateRemovals = [];
  for (const code of orderedCodes) {
    if (approvedAggCodes.has(code)) continue;
    const proposed = proposedByCode.get(code);
    if (!proposed) continue;
    const isPrivilegeOwner = activeExecutionPaths.some(p => p.privilegeRoleCode === code);
    const childReplacements = [];
    const childRemovals = [];
    for (const path of activeExecutionPaths) {
      const parentIndex = path.roleCodes.indexOf(code);
      if (parentIndex < 1) continue;
      const child = path.roleCodes[parentIndex - 1];
      const key = `${code}|${child}`;
      if (relationshipOps.has(key)) continue;
      if (approvedAggCodes.has(child)) {
        relationshipOps.add(key);
        const childNode = nodeByCode.get(child);
        const removal = {
          removeChildCode: child,
          removeChildName: childNode?.roleName || child,
          removeChildType: 'AGGREGATE_PRIVILEGE',
          bundledPrivileges: aggregatePrivilegeImpacts?.[child]?.bundledPrivileges || [],
        };
        childRemovals.push(removal);
        aggregateRemovals.push({ parentOriginalCode: code, parentNewCode: proposed.newRoleCode, ...removal });
        continue;
      }
      const childClone = proposedByCode.get(child);
      if (childClone) {
        relationshipOps.add(key);
        childReplacements.push({
          removeChildCode: child,
          removeChildName: childClone.originalRoleName,
          addChildCode: childClone.newRoleCode,
          addChildName: childClone.newRoleName,
        });
      }
    }
    const needsAltPrivOnParent = shouldAddAltPriv && (isPrivilegeOwner || childRemovals.length > 0);
    operations.push({
      operation: 'COPY_ROLE',
      ...proposed,
      privilegeToRemove: isPrivilegeOwner ? privilegeCode : null,
      privilegeToAdd: needsAltPrivOnParent ? altPrivTrimmed : null,
      childReplacements,
      childRemovals,
    });
    if (isPrivilegeOwner) {
      operations.push({ operation: 'REMOVE_PRIVILEGE', originalRoleCode: code, roleCode: proposed.newRoleCode, privilegeCode });
    }
    if (needsAltPrivOnParent) {
      operations.push({ operation: 'ADD_PRIVILEGE', originalRoleCode: code, roleCode: proposed.newRoleCode, privilegeCode: altPrivTrimmed });
    }
    for (const removal of childRemovals) {
      operations.push({
        operation: 'REMOVE_CHILD_ROLE',
        parentOriginalCode: code,
        parentNewCode: proposed.newRoleCode,
        ...removal,
      });
    }
    for (const replacement of childReplacements) {
      operations.push({
        operation: 'REPLACE_CHILD_ROLE',
        parentOriginalCode: code,
        parentNewCode: proposed.newRoleCode,
        ...replacement,
      });
    }
    operations.push({
      operation: 'VERIFY_ROLE',
      roleCode: proposed.newRoleCode,
      roleName: proposed.newRoleName,
      originalRoleCode: code,
      requirePrivilege: needsAltPrivOnParent ? altPrivTrimmed : null,
      rejectPrivilege: isPrivilegeOwner ? privilegeCode : null,
      requiredChildCodes: childReplacements.map(c => c.addChildCode),
      requiredChildOriginalCodes: childReplacements.map(c => c.removeChildCode),
      rejectedChildCodes: [
        ...childReplacements.map(c => c.removeChildCode),
        ...childRemovals.map(c => c.removeChildCode),
      ],
    });
  }

  // Only swap assignments for employees whose actual assigned role is within the eligible execution scope.
  // Match approved role codes and employee logins case-insensitively so casing mismatches never silently drop assignments.
  // Never assign users to a role truncated away from a higher-level ancestor or skipped unsupported branch.
  const normU = (v) => String(v || '').trim().toUpperCase();
  const approvedRoleUpperSet = new Set([...approvedRoleSet].map(normU).filter(Boolean));
  const approvedUserUpperSet = new Set([...approvedUsers].map(normU).filter(Boolean));
  const assignmentChanges = [...new Map(
    activeExecutionPaths
      .filter(path => !path.truncatedHigherLevel && !path.skippedParentRoleCode)
      .map(path => {
        const assigned = proposedByCode.get(path.assignedRoleCode);
        const roleApproved = approvedRoleUpperSet.size === 0 ? false : approvedRoleUpperSet.has(normU(path.assignedRoleCode));
        const employeeLogin = path.employeeLogin || (approvedUsers.size === 1 ? [...approvedUsers][0] : null);
        const userApproved = Boolean(employeeLogin && approvedUserUpperSet.has(normU(employeeLogin)));
        return [`${normU(path.assignedRoleCode)}|${normU(employeeLogin)}`, {
          employeeLogin,
          originalAssignedRoleCode: path.assignedRoleCode,
          originalAssignedRoleName: assigned?.originalRoleName || path.assignedRoleName || path.assignedRoleCode,
          newAssignedRoleCode: assigned?.newRoleCode || null,
          newAssignedRoleName: assigned?.newRoleName || null,
          approved: roleApproved && userApproved,
        }];
      })
  ).values()];

  const nonAssignableUserCounts = new Map();
  const matchedApprovedUsersUpper = new Set();
  for (const assignment of assignmentChanges) {
    if (assignment.approved) {
      const targetNode = nodeByCode.get(assignment.originalAssignedRoleCode);
      if (targetNode && targetNode.roleType !== 'UNKNOWN' && !isNodeAssignable(targetNode)) {
        const key = assignment.originalAssignedRoleCode;
        const cur = nonAssignableUserCounts.get(key) || {
          roleCode: key,
          roleName: assignment.originalAssignedRoleName,
          roleType: targetNode.roleType,
          count: 0,
        };
        cur.count += 1;
        nonAssignableUserCounts.set(key, cur);
        continue;
      }
      if (assignment.employeeLogin) matchedApprovedUsersUpper.add(normU(assignment.employeeLogin));
      operations.push({ operation: 'REPLACE_EMPLOYEE_ASSIGNMENT', ...assignment });
    }
  }
  const plannedAssignmentOpsCount = operations.filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT').length;
  const unmatchedApprovedEmployees = [...approvedUsers].filter(u => !matchedApprovedUsersUpper.has(normU(u)));
  const assignmentAudit = {
    approvedEmployeesCount: approvedUsers.size,
    plannedAssignmentOpsCount,
    unmatchedApprovedEmployees,
    skippedZeroEligible: plannedAssignmentOpsCount === 0,
  };
  for (const info of nonAssignableUserCounts.values()) {
    const isDirectOnlyAll = activeExecutionPaths.every(ap => ap.assignedRoleCode === info.roleCode && ap.roleCodes.length === 1);
    const shouldBlock = !shouldIsolateBranches || isDirectOnlyAll || operations.length === 0;
    addManualReview({
      roleCode: info.roleCode,
      roleName: info.roleName,
      roleType: info.roleType,
      blocking: shouldBlock,
      affectedUsers: info.count,
      reason: `Cannot assign ${info.count} user(s) directly to non-assignable role type ${info.roleType}.`,
    });
    if (!shouldBlock) {
      const nonAssignLogins = assignmentChanges
        .filter(a => a.approved && a.originalAssignedRoleCode === info.roleCode && a.employeeLogin)
        .map(a => a.employeeLogin);
      nonAssignLogins.forEach(u => unresolvedUnsupportedBranchUsersSet.add(u));
      unresolvedUnsupportedBranchRolesSet.add(info.roleCode);
    }
  }

  const blockingManualReview = manualReview.filter(m => m && m.blocking !== false);
  const finalManualReviewOnly = blockingManualReview.length > 0;
  if (finalManualReviewOnly && !errors.includes('One or more roles or assignments require manual review.')) {
    errors.push('One or more roles or assignments require manual review.');
  }
  const hardBlocked = errors.some(error => error !== 'One or more roles or assignments require manual review.');
  const hasEligibleOps = operations.length > 0;
  const blocked = hardBlocked || finalManualReviewOnly || (!hasEligibleOps && manualReview.length > 0);
  const resolvedStatus = hardBlocked ? 'BLOCKED' : (blocked ? 'MANUAL_REVIEW' : 'READY');

  const grantingRoleCodes = [...new Set(activeExecutionPaths.map(p => p.privilegeRoleCode).filter(Boolean))];
  const assignedRoleCodes = [...new Set(activeExecutionPaths.map(p => p.assignedRoleCode).filter(Boolean))];
  const intermediateRoleCodes = [...new Set(activeExecutionPaths.flatMap(p => p.roleCodes.slice(1, -1)).filter(Boolean))];
  const hasAnyParents = selectedPaths.some(p => p.roleCodes.length > 1);
  const resolvedDiscoveryStatus = discoveryStatus || (hasAnyParents ? 'PARENTS_FOUND' : (selectedPaths.length > 0 ? 'NO_PARENTS_CONFIRMED' : 'DISCOVERY_INCOMPLETE'));

  const excludedPaths = matchingPaths.filter(p => !rawSelectedPaths.includes(p));
  const excludedRoleCodes = [...new Set(excludedPaths.map(p => p.assignedRoleCode).filter(Boolean))];
  const totalUsersAllPaths = new Set(matchingPaths.map(p => p.employeeLogin).filter(Boolean)).size;
  const eligibleSwapUsers = new Set(
    operations
      .filter(op => op.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT' && op.employeeLogin)
      .map(op => op.employeeLogin)
  );
  // If no explicit user approvals were given (preview mode), preview covered users from non-truncated eligible paths
  const previewCoveredUsers = eligibleSwapUsers.size > 0
    ? eligibleSwapUsers
    : new Set(
        activeExecutionPaths
          .filter(p => !p.truncatedHigherLevel && !p.skippedParentRoleCode && p.employeeLogin)
          .map(p => p.employeeLogin)
      );
  const coveredUsersCount = blocked ? 0 : previewCoveredUsers.size;
  const excludedUsersCount = new Set(excludedPaths.map(p => p.employeeLogin).filter(Boolean)).size;
  const unresolvedHigherLevelRoles = [...unresolvedHigherLevelRolesSet];
  const unresolvedHigherLevelUsers = unresolvedHigherLevelUsersSet.size;
  const unresolvedUnsupportedBranchRoles = [...unresolvedUnsupportedBranchRolesSet];
  const unresolvedUnsupportedBranchUsers = unresolvedUnsupportedBranchUsersSet.size;
  const isCompleteCoverage =
    excludedRoleCodes.length === 0 &&
    excludedUsersCount === 0 &&
    unresolvedHigherLevelUsers === 0 &&
    unresolvedHigherLevelRoles.length === 0 &&
    unresolvedUnsupportedBranchUsers === 0 &&
    unresolvedUnsupportedBranchRoles.length === 0;

  const warningParts = [];
  if (excludedRoleCodes.length > 0 || excludedUsersCount > 0) {
    warningParts.push(`${excludedRoleCodes.length} excluded parent role(s) (${excludedRoleCodes.join(', ')}) still grant "${privilegeCode}" to ${excludedUsersCount} user(s).`);
  }
  if (unresolvedHigherLevelRoles.length > 0) {
    warningParts.push(`${unresolvedHigherLevelRoles.length} higher-level ancestor role(s) outside immediate-parent scope (${unresolvedHigherLevelRoles.join(', ')}) were not copied (${unresolvedHigherLevelUsers} unresolved user(s)).`);
  }
  if (unresolvedUnsupportedBranchRoles.length > 0) {
    warningParts.push(`${unresolvedUnsupportedBranchRoles.length} unsupported immediate-parent branch(es) (${unresolvedUnsupportedBranchRoles.join(', ')}) were skipped for manual review (${unresolvedUnsupportedBranchUsers} unresolved user(s)).`);
  }
  const coverageSummary = {
    totalAffectedUsers: totalUsersAllPaths,
    coveredUsers: coveredUsersCount,
    excludedUsers: excludedUsersCount,
    unresolvedHigherLevelUsers,
    unresolvedHigherLevelRoles,
    unresolvedUnsupportedBranchUsers,
    unresolvedUnsupportedBranchRoles,
    selectedAssignedRoleCodes: assignedRoleCodes,
    excludedAssignedRoleCodes: excludedRoleCodes,
    previewedLicenseSavings: coveredUsersCount,
    verifiedPrivilegeClearanceCount: 0,
    confirmedLicenseSavings: 0,
    skuEligibilityVerified: false,
    savingsStatus: 'PREVIEW_ONLY',
    isCompleteCoverage,
    warning: isCompleteCoverage
      ? ''
      : `Partial remediation scope: ${warningParts.join(' ')} Full license savings cannot be confirmed until all affected users are verified clear.`,
  };

  const immediateParentsMap = {};
  for (const p of selectedPaths) {
    for (let i = 0; i < p.roleCodes.length - 1; i += 1) {
      const child = p.roleCodes[i];
      const immediateParent = p.roleCodes[i + 1];
      if (!immediateParentsMap[child]) immediateParentsMap[child] = [];
      if (!immediateParentsMap[child].includes(immediateParent)) {
        immediateParentsMap[child].push(immediateParent);
      }
    }
  }

  const directParentMap = new Map();
  for (const mp of matchingPaths) {
    if (!Array.isArray(mp.roleCodes) || mp.roleCodes.length < 2) continue;
    const immCode = mp.roleCodes[1];
    const immUpper = String(immCode || '').trim().toUpperCase();
    if (!immUpper) continue;
    if (!directParentMap.has(immUpper)) {
      directParentMap.set(immUpper, { roleCode: immCode, directUsers: new Set(), higherLevelUsers: new Set(), grantingRoleCode: mp.privilegeRoleCode || '' });
    }
    const entry = directParentMap.get(immUpper);
    if (mp.employeeLogin) {
      if (mp.roleCodes.length === 2) entry.directUsers.add(mp.employeeLogin);
      else entry.higherLevelUsers.add(mp.employeeLogin);
    }
  }
  const directParentsSummary = [...directParentMap.values()]
    .map(e => {
      const directUsers = [...e.directUsers];
      const higherOnly = [...e.higherLevelUsers].filter(u => !e.directUsers.has(u));
      return {
        grantingRoleCode: e.grantingRoleCode,
        roleCode: e.roleCode,
        directEmployeeCount: directUsers.length,
        higherLevelInheritedCount: higherOnly.length,
        directUsers,
      };
    })
    .sort((a, b) => b.directEmployeeCount - a.directEmployeeCount || b.higherLevelInheritedCount - a.higherLevelInheritedCount || a.roleCode.localeCompare(b.roleCode));

  return {
    planId,
    status: resolvedStatus,
    scopeMode: effectiveScopeMode,
    maxHierarchyDepth: Number.isFinite(effectiveMaxDepth) ? effectiveMaxDepth : null,
    privilegeCode,
    addAlternativePrivilege: shouldAddAltPriv,
    alternativePrivilege: shouldAddAltPriv ? altPrivTrimmed : null,
    grantingRoleCode: grantingRoleCodes[0] || String(grantingRoleCode || '').trim(),
    grantingRoleCodes,
    assignedRoleCodes,
    intermediateRoleCodes,
    immediateParentsMap,
    directParentsSummary,
    discoveryStatus: resolvedDiscoveryStatus,
    coverageSummary,
    savingsSummary: {
      previewedLicenseSavings: coveredUsersCount,
      verifiedPrivilegeClearanceCount: 0,
      confirmedLicenseSavings: 0,
      skuEligibilityVerified: false,
      unresolvedHigherLevelUsers,
      unresolvedUnsupportedBranchUsers,
      savingsStatus: 'PREVIEW_ONLY',
    },
    allowAbstractRoles: allowAbstractRoles !== false,
    allowAggregatePrivilegeRemoval: Boolean(allowAggregatePrivilegeRemoval),
    approvedAggregatePrivileges: [...approvedAggSet],
    aggregateApprovalBindings: bindingsArr,
    aggregatePrivilegeImpacts,
    approvedAssignedRoleCodes: [...approvedRoleSet],
    approvedEmployeeLogins: [...approvedUsers],
    roleCodeMap: blocked ? {} : roleCodeMap,
    aggregateRemovals,
    hierarchy: graph,
    selectedPaths,
    activeExecutionPaths,
    proposedRoles: orderedCodes.map(code => proposedByCode.get(code)).filter(Boolean),
    operations: blocked ? [] : operations,
    assignmentChanges: blocked ? [] : assignmentChanges,
    assignmentAudit,
    validationErrors: [...new Set(errors)],
    manualReview,
    unsupportedBranches,
    hasUnsupportedBranches: unsupportedBranches.length > 0,
    input: {
      rows,
      roleCatalog,
      privilegeCode,
      alternativePrivilege: altPrivTrimmed,
      addAlternativePrivilege: shouldAddAltPriv,
      grantingRoleCode,
      approvedAssignedRoleCodes: [...approvedRoleSet],
      approvedEmployeeLogins: [...approvedUsers],
      proposedRoleEdits,
      existingRoleCodes,
      autoResolveConflicts,
      allowAbstractRoles: allowAbstractRoles !== false,
      allowAggregatePrivilegeRemoval: Boolean(allowAggregatePrivilegeRemoval),
      approvedAggregatePrivileges: [...approvedAggSet],
      aggregatePrivilegeImpacts,
      roleCapabilities,
      discoveryStatus,
      scopeMode: effectiveScopeMode,
      maxHierarchyDepth: Number.isFinite(effectiveMaxDepth) ? effectiveMaxDepth : null,
      isolateUnsupportedBranches: shouldIsolateBranches,
    },
    createdAt: new Date().toISOString(),
  };
}

function summarizeExecutionStatus(stepStatuses = []) {
  const statuses = stepStatuses.map(s => typeof s === 'string' ? s : s.status);
  if (statuses.length === 0) return 'FAILED';
  if (statuses.every(s => s === 'COMPLETED' || s === 'VERIFIED')) return 'COMPLETED';
  if (statuses.every(s => s === 'FAILED' || s === 'BLOCKED')) return 'FAILED';
  return 'PARTIAL';
}

/**
 * Compares uploaded BI report hierarchy paths against live Oracle discovered hierarchy.
 * Never assumes a role has no hierarchy when live discovery is missing or incomplete.
 *
 * In one-level mode (options.scopeMode === 'IMMEDIATE_PARENTS'):
 * - Verifies that the approved immediate parent edge(s) (grantingRole -> immediateParent)
 *   exist in live Oracle.
 * - Ignores unrelated parents and higher-level ancestor/grandparent edges missing from the
 *   BI report (reports them as informational ignoredHigherLevelEdges / outOfScopeImmediateParentEdges
 *   instead of blocking a verified one-level path).
 * - If no approved immediate parent was supplied and live Oracle discovers > 1 immediate parent,
 *   requests operator selection (SELECTION_REQUIRED) instead of guessing.
 */
function compareBiAndLiveHierarchies(biPaths = [], liveResult = null, options = {}) {
  if (!liveResult || liveResult.verified !== true) {
    return {
      complete: false,
      status: 'MANUAL_REVIEW',
      missingInBi: [],
      missingInLive: [],
      ignoredHigherLevelEdges: [],
      outOfScopeImmediateParentEdges: [],
      reason: liveResult?.reason || 'Live Oracle hierarchy discovery could not be verified. Remediation blocked for manual review.',
    };
  }

  const normCode = (v) => String(v || '').trim().toUpperCase();
  const extractCodes = (p) => (
    Array.isArray(p)
      ? p
      : (Array.isArray(p?.roleCodes) ? p.roleCodes : splitPath(p?.HIERARCHY_PATH || p?.hierarchyPath || ''))
  ).map(c => String(c || '').trim()).filter(Boolean);

  const normalizeEdges = (paths = []) => {
    const edges = new Set();
    for (const p of paths) {
      const codes = extractCodes(p);
      for (let i = 0; i < codes.length - 1; i += 1) {
        edges.add(`${normCode(codes[i])}>${normCode(codes[i + 1])}`);
      }
    }
    return edges;
  };

  const scopeMode = String(options?.scopeMode || 'FULL').trim().toUpperCase();

  if (scopeMode === 'IMMEDIATE_PARENTS') {
    const firstBiCodes = biPaths.length > 0 ? extractCodes(biPaths[0]) : [];
    const grantingUpper = normCode(options?.grantingRoleCode || firstBiCodes[0] || '');

    // Collect immediate parent edges (depth 0 -> depth 1) and higher-level edges (depth >= 1) from live Oracle
    const liveImmediateEdges = new Set();
    const liveImmediateParents = new Map(); // UPPER -> original casing
    const ignoredHigherLevelEdges = [];
    const liveAllEdges = new Set();
    const liveNodesByUpper = new Map();
    for (const n of (liveResult.nodes || [])) {
      if (n?.roleCode) liveNodesByUpper.set(normCode(n.roleCode), n.roleName || n.roleCode);
    }

    for (const p of (liveResult.paths || [])) {
      const codes = extractCodes(p);
      for (let i = 0; i < codes.length - 1; i += 1) {
        const edge = `${normCode(codes[i])}>${normCode(codes[i + 1])}`;
        liveAllEdges.add(edge);
        const isDirectFromGranting = i === 0 && (!grantingUpper || normCode(codes[0]) === grantingUpper);
        if (isDirectFromGranting) {
          liveImmediateEdges.add(edge);
          liveImmediateParents.set(normCode(codes[1]), codes[1]);
        } else {
          if (!ignoredHigherLevelEdges.includes(edge)) ignoredHigherLevelEdges.push(edge);
        }
      }
    }

    // Collect approved immediate parent edges from explicit option or biPaths depth-1
    const approvedParentSet = new Set(
      (Array.isArray(options?.approvedParentCodes) ? options.approvedParentCodes : [])
        .map(normCode)
        .filter(Boolean)
    );
    const biImmediateEdges = new Set();
    for (const p of biPaths) {
      const codes = extractCodes(p);
      if (codes.length >= 2) {
        const c0 = normCode(codes[0]);
        const c1 = normCode(codes[1]);
        if (!grantingUpper || c0 === grantingUpper) {
          biImmediateEdges.add(`${c0}>${c1}`);
          if (approvedParentSet.size === 0) approvedParentSet.add(c1);
        }
      }
    }

    const approvedImmediateEdges = grantingUpper
      ? [...approvedParentSet].map(pUpper => `${grantingUpper}>${pUpper}`)
      : [...biImmediateEdges];

    const outOfScopeImmediateParentEdges = [...liveImmediateEdges].filter(e => {
      const parentUpper = e.split('>')[1];
      return !approvedParentSet.has(parentUpper);
    });

    // Case A: Direct role (no approved immediate parent) — verify live Oracle confirms no parents!
    if (approvedImmediateEdges.length === 0) {
      if (liveImmediateEdges.size === 0) {
        return {
          complete: true,
          status: 'READY',
          scopeMode: 'IMMEDIATE_PARENTS',
          verifiedImmediateEdges: [],
          missingInBi: [],
          missingInLive: [],
          ignoredHigherLevelEdges,
          outOfScopeImmediateParentEdges: [],
          reason: '',
        };
      }
      const candidates = [...liveImmediateParents.entries()].map(([u, raw]) => ({
        grantingRoleCode: options?.grantingRoleCode || firstBiCodes[0] || grantingUpper,
        immediateParentCode: raw,
        immediateParentName: liveNodesByUpper.get(u) || raw,
      }));
      return {
        complete: false,
        status: 'SELECTION_REQUIRED',
        scopeMode: 'IMMEDIATE_PARENTS',
        missingInBi: [...liveImmediateEdges],
        missingInLive: [],
        ignoredHigherLevelEdges,
        outOfScopeImmediateParentEdges: [...liveImmediateEdges],
        candidateImmediateParents: candidates,
        reason: `Live Oracle discovered ${liveImmediateEdges.size} direct immediate parent relationship(s) for "${options?.grantingRoleCode || grantingUpper}" (${candidates.map(c => c.immediateParentCode).join(', ')}); select the approved immediate parent to continue.`,
      };
    }

    // Case B: One-level parent remediation — verify ALL approved immediate parent edge(s) exist live!
    const missingInLive = approvedImmediateEdges.filter(e => !liveImmediateEdges.has(e) && !liveAllEdges.has(e));
    if (missingInLive.length > 0) {
      return {
        complete: false,
        status: 'MANUAL_REVIEW',
        scopeMode: 'IMMEDIATE_PARENTS',
        missingInBi: [],
        missingInLive,
        ignoredHigherLevelEdges,
        outOfScopeImmediateParentEdges,
        reason: `Selected immediate parent relationship(s) could not be verified in live Oracle: ${missingInLive.join(', ')}.`,
      };
    }

    // Selected immediate parent edge(s) verified live!
    // Extra higher-level ancestor or unrelated parent edges missing from BI MUST NOT fail this path.
    return {
      complete: true,
      status: 'READY',
      scopeMode: 'IMMEDIATE_PARENTS',
      verifiedImmediateEdges: approvedImmediateEdges,
      missingInBi: [],
      missingInLive: [],
      ignoredHigherLevelEdges,
      outOfScopeImmediateParentEdges,
      reason: '',
    };
  }

  const biEdges = normalizeEdges(biPaths);
  const liveEdges = normalizeEdges(liveResult.paths || []);
  const missingInBi = [...liveEdges].filter(e => !biEdges.has(e));
  const missingInLive = [...biEdges].filter(e => !liveEdges.has(e));

  if (missingInBi.length > 0) {
    return {
      complete: false,
      status: 'MANUAL_REVIEW',
      missingInBi,
      missingInLive,
      ignoredHigherLevelEdges: [],
      outOfScopeImmediateParentEdges: [],
      reason: `Live Oracle discovered ${missingInBi.length} inherited parent/intermediate path(s) missing from BI report: ${missingInBi.slice(0, 6).join(', ')}${missingInBi.length > 6 ? '...' : ''}.`,
    };
  }

  return {
    complete: true,
    status: 'READY',
    missingInBi: [],
    missingInLive,
    ignoredHigherLevelEdges: [],
    outOfScopeImmediateParentEdges: [],
    reason: '',
  };
}

module.exports = {
  normalizeRoleType,
  normalizeHierarchyRow,
  buildHierarchyGraph,
  buildRemediationPlan,
  compareBiAndLiveHierarchies,
  makeRoleName,
  makeRoleCode,
  formatIncrementalRoleCandidate,
  generateUniqueNumericRoleCandidate,
  MAX_DUPLICATE_RETRIES,
  ASSIGNABLE_ROLE_TYPES,
  topologicalOrderBottomUp,
  summarizeExecutionStatus,
};
