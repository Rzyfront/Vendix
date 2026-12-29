---
name: vendix-payroll
description: >
  Colombian payroll (nómina): run/settlement state machines, calculation engine (IBC, FSP, Ley 1607, art.383), novelties, final settlement, DIAN electronic payroll (DSPNE). Trigger: work under domains/store/payroll, payroll calculation or DIAN payroll.
license: MIT
metadata:
  author: rzyfront
  version: "1.1"
  scope: [root]
  auto_invoke:
    - "Editing payroll calculation, IBC, FSP, exoneration, or integral salary logic"
    - "Changing the payroll_runs or settlement state machine or its events"
    - "Working with payroll novelties, incapacity valuation, or final settlements"
    - "Working with DIAN electronic payroll (DSPNE), CUNE, or adjustment note 103"
    - "Working under apps/backend/src/domains/store/payroll"
---

# Vendix Payroll (Colombia)

## Purpose

Governs the Colombian payroll domain: how a `payroll_runs` moves through its
states, how the engine computes IBC / deductions / employer costs / provisions,
how novelties are valued, how final settlements and indemnification work, and
how DIAN electronic payroll (DSPNE) is emitted. It does NOT own the journal
entries themselves (see `vendix-accounting-rules` for PUC codes and debit/credit,
`vendix-auto-entries` for the listener/service wiring) nor the PILA flat file
(see `vendix-pila-flatfile`).

Base dir: `apps/backend/src/domains/store/payroll/`. Schema: `apps/backend/prisma/schema.prisma`.

## State Machine (payroll_runs)

Enum `payroll_status_enum` (`schema.prisma`): `draft, calculated, approved, sent, accepted, rejected, paid, cancelled`.

Flow service: `payroll-runs/payroll-flow.service.ts` (`PayrollFlowService`). Valid transitions (`VALID_TRANSITIONS`):

- `draft → calculated | cancelled`
- `calculated → approved | draft | cancelled`
- `approved → sent | paid | cancelled`
- `sent → accepted | rejected | paid`
- `accepted → paid`
- `rejected → draft`
- `paid`, `cancelled` are terminal

Always validate through `validateTransition()` (throws `VendixHttpException(PAYROLL_STATUS_001)`). Do not mutate `status` directly.

### Events emitted (EventEmitter2) — consumed by accounting

- `calculate()` → `payroll.calculated` `{ payroll_run_id, employee_count }`.
- `approve()` → **no event** (only stamps `approved_by_user_id`/`approved_at`). There is no `payroll.approved` listener; accrual accounting enters via `payroll.dian_accepted`.
- `send()` → on success persists withholdings + emits DIAN-accepted accounting.
- `pay()` → `payroll.paid` with a rich payload (per-item earnings/deductions/employer_costs/provisions/net_pay). This is the payment-side accounting trigger.
- `emitPayrollDianAcceptedAccounting()` → `payroll.dian_accepted` (totals, health/pension deductions, retention, `cost_center_breakdown`). This is the accrual-side trigger on the electronic path.
- Settlement flow emits `settlement.calculated | approved | paid`.

Retention idempotency: `persistAcceptedRunWithholdings()` only writes `withholding_calculations` (concept `RTE_SALARIOS`; without it, the only active retefuente concept named «Salarios y pagos laborales», never a guess between two) when `previous_dian_status !== 'accepted'`. What it could not book travels as `accounting_warnings` (approve, send, send-dian, dian-status, pay). `pay()` retries it, also for a run DIAN accepted without the marker, but only when `sent_at` is after the tracking cutoff; before it the rows may exist unmarked, so it only warns. While it is missing, run detail carries `withholdings_pending` (`hasPendingWithholdings`, same rule as the retry). The labor concept is payroll only: `WithholdingResolverService.evaluate` drops it for purchases, sales and self-withholding (`labor-withholding-concept.util.ts`).

Runs approved before withholding tracking (QUI-1125 · DT-88): `pay()` refuses (`PAYROLL_WHT_REG_001`) a payable run with retention, no `applied_rules.withholdings_booked` marker, no DIAN acceptance and `approved_at` before the cutoff sealed in `platform_settings` key `payroll_withholdings_tracking_from` (`value.sealed_at`, inserted once by migration `20270126090000_payroll_withholdings_tracking_cutoff` at deploy). Fail closed: a missing, invalid or unreadable cutoff refuses payment and regularization of a run that may need it (`PAYROLL_WHT_REG_003`, «contacta a soporte»). `PATCH runs/:id/regularize-withholdings` (`regularizeWithholdings`) books them once under a per-run advisory lock (also for a run already `paid`: retroactive, no entry/status change), stamps `withholdings_regularized` and logs `payroll_run.withholdings_regularized`. `persistAcceptedRunWithholdings` (DIAN acceptance/approval/payment) takes the same lock and re-reads the marker, so both paths book once. Run detail carries `withholdings_regularization_required` and `withholdings_cutoff_unverifiable`.

## Calculation Engine

Rules/constants: `calculation/colombian-rules.ts`. Engine: `calculation/payroll-calculation.service.ts` (`PayrollCalculationService.calculateForRun` → pure `calculateEmployeePayroll()`).

Critical legal rules (all in `colombian-rules.ts`):

- **Minimum wage and transport subsidy by year**: single source `calculation/payroll-legal-values.ts` (payroll defaults, settlement floor and seeds). It is a floor: `getRulesForYear` takes published `payroll_system_defaults`, then the organization and store overrides, and raises both figures to the legal ones when they are below (`resolveSettlementLegalValues`, same as the settlement); higher values are kept. PILA uses the minimum saved in each run (`applied_rules`). When a new decree is out, add its year there (and its `*_YEAR` defaults) or publish it in super admin. `describeLegalValuesGap` warns before calculating (run detail, `GET runs/:id/legal-values-notice`, and Vex previews) when the year has no figures; it never blocks.
- **IBC caps**: floor `1 SMMLV`, ceiling `25 SMMLV`, prorated by worked-days proportion. Integral salary contributes on **70%** (`INTEGRAL_IBC_FACTOR = 0.7`).
- **FSP** (Fondo de Solidaridad Pensional): only for IBC ≥ `4 SMMLV`; tiered rate via `getFspRate(ibc_in_smmlv)` (4–16→1%, then 1.2%…2% ≥20 SMMLV); split solidaridad/subsistencia.
- **Ley 1607 art.114-1 exoneration**: when `ibc_in_smmlv < 10`, employer health (8.5%), SENA (2%) and ICBF (3%) are **zeroed**; employer pension (12%), ARL and CCF (4%) are always paid.
- **Provisions** base = `ibc_base × integral_factor` (NOT capped at 25 SMMLV): cesantías (1/12), interest on cesantías (12%), vacation (15/360), service bonus (1/12). Cesantías and bonus also count the transport subsidy paid; vacation does not. Integral salary accrues **only vacation**: cesantías, interest and bonus are already in the salary (CST art. 132).
- **Salary withholding (retefuente)** art.383/386 + art.387 deductions: `calculation/retefuente-art383.ts` (`calculateLaborWithholding`), needs UVT (`payroll_rules_service.getUvtValueForYear`); legacy 1% fallback only when no UVT.

Employee deductions: health 4%, pension 4%, plus FSP. Employer costs and provisions are itemized per concept (health/pension/ARL/SENA/ICBF/CCF + 4 provisions) so the accounting builder can map each to its PUC subaccount.

## Novelties

Valuation: `calculation/novelty-valuation.ts` (pure `valuateNovelty`). Enum `payroll_novelty_type_enum` (`schema.prisma`). Invariant: `amount === employer_amount + reimbursable_amount`.

- **incapacity_general**: days 1–2 at 66.67% employer cost; day 3+ reimbursable by **EPS** (daily floor `SMMLV/30`).
- **incapacity_laboral**: 100% from day 1, reimbursable by **ARL**, never employer cost.
- **maternity_leave / paternity_leave**: 100%, `employer_amount = 0`, fully reimbursable by EPS.
- **vacation / leave_paid / bereavement_leave (luto)**: full daily value, entirely employer, no reimbursement.
- **leave_unpaid**: `days_adjustment`, amount 0 (reduces worked days → prorates the base).
- **bonus/commission** = manual earning; **other_deduction** = manual deduction.

Service: `novelties/novelties.service.ts` (`findPendingForPeriod`, `attachToRun`, `releaseFromRun` — cancelling a run releases its novelties).

## Final Settlement (summary)

`settlements/settlement-calculation.service.ts` + `settlement-flow.service.ts` (paying terminates the employee in the same tx). Indemnification (Art. 64 CST) only for `termination_reason === 'without_just_cause'`, by `contract_type`; all day math 30/360. Approving chooses where the expense falls (QUI-1454): `expense_month` (`termination|approval|custom`) + `expense_date`, validated in `settlements/settlement-expense-date.ts` (between termination and today, open month) and used as the accrual `entry_date`; without a choice it stays on the approval day, and the payment never takes it. Detail, key models and endpoints: `references/settlement-models-endpoints.md` (read on demand). Advances model is `employee_advances` (not `payroll_advances`). Approving an advance delivers the money (QUI-1399): `employee_advance.delivered|payment|cancelled` book it on `payroll.approved.advance_deduction`, the same key the payroll deduction credits; a payment or cancellation is booked only if its delivery was (older advances stay out of the books).

## DIAN Electronic Payroll (DSPNE)

Dir: `providers/dian-payroll/`. `DianPayrollProvider` (implements `PayrollProviderAdapter`) orchestrates per-employee send: loads `configuration_type='payroll'`, maps to Nómina structure, builds XML, signs `.p12`, ZIP+base64, SOAP `SendNominaSync`.

- `xml/nomina-individual.builder.ts` → `NominaIndividual` (TipoXML 102), returns `{ xml, cune }`.
- `xml/nomina-adjustment.builder.ts` → `NominaIndividualDeAjuste` **type 103** with `<ReemplazandoPredecesor>` (original CUNE); `TipoNota` 1=replace / 2=delete.
- Real numbering is `NEVS` + `payroll_items.id` and never changes on a resend: a prefix shared with another program (`NE`) could collide forever under the same NIT. Notes use `NA` + item id + 2 digits, and cite only the document in force of THAT payment (`payroll_items`), never one sent by the client.
- `cune-calculator.ts` → CUNE = SHA-384 of concatenated fields.
- Shares `DianSoapClient`, `DianXmlSignerService`, `FiscalProductionReadinessService` with invoicing (`store/invoicing/providers/dian-direct/*`) — do not rebuild these.
- Generic adapter: `providers/payroll-provider.interface.ts` (`PAYROLL_PROVIDER`), with `mock-payroll.provider.ts` for dev.

Run-level DIAN actions live on `PayrollFlowService`: `sendToDian`, `getDianStatus` (may transition `sent→accepted|rejected`), `sendAdjustment`.

## Decision Rules

| Situation | Use |
| --- | --- |
| Which PUC account / debit-credit for a payroll entry | `vendix-accounting-rules` |
| Wiring the event listener / auto-entry service | `vendix-auto-entries` |
| PILA flat file (Res. 2388/2016) | `vendix-pila-flatfile` |
| art.383/387 withholding math detail | read `calculation/retefuente-art383.ts` |
| Schema/migration change to employee/contract fields | `vendix-prisma`, `vendix-prisma-migrations` |

## Known Gaps

- No `is_exonerated` flag in schema — exoneration is decided purely by the 10-SMMLV threshold (`TODO(exoneration-flag)` in `payroll-calculation.service.ts`). Assumed applicable for SAS/Ltda.
- PILA rates/structure not yet validated against a certified operator file (see `vendix-pila-flatfile`).
- Some GET controllers return an error object with HTTP 200 instead of throwing (body-404 pattern) — prefer throwing `VendixHttpException`.

## Related Skills

- `vendix-accounting-rules` — PUC codes and debit/credit for payroll entries.
- `vendix-auto-entries` — event listener + AutoEntryService wiring.
- `vendix-pila-flatfile` — social-security flat file.
- `vendix-tax-typing` — withholding concepts and declarations.
- `vendix-backend` / `vendix-prisma` — domain and schema conventions.
