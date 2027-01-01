---
name: vendix-dian-enablement
description: >
  DIAN e-invoicing enablement and numbering: note series (NCVS/NDVS/NASVS/NAEVS), resolutions,
  cross-account numbering guard, enablement inheritance, activation wizard. Trigger: DIAN resolutions,
  note series, test set, promotion to production.
license: MIT
metadata:
  author: rzyfront
  version: "1.1"
  scope: [root]
  auto_invoke:
    - "Creating or editing DIAN resolutions or internal note series (NCVS/NDVS/NASVS/NAEVS)"
    - "Archiving, activating or choosing the in-use resolution for a document type"
    - "Working on DIAN enablement, test set or promotion to production"
    - "Working on enablement inheritance between DIAN configurations (PIN + software ID)"
    - "Touching the cross-account numbering guard (INVOICING_RESOLUTION_017)"
    - "Exposing DIAN configuration or resolution data over HTTP (technical_key, fingerprints, source ids)"
    - "Working on the electronic invoicing activation wizard (/admin/invoicing/activation)"
allowed-tools: Read, Edit, Write, Glob, Grep, Bash
---

# Vendix DIAN Enablement and Numbering

## Purpose

Rules that keep three things safe in electronic invoicing: **numbering** (a consumed DIAN consecutive is irrecoverable),
**enablement** (who may issue in production) and **data exposure** (ClTec and cross-account pointers).
Owner decisions D1-D13 live in the working plan; this skill records what the code enforces and where.

Link, do not duplicate: fiscal entity/NIT ownership -> `vendix-fiscal-scope`; issuer calidades/UBL party block -> `vendix-dian-issuer-identity`;
tax typing -> `vendix-tax-typing`; migrations -> `vendix-prisma-migrations`; scoped Prisma / `withoutScope` -> `vendix-prisma-scopes`;
error codes -> `vendix-error-handling`.

Paths below are under `apps/backend/src/domains/store/invoicing/` (`BE`) unless noted.

## Rule 1 - Internal note series (NCVS/NDVS/NASVS/NAEVS)

- Document types with an internal (non-DIAN-authorized) series declare it in `internal_series_prefix` of `FISCAL_DOCUMENT_REQUIREMENTS`
  (`BE/fiscal-document-requirements.ts`): credit note `NCVS`, debit note `NDVS`, support-document adjustment `NASVS`, equivalent-document adjustment `NAEVS` (D1, D3).
  `internalSeriesPrefixFor(type)` is the single predicate "does this type have an internal series".
- A NEW series opens with `buildInternalSeriesDefaults` in `BE/utils/invoice-number-generator.ts`: `range_from=1`,
  `range_to=INTERNAL_SERIES_INITIAL_RANGE` (10,000,000), validity `INTERNAL_SERIES_VALIDITY_YEARS` (100 years, `valid_to` is NOT NULL but never reached), no ClTec.
  Auto-extension by `INTERNAL_SERIES_BLOCK` stays only as a safety net.
- **Why:** the old `NC`/`ND` prefix collided with prefixes already reported to DIAN by a previous provider under the same NIT.
- **Existing `NC`/`ND` series are NOT migrated (D1).** The generator reactivates an existing dormant series before creating a new one, so entities with `NC` keep issuing `NC<n+1>`. Never relabel emitted numbering.
- Single source of truth: the real emission (`provisionInternalSeries`) and the preview (`InvoicingService.peekInternalSeries` / `BE/utils/resolutions-in-use.util.ts`) must both consume `buildInternalSeriesDefaults`. Never hardcode range/validity elsewhere (frontend copy of the requirements table must mirror it).

## Rule 2 - "In use" and a single active note series

- "In use" = the row the generator would pick. `activeResolutionWhere` / `findActiveResolution` in `BE/utils/resolution-selection.util.ts` is the ONE definition (active, not archived, within validity, newest). `GET store/invoicing/resolutions/in-use` (`BE/resolutions/resolutions.controller.ts`, declared before `:id`) reuses it via `BE/utils/resolutions-in-use.util.ts`. Do not write a second `where`.
- Types with an internal series (`isSingleActiveDocumentType`) allow ONE active series per (accounting entity, document type). Activating/creating one runs `deactivateOtherActiveSeries` inside the same transaction.
- Concurrency: emission, create, edit and archive share the same advisory lock via `lockResolutionSeries` / `resolutionSeriesLockKey` (`invoice_resolution:<entity>:<type>`). Any new write path on `invoice_resolutions` must take it.
- Sales invoices may legitimately have several active resolutions; do not force the single-active rule on them.
- **D10:** an UNUSED note series (`current_number < range_from`) is editable (prefix, range, validity) and creatable by the user; the generator uses the series the user created/activated, never a fabricated default. Once numbering is consumed, `prefix`, `document_type`, `range_from` and `resolution_number` are immutable (`INVOICING_RESOLUTION_005`, `BE/resolutions/resolutions.service.ts`); create a new series instead.

## Rule 3 - Logical archiving, never physical deletion (D4/D5)

- `invoice_resolutions.archived_at` / `archived_by_user_id` (migration `20261022120000_invoice_resolutions_archived`, additive). `DELETE store/invoicing/resolutions/:id` and `POST :id/archive` both ARCHIVE (`BE/utils/resolution-archive.util.ts`: `assertResolutionArchivable`, `archiveResolutionInTx`). The UI must not offer "Eliminar".
- An archived row keeps `is_active=false`, keeps occupying its prefix in the partial unique indexes (so `NC1` can never be reopened), keeps the FK from `invoices.resolution_id` (PDF and retransmission still read it), and is never reactivated by the generator (`dormantInternalSeriesWhere` filters `archived_at: null`).
- Archiving is refused with: `INVOICING_RESOLUTION_012` (in-flight documents: `IN_FLIGHT_TRANSMISSION_STATUSES` or retry queue), `_013` (wired to the platform fiscal configuration `invoice_resolution_id`), `_014` (test set running on the same axis), `_015` (it is the note series in use and no valid replacement prefix, see `REPLACEMENT_PREFIX_PATTERN`). Edits on an archived row: `_016`.
- Issued fiscal documents (notes included) are never deleted. "Delete an inactive credit note" means archive the inactive SERIES.
- Apply the same behavior in all three lanes: store (`BE/resolutions/resolutions.service.ts`), organization (`domains/organization/invoicing/invoice-resolutions/invoice-resolutions.service.ts`) and platform (`domains/superadmin/subscriptions/fiscal/subscription-fiscal.service.ts`).

## Rule 4 - Cross-account numbering guard (`INVOICING_RESOLUTION_017`)

- DIAN numbers by (issuer NIT, prefix, document type). Two accounts that declare the same NIT (demo stores using the platform software) with overlapping ranges would emit duplicate consecutives, which DIAN rejects irreversibly (D11).
- `assertNoCrossTenantNumberingOverlap` in `BE/utils/cross-tenant-numbering-guard.util.ts` is the single implementation. Call it from create/update/apply-range paths (`resolutions.service.ts`, `dian-numbering-range.service.ts`, organization service).
- The issuer NIT of an entity is resolved only by `issuerNitsOf` (shared by 017, 018, taken numbers and the advisory lock): the `dian_configurations.nit` values when at least one is readable, otherwise `accounting_entities.tax_id`. Never add `tax_id` on top: a store entity may carry the NIT inherited from the organization, which made stores with their own NIT look like one issuer. Several configs that disagree all count (any shared NIT = same issuer). Normalized by `normalizeIssuerNit` (digits only, DV dropped, also when a company NIT stores it glued without a hyphen).
- Counts ARCHIVED rows too (they still occupy numbers). Inside a transaction pass `lock_in_transaction: true` to take the advisory lock by (NIT, prefix, type) so two accounts cannot pass the guard simultaneously.
- **D10 exception:** types with an internal series (`internalSeriesPrefixFor !== null`) are skipped: that numbering is ours, not DIAN's.
  The screen WARNS instead (QUI-1431): `GET .../resolutions/note-prefix` (`checkNotePrefix` in `resolution-selection.util.ts`, all five rails, declared before `:id`)
  feeds `app-note-prefix-notice`. It never blocks saving, and a form only replaces the prefix it seeded itself, never a typed one.
  Save stays disabled only while the lookup is pending (`checking()`); a failed or timed-out lookup says so and re-enables it.
  Every rail that writes a note series takes the issuer lock (`lockSameIssuerNumbering`), Super Admin included.
- The error exposes only the requested range and the occupied ranges, never ids, names or accounts of the other party.

### Rule 4a - Document type of a synced range (QUI-1429)

- `GetNumberingRange` returns every range of the NIT and never its document type. `BE/dian-config/numbering-range-document-type.util.ts` is the ONLY place that deduces it: the configuration axis (`configuration_type`) plus the ClTec, which DIAN reports only for sales invoices. If they contradict each other the range is refused (`INVOICING_RESOLUTION_008`), never guessed.
- A stored row keeps its type, except a `sales_invoice` with no ClTec on either side: syncing it from its own axis corrects the type while no number was consumed. Nothing is ever converted INTO `sales_invoice`.
- `findNumberingRegisteredElsewhere` only warns on screen (same NIT + prefix in another account, any type); the 017 guard is what rejects.

### Rule 4b - Shared prefix, independent numbering (`INVOICING_RESOLUTION_018`, Rafael 2026-12-11)

- "It does not matter that different stores share a prefix as long as numbering is independent." NEVER block by prefix alone.
- `assertNoSameIssuerRangeOverlap` (`BE/utils/same-issuer-numbering.util.ts`) rejects only a same prefix + type whose range overlaps another series of the SAME issuer in the organization (same `accounting_entity_id`, or sibling entity with the same issuer NIT, Rule 4). Covers internal series and archived-but-consumed rows; `SETP` exempt. Called by store/org create, edit/reactivate and archive-with-replacement.
- Different NIT + same prefix + overlapping ranges is valid. Taken numbers, recycling and `invoice_number_reservations` are scoped by issuer (`accounting_entity_id` + prefix, unique `invoice_number_reservations_entity_prefix_number_key`), never by organization: store B must not skip store A's numbers.
- Internal-series auto-provisioning (`pickInternalSeriesPrefix`) derives a store prefix only when the default prefix is taken under the same issuer, in the organization OR in any other account with that NIT (`issuerPrefixesElsewhere`; e.g. a demo store and Super Admin, QUI-1431).

## Rule 5 - Enablement inheritance (D12, D13)

- A configuration (`own_software`, `not_started` or `testing`) can inherit the enablement of another `dian_configurations` row with the same NIT + `software_id` + `configuration_type` that is `enabled` or `test_set_passed` with passing evidence. `getEnablementInheritance` (`GET :id/enablement-inheritance`) and `inheritEnablement` (`POST :id/inherit-enablement`) in `BE/dian-config/dian-config.service.ts`.
- **D12:** anyone who knows the software PIN and ID inherits; do NOT restrict to superadmin. The guard is the PIN match (`softwarePinsMatch`, error `DIAN_CONFIG_004`) because NIT and software_id travel in every XML and are not secrets.
- **D13:** the source is NOT revalidated afterwards. If the original is suspended, the inheritor is not notified; emission errors tell the user. Do not add suspension polling.
- Audited, not silent: the target gets `enablement_inherited_from_id` (self-FK `ON DELETE SET NULL`, migration `20261022130000_dian_config_enablement_inheritance`), `enablement_evidence.inheritance` (source id, status, environment, NIT, software, `inherited_by_user_id`, `legal_notice`) and a `dian_audit_logs` row `enablement_inherited`.
- Evidence is sanitized: only the minimal verdict is copied. Never copy `resolution_id`, CUFEs, zip keys or `raw_response` from another tenant's evidence.
- **One source lookup:** `findEnablementSource` (`BE/dian-config/enablement-source.util.ts`). `assertTestSetNotInheritable` reuses it so `enqueueTestSet` and `executeTestSet` refuse (`DIAN_TEST_SET_ALREADY_APPROVED`) a support-document or payroll set that DIAN already approved on another configuration (QUI-1428). It runs BEFORE the per-type lock of Rule 8 and before reading numbering, so an inheritable set answers "inherit", not `DIAN_TEST_SET_011`. Sales invoice is excluded on purpose.
- **Source without evidence (QUI-1515):** the platform's own support document row is switched to production from Super Admin without a Vendix test set, so it has no evidence. `findEnablementSource` accepts ONLY that row (platform organization, `store_id` null, `support_document`, `enabled` + `production`, no negative evidence nor a pending/rejected set) and records `inheritance.source_proof = 'production_activation'` instead of `'test_set'`. If neither that row nor the target has a `test_set_id`, inheriting is refused (`DIAN_CONFIG_006`): production emission requires it. Never widen it to other rails or types: there, missing evidence is an alarm.
- **Same NIT in several stores of one organization:** creating or changing a store configuration to a NIT another store has is refused (`FISCAL_NIT_DUPLICATE`), except the platform's own NIT (`isPlatformNit`, `BE/dian-config/platform-nit.util.ts`), so several demo stores can use it (QUI-1430). Never hardcode that NIT. The rule lives once in `BE/dian-config/same-organization-nit.util.ts`; the early notice (`GET .../settings/fiscal-data/nit-check`, `app-same-nit-notice`) and Vex reuse it and only look inside the caller's organization. Any new screen that captures the NIT mounts that notice. Its way out is the organization panel (`/admin/settings/fiscal-scope?guia=mismo-nit`), never the store wizard (QUI-1451).
- Documents issued by a demo are legally valid in the name of the NIT that owns the software (D6); the `legal_notice` must stay visible to the user.

## Rule 6 - What never leaves the backend

- `technical_key`, `technical_key_encrypted`, `technical_key_fingerprint` (ClTec = 14th CUFE input; the fingerprint correlates tenants). Every resolution response goes through `toPublicResolution` (`BE/resolutions/resolutions.service.ts`), which returns `technical_key_set` and `technical_key_length` instead. Used by store, organization and platform lanes; new endpoints must reuse it, not select the raw row.
- PIN and certificate password are masked; the id of the inheritance source (possibly another account) is replaced by `enablement_inherited` and removed from `enablement_evidence.inheritance` in `maskSensitiveFields` (`dian-config.service.ts`). The column and audit keep the real value.
- Cross-account reads (`withoutScope()`) are allowed ONLY for fiscal controls (numbering guard, enablement source lookup, ClTec sharing checks) and must `select` the minimum and return counts, booleans or ranges. Never ids, names, orgs or stores of other accounts. Add an explicit tenant filter whenever you use `withoutScope()` for anything else.
- `production-readiness` and the platform `resolutions-for-emission` used to leak `resolutions[].technical_key` and a fingerprint; both were fixed (SEC-1 `8e7612e3d`, SEC-2 `427613cc4`) and now return only `technical_key_set`/`technical_key_length`. Never reintroduce raw ClTec or fingerprints in a response.

## Rule 7 - One activation wizard (D8)

- `/admin/invoicing/activation` (store route `apps/frontend/src/app/private/modules/store/invoicing/invoicing.routes.ts`; organization route reuses the same component) is the ONLY entry to enable electronic invoicing: company, software, certificate, test set, production ranges, promotion. The fiscal wizard step `dian_config` and the old DIAN wizard redirect there.
- Progress is DERIVED from backend state (`fiscal-readiness`, `production-readiness`, `enablement_status`), never persisted (`private/modules/store/invoicing/components/activation-wizard/activation-step.util.ts`). One source of truth: do not add a second progress flag or a parallel flow.
- Steps compose the shared panels in `apps/frontend/src/app/shared/components/dian/`; do not fork them.
- Frontend work also requires `vendix-zoneless-signals`.

## Rule 8 - Test set lock: one executor per configuration type (QUI-1426)

- A test set never sends sales invoices for another configuration type, and never spends real numbering, even unused. `BE/dian-config/test-set/dian-test-set.registry.ts` enforces it on enqueue AND in the worker (`DIAN_TEST_SET_011` type without a set, `DIAN_TEST_SET_012` numbering not of that document or not a test range).
- New type: add `<type>-test-set.executor.ts` in that folder, register it in `DIAN_TEST_SET_EXECUTORS` and mirror its rule in `shared/components/dian/dian-test-set-rules.ts`. Do not touch the invoice set. The executor reserves its own numbering and writes its own result; common guards already ran.
- **Payroll is the exception (QUI-1427):** it uses no resolution, so it is NOT in the registry. Its set lives in `apps/backend/src/domains/store/payroll/dian-test-set/` (own queue, documents and consecutive) with the guide `app-dian-payroll-enablement`. Accepted documents never approve the set by themselves: only the DIAN verdict or a person confirming that the portal shows «Habilitado» (`confirm`, undone with `reopen`).
- For invoices, "test numbering" is decided by the RANGE (`isWithinHabilitationRange`), not by the resolution number or prefix. For support documents only the `is_test_numbering` mark counts.
- A test set id used by another document type of the organization blocks the send in both directions (`test-set-id.guard.ts`).
- Support document set (`support-test-set.*`): quantities come from the DIAN portal and travel with each send (defaults cite the DIAN guide). Its numbering differs per company, so `invoice_resolutions.is_test_numbering` marks it; a DB CHECK keeps marked rows inactive and `assertTestNumberingStaysTest` blocks turning them real. The DIAN range sync never rewrites a marked row, and correcting one never re-offers a sent number (`last_test_result.used_numbers`), but an unused row (`current_number < range_from`) restarts at the new start. Approved by the typed minimum (`approval: minimum`) or by DIAN's «Aceptado» answer without DIAN ever accepting a Vendix document (`approval: unconfirmed`, the id may belong to another set), the set can be reopened with `abandonTestSet`, which also clears `enablement_evidence`; one confirmed by DIAN, inherited or in production cannot. After approval by minimum, pending documents can still be polled without touching `enablement_status`. An empty `test_set_id` in a PATCH clears it only outside `invoicing`, in test and before approval (`clearsTestSetId`). If DIAN answers «Set de prueba con identificador <this one> … se encuentra Aceptado» and Vendix had reached that set before, the set is approved with that answer as evidence. All lanes (store, organization, tenant console, platform) mount `app-dian-support-test-set-panel`.

## Rule 9 - Stores as establishments of one NIT (QUI-1451)

- Only `fiscal_scope=ORGANIZATION`. `STORE` organizations keep their own flow: the endpoints answer empty and the UI hides the tab.
- One certificate, three documents: `updateCertificate` (organization rail) propagates in the same transaction to `store_id NULL` siblings of the same NIT that have none, an expired one or the certificate being replaced. A different valid certificate or another NIT is never touched.
- One DIAN range belongs to one store. `apply` accepts `store_id` per range and refuses a range of another store (`INVOICING_RESOLUTION_ESTABLISHMENT_003`). A range already shared by backfill F8 stays shared: show it, never split it silently.
- `BE/establishments/fiscal-establishments.service.ts` is the single reader of "can this store issue and what is missing": `GET organization/invoicing/establishments` and `GET store/invoicing/establishment` (read only). It asks the real locks (`InvoiceEmissionGateService.evaluate` per store and document, usable ClTec, no habilitation numbering). Do not recompute it in the frontend.
- The signed XML and the invoice PDF carry the organization legal data and the SELLING store address (`BE/utils/establishment-address.util.ts`). The written city wins over a stale `municipality_code`; a signed document prints the address in its XML. Incomplete store address -> organization address, never a block. Never read buyer shipping addresses that share `store_id`.

## Review

Anti-patterns and review checklist (with the specs to run): `references/review-checklist.md` (read before closing a change here).
