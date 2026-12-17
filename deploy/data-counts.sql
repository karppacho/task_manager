-- Run with psql -X -q -A -t -v ON_ERROR_STOP=1, before any target migrations.
-- Read-only, stable table order, includes the Drizzle migration journal.
SELECT format(
    'SELECT %L || ''|'' || count(*)::text FROM %I.%I;',
    schemaname || '.' || tablename, schemaname, tablename
)
FROM pg_tables
WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
  AND schemaname NOT LIKE 'pg_toast%'
  AND schemaname NOT LIKE 'pg_temp%'
ORDER BY schemaname, tablename
\gexec
