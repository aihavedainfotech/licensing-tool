WITH role_hierarchy_paths AS (
    /* Direct privilege-to-assigned-role mapping (depth 0) */
    SELECT
        r.role_id AS leaf_role_id,
        r.role_id AS top_role_id,
        'DIRECT' AS relationship_type,
        r.code AS hierarchy_path,
        'N' AS cycle_detected
    FROM ase_role_vl r
    WHERE (r.effective_end_date IS NULL OR r.effective_end_date >= SYSDATE)
    UNION ALL
    /* Inherited upward paths from privilege-granting role -> intermediate roles -> assigned role */
    SELECT
        CONNECT_BY_ROOT leaf.role_id AS leaf_role_id,
        parent_r.role_id AS top_role_id,
        'INHERITED' AS relationship_type,
        CONNECT_BY_ROOT leaf.code || SYS_CONNECT_BY_PATH(parent_r.code, ' > ') AS hierarchy_path,
        CASE WHEN CONNECT_BY_ISCYCLE = 1 THEN 'Y' ELSE 'N' END AS cycle_detected
    FROM ase_role_role_mbr rrm
    JOIN ase_role_vl leaf ON rrm.child_role_id = leaf.role_id
    JOIN ase_role_vl parent_r ON rrm.parent_role_id = parent_r.role_id
    WHERE (rrm.effective_end_date IS NULL OR rrm.effective_end_date >= SYSDATE)
      AND (leaf.effective_end_date IS NULL OR leaf.effective_end_date >= SYSDATE)
      AND (parent_r.effective_end_date IS NULL OR parent_r.effective_end_date >= SYSDATE)
    START WITH rrm.child_role_id IN (
        SELECT DISTINCT prm2.role_id
        FROM ase_priv_role_mbr prm2
        WHERE (prm2.effective_end_date IS NULL OR prm2.effective_end_date >= SYSDATE)
    )
    CONNECT BY NOCYCLE PRIOR rrm.parent_role_id = rrm.child_role_id
      AND (rrm.effective_end_date IS NULL OR rrm.effective_end_date >= SYSDATE)
)
SELECT DISTINCT
    ap.code AS PRIVILEGE,
    ap.code AS PRIVILEGE_CODE,
    ap.name AS PRIVILEGE_NAME,
    leaf_r.role_id AS ROLE_ID,
    leaf_r.code AS ROLE_CODE,
    leaf_r.role_name AS ROLE_NAME,
    leaf_r.role_type_code AS ROLE_TYPE,
    rh.relationship_type AS RELATIONSHIP_TYPE,
    top_r.role_id AS ASSIGNED_ROLE_ID,
    top_r.code AS ASSIGNED_ROLE_CODE,
    top_r.role_name AS ASSIGNED_ROLE_NAME,
    top_r.role_type_code AS EFFECTIVE_ROLE_TYPE,
    rh.hierarchy_path AS HIERARCHY_PATH,
    rh.cycle_detected AS CYCLE_DETECTED,
    u.user_login AS USER_LOGIN,
    u.user_login AS EMPLOYEE_LOGIN
FROM ase_user_vl u
JOIN ase_user_role_mbr urm ON u.user_id = urm.user_id
JOIN ase_role_vl top_r ON urm.role_id = top_r.role_id
JOIN role_hierarchy_paths rh ON top_r.role_id = rh.top_role_id
JOIN ase_role_vl leaf_r ON rh.leaf_role_id = leaf_r.role_id
JOIN ase_priv_role_mbr prm ON leaf_r.role_id = prm.role_id
JOIN ase_privilege_vl ap ON prm.privilege_id = ap.privilege_id
WHERE (u.effective_end_date IS NULL OR u.effective_end_date >= SYSDATE)
  AND (urm.effective_end_date IS NULL OR urm.effective_end_date >= SYSDATE)
  AND (top_r.effective_end_date IS NULL OR top_r.effective_end_date >= SYSDATE)
  AND (leaf_r.effective_end_date IS NULL OR leaf_r.effective_end_date >= SYSDATE)
  AND (prm.effective_end_date IS NULL OR prm.effective_end_date >= SYSDATE)
  AND (ap.effective_end_date IS NULL OR ap.effective_end_date >= SYSDATE)
ORDER BY ap.code, leaf_r.code, top_r.code, u.user_login
