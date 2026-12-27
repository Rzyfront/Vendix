# Payroll reference: settlement, models, endpoints

## Final Settlement & Indemnification

Service: `settlements/settlement-calculation.service.ts` (`calculateSettlement`). State enum `settlement_status_enum` (draft, calculated, approved, paid, cancelled); flow `settlements/settlement-flow.service.ts` (paying also terminates the employee in the same tx).

Indemnification (Art.64 CST, `calculateIndemnification`) only when `termination_reason === 'without_just_cause'`, branched by `contract_type`:

- **fixed_term**: salaries from the day AFTER the termination up to `contract_end_date` (0 + warning when the date is missing or already past).
- **obra_labor**: remaining time, minimum 15 days.
- **apprentice / service**: 0.
- **indefinite / default**: `<10 SMMLV` → 30 days first year + 20/year; `≥10 SMMLV` → 20 + 15/year, both proportional for the fraction of a year (never rounded up).

All day math is 30/360 (`calculateWorkedDays360`).

Bases (QUI-1126, `SETTLEMENT_CALCULATION_VERSION = 2`):

- **Cesantías / prima**: salary + transport subsidy when it is ≤ 2 SMMLV (Ley 1/1963 art. 7). Average of the period when the salary is variable or changed (`settlement-salary-base.ts`, reads settled payroll items). Days without a settled payroll are left out of the average; when it is partial (`days_used < window_days`) a warning says so and the label never claims a full year. Fixed pay with payrolls missing before the termination month also warns (`payrollCoverage`): they may hide variable pay.
- **Integral salary** (CST 132): cesantías, interest and prima are 0; vacation and indemnification use the full salary; contributions use 70%.
- **Vacation**: pending = accrued − taken, never negative, no subsidy. Taken = `vacation_days_taken` typed by the user, else the `vacation` novelties of a settled payroll run (`applied` alone is not enough: calculating a run already sets it) (`settlement-vacation-days.ts`). Another store's novelties are not visible: warning when the employee has other stores. That warning also covers salary and variable pay, so typing the days does not remove it.
- **Legal values**: `settlement-legal-values.ts` floors SMMLV/subsidy with the decree of the termination year. A later year uses the figures published in `payroll_system_defaults` (`getPublishedLegalValues`) when they rise over the previous year; otherwise it warns.
- **Warning only, amounts unchanged**: unpaid leave (`leave_unpaid`, CST art. 53) and a termination up to February 14, when last year's cesantías may still be owed (Ley 50/1990 art. 99); a salary change late in the previous year, left out of the cesantías average (`salaryChangedBeforeYear`); a variable average of the last 12 months that differs from the one used in cesantías by 5 % or more of the cesantías salary (both figures shown; which one rules is the accountant's call); and a salary below the SMMLV (not for `apprentice`/`service`).
- `calculation_detail.steps/warnings` explain each amount (screen, AI tool). The employee's PDF carries the steps only: warnings are for the employer and stay on screen. Warnings state facts only, never «cancel» or «recalculate»: they are also read on approved settlements. The screen adds the how-to while it can be recalculated. Approve/pay never recalculate; `approve` refuses a previous formula version (`SETTLEMENT_STATUS_002`, recalculate first). Already approved ones keep their stored values.
- **Three-month window** (CST 253): a termination on day 30, 31 or the last of February closes the commercial month, so the window starts on the 1st (`monthsBefore`).
- `detail.pending_transport_subsidy` is included in `pending_salary`; the accrual books it with `payroll.approved.transport_subsidy`.
- Reference cases: `settlement-cases.spec.ts`. Withholding tax and FSP are not deducted here (warning only).

## Key Models (schema.prisma)

`employees` (contract_type, contract_end_date, salary_type, base_salary, EPS/pension/CCF, termination_*), `employee_stores` (N:M multi-store), `employee_fiscal_profiles` (art.387 dependents/deductions, retention_procedure), `payroll_runs` (status, DIAN fields, `applied_rules` snapshot, `accounting_entry_id`), `payroll_items` (per-employee JSON earnings/deductions/employer_costs/provisions, per-item DIAN fields), `payroll_novelties`, `payroll_settlements`, `employee_advances` (note: **not** "payroll_advances") + `employee_advance_payments` + `employee_advance_installments`, `pila_submissions`, `payroll_system_defaults` (yearly legal rules JSON), `uvt_values`, `withholding_calculations` (RTE_SALARIOS).

## Key Endpoints

- Runs `store/payroll/runs`: `POST :id/calculate`, `PATCH :id/approve|send|pay|cancel`, `POST :id/send-dian`, `GET :id/dian-status`, `GET :id/validate-bank-data`, `POST :id/items/:itemId/send-adjustment`, `POST :id/export-ach`, `GET bank-export/banks`.
- Employees `store/payroll/employees` (+ `/bulk`, fiscal-profile), Novelties `store/payroll/novelties`, Advances `store/payroll/advances`, Settlements `store/payroll/settlements`, Rules `store/payroll/rules`, Paystubs, Settings, PILA `store/payroll/pila`.
