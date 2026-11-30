-- 2026-11-30: the DLR forwarder's claim scan starts from the highest receipt
-- already claimed (max engine_sql_id as a number). Without this index that
-- max scanned the whole attempts table every 5 s sweep.
CREATE INDEX IF NOT EXISTS dlr_forward_attempts_sql_id_num_idx
  ON dlr_forward_attempts (tenant_id, (engine_sql_id::bigint))
  WHERE engine_sql_id ~ '^[0-9]+$';
