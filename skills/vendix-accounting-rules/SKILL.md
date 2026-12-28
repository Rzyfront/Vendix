---
name: vendix-accounting-rules
description: >
  Colombian accounting rules for auto entries: PUC account selection, debit/credit direction, payroll
  provisions, parafiscales, mapping-key ownership, balanced entries. Trigger: journal entries, mapping
  keys, PUC accounts, debit/credit logic.
license: MIT
metadata:
  author: rzyfront
  version: "1.1"
  scope: [root]
  auto_invoke: "Working with journal entries, mapping keys, PUC accounts, payroll provisions, parafiscales, or debit/credit logic"
---

# Vendix Accounting Rules

## Purpose

Use this skill to decide which PUC account is affected and whether the amount is debit or credit. Use `vendix-auto-entries` for the technical event/listener/service workflow.

## Core Rule

Every journal entry must balance:

```text
sum(debit_amount) === sum(credit_amount)
```

Vendix validation tolerates differences up to `0.001`.

## PUC Reference

Account nature by class, common PUC codes used by Vendix and standard entries (invoice, payment, POS, credit sale, expense, purchase, COGS, refund, shrinkage, wallet, cash over/short): `references/puc-accounts.md` (read on demand). Key invariants:

- Class 1/5/6/7 increase with debit; 2/3/4 with credit.
- Employer contributions go to `5105` subaccounts (`510568`…`510578`), never `5110` (Honorarios).
- Labor provisions go to `2510`/`2515`/`2520`/`2525`, never `26xx`.

## Payroll Rules

- **Accrual** is a single entry per run, posted on `payroll.approved` (emitted by `approve()` only for stores that do not transmit payroll to DIAN) or on `payroll.dian_accepted` (stores that do). Both persist `source_type = 'payroll.approved'` + `source_id` = run id. Idempotent per run (`payroll_runs.accounting_entry_id`, then that source), under the run's advisory lock: debit salary expense `5105`, employer-contribution `5105` subaccounts, and provision `5105` subaccounts; credit net salaries payable `2505`, employee deductions/employer contributions payable `2370`/`2380`, labor withholding `236505`, and labor provision liabilities `2510`/`2515`/`2520`/`2525`.
- **Payment** is cash execution: debit `2505` + `2370` + `2380`, credit bank `1110`. Guard: never post the payment if the accrual did not post (no `accounting_entry_id`) — otherwise you drain liabilities with no expense counterpart. While the accrual is in the tray, for any cause, the payment waits there too.
- **Reverted and approved again:** the voided accrual keeps its place in the unique index `accounting_entries_source_entity_uq`, so the new one is `payroll.reapproved` with `source_id` = the voided entry it replaces and the run in `source_document_*`. Look up a run's live accrual with `livePayrollAccrualWhere(run_id)`, never by `source_type` alone. Its employee-advance carries between books follow the same rule: `advance_deduction.recarried_out/in`, with the accrual's date.
- Cost centers choose the expense class: `administrative` -> `5105`, `sales` -> `5205`, `operational` -> `7205`.
- **Labor provisions post to class 25xx, NOT 26xx**: cesantías `2510`, intereses `2515`, prima `2520`, vacaciones `2525`. The `26xx` accounts are **obsolete for payroll** (and mislabeled historically — `2610`="Para Obligaciones Laborales", `2615`="Para Obligaciones Fiscales", `2620`="Pensiones de Jubilación", `2625`="Prima de Servicios por Pagar"); the module posts to none of them.
- Employer contributions (health/pension/ARL/SENA/ICBF/CCF) are expensed to `5105` subaccounts (`510568`…`510578`), never to `5110` (Honorarios).
- Incapacity/leave reimbursable-from-EPS (`payroll.approved.reimbursable_receivable`) defaults to `138005` «Deudores Varios» (a receivable, not 1355 «Anticipos de Impuestos y Contribuciones»). In a Decreto 2650 plan `138005` means «Depositarios»: the engine resolves it by meaning.
- Advance deductions (`payroll.approved.advance_deduction`) credit `133015` «A Trabajadores» (the default; not `1450`). See `vendix-payroll` for the full state machine and `vendix-pila-flatfile` for social-security reporting.

## Entry Date (QUI-1419)

- The accrual goes in the month of its document: expense approval on `expense_date`, payroll accrual on the run's `period_end`. The final settlement goes on the day chosen by whoever approves it (`expense_date`, QUI-1454); without a choice, the day it is approved. The payment goes on the day it was paid.
- Every entry that can wait in the tray carries its own `entry_date`, fixed when the fact happens (`approved_at`, `paid_at`, …). Without it, `postAutoEntry` uses the day of the retry. Goods movements carry `occurred_at`/`restocked_at` in their event. Expense and payroll rows stored before this rule take the date from their document on retry (`withDocumentDate`); the stored row is not changed.
- Closed month: nothing is written in it and the entry is not moved to another month. It waits in the tray (`accounting_entry_failures`) with its own date and the person is warned. The payment waits for its accrual (`ENTRY_WAITS_FOR`).
- A closed year is never reopened: the way out is a manual entry in an open month.

## Cost That Comes Back (QUI-1419)

- One rule for refunds, no-money decisions, delivery reversals, customer returns and voided deliveries: each returned unit gives back the cost of the exit that took it out (sale, dispatch note, kitchen/production or replacement), only if the entry of THAT exit is in the books or the tray, minus what other returns already gave back.
- The movement says the exit (`orders/shared/returned-parts.util.ts`) and the event carries it in `cost_exits`; `AutoEntryService.returnableCost` checks it under the order lock, also on retry.
- A refunded dish posts its own part when it happens (`order_item.refund_dish_disposition`, `source_id` = `refund_items.id`): what comes back returns cost, what is discarded goes to loss. The parts add up to the line's cost; `booked_cost` in the refund's audit says what was sent. A refund audited without it predates the rule: its part is posted when the line closes, unless the whole line already has its `order_item.prepared_disposition` entry.
- Voiding a customer return undoes only what its own `dispatch_note.received` entry booked; without it there is nothing to reverse.

## Mapping Ownership

- `DEFAULT_ACCOUNT_MAPPINGS` (`common/services/data/default-account-mappings.data.ts`) is the single source of the system default per key. The seed does NOT create mapping rows: an unmapped key resolves to its default in code.
- `SYSTEM_ACCOUNT_MEANINGS` (`common/services/data/system-account-meanings.data.ts`) gives the meaning (PUC name, type, nature) of EVERY code the system chooses: defaults, industry presets, retefuente by `applies_to`, 236505 and the suspense account 289590. A new default or preset code must be in the Vendix PUC (`colombia-puc.data.ts`) so the catalog covers it (`system-account-meanings.data.spec.ts` fails otherwise).
- `accounting_account_mappings.origin`: `'user'` (chosen by a person: any name, but it must exist, accept movements and be of the key meaning's type AND nature, contra concepts also accepting the plain nature of their class — `userAccountMismatch`) or `'system'` (default/proposal: must mean the concept in the store's plan).
- Balance groups (`MAPPING_BALANCE_GROUPS`): every pair of keys that creates and drains the same balance resolves ONE account, the canonical key's (the draining key, or the creating one when nothing drains in the engine): receivable, payable, customer advances one group per family (layaway, lodging, wallet), settlement payable, partner commissions, IVA generated, IVA deductible, INC, ICA, accumulated depreciation. A new key with one of the group suffixes joins automatically; a new create/drain pair needs explicit members.
- Autorretención (`role: 'self'`) never touches the receivable nor the suffered/practiced side: own entry `invoice.self_withholding`, DR `withholding.self.<type>_advance` (1355xx) / CR `withholding.self.<type>_payable` (2365xx/2367xx/2368xx or the concept's auxiliary).
- A `'system'` row is judged against the meaning of its KEY, never of its number (`expectedMeaning` in `account-mapping-resolver.ts`): the code's own catalog entry only when it is the key's default or preset, else the key default's meaning. The same number means another concept in another plan (510569 = Pensión in the Vendix PUC, EPS in Decreto 2650), so an equivalent the wizard saved must stay put.
- When a default code changes, append the old one to `FORMER_SYSTEM_DEFAULTS` (`default-account-mappings.data.ts`): rows still on it were written by the seed, so migrations move them and the `origin` backfill marks them `'system'`. Never move a mapping to a subaccount picked by number (`XX95`, `XX05`); a merchant's grouping choice stays and goes to the suspense account with a notice.
- Frontend labels/groups in the account mappings components must list the same keys.
- Known debatable defaults (kept on purpose, r14 H10; change only with a migration of `origin='system'` rows and `FORMER_SYSTEM_DEFAULTS`):
  - `payment.received.tip_payable` → 238005 «Acreedores varios». Tips are collected for third parties (Ley 1935 de 2018); 2815 «Ingresos recibidos para terceros» is the stricter choice. The merchant can remap.
  - `purchase_order.received.shipping_expense` → 513550. Under NIIF Pymes 13.6 purchase freight is part of inventory cost; the default books it as an expense (already published). Merchants that capitalize freight map it to their 14xx.
  - `payroll.approved.payroll_expense.operational` → 720505 «Sueldos y Jornales» (Vendix PUC). Decreto 2650 plans have no 720505: the resolver uses a same-meaning equivalent under 7205 or the suspense account with a notice (never silent).
  - 132005/231505 (intercompany) are created with `is_intercompany = false`: consolidation does not eliminate them until the merchant flags them. Flagging them by migration mutates data and needs Rafael's approval.

## System Account Meaning (resolver)

One rule (`account-mapping-resolver.ts`, `decideMappingAccount`) for posting, Mapeos, the wizard and readers:

- A system code that does not mean the concept in the store's plan (another name, type or nature) uses its single equivalent under the same 4-digit account; with none, the line posts to **289590 «Partidas por Clasificar»** (liability, credit, under 2895 Diversos; created on demand, alternatives 289580/289570) and the tray/Mapeos/Contabilidad say which flow, which key, why and how to reclassify. No flow stays without its entry.
- Never post silently to a foreign, grouping or inactive account. Never compare by code alone.
- Name match (`matchMeaning`): the parent lends its words only to a qualifier subaccount («Nacionales» under «Clientes»), and an account whose own name is explained at least as well by another catalog concept of the same type («Intereses sobre cesantías» vs «Cesantías») never matches. Compound 2650 names («Aportes a fondos de pensiones y/o cesantías») keep their main concept.
- Contra accounts of the catalog (240804 IVA descontable, 1592xx, 4175xx, 6215xx…) labeled with the plain nature of their class still match when name and type match: CSV imports and Decreto 2650 plans carry the class nature. New accounts created without `nature` get the PUC convention from `natureForAccount` (`chart-of-accounts/dto/create-account.dto.ts`: «(CR)/(DB)» marker, contra names, parent of the same type, class), pinned against the whole Vendix PUC.
- Entity overrides follow D6 type rules: product/variant 41/42 (no 4175), bank account 1105/1110/1120, payment method 11xx, fixed-asset category 15xx (no 1592/1597) for the asset cost, manual mapping same `account_type` as the key's default.
- The product/variant/category revenue override is checked with the same rule when posting (`splitRevenueByDeclaredAccount`); an unusable code falls back to the mapping with `DETECTED_ENTITY_ACCOUNT_FALLBACK`. A declared code equal to the mapping default is still the merchant's choice: its own line, never re-judged by the system meaning.

- Account cascade per flow (sale revenue: variant > product > category > mapping with the next-postable-level rule; expense, asset, withholding, collection): see «Account Cascade» in `vendix-auto-entries`. Never a silent fallback: every skipped level leaves a notice, and a tax type without a key goes to 289590.

## Validation Checklist

- Debits equal credits.
- Account codes exist in `chart_of_accounts` and mean what the concept expects (`SYSTEM_ACCOUNT_MEANINGS`).
- Fiscal period is open for `entry_date`.
- No negative debit or credit lines.
- At least one debit and one credit line remain after filtering zero lines.

## Related Skills

- `vendix-auto-entries`
- `vendix-prisma-seed`
- `vendix-prisma-migrations`
