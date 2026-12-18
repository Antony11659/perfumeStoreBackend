# Stage 2 Ozon production cycles

## Scope and compatibility

Use this runbook only for the December 10 daily schema. The preflight is read-only. The forward migration and emergency reversal are separate, explicitly authorized write operations. Never run the recovery script as part of normal migration discovery.

Both releases read the same singleton. The v1 and v2 writers cannot run together. Keep production starts blocked during cutover. Each separate bodyless POST is a new intent. The server reuses the same UUID only for retries of its prepared database call. Closing a cycle does not confirm shipment.

Ozon's [FBS list contract](https://docs.ozon.ru/api/seller/en/#operation/PostingFbsList) uses a boolean has_next, a continuation cursor and up to 100 postings per response. Locally each shop has 60 seconds and at most 1,000 pages. Exceeding either limit fails retrieval. Never accept a partial set to work around an error.

## Before the maintenance window

1. Prepare the approved v2 backend artifact and retain the actual previous artifact and configuration. Exclude unrelated work. Confirm the four configured clients have credentials without logging values. Verify that only authorized employees can start sessions at the ingress. The route itself has no employee authentication guard.
2. Confirm a restorable backup, a maintenance window, release operator and acceptable recovery time. Rehearse on a copy if the schema differs from the original December 10 SQL. Use the same privileged database owner for both scripts. Verify the migration runner supports the explicit transaction and record its migration tracking procedure.
3. In the production SQL Editor run [the preflight](ozon-production-cycles-preflight.sql) alone. Save the complete result securely, including the original function definition. An error, unexpected permission, missing section or truncated export requires investigation. Compare by UUID, excluding only the new lifecycle fields. No raw order payloads are exported.
4. Review the following sections before proceeding.
   - **01** Check production_sessions UUID primary key, nullable legacy created_at and last_write_id, updated_at timestamptz, jsonb arrays and mappings, snapshot_version and totals. Require production_sessions_source_session_date_key UNIQUE(source, session_date) as the sole daily uniqueness enforcement. Check singleton unique id, compatible shops and updated_at. Check RLS on history and review all policies and triggers. Reject conflicting names, dependent objects, unexpected triggers or extra uniqueness restrictions.
   - **02** Require service_role schema USAGE, RLS bypass, history SELECT and INSERT and only the seven December 10 update columns listed in the migration REVOKE. No history table-wide UPDATE, DELETE, TRUNCATE or inherited write grants. Require singleton SELECT, INSERT and UPDATE for the writer, plus existing shop and SKU lookup access. Review any anon or authenticated session-table access, including column grants. Require no browser access to history.
   - **03** Require exactly the expected invoker v1 writer (uuid,date,uuid,jsonb,jsonb), trusted owner, restricted search path and only service_role execution among the three app roles. Verify ACLs including PUBLIC, no unexpected grants, overloads, callers, dependencies or v2/disabled/stats naming collisions. Reversal assumes the original December 10 grants.
   - **04–06** Require exactly raspiv, motive, laDeParfum and dubaiOil once each. Require one singleton matching the latest snapshot, no duplicate tokens or days, valid totals and no invalid postings, products or duplicates. Confirm the current snapshot shop codes. Investigate legacy anomalies without inventing missing cycles. Lifecycle fields are absent before migration.
5. Freeze POST /ozon/session on every ingress and instance, including direct Timeweb access. Prevent direct writer calls and drain in-flight starts and retries. Coordinate with staff between cycles. Repeat the preflight and retain this frozen baseline.

## Cutover and verification

1. Run [the complete migration](../supabase/migrations/20261218000000_ozon_production_cycles.sql) once, as one transaction. It takes exclusive locks. Reads may briefly block. A lock timeout or transaction error requires checking the actual committed state before proceeding.
2. Repeat the preflight. Compare all original IDs and checksums, totals and singleton. Expect one active latest legacy row, all others closed with unknown historical closure times, zero new cycles and no remaining daily uniqueness. Check the valid partial unique index on source for active rows, write UUID uniqueness, and lifecycle constraint. The disabled v1 function must be inaccessible to all three application roles. Only service_role among these roles can execute the two new invoker functions. Only status and closed_at should be updatable on history. Verify PostgREST schema discovery under the service role without invoking the writer.
3. Deploy the approved backend to every instance while creation stays frozen. Verify release identifiers and health on both https://api.adminparfuma.ru and https://antony11659-perfumestorebackend-e001.twc1.net. Verify GET /ozon/session, /ozon/packaging, /ozon/sticking and /ozon/print-sticking-labels on both. Compare singleton timestamp, all four shop arrays, full posting and SKU membership, quantities, independent shipment/processing ordering, pagination and available search identifiers. Compare sticking output to baseline. Do not send jobs to printers.
4. After authorization allow a single supervised normal employee start. Expect 201, one new permanent ID, one active row and the prior row closed at the new creation time. Recheck all prior UUIDs and checksums, singleton equality, current shop set, counts and GET endpoints. Multiple rows per date are now expected. Check daily statistics with the read-only query below. Resume normal starts only after reconciliation.
5. For empty results or a conflict, expect 409. Investigate any 500 or timeout by checking the active ID and singleton against the prior baseline before another click. A committed write may have lost its response. Do not automatically retry with a new POST.

```sql
SELECT * FROM public.ozon_production_daily_stats(
  (now() AT TIME ZONE 'Europe/Moscow')::date
);
```

## Recovery

- **Migration failed or result ambiguous.** Keep starts blocked, end any aborted transaction, reconnect and rerun the preflight. If v1 and all baseline checks are intact, keep the old release. If v2 committed, follow the next case. Never blindly repeat the migration.
- **Migration committed but backend deployment failed.** Keep all writers frozen. Prefer finishing or repairing the v2 release. The old backend can serve verified singleton reads while starts remain blocked. Restoring its binary alone cannot restore writes.
- **Emergency reversal before any v2 write.** Establish that no v2 write or unresolved request exists. Require zero new cycles, zero duplicate days, matching original UUIDs and checksums, consistent singleton and the expected v1 owner and grants. With separate approval execute [the guarded recovery transaction](ozon-production-cycles-recovery.sql) in full. It refuses to reverse after a new cycle or closure. Reconcile migration tracking with the release operator, verify the restored v1 function, ACLs, schema cache and frozen baseline, then restore the previous release on all instances. Smoke-test reads before reopening starts. If reversal fails keep the freeze and investigate.
- **Any v2 cycle exists or state is uncertain.** Preserve the v2 schema and every row. Repair forward with a v2-compatible backend. Do not delete cycles, restore daily uniqueness, re-enable v1, or rewind the shared database over intervening transactions. Reconcile employee activity and ambiguous responses before reopening starts.
