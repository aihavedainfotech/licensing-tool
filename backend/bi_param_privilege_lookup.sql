SELECT DISTINCT
NVL(SUBSTR(ap.code, 1, NULLIF(INSTR(ap.code, '_'), 0) - 1), 'CORE') AS SKU,
'Oracle Fusion ' || NVL(SUBSTR(ap.code, 1, NULLIF(INSTR(ap.code, '_'), 0) - 1), 'CORE') || ' Cloud Service' AS SERVICE,
NVL(SUBSTR(ap.code, 1, NULLIF(INSTR(ap.code, '_'), 0) - 1), 'CORE') || ' - ' || ap.name AS SERVICE_LABEL,
u.user_login AS USER_LOGIN,
ORA_HASH(u.user_login) AS USER_LOGIN_HASH,
ap.code AS PRIVILEGE,
ar.role_name AS ROLE_NAME
FROM ase_privilege_vl ap
JOIN ase_priv_role_mbr prm ON ap.privilege_id = prm.privilege_id
JOIN (
SELECT role_id AS leaf_role_id, role_id AS top_role_id
FROM ase_role_vl
WHERE effective_end_date IS NULL OR effective_end_date >= SYSDATE
UNION
SELECT CONNECT_BY_ROOT child_role_id AS leaf_role_id, parent_role_id AS top_role_id
FROM ase_role_role_mbr
WHERE effective_end_date IS NULL OR effective_end_date >= SYSDATE
START WITH child_role_id IN (
SELECT prm2.role_id
FROM ase_priv_role_mbr prm2
JOIN ase_privilege_vl ap2 ON prm2.privilege_id = ap2.privilege_id
WHERE (prm2.effective_end_date IS NULL OR prm2.effective_end_date >= SYSDATE)
AND (:P_PRIVILEGE IS NULL OR UPPER(ap2.code) = UPPER(:P_PRIVILEGE))
)
CONNECT BY NOCYCLE PRIOR parent_role_id = child_role_id
AND (effective_end_date IS NULL OR effective_end_date >= SYSDATE)
) r_hier ON prm.role_id = r_hier.leaf_role_id
JOIN ase_role_vl ar ON r_hier.top_role_id = ar.role_id
JOIN ase_user_role_mbr urm ON ar.role_id = urm.role_id
JOIN ase_user_vl u ON urm.user_id = u.user_id
WHERE (:P_PRIVILEGE IS NULL OR UPPER(ap.code) = UPPER(:P_PRIVILEGE))
AND (ap.effective_end_date IS NULL OR ap.effective_end_date >= SYSDATE)
AND (prm.effective_end_date IS NULL OR prm.effective_end_date >= SYSDATE)
AND (ar.effective_end_date IS NULL OR ar.effective_end_date >= SYSDATE)
AND (urm.effective_end_date IS NULL OR urm.effective_end_date >= SYSDATE)
AND (u.effective_end_date IS NULL OR u.effective_end_date >= SYSDATE)
ORDER BY ap.code, ar.role_name, u.user_login