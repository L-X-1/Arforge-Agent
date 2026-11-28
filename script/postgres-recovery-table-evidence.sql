BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = off;
SET LOCAL TimeZone = 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
SET LOCAL IntervalStyle = 'iso_8601';
SET LOCAL bytea_output = 'hex';
SET LOCAL extra_float_digits = 3;
SET LOCAL lc_monetary = 'C';

-- Count each physical table once, including partition leaves. The inherited
-- rows of a parent are excluded by ONLY and verified in their own tables.
-- Sort fixed-length digests so row order is irrelevant and duplicates still
-- count. Hash bounded groups so a large table does not need one huge bytea.
-- Hex-encode the UTF-8 identifier for clients with different console encodings.
SELECT format($query$
  WITH row_digests AS (
    SELECT sha256(convert_to(row_to_json(entry)::text, 'UTF8')) AS digest
    FROM ONLY %I.%I AS entry
  ),
  numbered AS (
    SELECT digest, (row_number() OVER (ORDER BY digest) - 1) / 4096 AS block
    FROM row_digests
  ),
  blocks AS (
    SELECT block, count(*) AS rows, sha256(string_agg(digest, ''::bytea ORDER BY digest)) AS digest
    FROM numbered
    GROUP BY block
  )
  SELECT json_build_object(
    'tableUtf8', %L,
    'rows', coalesce(sum(rows), 0),
    'sha256', encode(sha256(coalesce(string_agg(digest, ''::bytea ORDER BY block), ''::bytea)), 'hex')
  )
  FROM blocks
$query$,
  ns.nspname,
  tbl.relname,
  encode(convert_to(quote_ident(ns.nspname) || '.' || quote_ident(tbl.relname), 'UTF8'), 'hex')
)
FROM pg_class AS tbl
JOIN pg_namespace AS ns ON ns.oid = tbl.relnamespace
WHERE tbl.relkind = 'r'
  AND ns.nspname NOT LIKE 'pg\_%'
  AND ns.nspname <> 'information_schema'
ORDER BY ns.nspname, tbl.relname
\gexec

COMMIT;
