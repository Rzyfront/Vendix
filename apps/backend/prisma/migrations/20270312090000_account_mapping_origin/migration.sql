-- =====================================================
-- Cuentas contables de raíz: origen de cada mapeo y cuenta transitoria
-- (odd/tasks/cuentas-contables-raiz.md, D4 y D7; Rafael P1 = B, 11-dic)
-- =====================================================
-- DATA IMPACT:
-- Tables affected:
--   accounting_account_mappings  ADD COLUMN origin (default 'user') and a
--                                one-time UPDATE origin = 'system' (no other
--                                column, no INSERT, no DELETE).
--   chart_of_accounts            INSERT only: 2895 «Diversos» (when missing
--                                under an existing grouping 28) and 289590
--                                «Partidas por Clasificar» per chart.
--   accounting_entries / accounting_entry_lines: NOT touched (posted history
--   stays exactly as it is).
-- Expected row changes:
--   1. origin = 'system' for rows whose account code is the system default of
--      their key, an industry preset of that key (wizard proposal) or the old
--      4-digit grouping default (left(default, 4)): the seed of every deploy
--      and the setup wizard wrote those codes, the merchant did not choose
--      them; also the codes the system used as default in earlier versions
--      (FORMER_SYSTEM_DEFAULTS, review r1 H2, e.g. 5110 Honorarios for
--      payroll contributions). The engine validates them by meaning
--      (equivalent or suspense, never a foreign account). Every other row
--      stays 'user' (respected).
--      Runs only when the column did not exist yet, so a re-run never turns a
--      later explicit choice of the merchant back into 'system'.
--      Expected: up to one row per organization/store and mapping key.
--   2. One 289590 per chart (accounting entity, or legacy organization chart
--      without entity) that has 2895 as a grouping account named «Diversos»
--      (created under 28 when missing) and has no «Partidas por Clasificar»
--      account yet. A chart whose 289590 already means something else is left
--      alone (the engine picks 289580/289570 on demand).
-- Destructive operations: none. FK/cascade risk: none.
-- Idempotency: ADD COLUMN guarded by information_schema; INSERTs guarded by
--   NOT EXISTS on (organization, entity IS NOT DISTINCT FROM, code) and by
--   name + ON CONFLICT DO NOTHING.
-- Source of truth: src/common/services/data/default-account-mappings.data.ts,
--   industry-account-presets.data.ts and system-account-meanings.data.ts
--   (pinned by system-account-meanings.migration.spec.ts).
-- =====================================================

-- 1. origin column + one-time backfill.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'accounting_account_mappings' AND column_name = 'origin'
  ) THEN
    ALTER TABLE accounting_account_mappings
      ADD COLUMN origin VARCHAR(10) NOT NULL DEFAULT 'user';

    WITH system_codes(mapping_key, code) AS (
      VALUES
    ('ap.payment.accounts_payable', '220505'),
    ('ap.payment.cash_bank', '111005'),
    ('ap.write_off.accounts_payable', '220505'),
    ('ap.write_off.other_income', '429505'),
    ('ar.write_off.accounts_receivable', '130505'),
    ('ar.write_off.bad_debt', '519910'),
    ('cash_register.closed.bank', '111005'),
    ('cash_register.closed.cash', '110505'),
    ('cash_register.closed.shortage', '529595'),
    ('cash_register.closed.surplus', '429505'),
    ('cash_register.movement.cash', '110505'),
    ('cash_register.movement.other', '138095'),
    ('cash_register.opened.cash', '110505'),
    ('cash_register.opened.cash_base', '111005'),
    ('commission.calculated.expense', '530515'),
    ('commission.calculated.payable', '233520'),
    ('credit_note.accepted.accounts_receivable', '130505'),
    ('credit_note.accepted.customer_refund_payable', '280505'),
    ('credit_note.accepted.ica_payable', '241205'),
    ('credit_note.accepted.inc_payable', '243605'),
    ('credit_note.accepted.iva_payable', '240802'),
    ('credit_note.accepted.sales_returns', '417505'),
    ('credit_sale.created.accounts_receivable', '130505'),
    ('credit_sale.created.ica_payable', '241205'),
    ('credit_sale.created.inc_payable', '243605'),
    ('credit_sale.created.iva_payable', '240802'),
    ('credit_sale.created.revenue', '412095'),
    ('credit_sale.created.revenue', '413005'),
    ('credit_sale.created.revenue', '413505'),
    ('credit_sale.created.revenue', '414005'),
    ('credit_sale.created.revenue', '414010'),
    ('credit_sale.created.revenue', '417005'),
    ('credit_sale.created.sales_discount', '417510'),
    ('credit_sale.created.shipping_income', '414505'),
    ('credit_sale.created.vat_payable', '240802'),
    ('depreciation.monthly.accumulated_depreciation', '159210'),
    ('depreciation.monthly.depreciation_expense', '516010'),
    ('dispatch_note.delivered.cogs', '612095'),
    ('dispatch_note.delivered.cogs', '613005'),
    ('dispatch_note.delivered.cogs', '613505'),
    ('dispatch_note.delivered.cogs', '614005'),
    ('dispatch_note.delivered.cogs', '614010'),
    ('dispatch_note.delivered.cogs', '617005'),
    ('dispatch_note.delivered.inventory', '143505'),
    ('dispatch_note.received.accounts_payable', '220505'),
    ('dispatch_note.received.inventory', '143505'),
    ('dispatch_note.return.cogs', '612095'),
    ('dispatch_note.return.cogs', '613005'),
    ('dispatch_note.return.cogs', '613505'),
    ('dispatch_note.return.cogs', '614005'),
    ('dispatch_note.return.cogs', '614010'),
    ('dispatch_note.return.cogs', '617005'),
    ('dispatch_note.return.inventory', '143505'),
    ('dispatch_route.closed.cash', '110505'),
    ('dispatch_route.closed.shortage_receivable', '136595'),
    ('dispatch_route.closed.surplus', '429505'),
    ('dispatch_route.settlement.accounts_payable', '220505'),
    ('dispatch_route.settlement.transport_cost', '523550'),
    ('disposal.fixed_asset.accumulated_depreciation', '159210'),
    ('disposal.fixed_asset.asset_cost', '152005'),
    ('disposal.fixed_asset.cash', '110505'),
    ('disposal.fixed_asset.gain', '425005'),
    ('disposal.fixed_asset.loss', '531010'),
    ('expense.approved.accounts_payable', '220505'),
    ('expense.approved.expense', '519595'),
    ('expense.cancelled.accounts_payable', '220505'),
    ('expense.cancelled.expense', '519595'),
    ('expense.paid.accounts_payable', '220505'),
    ('expense.paid.cash', '110505'),
    ('expense.refunded.accounts_payable', '220505'),
    ('expense.refunded.cash', '110505'),
    ('expense.refunded.expense', '519595'),
    ('installment_payment.received.accounts_receivable', '130505'),
    ('intercompany_transfer.received.inventory', '143505'),
    ('intercompany_transfer.received.payable', '231505'),
    ('intercompany_transfer.shipped.inventory', '143505'),
    ('intercompany_transfer.shipped.receivable', '132005'),
    ('inventory.adjusted.inventory', '143505'),
    ('inventory.adjusted.shrinkage', '529505'),
    ('inventory.initial_load.equity', '370505'),
    ('invoice.validated.accounts_receivable', '130505'),
    ('invoice.validated.ica_payable', '241205'),
    ('invoice.validated.inc_payable', '243605'),
    ('invoice.validated.iva_payable', '240802'),
    ('invoice.validated.revenue', '412095'),
    ('invoice.validated.revenue', '413005'),
    ('invoice.validated.revenue', '413505'),
    ('invoice.validated.revenue', '414005'),
    ('invoice.validated.revenue', '414010'),
    ('invoice.validated.revenue', '417005'),
    ('invoice.validated.shipping_income', '414505'),
    ('invoice.validated.vat_payable', '240802'),
    ('kitchen.fired.cogs', '612095'),
    ('kitchen.fired.cogs', '613005'),
    ('kitchen.fired.cogs', '613505'),
    ('kitchen.fired.cogs', '614005'),
    ('kitchen.fired.cogs', '614010'),
    ('kitchen.fired.cogs', '617005'),
    ('kitchen.fired.inventory', '143505'),
    ('layaway.cancelled.advance', '280505'),
    ('layaway.cancelled.forfeit_income', '429505'),
    ('layaway.cancelled.refund', '110505'),
    ('layaway.cancelled.refund_bank', '111005'),
    ('layaway.cancelled.refund_wallet', '280505'),
    ('layaway.completed.customer_advance', '280505'),
    ('layaway.completed.revenue', '412095'),
    ('layaway.completed.revenue', '413005'),
    ('layaway.completed.revenue', '413505'),
    ('layaway.completed.revenue', '414005'),
    ('layaway.completed.revenue', '414010'),
    ('layaway.completed.revenue', '417005'),
    ('layaway.payment.bank', '111005'),
    ('layaway.payment.cash', '110505'),
    ('layaway.payment.customer_advance', '280505'),
    ('lodging.deposit.bank', '111005'),
    ('lodging.deposit.cash', '110505'),
    ('lodging.deposit.customer_advance', '280505'),
    ('lodging.deposit_retained.customer_advance', '280505'),
    ('lodging.deposit_retained.penalty_income', '429505'),
    ('lodging.folio_payment.bank', '111005'),
    ('lodging.folio_payment.cash', '110505'),
    ('lodging.folio_payment.customer_advance', '280505'),
    ('lodging.folio_settlement.customer_advance', '280505'),
    ('lodging.folio_settlement.receivable', '130505'),
    ('order.completed.cogs', '612095'),
    ('order.completed.cogs', '613005'),
    ('order.completed.cogs', '613505'),
    ('order.completed.cogs', '614005'),
    ('order.completed.cogs', '614010'),
    ('order.completed.cogs', '617005'),
    ('order.completed.inventory', '143505'),
    ('order_item.prepared_disposition.cogs', '612095'),
    ('order_item.prepared_disposition.cogs', '613005'),
    ('order_item.prepared_disposition.cogs', '613505'),
    ('order_item.prepared_disposition.cogs', '614005'),
    ('order_item.prepared_disposition.cogs', '614010'),
    ('order_item.prepared_disposition.cogs', '617005'),
    ('order_item.prepared_reuse.inventory', '143505'),
    ('order_item.prepared_waste.shrinkage', '529505'),
    ('payment.received.accounts_receivable', '130505'),
    ('payment.received.bank', '111005'),
    ('payment.received.cash', '110505'),
    ('payment.received.ica_payable', '241205'),
    ('payment.received.inc_payable', '243605'),
    ('payment.received.iva_payable', '240802'),
    ('payment.received.revenue', '412095'),
    ('payment.received.revenue', '413005'),
    ('payment.received.revenue', '413505'),
    ('payment.received.revenue', '414005'),
    ('payment.received.revenue', '414010'),
    ('payment.received.revenue', '417005'),
    ('payment.received.sales_discount', '417510'),
    ('payment.received.shipping_income', '414505'),
    ('payment.received.tip_payable', '238005'),
    ('payment.received.vat_payable', '240802'),
    ('payment.received.wompi', '111005'),
    ('payroll.approved.advance_deduction', '133015'),
    ('payroll.approved.arl_expense', '510570'),
    ('payroll.approved.arl_expense.administrative', '510570'),
    ('payroll.approved.arl_expense.operational', '720570'),
    ('payroll.approved.arl_expense.sales', '520570'),
    ('payroll.approved.arl_payable', '237006'),
    ('payroll.approved.bonus_payable', '252005'),
    ('payroll.approved.compensation_fund_expense', '510572'),
    ('payroll.approved.compensation_fund_expense.administrative', '510572'),
    ('payroll.approved.compensation_fund_expense.operational', '720572'),
    ('payroll.approved.compensation_fund_expense.sales', '520572'),
    ('payroll.approved.compensation_fund_payable', '237025'),
    ('payroll.approved.health_employer', '510568'),
    ('payroll.approved.health_employer.administrative', '510568'),
    ('payroll.approved.health_employer.operational', '720568'),
    ('payroll.approved.health_employer.sales', '520568'),
    ('payroll.approved.health_employer_payable', '237005'),
    ('payroll.approved.health_payable', '237005'),
    ('payroll.approved.icbf_expense', '510575'),
    ('payroll.approved.icbf_expense.administrative', '510575'),
    ('payroll.approved.icbf_expense.operational', '720575'),
    ('payroll.approved.icbf_expense.sales', '520575'),
    ('payroll.approved.icbf_payable', '237030'),
    ('payroll.approved.labor_withholding', '236505'),
    ('payroll.approved.payroll_expense', '510506'),
    ('payroll.approved.payroll_expense.administrative', '510506'),
    ('payroll.approved.payroll_expense.operational', '720505'),
    ('payroll.approved.payroll_expense.sales', '520506'),
    ('payroll.approved.pension_employer', '510569'),
    ('payroll.approved.pension_employer.administrative', '510569'),
    ('payroll.approved.pension_employer.operational', '720569'),
    ('payroll.approved.pension_employer.sales', '520569'),
    ('payroll.approved.pension_employer_payable', '238030'),
    ('payroll.approved.pension_payable', '238030'),
    ('payroll.approved.provision_bonus', '510536'),
    ('payroll.approved.provision_bonus.administrative', '510536'),
    ('payroll.approved.provision_bonus.operational', '720536'),
    ('payroll.approved.provision_bonus.sales', '520536'),
    ('payroll.approved.provision_severance', '510530'),
    ('payroll.approved.provision_severance.administrative', '510530'),
    ('payroll.approved.provision_severance.operational', '720530'),
    ('payroll.approved.provision_severance.sales', '520530'),
    ('payroll.approved.provision_severance_interest', '510533'),
    ('payroll.approved.provision_severance_interest.administrative', '510533'),
    ('payroll.approved.provision_severance_interest.operational', '720533'),
    ('payroll.approved.provision_severance_interest.sales', '520533'),
    ('payroll.approved.provision_vacation', '510539'),
    ('payroll.approved.provision_vacation.administrative', '510539'),
    ('payroll.approved.provision_vacation.operational', '720539'),
    ('payroll.approved.provision_vacation.sales', '520539'),
    ('payroll.approved.reimbursable_receivable', '138005'),
    ('payroll.approved.salaries_payable', '250505'),
    ('payroll.approved.sena_expense', '510578'),
    ('payroll.approved.sena_expense.administrative', '510578'),
    ('payroll.approved.sena_expense.operational', '720578'),
    ('payroll.approved.sena_expense.sales', '520578'),
    ('payroll.approved.sena_payable', '237035'),
    ('payroll.approved.severance_interest_payable', '251505'),
    ('payroll.approved.severance_payable', '251005'),
    ('payroll.approved.social_security', '510568'),
    ('payroll.approved.social_security.administrative', '510568'),
    ('payroll.approved.social_security.operational', '720568'),
    ('payroll.approved.social_security.sales', '520568'),
    ('payroll.approved.transport_subsidy', '510527'),
    ('payroll.approved.vacation_payable', '252505'),
    ('payroll.approved.withholdings', '236570'),
    ('payroll.paid.bank', '111005'),
    ('payroll.paid.health_social_payable', '237005'),
    ('payroll.paid.pension_social_payable', '238030'),
    ('payroll.paid.salaries_payable', '250505'),
    ('production.completed.finished_goods', '143505'),
    ('production.completed.ingredient_consumed', '143505'),
    ('purchase.vat_recognized.accounts_payable', '220505'),
    ('purchase.vat_recognized.iva_deductible', '240804'),
    ('purchase_order.payment.accounts_payable', '220505'),
    ('purchase_order.payment.cash_bank', '111005'),
    ('purchase_order.payment.supplier_advance', '133005'),
    ('purchase_order.received.accounts_payable', '220505'),
    ('purchase_order.received.inventory', '143505'),
    ('purchase_order.received.shipping_expense', '513550'),
    ('refund.completed.bank_transfer', '111005'),
    ('refund.completed.cash', '110505'),
    ('refund.completed.ica_payable', '241205'),
    ('refund.completed.inc_payable', '243605'),
    ('refund.completed.iva_payable', '240802'),
    ('refund.completed.original_payment', '111005'),
    ('refund.completed.revenue', '412095'),
    ('refund.completed.revenue', '413005'),
    ('refund.completed.revenue', '413505'),
    ('refund.completed.revenue', '414005'),
    ('refund.completed.revenue', '414010'),
    ('refund.completed.revenue', '417005'),
    ('refund.completed.shipping_income_reversal', '414505'),
    ('refund.completed.store_credit', '280505'),
    ('refund.completed.vat_payable', '240802'),
    ('saas_bad_debt.expense', '519910'),
    ('saas_bad_debt.receivable', '130505'),
    ('saas_partner_payout.cash_bank', '111005'),
    ('saas_partner_payout.commissions_payable', '233520'),
    ('saas_refund.cash_bank', '111005'),
    ('saas_refund.revenue', '417505'),
    ('saas_revenue.cash_bank', '111005'),
    ('saas_revenue.partner_payable', '233520'),
    ('saas_revenue.revenue', '413505'),
    ('saas_subscription_expense.cash_bank', '111005'),
    ('saas_subscription_expense.expense', '513520'),
    ('service_deposit.bank', '111005'),
    ('service_deposit.cash', '110505'),
    ('service_deposit.customer_advance', '280505'),
    ('service_deposit.refund_bank', '111005'),
    ('service_deposit.refund_cash', '110505'),
    ('settlement.approved.bonus', '252005'),
    ('settlement.approved.indemnification', '510560'),
    ('settlement.approved.pending_salary', '510506'),
    ('settlement.approved.provision_shortfall', '510595'),
    ('settlement.approved.salaries_payable', '250505'),
    ('settlement.approved.severance', '251005'),
    ('settlement.approved.severance_interest', '251505'),
    ('settlement.approved.vacation', '252505'),
    ('settlement.paid.bank', '111005'),
    ('settlement.paid.indemnification', '510560'),
    ('settlement.paid.pending_salary', '510506'),
    ('settlement.paid.salaries_payable', '250505'),
    ('settlement.paid.social_deductions', '237005'),
    ('stock_transfer.completed.inventory_destination', '143505'),
    ('stock_transfer.completed.inventory_origin', '143505'),
    ('support_document.accepted.accounts_payable', '220505'),
    ('support_document.accepted.expense', '519595'),
    ('support_document.accepted.iva_deductible', '240804'),
    ('support_document.accepted.vat_deductible', '240804'),
    ('support_document.accepted.withholding_payable', '236570'),
    ('vat.declaration.settled.iva_deductible', '240804'),
    ('vat.declaration.settled.iva_generated', '240802'),
    ('vat.declaration.settled.vat_favor', '135520'),
    ('vat.declaration.settled.vat_payable', '240810'),
    ('wallet.debit.customer_advance', '280505'),
    ('wallet.debit.revenue', '412095'),
    ('wallet.debit.revenue', '413005'),
    ('wallet.debit.revenue', '413505'),
    ('wallet.debit.revenue', '414005'),
    ('wallet.debit.revenue', '414010'),
    ('wallet.debit.revenue', '417005'),
    ('wallet.topup.cash_bank', '110505'),
    ('wallet.topup.customer_advance', '280505'),
    ('withholding.applied.accounts_payable', '220505'),
    ('withholding.applied.expense', '519595'),
    ('withholding.applied.withholding_payable', '236570'),
    ('withholding.late_absorbed.expense', '539595'),
    ('withholding.practiced.retefuente_payable', '236525'),
    ('withholding.practiced.reteica_payable', '236805'),
    ('withholding.practiced.reteiva_payable', '236705'),
    ('withholding.suffered.retefuente_receivable', '135510'),
    ('withholding.suffered.reteica_receivable', '135517'),
    ('withholding.suffered.reteiva_receivable', '135515')
    ), former_codes(mapping_key, code) AS (
      -- r1 H2: codes the system used as default in earlier versions
      -- (FORMER_SYSTEM_DEFAULTS): written by the seed, not by the merchant.
      VALUES
    ('cash_register.movement.other', '2805'),
    ('cash_register.movement.other', '280505'),
    ('commission.calculated.expense', '520518'),
    ('commission.calculated.expense', '5295'),
    ('depreciation.monthly.depreciation_expense', '5199'),
    ('disposal.fixed_asset.gain', '4245'),
    ('intercompany_transfer.received.payable', '2355'),
    ('intercompany_transfer.shipped.receivable', '1365'),
    ('inventory.initial_load.equity', '3105'),
    ('inventory.initial_load.equity', '310505'),
    ('payroll.approved.advance_deduction', '1450'),
    ('payroll.approved.advance_deduction', '145005'),
    ('payroll.approved.arl_expense', '5110'),
    ('payroll.approved.compensation_fund_expense', '5110'),
    ('payroll.approved.health_employer', '5110'),
    ('payroll.approved.icbf_expense', '5110'),
    ('payroll.approved.pension_employer', '5110'),
    ('payroll.approved.provision_bonus', '5205'),
    ('payroll.approved.provision_severance', '5205'),
    ('payroll.approved.provision_severance_interest', '5205'),
    ('payroll.approved.provision_vacation', '5205'),
    ('payroll.approved.reimbursable_receivable', '1355'),
    ('payroll.approved.sena_expense', '5110'),
    ('refund.completed.store_credit', '2335'),
    ('saas_bad_debt.expense', '5295'),
    ('settlement.approved.bonus', '2620'),
    ('settlement.approved.severance', '2610'),
    ('settlement.approved.severance_interest', '2615'),
    ('settlement.approved.vacation', '2625'),
    ('withholding.late_absorbed.expense', '5315')
    )
    UPDATE accounting_account_mappings m
    SET origin = 'system'
    FROM chart_of_accounts c
    WHERE c.id = m.account_id
      AND (
        EXISTS (
          SELECT 1 FROM system_codes s
          WHERE s.mapping_key = m.mapping_key
            AND (c.code = s.code OR c.code = left(s.code, 4))
        )
        OR EXISTS (
          SELECT 1 FROM former_codes f
          WHERE f.mapping_key = m.mapping_key AND c.code = f.code
        )
      );
  END IF;
END $$;

-- 2a. 2895 «Diversos» under an existing grouping 28 when the chart lacks it.
INSERT INTO chart_of_accounts
  (organization_id, accounting_entity_id, code, name, account_type, nature,
   parent_id, level, is_active, accepts_entries, created_at, updated_at)
SELECT p.organization_id, p.accounting_entity_id, '2895', 'Diversos',
       'liability'::account_type_enum, 'credit'::account_nature_enum,
       p.id, p.level + 1, TRUE, FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM chart_of_accounts p
WHERE p.code = '28'
  AND p.accepts_entries = FALSE
  AND p.account_type = 'liability'::account_type_enum
  AND NOT EXISTS (
    SELECT 1 FROM chart_of_accounts c
    WHERE c.organization_id = p.organization_id
      AND c.accounting_entity_id IS NOT DISTINCT FROM p.accounting_entity_id
      AND c.code = '2895'
  )
ON CONFLICT DO NOTHING;

-- 2b. 289590 «Partidas por Clasificar» under 2895 «Diversos» (grouping), when
--     the chart has no suspense account yet and the code is free.
INSERT INTO chart_of_accounts
  (organization_id, accounting_entity_id, code, name, account_type, nature,
   parent_id, level, is_active, accepts_entries, created_at, updated_at)
SELECT p.organization_id, p.accounting_entity_id, '289590', 'Partidas por Clasificar',
       'liability'::account_type_enum, 'credit'::account_nature_enum,
       p.id, p.level + 1, TRUE, TRUE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM chart_of_accounts p
WHERE p.code = '2895'
  AND p.accepts_entries = FALSE
  AND p.account_type = 'liability'::account_type_enum
  AND lower(translate(btrim(p.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')) LIKE '%diversos%'
  AND NOT EXISTS (
    SELECT 1 FROM chart_of_accounts c
    WHERE c.organization_id = p.organization_id
      AND c.accounting_entity_id IS NOT DISTINCT FROM p.accounting_entity_id
      AND (
        c.code = '289590'
        OR lower(translate(btrim(c.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')) LIKE '%partidas por clasificar%'
      )
  )
ON CONFLICT DO NOTHING;
