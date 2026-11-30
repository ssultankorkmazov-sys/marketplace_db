-- Enforce one review per user and product without altering existing review rows.
-- Duplicate pairs abort with a clear error for manual resolution before this migration is recorded.
DO $migration$
DECLARE
  duplicate_pair_count BIGINT;
  has_equivalent_unique_index BOOLEAN;
BEGIN
  SELECT COUNT(*) INTO duplicate_pair_count
  FROM (
    SELECT user_id, product_id
    FROM public.reviews
    GROUP BY user_id, product_id
    HAVING COUNT(*) > 1
  ) duplicates;

  IF duplicate_pair_count > 0 THEN
    RAISE EXCEPTION
      'Cannot enforce one review per user/product: found % duplicate pair(s) in public.reviews. Review and resolve these rows manually; this migration does not change review data.',
      duplicate_pair_count;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_namespace ns ON ns.oid = idx.relnamespace
    JOIN pg_class tbl ON tbl.oid = i.indrelid
    JOIN pg_namespace tbl_ns ON tbl_ns.oid = tbl.relnamespace
    WHERE ns.nspname = 'public'
      AND tbl_ns.nspname = 'public'
      AND tbl.relname = 'reviews'
      AND i.indisunique
      AND i.indisvalid
      AND i.indisready
      AND i.indislive
      AND i.indpred IS NULL
      AND i.indnkeyatts = 2
      AND (SELECT array_agg(att.attname ORDER BY key_col.ordinality)
           FROM unnest(i.indkey) WITH ORDINALITY AS key_col(attnum, ordinality)
           JOIN pg_attribute att ON att.attrelid = tbl.oid AND att.attnum = key_col.attnum
           WHERE key_col.ordinality <= i.indnkeyatts) = ARRAY['user_id', 'product_id']::NAME[]
  ) INTO has_equivalent_unique_index;

  IF NOT has_equivalent_unique_index THEN
    IF EXISTS (
      SELECT 1
      FROM pg_class idx
      JOIN pg_namespace ns ON ns.oid = idx.relnamespace
      JOIN pg_index i ON i.indexrelid = idx.oid
      JOIN pg_class tbl ON tbl.oid = i.indrelid
      JOIN pg_namespace tbl_ns ON tbl_ns.oid = tbl.relnamespace
      WHERE ns.nspname = 'public'
        AND idx.relname = 'idx_reviews_user_product'
        AND tbl_ns.nspname = 'public'
        AND tbl.relname = 'reviews'
    ) THEN
      RAISE EXCEPTION 'Conflicting index public.idx_reviews_user_product exists but is not a valid unique index on (user_id, product_id).';
    END IF;

    CREATE UNIQUE INDEX idx_reviews_user_product
      ON public.reviews(user_id, product_id);
  END IF;
END
$migration$;