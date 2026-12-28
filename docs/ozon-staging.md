# Motive temporary image transfer

This is a local, single-backend development workflow. The same server-side Timeweb client and path-style public URL builder serve master publication and staging. Enable the existing Image Studio and Image Publication development configuration documented in [image publication](erp-image-publication.md). Generation alone never writes to S3. Only staff can request a transfer, and the job must belong to that staff identity, shop and perfume. Do not share the spool between backend processes.

## Files and retention

Each successful composition writes only the selected galleries under `~/.cache/parfuma-ozon-staging/<UUID>/` (0700 directory, 0600 files). This temporary cache survives a backend restart. The atomic local manifest records identity, source digest, template, timestamps, state, cleanup progress, volume-to-hash order, paths, content metadata and planned and verified object URLs. No public manifest, database or credentials are needed. Do not purge this directory while transfers are outstanding. Losing it also loses automatic cleanup tracking. Run the same backend with the same account and bucket to reconcile jobs.

Keys are `ozon-staging/motive/<UUID>/<sha256>.jpg` or `.png`. Each PUT is conditional, with no public ACL change. Each anonymous HTTPS GET must return 200 without redirects, matching MIME, length and SHA-256. A successful upload alone does not qualify. Only the server sees these URLs. Anyone who obtains a public URL can fetch the image until deletion. Approval and image rights checks remain separate.

The initial retry window is 24 hours. An explicit staging attempt refreshes the deadline. The server treats an expired, unreserved draft with no submission or remaining retry window as abandoned. No live transfer is swept. Startup and 15-minute sweeps handle abandoned jobs, verified imports and pending deletions. A reservation pins the job even across expiry and restarts, including unknown submissions, processing, failed imports and missing or mismatched galleries. Reconcile such jobs in Stage 6. Wall-clock expiration is a transfer deadline, not a signed URL timeout. Cleanup can be delayed while offline.

Cleanup re-derives each key and checks object metadata. It requires a signed HEAD 404 and anonymous GET 403 or 404 before removing local images. A failed operation leaves cleanup pending with per-object progress. A cleaned manifest stays for 24 hours after verification. No bucket listing, lifecycle mutation or bulk deletion is used.

## Staff interface

Under `/erp/marketplaces/shops/:shopId/infographics`:

- Existing POST accepts an optional previousJobId for a partial regeneration. The response includes a staging summary. A new snapshot never overwrites the previous job.
- GET `/:perfumeId/jobs/:jobId` returns progress only. POST at the same path stages or retries. GET with `/preview` restores the retained previews. The tab stores only a job identifier for that selection.
- Internal drafts reference a staged job. Import JSON remains image-free and publication stays disabled.

## Stage 6 contract

Server code receives the same staging service as the ERP routes. Use `scope = { owner: request.erpStaff.id, shopId, perfumeId }` with string IDs. Validate current eligibility, identity, matching source digest, selected volumes, rights and marketplace approval before submission.

1. Call `await staging.reserve(jobId, scope)` before any import request. This rechecks all public downloads and persists the pin. The result is `{ jobId, shopId, perfumeId, templateVersion, sourceSha256, expiresAt, publishable: false, galleries }`. Each gallery has `{ volume, images, ozon: { primary_image, images } }`. The first images array is the full ordered metadata list with url, sha256, format, width, height, sizeBytes, mime, publicVerified and approved (false). The ozon object contains the main URL and ordered supporting URLs only. Resolve any prior submission before retrying. Re-reading a reservation is never permission to resubmit.
2. Call `await staging.record(jobId, scope, { status, taskId })` with import_submitted, then import_processing or failed. A known failed attempt may receive a new submission ID. Keep unknown outcomes pinned.
3. Only after independently reconciling all Ozon galleries, record `{ status: "import_verified", taskId, importSucceeded: true, retryPossible: false, verifiedByVolume: { "1": [primarySha, bottleSha, ...guideShas], ... } }`. The evidence maps confirmed Ozon positions to original SHA-256 IDs. Ozon may re-encode images. Do not assume its bytes are identical or copy the expected manifest as evidence.
4. Call `await staging.cleanup(jobId)`. False means retained or pending. Use `staging.status(jobId, scope)` to check progress. Import events and cleanup are internal only.

## Ozon requirements

The [Seller API](https://docs.ozon.ru/api/seller/en/?__rr=1) documents POST /v3/product/import for up to 100 products, the task_id result and /v1/product/import/info for status. Use public direct JPG/PNG links, one primary_image and at most 29 additional images in display order. [Image requirements](https://docs.ozon.ru/global/en/products/requirements/media/image-requirements/) also cover size, content and direct downloads. The existing ERP import preview validates image metadata, separate approval and HTTPS URLs. This stage never calls import, update or status methods. Anonymous verification does not establish that Ozon fetched, accepted or retained a gallery.

## Stage 7.1 · Motive 5 ml

The only additional pilot is Motive Parfuma, perfume 27, variant 185. Internal filling and SKU matching use 5 ml. The reviewed import sends 5.1 in attribute 8163. The existing 10 ml pilot retains its own journal and endpoints. Publication requires the explicit enable flag and the designated owner. No bulk import route is enabled.

### Registry

The applied schema is recorded in `supabase/migrations/20261228111625_create_product_gtins.sql`. GTINs are text. The service role can select and insert. Keep conflicting records for explicit review.

`node scripts/syncRaspivGtins.mjs` reads Raspiv and Supabase and reports classifications. Review before using the explicit `--insert` option, which inserts new source matches only. Source matches use the Seller marking field, checksum, mapped SKU and exact standard volume or its .1 equivalent. An Ozon barcode is a separate identifier. An existing registry row is never overwritten. Keep reports outside Git.

### Checks and recovery

Refresh both shop snapshots. Preflight checks both account-specific certificates for the exact shared registration and confirms the Raspiv 5 ml association. Keep the approved fragrance description separate from declaration evidence. The owner reviews the four-image gallery and confirms scope, production date, image rights and compliance.

After import, recover by the original job ID. Never resubmit an uncertain import. The journal records barcode generation, GTIN addition and certificate binding attempts before transmission. If the marking index lags, an approved binding and a complete conflict-free marking scan are required before adding a GTIN to an absent SKU. Require exact readback, approved moderation and all four CDN images before removing staging objects. Preserve the journal outside Git.

The live pilot's internal SKU link was inserted separately after product identity verification. Verify the shop, SKU, perfume and internal volume in shop_products independently of journal completion.
