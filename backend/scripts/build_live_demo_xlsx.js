/**
 * Merge live Oracle BI Publisher exports (Priv_Roles + Role_Users)
 * into a single FINAL_EMPLOYEE_DATA_LIVE_DEMO.xlsx for the Licensing Tool.
 *
 * Usage:
 *   node scripts/build_live_demo_xlsx.js <priv_roles_file> <role_users_file> [--all] [--out <output.xlsx>]
 *
 * Supports .xlsx, .xls, and .csv exports directly from Oracle BI Publisher.
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');

async function loadS3Json(s3, bucket, key) {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const chunks = [];
  for await (const chunk of res.Body) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
}

function readTabularFile(filePath) {
  const wb = XLSX.readFile(filePath, { dense: true, cellFormula: false, cellHTML: false, cellStyles: false });
  const sheet = wb.SheetNames[0];
  return XLSX.utils.sheet_to_json(wb.Sheets[sheet], { defval: '' });
}

function normalizePrivMap(privilegesConfig, costSheetData) {
  const services = Array.isArray(privilegesConfig) ? privilegesConfig : (privilegesConfig.services || []);
  const skuByService = new Map();

  if (Array.isArray(costSheetData)) {
    for (const item of costSheetData) {
      const sName = (item.serviceName || item.service_name || item.SERVICE || '').trim().toLowerCase();
      const sku = (item.partNumber || item.sku || item.SKU || '').trim();
      if (sName && sku) skuByService.set(sName, sku);
    }
  }

  const privMap = new Map();
  for (const svc of services) {
    const serviceName = (svc.service_name || svc.serviceName || svc.SERVICE || '').trim();
    const sku = (svc.sku || svc.SKU || skuByService.get(serviceName.toLowerCase()) || '').trim();
    const privs = Array.isArray(svc.privileges) ? svc.privileges : (svc.PRIVILEGES || []);
    for (const p of privs) {
      const code = typeof p === 'string' ? p.trim() : (p && p.privilege ? p.privilege.trim() : '');
      if (!code) continue;
      if (!privMap.has(code)) privMap.set(code, []);
      privMap.get(code).push({
        sku: sku || 'CUSTOM',
        service: serviceName,
        serviceLabel: sku ? `${sku} ${serviceName}` : serviceName,
      });
    }
  }
  return privMap;
}

async function main() {
  const args = process.argv.slice(2);
  const includeAll = args.includes('--all');
  const outIdx = args.indexOf('--out');
  const outPath = outIdx !== -1 && args[outIdx + 1]
    ? path.resolve(args[outIdx + 1])
    : path.join(__dirname, '..', 'FINAL_EMPLOYEE_DATA_LIVE_DEMO.xlsx');

  const positional = args.filter((a, i) => a !== '--all' && a !== '--out' && (outIdx === -1 || i !== outIdx + 1));
  if (positional.length < 2) {
    console.error('Usage: node scripts/build_live_demo_xlsx.js <priv_roles.xlsx|csv> <role_users.xlsx|csv> [--all] [--out <output.xlsx>]');
    process.exit(1);
  }

  const [privRolesPath, roleUsersPath] = positional.map(p => path.resolve(p));
  if (!fs.existsSync(privRolesPath) || !fs.existsSync(roleUsersPath)) {
    console.error('Input file not found:', !fs.existsSync(privRolesPath) ? privRolesPath : roleUsersPath);
    process.exit(1);
  }

  console.log('Loading Licensing Tool configuration from S3...');
  const s3 = new S3Client({
    region: process.env.AWS_REGION,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
  });

  const [privConfig, costData] = await Promise.all([
    loadS3Json(s3, process.env.S3_BUCKET_NAME, 'config/oracle_fusion_services_privileges.json').catch(() => []),
    loadS3Json(s3, process.env.S3_BUCKET_NAME, 'config/global_cost_sheet_data.json').catch(() => []),
  ]);
  const costedPrivMap = normalizePrivMap(privConfig, costData);
  console.log(`Loaded ${costedPrivMap.size} costed privileges from config.`);

  console.log('Reading BI Publisher Role -> Users export...');
  const roleUsersRows = readTabularFile(roleUsersPath);
  const usersByRoleCode = new Map();
  const usersByRoleName = new Map();

  for (const r of roleUsersRows) {
    const roleCode = String(r.ROLE_CODE || '').trim();
    const roleName = String(r.ROLE_NAME || '').trim();
    const userLogin = String(r.USER_LOGIN || '').trim();
    const userHash = String(r.USER_LOGIN_HASH || '').trim();
    if (!userLogin || (!roleCode && !roleName)) continue;

    const entry = { userLogin, userHash, roleName: roleName || roleCode, roleCode };
    if (roleCode) {
      if (!usersByRoleCode.has(roleCode)) usersByRoleCode.set(roleCode, []);
      usersByRoleCode.get(roleCode).push(entry);
    }
    if (roleName) {
      if (!usersByRoleName.has(roleName)) usersByRoleName.set(roleName, []);
      usersByRoleName.get(roleName).push(entry);
    }
  }
  console.log(`Indexed ${roleUsersRows.length} role-user assignments.`);

  console.log('Reading BI Publisher Privilege -> Roles export and joining...');
  const privRoleRows = readTabularFile(privRolesPath);
  const outputRows = [];
  const seen = new Set();

  for (const r of privRoleRows) {
    const privCode = String(r.PRIVILEGE || r.PRIVILEGE_CODE || '').trim();
    const privName = String(r.PRIVILEGE_NAME || privCode).trim();
    const roleId = String(r.ROLE_ID || '').trim();
    const roleCode = String(r.ROLE_CODE || '').trim();
    const roleName = String(r.ROLE_NAME || '').trim();
    const roleType = String(r.ROLE_TYPE || '').trim();
    const roleCategory = String(r.ROLE_CATEGORY || '').trim();
    const relationshipType = String(r.RELATIONSHIP_TYPE || '').trim();
    const assignedRoleId = String(r.ASSIGNED_ROLE_ID || '').trim();
    const assignedRoleCode = String(r.ASSIGNED_ROLE_CODE || roleCode).trim();
    const assignedRoleName = String(r.ASSIGNED_ROLE_NAME || roleName).trim();
    const effectiveRoleType = String(r.EFFECTIVE_ROLE_TYPE || roleType).trim();
    const hierarchyPath = String(r.HIERARCHY_PATH || roleCode).trim();
    const cycleDetected = String(r.CYCLE_DETECTED || 'N').trim();
    if (!privCode) continue;

    const costMatches = costedPrivMap.get(privCode);
    if (!costMatches && !includeAll) continue;

    const svcEntries = costMatches || [{
      sku: privCode.includes('_') ? privCode.split('_')[0] : 'CORE',
      service: `Oracle Fusion ${privCode.includes('_') ? privCode.split('_')[0] : 'Core'}`,
      serviceLabel: `${privCode.includes('_') ? privCode.split('_')[0] : 'CORE'} - ${privName}`,
    }];

    const lookupCode = assignedRoleCode || roleCode;
    const lookupName = assignedRoleName || roleName;
    const matchedUsers = (lookupCode && usersByRoleCode.get(lookupCode)) || (lookupName && usersByRoleName.get(lookupName)) || [];
    for (const u of matchedUsers) {
      for (const svc of svcEntries) {
        const finalRoleCode = roleCode || u.roleCode || '';
        const dedupKey = `${svc.sku}|${svc.service}|${u.userLogin}|${privCode}|${finalRoleCode || u.roleName}|${hierarchyPath}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        outputRows.push({
          SKU: svc.sku,
          SERVICE: svc.service,
          SERVICE_LABEL: svc.serviceLabel,
          USER_LOGIN: u.userLogin,
          EMPLOYEE_LOGIN: u.userLogin,
          USER_LOGIN_HASH: u.userHash,
          PRIVILEGE: privCode,
          PRIVILEGE_CODE: privCode,
          PRIVILEGE_NAME: privName,
          ROLE_ID: roleId,
          ROLE_CODE: finalRoleCode,
          ROLE_NAME: roleName || u.roleName,
          ROLE_TYPE: roleType,
          ROLE_CATEGORY: roleCategory,
          RELATIONSHIP_TYPE: relationshipType,
          ASSIGNED_ROLE_ID: assignedRoleId,
          ASSIGNED_ROLE_CODE: assignedRoleCode || u.roleCode || finalRoleCode,
          ASSIGNED_ROLE_NAME: assignedRoleName || u.roleName,
          EFFECTIVE_ROLE_TYPE: effectiveRoleType,
          HIERARCHY_PATH: hierarchyPath || finalRoleCode,
          CYCLE_DETECTED: cycleDetected,
        });
      }
    }
  }

  console.log(`Built ${outputRows.length} exact live rows. Writing ${outPath}...`);
  const outWb = XLSX.utils.book_new();
  const outWs = XLSX.utils.json_to_sheet(outputRows);
  XLSX.utils.book_append_sheet(outWb, outWs, 'Sheet1');
  XLSX.writeFile(outWb, outPath);
  console.log('Done.');
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
