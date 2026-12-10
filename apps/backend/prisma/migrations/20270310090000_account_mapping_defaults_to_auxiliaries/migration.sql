-- =====================================================
-- Cuentas contables: defaults de mapeo a cuentas auxiliares
-- =====================================================
-- DATA IMPACT:
-- Tables affected:
--   chart_of_accounts            INSERT only (no UPDATE, no DELETE).
--   accounting_account_mappings  UPDATE account_id only (no INSERT, no DELETE).
--   accounting_entries / accounting_entry_lines: NOT touched (posted history
--   stays exactly as it is).
-- Expected row changes:
--   1. chart_of_accounts: per accounting entity, create the auxiliary accounts
--      (6 digits, accepts_entries = TRUE) that the new defaults point to when
--      the entity has the parent account but not the auxiliary
--      (69 candidate codes, plus the level-3 parent 1320). Entities
--      with the full current PUC get only the 12 new codes
--      (1320, 132005, 136595, 233520, 238030, 510560, 510595, 520575, 520578,
--      720572, 720575, 720578) when their parent exists.
--   2. accounting_account_mappings (org rows and store overrides): a row whose
--      account is the OLD grouping default of its own mapping key (e.g.
--      expense.approved.expense -> 5195) moves to the new auxiliary default
--      of that key in the same accounting entity (5195 -> 519595).
--      Up to 196 keys per organization/store; rows already on an auxiliary
--      account, or customised to another postable account, are untouched.
--   3. accounting_account_mappings customised by the merchant to ANOTHER
--      grouping account (still unusable for movements) move to the canonical
--      auxiliary of that same parent (same parent = same intent; e.g. 1110 ->
--      111005), else to its existing "XX95" / "XX05" child. If the entity has
--      no postable child the row is left as is (the Mapeos screen flags it).
-- Destructive operations: none.
-- FK/cascade risk: none. New accounts reference parents of the same entity;
--   mappings only switch account_id to an account of the same entity.
-- Idempotency: INSERTs guarded by NOT EXISTS + ON CONFLICT DO NOTHING; the
--   UPDATEs only match rows that still point to a non-postable account, so a
--   re-run changes nothing.
-- Source of truth: src/common/services/data/default-account-mappings.data.ts
--   and src/common/services/data/colombia-puc.data.ts
-- =====================================================

-- 1a. New level-3 parent accounts (only 1320 today).
INSERT INTO chart_of_accounts
  (organization_id, accounting_entity_id, code, name, account_type, nature,
   parent_id, level, is_active, accepts_entries, created_at, updated_at)
SELECT p.organization_id, p.accounting_entity_id, a.code, a.name,
       a.account_type::account_type_enum, a.nature::account_nature_enum,
       p.id, 3, TRUE, FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (VALUES
  ('1320', 'Cuentas por Cobrar a Vinculados Económicos', 'asset', 'debit', '13')
) AS a(code, name, account_type, nature, parent_code)
JOIN chart_of_accounts p
  ON p.code = a.parent_code AND p.accounting_entity_id IS NOT NULL
WHERE NOT EXISTS (
    SELECT 1 FROM chart_of_accounts c
    WHERE c.accounting_entity_id = p.accounting_entity_id
      AND c.code = a.code
  )
ON CONFLICT DO NOTHING;

-- 1b. Auxiliary accounts used by the defaults (and by step 3).
INSERT INTO chart_of_accounts
  (organization_id, accounting_entity_id, code, name, account_type, nature,
   parent_id, level, is_active, accepts_entries, created_at, updated_at)
SELECT p.organization_id, p.accounting_entity_id, a.code, a.name,
       a.account_type::account_type_enum, a.nature::account_nature_enum,
       p.id, 4, TRUE, TRUE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (VALUES
  ('110505', 'Caja General', 'asset', 'debit', '1105'),
  ('111005', 'Moneda Nacional', 'asset', 'debit', '1110'),
  ('130505', 'Clientes Nacionales', 'asset', 'debit', '1305'),
  ('132005', 'Vinculados Económicos Nacionales', 'asset', 'debit', '1320'),
  ('135510', 'Retención en la Fuente a Favor', 'asset', 'debit', '1355'),
  ('136595', 'Otras Cuentas por Cobrar a Trabajadores', 'asset', 'debit', '1365'),
  ('138005', 'Deudores Varios', 'asset', 'debit', '1380'),
  ('143505', 'Mercancías en Existencia', 'asset', 'debit', '1435'),
  ('145005', 'Anticipos y Avances a Empleados', 'asset', 'debit', '1450'),
  ('152005', 'Maquinaria y Equipo Industrial', 'asset', 'debit', '1520'),
  ('159210', 'Maquinaria y Equipo', 'asset', 'credit', '1592'),
  ('220505', 'Proveedores Nacionales', 'liability', 'credit', '2205'),
  ('231505', 'A Compañías Vinculadas', 'liability', 'credit', '2315'),
  ('233520', 'Comisiones por Pagar', 'liability', 'credit', '2335'),
  ('235505', 'Accionistas', 'liability', 'credit', '2355'),
  ('236570', 'Otras Retenciones', 'liability', 'credit', '2365'),
  ('237005', 'Aportes EPS', 'liability', 'credit', '2370'),
  ('237006', 'Aportes ARL', 'liability', 'credit', '2370'),
  ('237025', 'Aportes Caja de Compensación', 'liability', 'credit', '2370'),
  ('237030', 'Aportes ICBF', 'liability', 'credit', '2370'),
  ('237035', 'Aportes SENA', 'liability', 'credit', '2370'),
  ('238005', 'Acreedores Varios', 'liability', 'credit', '2380'),
  ('238030', 'Fondos de Cesantías y/o Pensiones', 'liability', 'credit', '2380'),
  ('240802', 'IVA Generado por Ventas', 'liability', 'credit', '2408'),
  ('241205', 'ICA por Pagar - Vigencia Corriente', 'liability', 'credit', '2412'),
  ('243605', 'Impuesto al Consumo', 'liability', 'credit', '2436'),
  ('250505', 'Salarios por Pagar', 'liability', 'credit', '2505'),
  ('251005', 'Cesantías Ley 50 de 1990', 'liability', 'credit', '2510'),
  ('251505', 'Intereses sobre Cesantías', 'liability', 'credit', '2515'),
  ('252005', 'Prima de Servicios', 'liability', 'credit', '2520'),
  ('252505', 'Vacaciones Consolidadas', 'liability', 'credit', '2525'),
  ('261005', 'Provisión para Obligaciones Laborales', 'liability', 'credit', '2610'),
  ('261505', 'Provisión para Impuesto de Renta', 'liability', 'credit', '2615'),
  ('262005', 'Pensiones de Jubilación', 'liability', 'credit', '2620'),
  ('262505', 'Prima de Servicios por Pagar', 'liability', 'credit', '2625'),
  ('280505', 'Anticipos de Clientes', 'liability', 'credit', '2805'),
  ('310505', 'Capital Autorizado', 'equity', 'credit', '3105'),
  ('413505', 'Venta de Mercancías', 'revenue', 'credit', '4135'),
  ('417505', 'Devoluciones en Ventas', 'revenue', 'debit', '4175'),
  ('417510', 'Rebajas y Descuentos en Ventas', 'revenue', 'debit', '4175'),
  ('424505', 'Utilidad en Venta de Inversiones', 'revenue', 'credit', '4245'),
  ('425005', 'Utilidad en Venta de Propiedad, Planta y Equipo', 'revenue', 'credit', '4250'),
  ('429505', 'Aprovechamientos', 'revenue', 'credit', '4295'),
  ('510506', 'Sueldos', 'expense', 'debit', '5105'),
  ('510527', 'Auxilio de Transporte', 'expense', 'debit', '5105'),
  ('510560', 'Indemnizaciones Laborales', 'expense', 'debit', '5105'),
  ('510568', 'Aportes a EPS', 'expense', 'debit', '5105'),
  ('510595', 'Otros Gastos de Personal', 'expense', 'debit', '5105'),
  ('513520', 'Procesamiento Electrónico de Datos', 'expense', 'debit', '5135'),
  ('513595', 'Otros Servicios', 'expense', 'debit', '5135'),
  ('516010', 'Maquinaria y Equipo', 'expense', 'debit', '5160'),
  ('519595', 'Otros Gastos Diversos', 'expense', 'debit', '5195'),
  ('519910', 'Deudores', 'expense', 'debit', '5199'),
  ('520506', 'Sueldos', 'expense', 'debit', '5205'),
  ('520518', 'Comisiones de Ventas', 'expense', 'debit', '5205'),
  ('520568', 'Aportes a EPS', 'expense', 'debit', '5205'),
  ('520575', 'Aportes ICBF', 'expense', 'debit', '5205'),
  ('520578', 'Aportes SENA', 'expense', 'debit', '5205'),
  ('529505', 'Faltantes de Inventario', 'expense', 'debit', '5295'),
  ('529595', 'Otros Gastos de Ventas', 'expense', 'debit', '5295'),
  ('531010', 'Venta de Propiedad, Planta y Equipo', 'expense', 'debit', '5310'),
  ('531520', 'Indemnizaciones', 'expense', 'debit', '5315'),
  ('539595', 'Otros Gastos No Operacionales', 'expense', 'debit', '5395'),
  ('613505', 'Costo de Mercancías Vendidas', 'expense', 'debit', '6135'),
  ('720505', 'Sueldos y Jornales', 'expense', 'debit', '7205'),
  ('720568', 'Aportes a EPS', 'expense', 'debit', '7205'),
  ('720572', 'Aportes a Caja de Compensación', 'expense', 'debit', '7205'),
  ('720575', 'Aportes ICBF', 'expense', 'debit', '7205'),
  ('720578', 'Aportes SENA', 'expense', 'debit', '7205')
) AS a(code, name, account_type, nature, parent_code)
JOIN chart_of_accounts p
  ON p.code = a.parent_code AND p.accounting_entity_id IS NOT NULL
WHERE NOT EXISTS (
    SELECT 1 FROM chart_of_accounts c
    WHERE c.accounting_entity_id = p.accounting_entity_id
      AND c.code = a.code
  )
ON CONFLICT DO NOTHING;

-- 2. Mappings still on the OLD grouping default of their key.
WITH moves(mapping_key, old_code, new_code) AS (
  VALUES
    ('cash_register.closed.cash', '1105', '110505'),
    ('cash_register.movement.cash', '1105', '110505'),
    ('cash_register.opened.cash', '1105', '110505'),
    ('dispatch_route.closed.cash', '1105', '110505'),
    ('disposal.fixed_asset.cash', '1105', '110505'),
    ('expense.paid.cash', '1105', '110505'),
    ('expense.refunded.cash', '1105', '110505'),
    ('layaway.cancelled.refund', '1105', '110505'),
    ('layaway.payment.cash', '1105', '110505'),
    ('lodging.deposit.cash', '1105', '110505'),
    ('lodging.folio_payment.cash', '1105', '110505'),
    ('payment.received.cash', '1105', '110505'),
    ('refund.completed.cash', '1105', '110505'),
    ('service_deposit.cash', '1105', '110505'),
    ('service_deposit.refund_cash', '1105', '110505'),
    ('wallet.topup.cash_bank', '1105', '110505'),
    ('ap.payment.cash_bank', '1110', '111005'),
    ('cash_register.closed.bank', '1110', '111005'),
    ('cash_register.opened.cash_base', '1110', '111005'),
    ('layaway.cancelled.refund_bank', '1110', '111005'),
    ('layaway.payment.bank', '1110', '111005'),
    ('lodging.deposit.bank', '1110', '111005'),
    ('lodging.folio_payment.bank', '1110', '111005'),
    ('payment.received.bank', '1110', '111005'),
    ('payment.received.wompi', '1110', '111005'),
    ('payroll.paid.bank', '1110', '111005'),
    ('purchase_order.payment.cash_bank', '1110', '111005'),
    ('refund.completed.bank_transfer', '1110', '111005'),
    ('refund.completed.original_payment', '1110', '111005'),
    ('saas_partner_payout.cash_bank', '1110', '111005'),
    ('saas_refund.cash_bank', '1110', '111005'),
    ('saas_revenue.cash_bank', '1110', '111005'),
    ('saas_subscription_expense.cash_bank', '1110', '111005'),
    ('service_deposit.bank', '1110', '111005'),
    ('service_deposit.refund_bank', '1110', '111005'),
    ('settlement.paid.bank', '1110', '111005'),
    ('ar.write_off.accounts_receivable', '1305', '130505'),
    ('credit_note.accepted.accounts_receivable', '1305', '130505'),
    ('credit_sale.created.accounts_receivable', '1305', '130505'),
    ('invoice.validated.accounts_receivable', '1305', '130505'),
    ('lodging.folio_settlement.receivable', '1305', '130505'),
    ('payment.received.accounts_receivable', '1305', '130505'),
    ('saas_bad_debt.receivable', '1305', '130505'),
    ('payroll.approved.reimbursable_receivable', '1355', '138005'),
    ('dispatch_route.closed.shortage_receivable', '1365', '136595'),
    ('intercompany_transfer.shipped.receivable', '1365', '132005'),
    ('dispatch_note.delivered.inventory', '1435', '143505'),
    ('dispatch_note.received.inventory', '1435', '143505'),
    ('dispatch_note.return.inventory', '1435', '143505'),
    ('intercompany_transfer.received.inventory', '1435', '143505'),
    ('intercompany_transfer.shipped.inventory', '1435', '143505'),
    ('inventory.adjusted.inventory', '1435', '143505'),
    ('kitchen.fired.inventory', '1435', '143505'),
    ('order.completed.inventory', '1435', '143505'),
    ('order_item.prepared_reuse.inventory', '1435', '143505'),
    ('production.completed.finished_goods', '1435', '143505'),
    ('production.completed.ingredient_consumed', '1435', '143505'),
    ('purchase_order.received.inventory', '1435', '143505'),
    ('stock_transfer.completed.inventory_destination', '1435', '143505'),
    ('stock_transfer.completed.inventory_origin', '1435', '143505'),
    ('payroll.approved.advance_deduction', '1450', '145005'),
    ('disposal.fixed_asset.asset_cost', '1520', '152005'),
    ('depreciation.monthly.accumulated_depreciation', '1592', '159210'),
    ('disposal.fixed_asset.accumulated_depreciation', '1592', '159210'),
    ('ap.payment.accounts_payable', '2205', '220505'),
    ('ap.write_off.accounts_payable', '2205', '220505'),
    ('dispatch_note.received.accounts_payable', '2205', '220505'),
    ('dispatch_route.settlement.accounts_payable', '2205', '220505'),
    ('expense.approved.accounts_payable', '2205', '220505'),
    ('expense.cancelled.accounts_payable', '2205', '220505'),
    ('expense.paid.accounts_payable', '2205', '220505'),
    ('expense.refunded.accounts_payable', '2205', '220505'),
    ('purchase.vat_recognized.accounts_payable', '2205', '220505'),
    ('purchase_order.payment.accounts_payable', '2205', '220505'),
    ('purchase_order.received.accounts_payable', '2205', '220505'),
    ('support_document.accepted.accounts_payable', '2205', '220505'),
    ('withholding.applied.accounts_payable', '2205', '220505'),
    ('commission.calculated.payable', '2335', '233520'),
    ('saas_partner_payout.commissions_payable', '2335', '233520'),
    ('saas_revenue.partner_payable', '2335', '233520'),
    ('intercompany_transfer.received.payable', '2355', '231505'),
    ('payroll.approved.withholdings', '2365', '236570'),
    ('support_document.accepted.withholding_payable', '2365', '236570'),
    ('withholding.applied.withholding_payable', '2365', '236570'),
    ('payroll.approved.arl_payable', '2370', '237006'),
    ('payroll.approved.compensation_fund_payable', '2370', '237025'),
    ('payroll.approved.health_employer_payable', '2370', '237005'),
    ('payroll.approved.health_payable', '2370', '237005'),
    ('payroll.approved.icbf_payable', '2370', '237030'),
    ('payroll.approved.sena_payable', '2370', '237035'),
    ('payroll.paid.health_social_payable', '2370', '237005'),
    ('settlement.paid.social_deductions', '2370', '237005'),
    ('payroll.approved.pension_employer_payable', '2380', '238030'),
    ('payroll.approved.pension_payable', '2380', '238030'),
    ('payroll.paid.pension_social_payable', '2380', '238030'),
    ('credit_sale.created.vat_payable', '2408', '240802'),
    ('invoice.validated.vat_payable', '2408', '240802'),
    ('payment.received.vat_payable', '2408', '240802'),
    ('refund.completed.vat_payable', '2408', '240802'),
    ('credit_note.accepted.ica_payable', '2412', '241205'),
    ('credit_sale.created.ica_payable', '2412', '241205'),
    ('invoice.validated.ica_payable', '2412', '241205'),
    ('payment.received.ica_payable', '2412', '241205'),
    ('refund.completed.ica_payable', '2412', '241205'),
    ('credit_note.accepted.inc_payable', '2436', '243605'),
    ('credit_sale.created.inc_payable', '2436', '243605'),
    ('invoice.validated.inc_payable', '2436', '243605'),
    ('payment.received.inc_payable', '2436', '243605'),
    ('refund.completed.inc_payable', '2436', '243605'),
    ('payroll.approved.salaries_payable', '2505', '250505'),
    ('payroll.paid.salaries_payable', '2505', '250505'),
    ('settlement.approved.salaries_payable', '2505', '250505'),
    ('settlement.paid.salaries_payable', '2505', '250505'),
    ('payroll.approved.severance_payable', '2510', '251005'),
    ('settlement.approved.severance', '2510', '251005'),
    ('payroll.approved.severance_interest_payable', '2515', '251505'),
    ('settlement.approved.severance_interest', '2515', '251505'),
    ('payroll.approved.bonus_payable', '2520', '252005'),
    ('settlement.approved.bonus', '2520', '252005'),
    ('payroll.approved.vacation_payable', '2525', '252505'),
    ('settlement.approved.vacation', '2525', '252505'),
    ('settlement.paid.severance', '2610', '261005'),
    ('settlement.paid.severance_interest', '2615', '261005'),
    ('settlement.paid.bonus', '2620', '261005'),
    ('settlement.paid.vacation', '2625', '261005'),
    ('cash_register.movement.other', '2805', '280505'),
    ('credit_note.accepted.customer_refund_payable', '2805', '280505'),
    ('layaway.cancelled.advance', '2805', '280505'),
    ('layaway.cancelled.refund_wallet', '2805', '280505'),
    ('layaway.completed.customer_advance', '2805', '280505'),
    ('layaway.payment.customer_advance', '2805', '280505'),
    ('lodging.deposit.customer_advance', '2805', '280505'),
    ('lodging.deposit_retained.customer_advance', '2805', '280505'),
    ('lodging.folio_payment.customer_advance', '2805', '280505'),
    ('lodging.folio_settlement.customer_advance', '2805', '280505'),
    ('refund.completed.store_credit', '2805', '280505'),
    ('service_deposit.customer_advance', '2805', '280505'),
    ('wallet.debit.customer_advance', '2805', '280505'),
    ('wallet.topup.customer_advance', '2805', '280505'),
    ('inventory.initial_load.equity', '3105', '310505'),
    ('credit_sale.created.revenue', '4135', '413505'),
    ('invoice.validated.revenue', '4135', '413505'),
    ('layaway.completed.revenue', '4135', '413505'),
    ('payment.received.revenue', '4135', '413505'),
    ('refund.completed.revenue', '4135', '413505'),
    ('saas_revenue.revenue', '4135', '413505'),
    ('wallet.debit.revenue', '4135', '413505'),
    ('credit_note.accepted.sales_returns', '4175', '417505'),
    ('credit_sale.created.sales_discount', '4175', '417510'),
    ('payment.received.sales_discount', '4175', '417510'),
    ('saas_refund.revenue', '4175', '417505'),
    ('disposal.fixed_asset.gain', '4245', '425005'),
    ('ap.write_off.other_income', '4295', '429505'),
    ('cash_register.closed.surplus', '4295', '429505'),
    ('dispatch_route.closed.surplus', '4295', '429505'),
    ('layaway.cancelled.forfeit_income', '4295', '429505'),
    ('lodging.deposit_retained.penalty_income', '4295', '429505'),
    ('payroll.approved.payroll_expense', '5105', '510506'),
    ('payroll.approved.payroll_expense.administrative', '5105', '510506'),
    ('payroll.approved.social_security', '5105', '510568'),
    ('payroll.approved.social_security.administrative', '5105', '510568'),
    ('payroll.approved.transport_subsidy', '5105', '510527'),
    ('settlement.approved.indemnification', '5105', '510560'),
    ('settlement.approved.pending_salary', '5105', '510506'),
    ('settlement.approved.provision_shortfall', '5105', '510595'),
    ('settlement.paid.indemnification', '5105', '510560'),
    ('settlement.paid.pending_salary', '5105', '510506'),
    ('saas_subscription_expense.expense', '5135', '513520'),
    ('expense.approved.expense', '5195', '519595'),
    ('expense.cancelled.expense', '5195', '519595'),
    ('expense.refunded.expense', '5195', '519595'),
    ('support_document.accepted.expense', '5195', '519595'),
    ('withholding.applied.expense', '5195', '519595'),
    ('ar.write_off.bad_debt', '5199', '519910'),
    ('depreciation.monthly.depreciation_expense', '5199', '516010'),
    ('payroll.approved.icbf_expense.sales', '5205', '520575'),
    ('payroll.approved.payroll_expense.sales', '5205', '520506'),
    ('payroll.approved.sena_expense.sales', '5205', '520578'),
    ('payroll.approved.social_security.sales', '5205', '520568'),
    ('cash_register.closed.shortage', '5295', '529595'),
    ('commission.calculated.expense', '5295', '520518'),
    ('inventory.adjusted.shrinkage', '5295', '529505'),
    ('order_item.prepared_waste.shrinkage', '5295', '529505'),
    ('saas_bad_debt.expense', '5295', '519910'),
    ('disposal.fixed_asset.loss', '5310', '531010'),
    ('withholding.late_absorbed.expense', '5315', '539595'),
    ('dispatch_note.delivered.cogs', '6135', '613505'),
    ('dispatch_note.return.cogs', '6135', '613505'),
    ('kitchen.fired.cogs', '6135', '613505'),
    ('order.completed.cogs', '6135', '613505'),
    ('order_item.prepared_disposition.cogs', '6135', '613505'),
    ('payroll.approved.compensation_fund_expense.operational', '7205', '720572'),
    ('payroll.approved.icbf_expense.operational', '7205', '720575'),
    ('payroll.approved.payroll_expense.operational', '7205', '720505'),
    ('payroll.approved.sena_expense.operational', '7205', '720578'),
    ('payroll.approved.social_security.operational', '7205', '720568')
), targets AS (
  SELECT m.id AS mapping_id, MIN(leaf.id) AS leaf_id
  FROM accounting_account_mappings m
  JOIN chart_of_accounts cur ON cur.id = m.account_id
  JOIN moves d ON d.mapping_key = m.mapping_key AND d.old_code = cur.code
  JOIN chart_of_accounts leaf
    ON leaf.organization_id = cur.organization_id
   AND leaf.accounting_entity_id IS NOT DISTINCT FROM cur.accounting_entity_id
   AND leaf.code = d.new_code
   AND leaf.is_active = TRUE
   AND leaf.accepts_entries = TRUE
  WHERE cur.accepts_entries = FALSE
  GROUP BY m.id
)
UPDATE accounting_account_mappings m
SET account_id = t.leaf_id, updated_at = CURRENT_TIMESTAMP
FROM targets t
WHERE m.id = t.mapping_id;

-- 3. Mappings customised to another grouping account: canonical auxiliary of
--    the same parent, else its existing XX95 / XX05 child.
WITH parent_leaf(parent_code, leaf_code) AS (
  VALUES
    ('1105', '110505'),
    ('1110', '111005'),
    ('1305', '130505'),
    ('1355', '135510'),
    ('1365', '136595'),
    ('1435', '143505'),
    ('1450', '145005'),
    ('1520', '152005'),
    ('1592', '159210'),
    ('2205', '220505'),
    ('2335', '233520'),
    ('2355', '235505'),
    ('2365', '236570'),
    ('2370', '237005'),
    ('2380', '238005'),
    ('2408', '240802'),
    ('2412', '241205'),
    ('2436', '243605'),
    ('2505', '250505'),
    ('2510', '251005'),
    ('2515', '251505'),
    ('2520', '252005'),
    ('2525', '252505'),
    ('2610', '261005'),
    ('2615', '261505'),
    ('2620', '262005'),
    ('2625', '262505'),
    ('2805', '280505'),
    ('3105', '310505'),
    ('4135', '413505'),
    ('4175', '417505'),
    ('4245', '424505'),
    ('4295', '429505'),
    ('5105', '510506'),
    ('5135', '513595'),
    ('5195', '519595'),
    ('5199', '519910'),
    ('5205', '520506'),
    ('5295', '529595'),
    ('5310', '531010'),
    ('5315', '531520'),
    ('6135', '613505'),
    ('7205', '720505')
), candidates AS (
  SELECT m.id AS mapping_id, leaf.id AS leaf_id,
         CASE
           WHEN leaf.code = pl.leaf_code THEN 1
           WHEN leaf.code = cur.code || '95' THEN 2
           ELSE 3
         END AS rank
  FROM accounting_account_mappings m
  JOIN chart_of_accounts cur ON cur.id = m.account_id
  LEFT JOIN parent_leaf pl ON pl.parent_code = cur.code
  JOIN chart_of_accounts leaf
    ON leaf.organization_id = cur.organization_id
   AND leaf.accounting_entity_id IS NOT DISTINCT FROM cur.accounting_entity_id
   AND leaf.parent_id = cur.id
   AND leaf.is_active = TRUE
   AND leaf.accepts_entries = TRUE
   AND (leaf.code = pl.leaf_code
        OR leaf.code = cur.code || '95'
        OR leaf.code = cur.code || '05')
  WHERE cur.accepts_entries = FALSE
), targets AS (
  SELECT DISTINCT ON (mapping_id) mapping_id, leaf_id
  FROM candidates
  ORDER BY mapping_id, rank, leaf_id
)
UPDATE accounting_account_mappings m
SET account_id = t.leaf_id, updated_at = CURRENT_TIMESTAMP
FROM targets t
WHERE m.id = t.mapping_id;
