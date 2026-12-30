/**
 * Default PUC account for every automatic-entry concept (mapping key).
 *
 * Single source of truth: `AccountMappingService` uses it when neither the
 * store nor the organization customised the concept. No seed writes these
 * codes as rows (D4); every use is validated by meaning.
 *
 * Every code MUST be an auxiliary account (subcuenta, 6+ digits) that accepts
 * movements in the standard PUC (`colombia-puc.data.ts`): a grouping account
 * (1105, 4135, 5195…) cannot carry journal lines. `colombia-puc.data.spec.ts`
 * pins this rule.
 *
 * The migration `20270310085000_account_mapping_defaults_to_auxiliaries`
 * moved the old grouping defaults of existing stores to these auxiliaries.
 */
/**
 * Default auxiliary of 2365 (retención en la fuente por pagar) for each
 * `withholding_concepts.applies_to`. Single source for the seeded concepts
 * (`prisma/seeds/withholding-tax.seed.ts`), for a new retefuente concept saved
 * without an account (`WithholdingTaxService.createConcept`) and for the
 * generic `withholding.practiced.retefuente_payable` default (purchase).
 * The migration `20270311090000_withholding_concepts_retefuente_auxiliaries`
 * copies the same codes for existing concepts. Labor withholding (salarios)
 * stays in 236505 (`payroll.approved.labor_withholding`).
 */
export const RETEFUENTE_ACCOUNT_BY_APPLIES_TO: Readonly<
  Record<'purchase' | 'service' | 'fees' | 'rent' | 'other', string>
> = {
  purchase: '236525', // Compras
  service: '236520', // Servicios
  fees: '236515', // Honorarios
  rent: '236530', // Arrendamientos
  other: '236570', // Otras Retenciones
};

export const DEFAULT_ACCOUNT_MAPPINGS: Record<
  string,
  { code: string; description: string }
> = {
  'invoice.validated.accounts_receivable': {
    code: '130505',
    description: 'Cuentas por Cobrar',
  },
  'invoice.validated.revenue': { code: '413505', description: 'Ingresos' },
  // Plan Despacho Economía — FASE 4 paso 13. Ingreso de flete separado
  // en 414505 "Transporte Terrestre". Se reconoce al validar la factura
  // (shipping_amount > 0) y al recibir un pago POS con flete sin factura.
  'invoice.validated.shipping_income': {
    code: '414505',
    description: 'Transporte Terrestre (Ingresos por Fletes)',
  },
  'payment.received.shipping_income': {
    code: '414505',
    description: 'Transporte Terrestre (Ingresos por Fletes)',
  },
  'credit_sale.created.shipping_income': {
    code: '414505',
    description: 'Transporte Terrestre (Ingresos por Fletes)',
  },
  'refund.completed.shipping_income_reversal': {
    code: '414505',
    description: 'Transporte Terrestre (Reversión Ingresos por Fletes)',
  },
  'invoice.validated.vat_payable': {
    code: '240802',
    description: 'IVA por Pagar',
  },
  'payment.received.cash': { code: '110505', description: 'Caja/Banco' },
  'payment.received.accounts_receivable': {
    code: '130505',
    description: 'Cuentas por Cobrar',
  },
  'payment.received.revenue': {
    code: '413505',
    description: 'Ingresos por Ventas (venta directa sin factura)',
  },
  'expense.approved.expense': { code: '519595', description: 'Gastos Diversos' },
  'expense.approved.accounts_payable': {
    code: '220505',
    description: 'Proveedores',
  },
  'expense.paid.accounts_payable': { code: '220505', description: 'Proveedores' },
  'expense.paid.cash': { code: '110505', description: 'Caja/Banco' },
  // QUI-1423: paid with something that is neither the drawer nor a bank account
  // (own money, credit card…): the clearing account to be legalised.
  'expense.paid.other': {
    code: '138095',
    description: 'Otros Deudores Varios, cuenta puente (gasto pagado por otro medio)',
  },
  'expense.refunded.accounts_payable': {
    code: '220505',
    description: 'Proveedores (Reversión)',
  },
  'expense.refunded.cash': {
    code: '110505',
    description: 'Caja/Banco (Reembolso)',
  },
  'expense.refunded.expense': {
    code: '519595',
    description: 'Gastos Diversos (Reversión)',
  },
  'expense.cancelled.accounts_payable': {
    code: '220505',
    description: 'Proveedores (Cancelación)',
  },
  'expense.cancelled.expense': {
    code: '519595',
    description: 'Gastos Diversos (Cancelación)',
  },
  'payroll.approved.payroll_expense': {
    code: '510506',
    description: 'Gastos de Personal',
  },
  // r3 H11: the aggregate `payroll.approved.social_security[.cost_center]`
  // keys were removed: no handler posts them (each contribution has its own
  // key: health_employer, pension_employer, arl_expense…); a single aggregate
  // on 510568 «Aportes a EPS» would have posted every contribution as EPS.
  // Their rows stay in the table, unread.
  // Cost center: Administrative
  'payroll.approved.payroll_expense.administrative': {
    code: '510506',
    description: 'Gastos de Personal (Administrativo)',
  },
  // Cost center: Operational (Mano de Obra Directa - Costo)
  'payroll.approved.payroll_expense.operational': {
    code: '720505',
    description: 'Mano de Obra Directa (Operacional)',
  },
  // Cost center: Sales (Gastos de Personal - Ventas)
  'payroll.approved.payroll_expense.sales': {
    code: '520506',
    description: 'Gastos de Personal (Ventas)',
  },
  'payroll.approved.salaries_payable': {
    code: '250505',
    description: 'Salarios por Pagar',
  },
  'payroll.approved.health_payable': { code: '237005', description: 'EPS' },
  'payroll.approved.pension_payable': { code: '238030', description: 'Pension' },
  // r8 H1: the employee's other deductions (libranzas, embargos, cooperativas,
  // sindicatos) are owed to third parties: 2370, never 2365 (withholding at
  // source, form 350). The FSP goes with the pension payable (238030).
  'payroll.approved.withholdings': {
    code: '237095',
    description: 'Otras deducciones de nómina (libranzas, embargos, cooperativas)',
  },
  // B1: segregación de retefuente laboral en 236505 (child of 2365).
  'payroll.approved.labor_withholding': {
    code: '236505',
    description: 'Retención en la Fuente - Laboral',
  },
  // r7 H1: the payroll payment drains each liability with the SAME
  // `payroll.approved.*_payable` key that credited it in the accrual
  // (`PAYROLL_DRAINED_PAYABLES`), so each 2505/2370xx/2380xx auxiliary goes
  // back to zero. The former payroll.paid.{salaries,health_social,
  // pension_social}_payable keys were removed (no handler posts them; their
  // rows stay in the table, unread).
  'payroll.paid.bank': { code: '111005', description: 'Banco' },
  'order.completed.cogs': { code: '613505', description: 'Costo de Ventas' },
  'order.completed.inventory': { code: '143505', description: 'Inventario' },
  // Remisiones bidireccionales (Fase 4). Reutilizan las mismas cuentas PUC que
  // order.completed / purchase_order.received; separadas por mapping key para
  // permitir override por tienda sin tocar los flujos existentes.
  'dispatch_note.delivered.cogs': {
    code: '613505',
    description: 'Costo de ventas (remisión)',
  },
  'dispatch_note.delivered.inventory': {
    code: '143505',
    description: 'Inventario (remisión entregada)',
  },
  'dispatch_note.received.inventory': {
    code: '143505',
    description: 'Inventario (recepción remisión)',
  },
  'dispatch_note.received.accounts_payable': {
    code: '220505',
    description: 'Proveedores (recepción remisión)',
  },
  'dispatch_note.return.inventory': {
    code: '143505',
    description: 'Inventario (devolución de cliente)',
  },
  'dispatch_note.return.cogs': {
    code: '613505',
    description: 'Reversa costo de ventas (devolución)',
  },
  'refund.completed.revenue': {
    code: '417505',
    description: 'Devoluciones en Ventas (reversa)',
  },
  'refund.completed.cash': { code: '110505', description: 'Caja/Banco' },
  // REFUND OVERHAUL — per-method credit-side routing (plan docs/plans/refund-modal-overhaul.md
  // step 5 / 8). Each refund_method credits a different PUC account based on where the
  // money actually moves: original_payment + bank_transfer → 1110 Bancos (processor /
  // bank); store_credit → 280505 Anticipos de clientes (customer credit liability,
  // not cash; it used to be 2335, kept in FORMER_SYSTEM_DEFAULTS).
  // 'refund.completed.cash' remains the fallback for cash refunds (1105).
  'refund.completed.original_payment': {
    code: '111005',
    description: 'Bancos (reversa processor)',
  },
  'refund.completed.bank_transfer': {
    code: '111005',
    description: 'Bancos (bank transfer)',
  },
  'refund.completed.store_credit': {
    code: '280505',
    description: 'Anticipos de clientes (customer credit — wallet pasivo)',
  },
  'purchase_order.received.inventory': {
    code: '143505',
    description: 'Inventario',
  },
  'purchase_order.received.accounts_payable': {
    code: '220505',
    description: 'Proveedores',
  },
  // CP-PURCHASE-TRANSPARENCY C.6 — flete de compra ASUMIDO como gasto
  // (`purchase_orders.shipping_cost_allocation = 'expense'`).
  //
  // La asimetría del negocio: con `prorate` el flete entra al costo de los
  // productos y viaja dentro de `total_amount` del evento, así que NO necesita
  // línea propia (ya está en el DR 1435). Con `expense` el flete NO toca el
  // costo unitario, pero SIGUE siendo un costo de la orden y una deuda con el
  // proveedor: sin esta clave el asiento salía con menos de dos líneas válidas
  // y `postAutoEntry` lo descartaba devolviendo `null` — recepción sin asiento
  // y sin fila de fallo.
  //
  // 513550 «Transporte, Fletes y Acarreos» (Decreto 2650/1993) es cuenta de
  // DETALLE, no grupo: 5135 «Servicios» es el grupo y no admite movimiento.
  'purchase_order.received.shipping_expense': {
    code: '513550',
    description: 'Transporte, Fletes y Acarreos (flete de compra asumido)',
  },
  'support_document.accepted.expense': {
    code: '519595',
    description: 'Compra/Gasto soportado',
  },
  'support_document.accepted.vat_deductible': {
    code: '240804',
    description: 'IVA Descontable en Compras',
  },
  'support_document.accepted.iva_deductible': {
    code: '240804',
    description: 'IVA Descontable en Compras (tipado)',
  },
  'support_document.accepted.withholding_payable': {
    code: '236570',
    description: 'Retenciones por pagar',
  },
  'support_document.accepted.accounts_payable': {
    code: '220505',
    description: 'Proveedor documento soporte',
  },
  // F2 IVA lifecycle — VAT-only recognition of a POP purchase (O-48
  // responsible). `purchase_order.received` already posts DR 1435(net)/CR
  // 2205(net); this complement posts ONLY DR 240804 (IVA descontable) / CR
  // 2205 (proveedores) for the deductible VAT, completing the payable to gross
  // WITHOUT touching inventory or contabilizing expense (5195). Do NOT reuse
  // support_document.accepted here — that handler also debits 5195 + full 2205.
  'purchase.vat_recognized.iva_deductible': {
    code: '240804',
    description: 'IVA Descontable en Compras (reconocimiento POP)',
  },
  'purchase.vat_recognized.accounts_payable': {
    code: '220505',
    description: 'Proveedores (complemento IVA compra)',
  },
  // Purchase order payments
  'purchase_order.payment.accounts_payable': {
    code: '220505',
    description: 'Proveedores (pago OC)',
  },
  'purchase_order.payment.cash_bank': {
    code: '111005',
    description: 'Banco (pago OC)',
  },
  // Anticipo a proveedores: pagar una OC ANTES de recibirla no extingue un
  // pasivo (aún no existe CxP), sino que crea un ACTIVO (anticipo). El pago
  // anticipado debita 133005 en vez de 2205; al recibir, una reclasificación
  // (DR 2205 / CR 133005) traslada el anticipo contra la CxP creada.
  'purchase_order.payment.supplier_advance': {
    code: '133005',
    description: 'Anticipos a proveedores',
  },
  'inventory.adjusted.inventory': { code: '143505', description: 'Inventario' },
  // Initial inventory load: an opening balance of goods the business already
  // owned, not a capital contribution (crediting 3105 would change the share
  // capital without a corporate act). Opening balances go to 3705.
  'inventory.initial_load.equity': {
    code: '370505',
    description:
      'Utilidades Acumuladas, saldo de apertura (carga inicial de inventario)',
  },
  // The one opening equity account (importer, u3-10): canonical of the group
  // `opening_equity`, which `inventory.initial_load.equity` follows.
  'opening_balance.equity': {
    code: '370505',
    description: 'Apertura: patrimonio',
  },
  'inventory.adjusted.shrinkage': {
    code: '529505',
    description: 'Faltantes de Inventario',
  },
  // r8 H15: a count surplus is other income (aprovechamiento), never a credit
  // on the «Faltantes» expense.
  'inventory.adjusted.surplus': {
    code: '429505',
    description: 'Sobrantes de Inventario (aprovechamientos)',
  },
  // Fired prepared dishes already credited inventory at kitchen fire.
  // Cancellation waste only reclassifies that item's booked COGS.
  'order_item.prepared_waste.shrinkage': {
    code: '529505',
    description: 'Merma de plato preparado',
  },
  'order_item.prepared_reuse.inventory': {
    code: '143505',
    description: 'Reuso de insumos de plato preparado',
  },
  'order_item.prepared_disposition.cogs': {
    code: '613505',
    description: 'Reclasificación costo de cocina',
  },
  // Restaurant Suite Fase C — sub-recipe batch production.
  // Produccion is a value transfer between inventory buckets: DR 1435
  // (finished good received) / CR 1435 (ingredient stock consumed).
  // Two keys so a custom PUC override (e.g. 1435 vs 1420 vs 1430) can be
  // applied independently for debit/credit if the org splits sub-inventory.
  'production.completed.finished_goods': {
    code: '143505',
    description: 'Inventario de productos terminados (producción)',
  },
  'production.completed.ingredient_consumed': {
    code: '143505',
    description: 'Inventario de insumos consumidos (producción)',
  },
  // Restaurant Suite Fase D — fire-to-kitchen COGS.
  // Fired items get their inventory consumed at the moment of fire (not
  // at sale/payment). Same COGS-vs-inventory shape as order.completed but
  // with a distinct source_type to keep audit lines independent.
  'kitchen.fired.cogs': {
    code: '613505',
    description: 'Costo de Ventas (fire-to-kitchen)',
  },
  'kitchen.fired.inventory': {
    code: '143505',
    description: 'Inventario (fire-to-kitchen)',
  },
  // Phase 1: IVA on direct POS sales
  'payment.received.bank': {
    code: '111005',
    description: 'Banco (Transferencia/Tarjeta)',
  },
  'payment.received.vat_payable': {
    code: '240802',
    description: 'IVA por Pagar (venta directa)',
  },
  // Phase 1: Credit sales
  'credit_sale.created.accounts_receivable': {
    code: '130505',
    description: 'Cuentas por Cobrar (venta a crédito)',
  },
  'credit_sale.created.revenue': {
    code: '413505',
    description: 'Ingresos por Ventas (venta a crédito)',
  },
  // QUI-1398: intereses pactados en la venta, aparte del valor de la venta.
  'credit_sale.created.interest_income': {
    code: '421005',
    description: 'Ingreso por Intereses (venta a crédito)',
  },
  'credit_sale.created.vat_payable': {
    code: '240802',
    description: 'IVA por Pagar (venta a crédito)',
  },
  // Abono a una cuota de crédito: DR caja/banco → CR la cartera que dejó la
  // venta a crédito. Misma auxiliar que `credit_sale.created.accounts_receivable`
  // para que el abono salde el saldo que creó la venta.
  'installment_payment.received.accounts_receivable': {
    code: '130505',
    description: 'Cuentas por Cobrar (abono de cuota)',
  },
  // Phase 1: Refund VAT reversal
  'refund.completed.vat_payable': {
    code: '240802',
    description: 'IVA por Pagar (reversa devolución)',
  },
  // ── Typed fiscal tax routing (per tax_type) ───────────────────────────
  // AutoEntryService.resolveTaxLines posts one line per fiscal type using
  // `<event>.<tax_type>_payable`. IVA → 240802 (IVA Generado por Ventas, hoja
  // del control 2408), INC → 2436 (Impuesto al Consumo), ICA → 2412. The legacy
  // `vat_payable` keys above remain in 2408 as fallback when no breakdown is present.
  'invoice.validated.iva_payable': {
    code: '240802',
    description: 'IVA Generado por Ventas (factura)',
  },
  'invoice.validated.inc_payable': {
    code: '243605',
    description: 'Impuesto al Consumo por Pagar (factura)',
  },
  'invoice.validated.ica_payable': {
    code: '241205',
    description: 'ICA por Pagar (factura)',
  },
  'payment.received.iva_payable': {
    code: '240802',
    description: 'IVA Generado por Ventas (venta directa)',
  },
  'payment.received.inc_payable': {
    code: '243605',
    description: 'Impuesto al Consumo por Pagar (venta directa)',
  },
  'payment.received.ica_payable': {
    code: '241205',
    description: 'ICA por Pagar (venta directa)',
  },
  'credit_sale.created.iva_payable': {
    code: '240802',
    description: 'IVA Generado por Ventas (venta a crédito)',
  },
  'credit_sale.created.inc_payable': {
    code: '243605',
    description: 'Impuesto al Consumo por Pagar (venta a crédito)',
  },
  'credit_sale.created.ica_payable': {
    code: '241205',
    description: 'ICA por Pagar (venta a crédito)',
  },
  'refund.completed.iva_payable': {
    code: '240802',
    description: 'IVA Generado por Ventas (reversa devolución)',
  },
  'refund.completed.inc_payable': {
    code: '243605',
    description: 'Impuesto al Consumo por Pagar (reversa devolución)',
  },
  'refund.completed.ica_payable': {
    code: '241205',
    description: 'ICA por Pagar (reversa devolución)',
  },
  // Credit notes (nota crédito aceptada por DIAN) — reversa espejo de la venta:
  // DR devoluciones (4175), DR pasivo de cada impuesto, CR cartera (1305).
  // Keys propias (no reusa invoice.validated.*) para permitir override
  // independiente de las cuentas de devolución.
  'credit_note.accepted.sales_returns': {
    code: '417505',
    description: 'Devoluciones en Ventas (nota crédito)',
  },
  'credit_note.accepted.iva_payable': {
    code: '240802',
    description: 'IVA Generado por Ventas (reversa nota crédito)',
  },
  'credit_note.accepted.inc_payable': {
    code: '243605',
    description: 'Impuesto al Consumo por Pagar (reversa nota crédito)',
  },
  'credit_note.accepted.ica_payable': {
    code: '241205',
    description: 'ICA por Pagar (reversa nota crédito)',
  },
  'credit_note.accepted.accounts_receivable': {
    code: '130505',
    description: 'Cuentas por Cobrar (reversa nota crédito)',
  },
  // NC sobre venta POS ya cobrada y sin refund: el dinero sigue en caja; se
  // debe al cliente hasta que refund.completed lo pague (cruza este pasivo).
  'credit_note.accepted.customer_refund_payable': {
    code: '280505',
    description: 'Saldo a favor del cliente (nota crédito sin reembolso)',
  },
  // Phase 2: Sales discounts (POS coupons, manual discounts)
  'payment.received.sales_discount': {
    code: '417510',
    description: 'Descuentos en Ventas (POS)',
  },
  // GAP-6 (QR mesa dine-in): Propina recaudada en venta POS directa. Pasivo
  // custodio (dinero de los empleados en poder del establecimiento), SIN IVA y
  // NO es ingreso. Por defecto a 238005 "Acreedores Varios"; una tienda puede
  // sobreescribir el mapping a una subcuenta dedicada "Propinas por Pagar".
  'payment.received.tip_payable': {
    code: '238005',
    description: 'Propinas por Pagar a Empleados (venta directa)',
  },
  'credit_sale.created.sales_discount': {
    code: '417510',
    description: 'Descuentos en Ventas (Crédito)',
  },
  // Hotelería (H3.4) — payment of an open guest folio before its invoice:
  // received as a customer advance, never as revenue (the folio invoice
  // recognizes the sale and crosses the advance).
  'lodging.folio_payment.cash': {
    code: '110505',
    description: 'Caja (pago de folio hotelero)',
  },
  'lodging.folio_payment.bank': {
    code: '111005',
    description: 'Banco (pago de folio hotelero)',
  },
  'lodging.folio_payment.customer_advance': {
    code: '280505',
    description: 'Anticipos de Clientes (folio hotelero)',
  },
  // Hotelería (H3.5) — reservation deposit: a customer advance (D3), applied
  // to the folio or retained as the cancellation / no-show penalty.
  'lodging.deposit.cash': {
    code: '110505',
    description: 'Caja (depósito de reserva)',
  },
  'lodging.deposit.bank': {
    code: '111005',
    description: 'Banco (depósito de reserva)',
  },
  'lodging.deposit.customer_advance': {
    code: '280505',
    description: 'Anticipos de Clientes (depósito de reserva)',
  },
  // Estaciones — anticipo consumible: anticipo de cliente en la billetera,
  // aplicado a la cuenta, devuelto o dejado como saldo a favor.
  'service_deposit.cash': {
    code: '110505',
    description: 'Caja (anticipo de estación)',
  },
  'service_deposit.bank': {
    code: '111005',
    description: 'Banco (anticipo de estación)',
  },
  'service_deposit.customer_advance': {
    code: '280505',
    description: 'Anticipos de Clientes (anticipo de estación)',
  },
  'service_deposit.refund_cash': {
    code: '110505',
    description: 'Caja (devolución de anticipo de estación)',
  },
  'service_deposit.refund_bank': {
    code: '111005',
    description: 'Banco (devolución de anticipo de estación)',
  },
  'lodging.deposit_retained.customer_advance': {
    code: '280505',
    description: 'Anticipos de Clientes (depósito retenido)',
  },
  'lodging.deposit_retained.penalty_income': {
    code: '429505',
    description: 'Ingresos Diversos (penalidad de reserva)',
  },
  // Hotelería (H3.7) — the folio invoice crosses the advance (payments and
  // applied deposit) against the receivable it booked.
  'lodging.folio_settlement.customer_advance': {
    code: '280505',
    description: 'Anticipos de Clientes (cruce con la factura del folio)',
  },
  'lodging.folio_settlement.receivable': {
    code: '130505',
    description: 'Clientes (factura del folio hotelero)',
  },
  // Layaway (Plan Separé)
  'layaway.payment.cash': {
    code: '110505',
    description: 'Caja (pago cuota separé)',
  },
  'layaway.payment.bank': {
    code: '111005',
    description: 'Banco (pago cuota separé)',
  },
  'layaway.payment.customer_advance': {
    code: '280505',
    description: 'Anticipos de Clientes (separé)',
  },
  'layaway.completed.customer_advance': {
    code: '280505',
    description: 'Anticipos de Clientes (separé completado)',
  },
  'layaway.completed.revenue': {
    code: '413505',
    description: 'Ingresos por Ventas (separé completado)',
  },
  // Layaway cancellation — reverse the customer advance (2805): refund the
  // returned cash/bank and recognize any retained cancellation fee as income.
  'layaway.cancelled.advance': {
    code: '280505',
    description: 'Anticipos de Clientes (reversa separé cancelado)',
  },
  'layaway.cancelled.refund': {
    code: '110505',
    description: 'Caja/Banco (devolución separé cancelado)',
  },
  // QUI-893 B2 — the refund credit follows the method the cashier picked:
  // transfer/card leave the bank, a wallet refund stays as customer balance.
  'layaway.cancelled.refund_bank': {
    code: '111005',
    description: 'Bancos (devolución separé cancelado por transferencia/tarjeta)',
  },
  'layaway.cancelled.refund_wallet': {
    code: '280505',
    description: 'Anticipos de clientes (devolución separé a la billetera)',
  },
  'layaway.cancelled.forfeit_income': {
    code: '429505',
    description: 'Otros Ingresos (penalización separé cancelado)',
  },
  // Fixed Assets - Depreciation
  'depreciation.monthly.depreciation_expense': {
    code: '516010',
    description: 'Gasto por Depreciación',
  },
  'depreciation.monthly.accumulated_depreciation': {
    code: '159210',
    description: 'Depreciación Acumulada',
  },
  // Fixed Assets - Disposal
  'disposal.fixed_asset.asset_cost': {
    code: '152005',
    description: 'Propiedad Planta y Equipo',
  },
  'disposal.fixed_asset.accumulated_depreciation': {
    code: '159210',
    description: 'Depreciación Acumulada (baja)',
  },
  'disposal.fixed_asset.loss': {
    code: '531010',
    description: 'Pérdida en Baja de Activos',
  },
  'disposal.fixed_asset.gain': {
    code: '425005',
    description: 'Utilidad en Venta de Activos',
  },
  'disposal.fixed_asset.cash': {
    code: '110505',
    description: 'Caja (venta activo)',
  },
  // Withholding Tax (Retención en la Fuente)
  'withholding.applied.expense': {
    code: '519595',
    description: 'Gasto / Compra (base retención)',
  },
  'withholding.applied.withholding_payable': {
    code: '236570',
    description: 'Retención en la Fuente por Pagar',
  },
  'withholding.applied.accounts_payable': {
    code: '220505',
    description: 'Proveedores (neto después de retención)',
  },
  // R9 · DT-76 — retención tardía de una compra ya pagada que la empresa
  // asume: gasto propio contra el pasivo con la DIAN (2365xx por tipo).
  'withholding.late_absorbed.expense': {
    code: '539595',
    description: 'Retención asumida (gasto no deducible)',
  },
  // Withholding ENGINE (Block B) — dual-role routing by withholding_type.
  // practiced (retenedor, tenant buys → liability credit): 2365/2367/2368.
  //   The generic retefuente default is 236525 (Compras); each concept carries
  //   its own `withholding_concepts.account_code` by `applies_to`
  //   (RETEFUENTE_ACCOUNT_BY_APPLIES_TO), which overrides it.
  // suffered (retenido, tenant sells → asset debit): 1355xx.
  'withholding.practiced.retefuente_payable': {
    code: RETEFUENTE_ACCOUNT_BY_APPLIES_TO.purchase,
    description: 'Retención en la Fuente por Pagar (Compras)',
  },
  'withholding.practiced.reteiva_payable': {
    code: '236705',
    description: 'IVA Retenido por Pagar (ReteIVA practicada)',
  },
  'withholding.practiced.reteica_payable': {
    code: '236805',
    description: 'ICA Retenido por Pagar (ReteICA practicada)',
  },
  'withholding.suffered.retefuente_receivable': {
    code: '135510',
    description: 'Retención en la Fuente a Favor (ReteFuente sufrida)',
  },
  'withholding.suffered.reteiva_receivable': {
    code: '135515',
    description: 'IVA Retenido a Favor (ReteIVA sufrida)',
  },
  'withholding.suffered.reteica_receivable': {
    code: '135517',
    description: 'ICA Retenido a Favor (ReteICA sufrida)',
  },
  // r14 H1 — AUTORRETENCIÓN (role `self`): the store sells and withholds
  // ITSELF. It never touches the customer's receivable: its own entry books
  // DR advance of tax (1355xx, the `_advance` key) / CR liability with the DIAN
  // (2365/2367/2368, the `_payable` key). The Vendix PUC has no dedicated
  // «Autorretenciones» auxiliary (135518 / 236575), so the defaults use the
  // existing auxiliary of each type. The credit always goes to the
  // `withholding.self.<type>_payable` mapping (the merchant's own account in
  // Mapeos), never to the account of a concept.
  'withholding.self.retefuente_payable': {
    code: '236570',
    description: 'Autorretención en la Fuente por Pagar (Otras Retenciones)',
  },
  'withholding.self.reteiva_payable': {
    code: '236705',
    description: 'Autorretención de IVA por Pagar',
  },
  'withholding.self.reteica_payable': {
    code: '236805',
    description: 'Autorretención de ICA por Pagar',
  },
  'withholding.self.retefuente_advance': {
    code: '135510',
    description: 'Anticipo por Autorretención en la Fuente',
  },
  'withholding.self.reteiva_advance': {
    code: '135515',
    description: 'Anticipo por Autorretención de IVA',
  },
  'withholding.self.reteica_advance': {
    code: '135517',
    description: 'Anticipo por Autorretención de ICA',
  },
  // Settlement (Liquidación por Terminación)
  // Settlement ACCRUAL (devengo) — al aprobar, la liquidación DRENA las
  // provisiones prestacionales 25xx acumuladas mes a mes por la causación de
  // nómina (`payroll.approved.*_payable`: 2510/2515/2520/2525). NO usa las 26xx
  // obsoletas: debitar 26xx (que nunca se acreditaron) dejaba saldos crédito
  // huérfanos en 25xx + activo/pasivo fantasma en 26xx. Estas claves apuntan a
  // los MISMOS PUC que los pasivos de provisión de nómina para que el débito de
  // liquidación reverse exactamente el bucket que la causación mensual llenó.
  // Si el monto liquidado excede el saldo provisionado, `onSettlementApproved`
  // capa el débito 25xx al saldo disponible y lleva el exceso a gasto 5105
  // (`settlement.approved.provision_shortfall`).
  // The settlement drains with the `payroll.approved.*_payable` keys
  // themselves (as the payroll payment does), so a remapped provision
  // liability is drained where it was accrued. The former
  // settlement.approved.{severance,severance_interest,bonus,vacation} keys were
  // removed (no handler reads them; their rows stay in the table, unread).
  // Exceso de liquidación sobre lo provisionado (bajo-provisión) → GASTO 5105,
  // para no dejar el pasivo de provisión 25xx en negativo.
  'settlement.approved.provision_shortfall': {
    code: '510595',
    description: 'Gastos de Personal - Exceso Liquidación sobre Provisión',
  },
  'settlement.approved.pending_salary': {
    code: '510506',
    description: 'Gastos de Personal - Salario Pendiente (causación)',
  },
  'settlement.approved.indemnification': {
    code: '510560',
    description: 'Gastos de Personal - Indemnización (causación)',
  },
  'settlement.approved.salaries_payable': {
    code: '250505',
    description: 'Salarios por Pagar (causación liquidación)',
  },
  // Deprecated: no handler reads settlement.paid.{severance,
  // severance_interest, bonus, vacation, pending_salary, indemnification}.
  // The provisions and the pending salary are settled in
  // `settlement.approved.*`; the payment only drains `salaries_payable`
  // (2505) against `bank` and the health and pension deductions. r11 H7: the unused
  // settlement.paid.{severance,severance_interest,bonus,vacation} keys were
  // removed (no handler posts them; their rows stay in the table, unread).
  'settlement.paid.pending_salary': {
    code: '510506',
    description: 'Gastos de Personal (Salario Pendiente)',
  },
  'settlement.paid.indemnification': {
    code: '510560',
    description: 'Gastos de Personal (Indemnización)',
  },
  // r7 H2: the employee's health and pension deductions are separate
  // liabilities (EPS 2370 / AFP 2380), as in `payroll.approved.health_payable`
  // and `payroll.approved.pension_payable`. They replace the former
  // `settlement.paid.social_deductions` key (rows stay in the table, unread).
  'settlement.paid.health_deduction': {
    code: '237005',
    description: 'EPS - Deducción Empleado (Liquidación)',
  },
  'settlement.paid.pension_deduction': {
    code: '238030',
    description: 'AFP - Deducción Empleado (Liquidación)',
  },
  'settlement.paid.bank': {
    code: '111005',
    description: 'Bancos (Pago Liquidación)',
  },
  // Devengo: el pago SOLO drena el pasivo laboral 2505 causado en approved.
  'settlement.paid.salaries_payable': {
    code: '250505',
    description: 'Salarios por Pagar (drenaje pago liquidación)',
  },
  // Wompi Gateway (Nequi, PSE, Tarjetas locales, Bancolombia)
  'payment.received.wompi': {
    code: '111005',
    description: 'Banco (Wompi - Nequi/PSE/Tarjeta)',
  },
  // Accounts Receivable - Write-off (Castigo de Cartera)
  'ar.write_off.bad_debt': {
    code: '519910',
    description: 'Provisión Cartera Dudosa',
  },
  'ar.write_off.accounts_receivable': {
    code: '130505',
    description: 'Cuentas por Cobrar (castigo)',
  },
  // Wallet Interna (Anticipos de Clientes)
  'wallet.topup.customer_advance': {
    code: '280505',
    description: 'Anticipos de Clientes (Wallet)',
  },
  'wallet.topup.cash_bank': {
    code: '110505',
    description: 'Caja (recarga wallet)',
  },
  'wallet.debit.customer_advance': {
    code: '280505',
    description: 'Anticipos de Clientes (uso wallet)',
  },
  'wallet.debit.revenue': {
    code: '413505',
    description: 'Ingresos por Ventas (pago con wallet)',
  },
  // QUI-1492 — premio de la tarjeta de sellos en saldo a favor. El crédito es
  // `wallet.topup.customer_advance`. Cuenta propuesta: la confirma el contador.
  'loyalty.credit_granted.expense': {
    code: '523560',
    description: 'Propaganda y Publicidad (premio en saldo a favor)',
  },
  // Accounts Payable (CxP)
  'ap.payment.accounts_payable': {
    code: '220505',
    description: 'Proveedores (pago CxP)',
  },
  'ap.payment.cash_bank': {
    code: '111005',
    description: 'Banco (pago a proveedor)',
  },
  'ap.write_off.accounts_payable': {
    code: '220505',
    description: 'Proveedores (castigo CxP)',
  },
  'ap.write_off.other_income': {
    code: '429505',
    description: 'Otros Ingresos (castigo CxP a favor)',
  },
  // Stock Transfers
  'stock_transfer.completed.inventory_origin': {
    code: '143505',
    description: 'Inventario (tienda origen)',
  },
  'stock_transfer.completed.inventory_destination': {
    code: '143505',
    description: 'Inventario (tienda destino)',
  },
  'intercompany_transfer.shipped.receivable': {
    code: '132005',
    description: 'Cuentas por cobrar a vinculados',
  },
  'intercompany_transfer.shipped.inventory': {
    code: '143505',
    description: 'Inventario transferido a vinculada',
  },
  'intercompany_transfer.received.inventory': {
    code: '143505',
    description: 'Inventario recibido de vinculada',
  },
  'intercompany_transfer.received.payable': {
    code: '231505',
    description: 'Cuentas por pagar a vinculados',
  },
  // Comisiones (Pasarelas de Pago)
  // Gateway / card terminal fee: financial expense (5305), never 5205 sales
  // staff commissions (personnel expense).
  'commission.calculated.expense': {
    code: '530515',
    description: 'Gastos Financieros - Comisiones',
  },
  'commission.calculated.payable': {
    code: '233520',
    description: 'Costos y Gastos por Pagar - Comisiones',
  },
  // Nómina individual — gastos de nómina (débitos)
  'payroll.approved.transport_subsidy': {
    code: '510527',
    description: 'Aux. Transporte Nómina',
  },
  // Provisiones prestacionales — GASTO (Decreto 2650: subcuentas 5105/5205/7205
  // por centro de costo, antes 5205 plano). Base = administrativo.
  'payroll.approved.provision_severance': {
    code: '510530',
    description: 'Gasto Cesantías',
  },
  'payroll.approved.provision_severance_interest': {
    code: '510533',
    description: 'Gasto Intereses Cesantías',
  },
  'payroll.approved.provision_vacation': {
    code: '510539',
    description: 'Gasto Vacaciones',
  },
  'payroll.approved.provision_bonus': {
    code: '510536',
    description: 'Gasto Prima de Servicios',
  },
  // Aportes patronales — GASTO (Decreto 2650: subcuentas 5105, antes 5110
  // "Honorarios" = clasificación errónea). Base = administrativo.
  'payroll.approved.health_employer': {
    code: '510568',
    description: 'Aportes EPS Empleador (Gasto)',
  },
  'payroll.approved.pension_employer': {
    code: '510569',
    description: 'Aportes Pensión Empleador (Gasto)',
  },
  'payroll.approved.arl_expense': {
    code: '510570',
    description: 'Aportes ARL (Gasto)',
  },
  'payroll.approved.sena_expense': {
    code: '510578',
    description: 'Aportes SENA (Gasto)',
  },
  'payroll.approved.icbf_expense': {
    code: '510575',
    description: 'Aportes ICBF (Gasto)',
  },
  'payroll.approved.compensation_fund_expense': {
    code: '510572',
    description: 'Aportes Caja Compensación (Gasto)',
  },
  // Provisiones prestacionales — PASIVO (Decreto 2650: 2510/2515/2520/2525).
  // Claves NUEVAS (las 26xx anteriores quedan obsoletas): keys nuevas evitan
  // depender del re-seed de mappings ya materializados (seed CREATE-ONLY).
  'payroll.approved.severance_payable': {
    code: '251005',
    description: 'Cesantías Consolidadas por Pagar',
  },
  'payroll.approved.severance_interest_payable': {
    code: '251505',
    description: 'Intereses sobre Cesantías por Pagar',
  },
  'payroll.approved.vacation_payable': {
    code: '252505',
    description: 'Vacaciones Consolidadas por Pagar',
  },
  'payroll.approved.bonus_payable': {
    code: '252005',
    description: 'Prima de Servicios por Pagar',
  },
  // Reembolsables de incapacidad/licencia (EPS día 3+ / ARL) → CxC 1355.
  'payroll.approved.reimbursable_receivable': {
    code: '138005',
    description: 'Incapacidades/Licencias por Cobrar (EPS/ARL)',
  },
  // Aportes patronales GASTO por centro de costo (ventas 52xx / operativo 72xx).
  'payroll.approved.health_employer.administrative': {
    code: '510568',
    description: 'Aportes EPS Empleador (Admin)',
  },
  'payroll.approved.health_employer.sales': {
    code: '520568',
    description: 'Aportes EPS Empleador (Ventas)',
  },
  'payroll.approved.health_employer.operational': {
    code: '720568',
    description: 'Aportes EPS Empleador (Operativo)',
  },
  'payroll.approved.pension_employer.administrative': {
    code: '510569',
    description: 'Aportes Pensión Empleador (Admin)',
  },
  'payroll.approved.pension_employer.sales': {
    code: '520569',
    description: 'Aportes Pensión Empleador (Ventas)',
  },
  'payroll.approved.pension_employer.operational': {
    code: '720569',
    description: 'Aportes Pensión Empleador (Operativo)',
  },
  'payroll.approved.arl_expense.administrative': {
    code: '510570',
    description: 'Aportes ARL (Admin)',
  },
  'payroll.approved.arl_expense.sales': {
    code: '520570',
    description: 'Aportes ARL (Ventas)',
  },
  'payroll.approved.arl_expense.operational': {
    code: '720570',
    description: 'Aportes ARL (Operativo)',
  },
  'payroll.approved.sena_expense.administrative': {
    code: '510578',
    description: 'Aportes SENA (Admin)',
  },
  'payroll.approved.sena_expense.sales': {
    code: '520578',
    description: 'Aportes SENA (Ventas)',
  },
  'payroll.approved.sena_expense.operational': {
    code: '720578',
    description: 'Aportes SENA (Operativo)',
  },
  'payroll.approved.icbf_expense.administrative': {
    code: '510575',
    description: 'Aportes ICBF (Admin)',
  },
  'payroll.approved.icbf_expense.sales': {
    code: '520575',
    description: 'Aportes ICBF (Ventas)',
  },
  'payroll.approved.icbf_expense.operational': {
    code: '720575',
    description: 'Aportes ICBF (Operativo)',
  },
  'payroll.approved.compensation_fund_expense.administrative': {
    code: '510572',
    description: 'Aportes Caja Compensación (Admin)',
  },
  'payroll.approved.compensation_fund_expense.sales': {
    code: '520572',
    description: 'Aportes Caja Compensación (Ventas)',
  },
  'payroll.approved.compensation_fund_expense.operational': {
    code: '720572',
    description: 'Aportes Caja Compensación (Operativo)',
  },
  // Provisiones prestacionales GASTO por centro de costo.
  'payroll.approved.provision_severance.administrative': {
    code: '510530',
    description: 'Gasto Cesantías (Admin)',
  },
  'payroll.approved.provision_severance.sales': {
    code: '520530',
    description: 'Gasto Cesantías (Ventas)',
  },
  'payroll.approved.provision_severance.operational': {
    code: '720530',
    description: 'Gasto Cesantías (Operativo)',
  },
  'payroll.approved.provision_severance_interest.administrative': {
    code: '510533',
    description: 'Gasto Intereses Cesantías (Admin)',
  },
  'payroll.approved.provision_severance_interest.sales': {
    code: '520533',
    description: 'Gasto Intereses Cesantías (Ventas)',
  },
  'payroll.approved.provision_severance_interest.operational': {
    code: '720533',
    description: 'Gasto Intereses Cesantías (Operativo)',
  },
  'payroll.approved.provision_vacation.administrative': {
    code: '510539',
    description: 'Gasto Vacaciones (Admin)',
  },
  'payroll.approved.provision_vacation.sales': {
    code: '520539',
    description: 'Gasto Vacaciones (Ventas)',
  },
  'payroll.approved.provision_vacation.operational': {
    code: '720539',
    description: 'Gasto Vacaciones (Operativo)',
  },
  'payroll.approved.provision_bonus.administrative': {
    code: '510536',
    description: 'Gasto Prima de Servicios (Admin)',
  },
  'payroll.approved.provision_bonus.sales': {
    code: '520536',
    description: 'Gasto Prima de Servicios (Ventas)',
  },
  'payroll.approved.provision_bonus.operational': {
    code: '720536',
    description: 'Gasto Prima de Servicios (Operativo)',
  },
  // Nómina individual — aportes patronales por pagar (créditos)
  'payroll.approved.health_employer_payable': {
    code: '237005',
    description: 'EPS Empleador por Pagar',
  },
  'payroll.approved.pension_employer_payable': {
    code: '238030',
    description: 'AFP Empleador por Pagar',
  },
  'payroll.approved.arl_payable': {
    code: '237006',
    description: 'ARL por Pagar',
  },
  'payroll.approved.sena_payable': {
    code: '237035',
    description: 'SENA por Pagar',
  },
  'payroll.approved.icbf_payable': {
    code: '237030',
    description: 'ICBF por Pagar',
  },
  'payroll.approved.compensation_fund_payable': {
    code: '237025',
    description: 'Caja Compensación por Pagar',
  },
  'payroll.approved.advance_deduction': {
    code: '133015',
    description: 'Descuento Anticipos Empleados',
  },
  // Cash Register
  'cash_register.opened.cash': { code: '110505', description: 'Caja (apertura)' },
  'cash_register.opened.cash_base': {
    code: '111005',
    description: 'Banco/Fondo base (apertura)',
  },
  'cash_register.closed.cash': { code: '110505', description: 'Caja (cierre)' },
  'cash_register.closed.bank': {
    code: '111005',
    description: 'Banco (cierre/consignación)',
  },
  'cash_register.closed.surplus': {
    code: '429505',
    description: 'Sobrante de caja',
  },
  'cash_register.closed.shortage': {
    code: '529595',
    description: 'Faltante de caja',
  },
  // Dispatch routes (planillas DSD) — cash variance reconciliation at close.
  // Recaudo y retenciones por parada ya se contabilizan vía payment.received;
  // aquí SOLO se reconoce el sobrante/faltante de efectivo del conductor.
  'dispatch_route.closed.cash': {
    code: '110505',
    description: 'Caja (cuadre planilla de ruta)',
  },
  'dispatch_route.closed.surplus': {
    code: '429505',
    description: 'Otros Ingresos (sobrante de ruta)',
  },
  'dispatch_route.closed.shortage_receivable': {
    code: '136595',
    description: 'Cuentas por Cobrar a Trabajadores (faltante de ruta, conductor)',
  },
  // Plan Despacho Economía — FASE 5 paso 17. Costo del transportador al
  // liquidar la ruta. DR 523550 (gross), CR 2205→banco (pago neto).
  'dispatch_route.settlement.transport_cost': {
    code: '523550',
    description: 'Servicio de Transporte (costo de la ruta)',
  },
  'dispatch_route.settlement.accounts_payable': {
    code: '220505',
    description: 'Proveedores (transportador por pagar)',
  },
  'cash_register.movement.cash': {
    code: '110505',
    description: 'Caja (movimiento manual)',
  },
  // Manual cash in/out has no known counterparty (bank deposit, petty
  // expense pending receipt, change fund…): a neutral clearing account to be
  // legalised, never 2805 customer advances.
  'cash_register.movement.other': {
    code: '138095',
    description: 'Otros Deudores Varios, cuenta puente (movimiento manual de caja)',
  },
  // SaaS Refund (RNC-MF-3) — Reversa del ingreso cuando Vendix devuelve dinero a un tenant
  'saas_refund.revenue': {
    code: '417505',
    description: 'Devoluciones en Ventas (SaaS refund)',
  },
  'saas_refund.cash_bank': {
    code: '111005',
    description: 'Bancos (reembolso SaaS)',
  },
  // SaaS Payment Failed (RNC-MF-3) — Provisión de incobrable cuando un cobro Wompi falla
  'saas_bad_debt.expense': {
    code: '519910',
    description: 'Gasto Incobrable SaaS',
  },
  'saas_bad_debt.receivable': {
    code: '130505',
    description: 'Cuentas por Cobrar SaaS (provisión incobrable)',
  },
  // Partner Payout Paid (RNC-MF-3) — Pago de batch de comisiones a partner
  'saas_partner_payout.commissions_payable': {
    code: '233520',
    description: 'CxP Comisiones Partners',
  },
  'saas_partner_payout.cash_bank': {
    code: '111005',
    description: 'Bancos (pago comisiones partner)',
  },
  // SaaS Subscription (RNC-31) — Store-cliente side: gasto admin del cliente
  'saas_subscription_expense.expense': {
    code: '513520',
    description: 'Gasto suscripción SaaS Vendix (cliente)',
  },
  'saas_subscription_expense.cash_bank': {
    code: '111005',
    description: 'Pago a Vendix (suscripción) — banco del cliente',
  },
  // SaaS Subscription (RNC-31) — Platform side: ingreso Vendix + partner payable
  'saas_revenue.cash_bank': {
    code: '111005',
    description: 'Bancos (cobro suscripción SaaS — plataforma Vendix)',
  },
  // r8 H6: Vendix sells software as a service, not goods: 4170 «Otras
  // actividades de servicios», never 4135 «Venta de mercancías» (income by
  // activity in the financial statements and ICA).
  'saas_revenue.revenue': {
    code: '417005',
    description: 'Ingreso suscripción SaaS (plataforma Vendix)',
  },
  'saas_revenue.partner_payable': {
    code: '233520',
    description: 'CxP Comisión partner SaaS (plataforma Vendix)',
  },
  // VAT settlement (liquidación de IVA al aprobar la declaración) — netea el
  // IVA generado contra el descontable y deja el neto a pagar o a favor:
  //   DR 240802 (generado) / CR 240804 (descontable) + neto → CR 240810 (a
  //   pagar) o DR 135520 (a favor). Ver AutoEntryService.onVatSettlement (F5).
  'vat.declaration.settled.iva_generated': {
    code: '240802',
    description: 'IVA Generado por Ventas (liquidación)',
  },
  'vat.declaration.settled.iva_deductible': {
    code: '240804',
    description: 'IVA Descontable en Compras (liquidación)',
  },
  'vat.declaration.settled.vat_payable': {
    code: '240810',
    description: 'IVA por Pagar - Liquidación',
  },
  'vat.declaration.settled.vat_favor': {
    code: '135520',
    description: 'Saldo a Favor en IVA',
  },
};

/**
 * L11 — keys of the platform's own books (`saas_*`: SaaS refunds, bad debt,
 * partner payouts, subscription expense and revenue). Only the platform
 * organization (`organizations.is_platform`) posts them; for every other
 * organization they are not counted in the fiscal coverage nor listed in
 * Mapeos (they would fall to the suspense account of a 2650 plan and the
 * step could never complete).
 */
export const PLATFORM_ONLY_MAPPING_KEY_PREFIX = 'saas_';

/**
 * L12 — keys kept in the catalog but hidden from coverage and Mapeos: Colombia
 * has no IVA self-withholding (autorretención de IVA), so no flow reads them
 * (`withholding.self.*` is only posted for retefuente and reteica). Rows and
 * code stay as they are (no migration, nothing deleted).
 */
export const HIDDEN_MAPPING_KEYS: ReadonlySet<string> = new Set([
  'withholding.self.reteiva_payable',
  'withholding.self.reteiva_advance',
]);

/**
 * QUI-1492 — keys of the loyalty card. Shown in Mapeos only where Vendix offers
 * it, and never counted in the coverage: an optional feature cannot leave the
 * fiscal setup of a store incomplete.
 */
export const LOYALTY_MAPPING_KEY_PREFIX = 'loyalty.';

/** Mapping keys that count (coverage) and show (Mapeos) for an organization. */
export function mappingKeysForOrganization(
  is_platform: boolean,
  with_loyalty = false,
): string[] {
  return Object.keys(DEFAULT_ACCOUNT_MAPPINGS).filter(
    (key) =>
      !HIDDEN_MAPPING_KEYS.has(key) &&
      (with_loyalty || !key.startsWith(LOYALTY_MAPPING_KEY_PREFIX)) &&
      (is_platform || !key.startsWith(PLATFORM_ONLY_MAPPING_KEY_PREFIX)),
  );
}

// The meaning of every system code (name/type/nature) and the single matching
// rule live in `system-account-meanings.data.ts` (D1/D2): this file only says
// WHICH code each concept uses by default.

/**
 * r1 H2 — codes the SYSTEM used as default of a key in earlier versions (taken
 * from the git history of this file and of `account-mapping.service.ts`; the
 * comment is the last commit where it was still the default). Rows still on
 * one of them were written by the seed, not chosen by the merchant: the defaults migration
 * moves the grouping ones to the current default of the key, and the origin
 * backfill marks all of them 'system' so the engine validates their meaning.
 * Only PUBLISHED versions count (r9 H1): together with
 * `PUBLISHED_SYSTEM_DEFAULTS` (the defaults of the last published version)
 * this is everything the system ever wrote into a row in production. The
 * 2408 of the legacy `*.vat_payable` keys is NOT listed here: it is the
 * default of the last published version, so it lives in
 * `PUBLISHED_SYSTEM_DEFAULTS` (the `*.iva_payable` keys never defaulted to
 * 2408: they were born on 240802). Pinned to the SQL by
 * `system-account-meanings.migration.spec.ts`.
 */
export const FORMER_SYSTEM_DEFAULTS: ReadonlyArray<readonly [mapping_key: string, code: string]> = [
  // r9 H1: only codes of PUBLISHED versions (ancestors of origin/develop).
  // 280505, 520518, 310505 and 145005 (b4773c55d2, 674022d2e4, 793ef966fd)
  // never left this branch: a row holding them was chosen by a person.
  ['cash_register.movement.other', '2805'], // 0c99920e54
  ['commission.calculated.expense', '5295'], // 0c99920e54
  ['depreciation.monthly.depreciation_expense', '5199'], // 0c99920e54
  ['disposal.fixed_asset.gain', '4245'], // 0c99920e54
  ['intercompany_transfer.received.payable', '2355'], // 0c99920e54
  ['intercompany_transfer.shipped.receivable', '1365'], // 0c99920e54
  ['inventory.initial_load.equity', '3105'], // 0c99920e54
  ['payroll.approved.advance_deduction', '1450'], // 0c99920e54
  ['payroll.approved.arl_expense', '5110'], // 44b76b3102
  ['payroll.approved.compensation_fund_expense', '5110'], // 44b76b3102
  ['payroll.approved.health_employer', '5110'], // 44b76b3102
  ['payroll.approved.icbf_expense', '5110'], // 44b76b3102
  ['payroll.approved.pension_employer', '5110'], // 44b76b3102
  ['payroll.approved.provision_bonus', '5205'], // 44b76b3102
  ['payroll.approved.provision_severance', '5205'], // 44b76b3102
  ['payroll.approved.provision_severance_interest', '5205'], // 44b76b3102
  ['payroll.approved.provision_vacation', '5205'], // 44b76b3102
  ['payroll.approved.reimbursable_receivable', '1355'], // 0c99920e54
  ['payroll.approved.withholdings', '2365'], // origin/develop (r8 H1)
  ['payroll.approved.sena_expense', '5110'], // 44b76b3102
  ['refund.completed.store_credit', '2335'], // b3868812b9
  ['saas_bad_debt.expense', '5295'], // 0c99920e54
  ['saas_revenue.revenue', '4135'], // origin/develop (r8 H6)
  ['withholding.late_absorbed.expense', '5315'], // 0c99920e54
];

/**
 * One balance that several mapping keys create and drain (receivables,
 * payables, customer advances, taxes payable…). The keys of a group resolve
 * the SAME account: the one of the canonical key (CONTRATO-CONTABLE §1, §4c).
 * Remapping any key of the group remaps the whole group, so a balance created
 * by one key is always drained by another key on the same account.
 *
 * The canonical key is the one that DRAINS the balance (the one a person
 * thinks of when remapping «where do my receivables live»), except where no
 * key drains it (INC / ICA payable: declared outside the engine), where it is
 * the key that creates it first.
 *
 * Evidence (auto-entry.service.ts):
 * - receivable: created by `invoice.validated` / `credit_sale.created`,
 *   drained by `payment.received`, `installment_payment.received`,
 *   `credit_note.accepted`, `ar.write_off`, the lodging folio settlement
 *   (`lodging.folio_settlement.receivable`) and the SaaS bad debt
 *   (`saas_bad_debt.receivable`, the platform's own receivable).
 * - payable: created by `expense.approved`, `purchase_order.received`,
 *   `dispatch_note.received`, `support_document.accepted`,
 *   `dispatch_route.settlement`; drained by `ap.payment`, `expense.paid`,
 *   `purchase_order.payment`, `ap.write_off`, `withholding.applied`.
 * - customer advances (2805) are THREE separate portfolios a merchant may
 *   keep in different auxiliaries, so one group per family: layaway (created
 *   by `layaway.payment`, drained by `layaway.completed` / `layaway.cancelled`),
 *   lodging (created by `lodging.folio_payment` / `lodging.deposit`, drained
 *   by `lodging.folio_settlement` / `lodging.deposit_retained`) and wallet
 *   (credited by `wallet.topup`, a store-credit refund, a layaway refund to
 *   wallet or a station deposit `service_deposit`; drained by `wallet.debit`). Inside a family the creating and
 *   draining keys resolve the same account.
 * - `settlement.approved.salaries_payable` creates the final-settlement
 *   liability that `settlement.paid.salaries_payable` drains.
 * - `saas_revenue.partner_payable` creates the partner commission payable
 *   that `saas_partner_payout.commissions_payable` drains.
 * - taxes: every `*.vat_payable` / `*.iva_payable` key creates (or, on a
 *   credit note or refund, reverses) the generated VAT that
 *   `vat.declaration.settled.iva_generated` drains at the declaration; the
 *   `*.iva_deductible` / `*.vat_deductible` keys do the same with the
 *   deductible VAT (`vat.declaration.settled.iva_deductible`). INC and ICA
 *   payable are created and reversed by the same sale events.
 * - `opening_balance.equity` is the counterpart of every opening (balance,
 *   receivables, payables); `inventory.initial_load.equity` follows it.
 * - `depreciation.monthly.accumulated_depreciation` accrues the accumulated
 *   depreciation that `disposal.fixed_asset.accumulated_depreciation` drains.
 *
 * NOT grouped on purpose (see the r14 inventory in the plan): keys that
 * create and drain the SAME key (tips, supplier advances, payroll payables
 * through `PAYROLL_DRAINED_PAYABLES`, provisions, service deposits, retained
 * withholdings), balances nobody drains by key (commissions, retention
 * payables, intercompany, EPS/AFP deducted in a settlement) and inventory
 * (the type of stock — merchandise, raw material, finished goods — may live
 * in different auxiliaries by design).
 */
export interface MappingBalanceGroup {
  id: string;
  /** The key whose row decides the account of the whole group. */
  canonical_key: string;
  /** Every OTHER key of the group (derived from the catalog). */
  member_keys: string[];
  /** Spanish noun phrase for merchant-facing copy («las <noun> <verbs>»). */
  noun: string;
  /** Spanish phrase: «se crean y se cobran» / «se crean y se pagan». */
  verbs: string;
}

/**
 * Members of a group: every catalog key ending in one of `suffixes` plus the
 * `explicit` keys (those that create or drain the balance with another name),
 * minus the canonical and the `except` keys.
 */
function groupMembers(
  canonical_key: string,
  rule: { suffixes?: string[]; explicit?: string[]; except?: string[] },
): string[] {
  const keys = new Set<string>(rule.explicit ?? []);
  for (const key of Object.keys(DEFAULT_ACCOUNT_MAPPINGS)) {
    if ((rule.suffixes ?? []).some((suffix) => key.endsWith(suffix))) keys.add(key);
  }
  keys.delete(canonical_key);
  for (const key of rule.except ?? []) keys.delete(key);
  return [...keys];
}

export const MAPPING_BALANCE_GROUPS: ReadonlyArray<MappingBalanceGroup> = [
  {
    id: 'receivable',
    canonical_key: 'payment.received.accounts_receivable',
    member_keys: groupMembers('payment.received.accounts_receivable', {
      suffixes: ['.accounts_receivable'],
      explicit: ['lodging.folio_settlement.receivable', 'saas_bad_debt.receivable'],
    }),
    noun: 'cuentas por cobrar',
    verbs: 'se crean y se cobran',
  },
  {
    id: 'payable',
    canonical_key: 'ap.payment.accounts_payable',
    member_keys: groupMembers('ap.payment.accounts_payable', {
      suffixes: ['.accounts_payable'],
    }),
    noun: 'cuentas por pagar',
    verbs: 'se crean y se pagan',
  },
  {
    id: 'customer_advance_layaway',
    canonical_key: 'layaway.completed.customer_advance',
    member_keys: groupMembers('layaway.completed.customer_advance', {
      explicit: ['layaway.payment.customer_advance', 'layaway.cancelled.advance'],
    }),
    noun: 'cuentas de anticipos del plan separé',
    verbs: 'se reciben y se aplican',
  },
  {
    id: 'customer_advance_lodging',
    canonical_key: 'lodging.folio_settlement.customer_advance',
    member_keys: groupMembers('lodging.folio_settlement.customer_advance', {
      explicit: [
        'lodging.folio_payment.customer_advance',
        'lodging.deposit.customer_advance',
        'lodging.deposit_retained.customer_advance',
      ],
    }),
    noun: 'cuentas de anticipos de alojamiento',
    verbs: 'se reciben y se aplican',
  },
  {
    id: 'customer_advance_wallet',
    canonical_key: 'wallet.debit.customer_advance',
    member_keys: groupMembers('wallet.debit.customer_advance', {
      explicit: [
        'wallet.topup.customer_advance',
        // L14: the station deposit is a wallet advance (created by
        // `service_deposit.received`, drained by `payment.received` with the
        // wallet method → `wallet.debit.customer_advance`, or refunded by
        // `service_deposit.refunded`): creating and draining resolve one account.
        'service_deposit.customer_advance',
        'refund.completed.store_credit',
        'layaway.cancelled.refund_wallet',
      ],
    }),
    noun: 'cuentas del saldo a favor en billetera',
    verbs: 'se recargan y se usan',
  },
  {
    id: 'settlement_payable',
    canonical_key: 'settlement.paid.salaries_payable',
    member_keys: groupMembers('settlement.paid.salaries_payable', {
      explicit: ['settlement.approved.salaries_payable'],
    }),
    noun: 'cuentas de liquidaciones por pagar',
    verbs: 'se causan y se pagan',
  },
  {
    id: 'partner_payable',
    canonical_key: 'saas_partner_payout.commissions_payable',
    member_keys: groupMembers('saas_partner_payout.commissions_payable', {
      explicit: ['saas_revenue.partner_payable'],
    }),
    noun: 'cuentas de comisiones de aliados por pagar',
    verbs: 'se causan y se pagan',
  },
  {
    id: 'vat_generated',
    canonical_key: 'vat.declaration.settled.iva_generated',
    member_keys: groupMembers('vat.declaration.settled.iva_generated', {
      suffixes: ['.vat_payable', '.iva_payable'],
      // The VAT payable TO THE DIAN (net of the declaration) is another balance.
      except: ['vat.declaration.settled.vat_payable'],
    }),
    noun: 'cuentas del IVA generado',
    verbs: 'se causan y se declaran',
  },
  {
    id: 'vat_deductible',
    canonical_key: 'vat.declaration.settled.iva_deductible',
    member_keys: groupMembers('vat.declaration.settled.iva_deductible', {
      suffixes: ['.iva_deductible', '.vat_deductible'],
    }),
    noun: 'cuentas del IVA descontable',
    verbs: 'se causan y se declaran',
  },
  {
    id: 'inc_payable',
    canonical_key: 'invoice.validated.inc_payable',
    member_keys: groupMembers('invoice.validated.inc_payable', {
      suffixes: ['.inc_payable'],
    }),
    noun: 'cuentas del impuesto al consumo por pagar',
    verbs: 'se causan y se reversan',
  },
  {
    id: 'ica_payable',
    canonical_key: 'invoice.validated.ica_payable',
    member_keys: groupMembers('invoice.validated.ica_payable', {
      suffixes: ['.ica_payable'],
    }),
    noun: 'cuentas del ICA por pagar',
    verbs: 'se causan y se reversan',
  },
  {
    id: 'accumulated_depreciation',
    canonical_key: 'disposal.fixed_asset.accumulated_depreciation',
    member_keys: groupMembers('disposal.fixed_asset.accumulated_depreciation', {
      explicit: ['depreciation.monthly.accumulated_depreciation'],
    }),
    noun: 'cuentas de depreciación acumulada',
    verbs: 'se causan y se dan de baja',
  },
  {
    // One opening account for the whole shop (Perla, 2026-12-23): the opening
    // balance, the opening receivables/payables and the initial stock load.
    id: 'opening_equity',
    canonical_key: 'opening_balance.equity',
    member_keys: groupMembers('opening_balance.equity', {
      explicit: ['inventory.initial_load.equity'],
    }),
    noun: 'cuentas de patrimonio de apertura',
    verbs: 'se abren y se cuadran',
  },
];

const BALANCE_GROUP_BY_KEY: ReadonlyMap<string, MappingBalanceGroup> = new Map(
  MAPPING_BALANCE_GROUPS.flatMap((g) =>
    [g.canonical_key, ...g.member_keys].map((key) => [key, g] as const),
  ),
);

/** Balance group a key belongs to (canonical or member), or null. */
export function mappingBalanceGroup(key: string): MappingBalanceGroup | null {
  return BALANCE_GROUP_BY_KEY.get(key) ?? null;
}

/** The key whose row decides the account of `key` (itself when ungrouped). */
export function canonicalMappingKey(key: string): string {
  return mappingBalanceGroup(key)?.canonical_key ?? key;
}

/**
 * Rows of one scope as the engine reads them: every member key takes the
 * canonical key's row, or the canonical default when the canonical has no row
 * (a member's own saved row is ignored). Rows of ungrouped keys pass through.
 */
export function deriveBalanceGroupRows<T extends { mapping_key: string; code: string; origin: 'system' | 'user' }>(
  rows: ReadonlyArray<T>,
): Array<{ mapping_key: string; code: string; origin: 'system' | 'user' }> {
  const by_key = new Map(rows.map((r) => [r.mapping_key, r]));
  const out: Array<{ mapping_key: string; code: string; origin: 'system' | 'user' }> =
    rows.filter((r) => !mappingBalanceGroup(r.mapping_key)).map((r) => ({
      mapping_key: r.mapping_key,
      code: r.code,
      origin: r.origin,
    }));
  for (const group of MAPPING_BALANCE_GROUPS) {
    const canonical = by_key.get(group.canonical_key);
    const code =
      canonical?.code ?? DEFAULT_ACCOUNT_MAPPINGS[group.canonical_key].code;
    const origin = canonical?.origin ?? 'system';
    for (const mapping_key of [group.canonical_key, ...group.member_keys]) {
      out.push({ mapping_key, code, origin });
    }
  }
  return out;
}
