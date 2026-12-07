SELECT DISTINCT
ap.code AS PRIVILEGE,
ar.role_name AS ROLE_NAME,
u.user_login AS USER_LOGIN
FROM ase_user_vl u
JOIN ase_user_role_mbr urm ON u.user_id = urm.user_id
JOIN ase_role_vl ar ON urm.role_id = ar.role_id
JOIN (
SELECT role_id AS top_role_id, role_id AS leaf_role_id
FROM ase_role_vl
WHERE effective_end_date IS NULL OR effective_end_date >= SYSDATE
UNION
SELECT CONNECT_BY_ROOT parent_role_id AS top_role_id, child_role_id AS leaf_role_id
FROM ase_role_role_mbr
WHERE effective_end_date IS NULL OR effective_end_date >= SYSDATE
START WITH parent_role_id IN (
SELECT DISTINCT role_id
FROM ase_user_role_mbr
WHERE effective_end_date IS NULL OR effective_end_date >= SYSDATE
)
CONNECT BY NOCYCLE PRIOR child_role_id = parent_role_id
AND (effective_end_date IS NULL OR effective_end_date >= SYSDATE)
) r_hier ON ar.role_id = r_hier.top_role_id
JOIN ase_priv_role_mbr prm ON r_hier.leaf_role_id = prm.role_id
JOIN ase_privilege_vl ap ON prm.privilege_id = ap.privilege_id
WHERE (u.effective_end_date IS NULL OR u.effective_end_date >= SYSDATE)
AND (urm.effective_end_date IS NULL OR urm.effective_end_date >= SYSDATE)
AND (ar.effective_end_date IS NULL OR ar.effective_end_date >= SYSDATE)
AND (prm.effective_end_date IS NULL OR prm.effective_end_date >= SYSDATE)
AND (ap.effective_end_date IS NULL OR ap.effective_end_date >= SYSDATE)
ORDER BY ap.code, ar.role_name, u.user_login