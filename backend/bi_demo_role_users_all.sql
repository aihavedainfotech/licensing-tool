SELECT DISTINCT
ar.code AS ROLE_CODE,
ar.role_name AS ROLE_NAME,
u.user_login AS USER_LOGIN,
ORA_HASH(u.user_login) AS USER_LOGIN_HASH,
u.user_display_name AS USER_DISPLAY_NAME
FROM ase_user_vl u
JOIN ase_user_role_mbr urm ON u.user_id = urm.user_id
JOIN ase_role_vl ar ON urm.role_id = ar.role_id
WHERE (u.effective_end_date IS NULL OR u.effective_end_date >= SYSDATE)
AND (urm.effective_end_date IS NULL OR urm.effective_end_date >= SYSDATE)
AND (ar.effective_end_date IS NULL OR ar.effective_end_date >= SYSDATE)
ORDER BY ar.role_name, u.user_login