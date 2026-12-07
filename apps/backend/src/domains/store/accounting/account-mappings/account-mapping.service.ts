import {
  Inject,
  Injectable,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';

export const DEFAULT_ACCOUNT_MAPPINGS: Record<
  string,
  { code: string; description: string }
> = {
  'invoice.validated.accounts_receivable': {
    code: '1305',
    description: 'Cuentas por Cobrar',
  },
  'invoice.validated.revenue': { code: '4135', description: 'Ingresos' },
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
    code: '2408',
    description: 'IVA por Pagar',
  },
  'payment.received.cash': { code: '1105', description: 'Caja/Banco' },
  'payment.received.accounts_receivable': {
    code: '1305',
    description: 'Cuentas por Cobrar',
  },
  'payment.received.revenue': {
    code: '4135',
    description: 'Ingresos por Ventas (venta directa sin factura)',
  },
  'expense.approved.expense': { code: '5195', description: 'Gastos Diversos' },
  'expense.approved.accounts_payable': {
    code: '2205',
    description: 'Proveedores',
  },
  'expense.paid.accounts_payable': { code: '2205', description: 'Proveedores' },
  'expense.paid.cash': { code: '1105', description: 'Caja/Banco' },
  'expense.refunded.accounts_payable': {
    code: '2205',
    description: 'Proveedores (Reversión)',
  },
  'expense.refunded.cash': {
    code: '1105',
    description: 'Caja/Banco (Reembolso)',
  },
  'expense.refunded.expense': {
    code: '5195',
    description: 'Gastos Diversos (Reversión)',
  },
  'expense.cancelled.accounts_payable': {
    code: '2205',
    description: 'Proveedores (Cancelación)',
  },
  'expense.cancelled.expense': {
    code: '5195',
    description: 'Gastos Diversos (Cancelación)',
  },
  'payroll.approved.payroll_expense': {
    code: '5105',
    description: 'Gastos de Personal',
  },
  'payroll.approved.social_security': {
    // 5105 (Gastos de Personal), NO 5110 (Honorarios). Los aportes patronales
    // de seguridad social son gasto de personal; 5110 es "Honorarios" —
    // clasificación errónea (Decreto 2650). Alineado con el seed espejo.
    code: '5105',
    description: 'Seguridad Social',
  },
  // Cost center: Administrative
  'payroll.approved.payroll_expense.administrative': {
    code: '5105',
    description: 'Gastos de Personal (Administrativo)',
  },
  'payroll.approved.social_security.administrative': {
    code: '5105',
    description: 'Seguridad Social (Administrativo)',
  },
  // Cost center: Operational (Mano de Obra Directa - Costo)
  'payroll.approved.payroll_expense.operational': {
    code: '7205',
    description: 'Mano de Obra Directa (Operacional)',
  },
  'payroll.approved.social_security.operational': {
    code: '7205',
    description: 'Seguridad Social M.O.D. (Operacional)',
  },
  // Cost center: Sales (Gastos de Personal - Ventas)
  'payroll.approved.payroll_expense.sales': {
    code: '5205',
    description: 'Gastos de Personal (Ventas)',
  },
  'payroll.approved.social_security.sales': {
    code: '5205',
    description: 'Seguridad Social (Ventas)',
  },
  'payroll.approved.salaries_payable': {
    code: '2505',
    description: 'Salarios por Pagar',
  },
  'payroll.approved.health_payable': { code: '2370', description: 'EPS' },
  'payroll.approved.pension_payable': { code: '2380', description: 'Pension' },
  'payroll.approved.withholdings': { code: '2365', description: 'Retenciones' },
  // B1: segregación de retefuente laboral en 236505 (child of 2365).
  // El resto de retenciones distintas a retención en la fuente laboral se
  // sigue acreditando a la cuenta 2365 genérica vía `payroll.approved.withholdings`.
  'payroll.approved.labor_withholding': {
    code: '236505',
    description: 'Retención en la Fuente - Laboral',
  },
  'payroll.paid.salaries_payable': {
    code: '2505',
    description: 'Salarios por Pagar',
  },
  // Drenaje de aportes al pagar la nómina: 2370 (EPS/ARL/SENA/ICBF/CCF) y 2380
  // (pensión). Débitos del asiento de pago contra banco.
  'payroll.paid.health_social_payable': {
    code: '2370',
    description: 'Aportes EPS/Parafiscales por Pagar',
  },
  'payroll.paid.pension_social_payable': {
    code: '2380',
    description: 'Aportes Pensión por Pagar',
  },
  'payroll.paid.bank': { code: '1110', description: 'Banco' },
  'order.completed.cogs': { code: '6135', description: 'Costo de Ventas' },
  'order.completed.inventory': { code: '1435', description: 'Inventario' },
  // Remisiones bidireccionales (Fase 4). Reutilizan las mismas cuentas PUC que
  // order.completed / purchase_order.received; separadas por mapping key para
  // permitir override por tienda sin tocar los flujos existentes.
  'dispatch_note.delivered.cogs': {
    code: '6135',
    description: 'Costo de ventas (remisión)',
  },
  'dispatch_note.delivered.inventory': {
    code: '1435',
    description: 'Inventario (remisión entregada)',
  },
  'dispatch_note.received.inventory': {
    code: '1435',
    description: 'Inventario (recepción remisión)',
  },
  'dispatch_note.received.accounts_payable': {
    code: '2205',
    description: 'Proveedores (recepción remisión)',
  },
  'dispatch_note.return.inventory': {
    code: '1435',
    description: 'Inventario (devolución de cliente)',
  },
  'dispatch_note.return.cogs': {
    code: '6135',
    description: 'Reversa costo de ventas (devolución)',
  },
  'refund.completed.revenue': {
    code: '4135',
    description: 'Ingresos (reversa)',
  },
  'refund.completed.cash': { code: '1105', description: 'Caja/Banco' },
  // REFUND OVERHAUL — per-method credit-side routing (plan docs/plans/refund-modal-overhaul.md
  // step 5 / 8). Each refund_method credits a different PUC account based on where the
  // money actually moves: original_payment + bank_transfer → 1110 Bancos (processor /
  // bank); store_credit → 2335 Wallet Pasivo (customer credit liability, not cash).
  // 'refund.completed.cash' remains the fallback for cash refunds (1105).
  'refund.completed.original_payment': {
    code: '1110',
    description: 'Bancos (reversa processor)',
  },
  'refund.completed.bank_transfer': {
    code: '1110',
    description: 'Bancos (bank transfer)',
  },
  'refund.completed.store_credit': {
    code: '2805',
    description: 'Anticipos de clientes (customer credit — wallet pasivo)',
  },
  'purchase_order.received.inventory': {
    code: '1435',
    description: 'Inventario',
  },
  'purchase_order.received.accounts_payable': {
    code: '2205',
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
    code: '5195',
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
    code: '2365',
    description: 'Retenciones por pagar',
  },
  'support_document.accepted.accounts_payable': {
    code: '2205',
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
    code: '2205',
    description: 'Proveedores (complemento IVA compra)',
  },
  // Purchase order payments
  'purchase_order.payment.accounts_payable': {
    code: '2205',
    description: 'Proveedores (pago OC)',
  },
  'purchase_order.payment.cash_bank': {
    code: '1110',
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
  'inventory.adjusted.inventory': { code: '1435', description: 'Inventario' },
  'inventory.initial_load.equity': {
    code: '3105',
    description: 'Capital suscrito y pagado (carga inicial de inventario)',
  },
  'inventory.adjusted.shrinkage': {
    code: '5295',
    description: 'Faltantes de Inventario',
  },
  // Fired prepared dishes already credited inventory at kitchen fire.
  // Cancellation waste only reclassifies that item's booked COGS.
  'order_item.prepared_waste.shrinkage': {
    code: '5295',
    description: 'Merma de plato preparado',
  },
  'order_item.prepared_reuse.inventory': {
    code: '1435',
    description: 'Reuso de insumos de plato preparado',
  },
  'order_item.prepared_disposition.cogs': {
    code: '6135',
    description: 'Reclasificación costo de cocina',
  },
  // Restaurant Suite Fase C — sub-recipe batch production.
  // Produccion is a value transfer between inventory buckets: DR 1435
  // (finished good received) / CR 1435 (ingredient stock consumed).
  // Two keys so a custom PUC override (e.g. 1435 vs 1420 vs 1430) can be
  // applied independently for debit/credit if the org splits sub-inventory.
  'production.completed.finished_goods': {
    code: '1435',
    description: 'Inventario de productos terminados (producción)',
  },
  'production.completed.ingredient_consumed': {
    code: '1435',
    description: 'Inventario de insumos consumidos (producción)',
  },
  // Restaurant Suite Fase D — fire-to-kitchen COGS.
  // Fired items get their inventory consumed at the moment of fire (not
  // at sale/payment). Same COGS-vs-inventory shape as order.completed but
  // with a distinct source_type to keep audit lines independent.
  'kitchen.fired.cogs': {
    code: '6135',
    description: 'Costo de Ventas (fire-to-kitchen)',
  },
  'kitchen.fired.inventory': {
    code: '1435',
    description: 'Inventario (fire-to-kitchen)',
  },
  // Phase 1: IVA on direct POS sales
  'payment.received.bank': {
    code: '1110',
    description: 'Banco (Transferencia/Tarjeta)',
  },
  'payment.received.vat_payable': {
    code: '2408',
    description: 'IVA por Pagar (venta directa)',
  },
  // Phase 1: Credit sales
  'credit_sale.created.accounts_receivable': {
    code: '1305',
    description: 'Cuentas por Cobrar (venta a crédito)',
  },
  'credit_sale.created.revenue': {
    code: '4135',
    description: 'Ingresos por Ventas (venta a crédito)',
  },
  'credit_sale.created.vat_payable': {
    code: '2408',
    description: 'IVA por Pagar (venta a crédito)',
  },
  // Phase 1: Refund VAT reversal
  'refund.completed.vat_payable': {
    code: '2408',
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
    code: '2436',
    description: 'Impuesto al Consumo por Pagar (factura)',
  },
  'invoice.validated.ica_payable': {
    code: '2412',
    description: 'ICA por Pagar (factura)',
  },
  'payment.received.iva_payable': {
    code: '240802',
    description: 'IVA Generado por Ventas (venta directa)',
  },
  'payment.received.inc_payable': {
    code: '2436',
    description: 'Impuesto al Consumo por Pagar (venta directa)',
  },
  'payment.received.ica_payable': {
    code: '2412',
    description: 'ICA por Pagar (venta directa)',
  },
  'credit_sale.created.iva_payable': {
    code: '240802',
    description: 'IVA Generado por Ventas (venta a crédito)',
  },
  'credit_sale.created.inc_payable': {
    code: '2436',
    description: 'Impuesto al Consumo por Pagar (venta a crédito)',
  },
  'credit_sale.created.ica_payable': {
    code: '2412',
    description: 'ICA por Pagar (venta a crédito)',
  },
  'refund.completed.iva_payable': {
    code: '240802',
    description: 'IVA Generado por Ventas (reversa devolución)',
  },
  'refund.completed.inc_payable': {
    code: '2436',
    description: 'Impuesto al Consumo por Pagar (reversa devolución)',
  },
  'refund.completed.ica_payable': {
    code: '2412',
    description: 'ICA por Pagar (reversa devolución)',
  },
  // Credit notes (nota crédito aceptada por DIAN) — reversa espejo de la venta:
  // DR devoluciones (4175), DR pasivo de cada impuesto, CR cartera (1305).
  // Keys propias (no reusa invoice.validated.*) para permitir override
  // independiente de las cuentas de devolución.
  'credit_note.accepted.sales_returns': {
    code: '4175',
    description: 'Devoluciones en Ventas (nota crédito)',
  },
  'credit_note.accepted.iva_payable': {
    code: '240802',
    description: 'IVA Generado por Ventas (reversa nota crédito)',
  },
  'credit_note.accepted.inc_payable': {
    code: '2436',
    description: 'Impuesto al Consumo por Pagar (reversa nota crédito)',
  },
  'credit_note.accepted.ica_payable': {
    code: '2412',
    description: 'ICA por Pagar (reversa nota crédito)',
  },
  'credit_note.accepted.accounts_receivable': {
    code: '1305',
    description: 'Cuentas por Cobrar (reversa nota crédito)',
  },
  // NC sobre venta POS ya cobrada y sin refund: el dinero sigue en caja; se
  // debe al cliente hasta que refund.completed lo pague (cruza este pasivo).
  'credit_note.accepted.customer_refund_payable': {
    code: '2805',
    description: 'Saldo a favor del cliente (nota crédito sin reembolso)',
  },
  // Phase 2: Sales discounts (POS coupons, manual discounts)
  'payment.received.sales_discount': {
    code: '4175',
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
    code: '4175',
    description: 'Descuentos en Ventas (Crédito)',
  },
  // Hotelería (H3.4) — payment of an open guest folio before its invoice:
  // received as a customer advance, never as revenue (the folio invoice
  // recognizes the sale and crosses the advance).
  'lodging.folio_payment.cash': {
    code: '1105',
    description: 'Caja (pago de folio hotelero)',
  },
  'lodging.folio_payment.bank': {
    code: '1110',
    description: 'Banco (pago de folio hotelero)',
  },
  'lodging.folio_payment.customer_advance': {
    code: '2805',
    description: 'Anticipos de Clientes (folio hotelero)',
  },
  // Hotelería (H3.5) — reservation deposit: a customer advance (D3), applied
  // to the folio or retained as the cancellation / no-show penalty.
  'lodging.deposit.cash': {
    code: '1105',
    description: 'Caja (depósito de reserva)',
  },
  'lodging.deposit.bank': {
    code: '1110',
    description: 'Banco (depósito de reserva)',
  },
  'lodging.deposit.customer_advance': {
    code: '2805',
    description: 'Anticipos de Clientes (depósito de reserva)',
  },
  // Estaciones — anticipo consumible: anticipo de cliente en la billetera,
  // aplicado a la cuenta, devuelto o dejado como saldo a favor.
  'service_deposit.cash': {
    code: '1105',
    description: 'Caja (anticipo de estación)',
  },
  'service_deposit.bank': {
    code: '1110',
    description: 'Banco (anticipo de estación)',
  },
  'service_deposit.customer_advance': {
    code: '2805',
    description: 'Anticipos de Clientes (anticipo de estación)',
  },
  'service_deposit.refund_cash': {
    code: '1105',
    description: 'Caja (devolución de anticipo de estación)',
  },
  'service_deposit.refund_bank': {
    code: '1110',
    description: 'Banco (devolución de anticipo de estación)',
  },
  'lodging.deposit_retained.customer_advance': {
    code: '2805',
    description: 'Anticipos de Clientes (depósito retenido)',
  },
  'lodging.deposit_retained.penalty_income': {
    code: '4295',
    description: 'Ingresos Diversos (penalidad de reserva)',
  },
  // Hotelería (H3.7) — the folio invoice crosses the advance (payments and
  // applied deposit) against the receivable it booked.
  'lodging.folio_settlement.customer_advance': {
    code: '2805',
    description: 'Anticipos de Clientes (cruce con la factura del folio)',
  },
  'lodging.folio_settlement.receivable': {
    code: '1305',
    description: 'Clientes (factura del folio hotelero)',
  },
  // Layaway (Plan Separé)
  'layaway.payment.cash': {
    code: '1105',
    description: 'Caja (pago cuota separé)',
  },
  'layaway.payment.bank': {
    code: '1110',
    description: 'Banco (pago cuota separé)',
  },
  'layaway.payment.customer_advance': {
    code: '2805',
    description: 'Anticipos de Clientes (separé)',
  },
  'layaway.completed.customer_advance': {
    code: '2805',
    description: 'Anticipos de Clientes (separé completado)',
  },
  'layaway.completed.revenue': {
    code: '4135',
    description: 'Ingresos por Ventas (separé completado)',
  },
  // Layaway cancellation — reverse the customer advance (2805): refund the
  // returned cash/bank and recognize any retained cancellation fee as income.
  'layaway.cancelled.advance': {
    code: '2805',
    description: 'Anticipos de Clientes (reversa separé cancelado)',
  },
  'layaway.cancelled.refund': {
    code: '1105',
    description: 'Caja/Banco (devolución separé cancelado)',
  },
  // QUI-893 B2 — the refund credit follows the method the cashier picked:
  // transfer/card leave the bank, a wallet refund stays as customer balance.
  'layaway.cancelled.refund_bank': {
    code: '1110',
    description: 'Bancos (devolución separé cancelado por transferencia/tarjeta)',
  },
  'layaway.cancelled.refund_wallet': {
    code: '2805',
    description: 'Anticipos de clientes (devolución separé a la billetera)',
  },
  'layaway.cancelled.forfeit_income': {
    code: '4295',
    description: 'Otros Ingresos (penalización separé cancelado)',
  },
  // Fixed Assets - Depreciation
  'depreciation.monthly.depreciation_expense': {
    code: '5199',
    description: 'Gasto por Depreciación',
  },
  'depreciation.monthly.accumulated_depreciation': {
    code: '1592',
    description: 'Depreciación Acumulada',
  },
  // Fixed Assets - Disposal
  'disposal.fixed_asset.asset_cost': {
    code: '1520',
    description: 'Propiedad Planta y Equipo',
  },
  'disposal.fixed_asset.accumulated_depreciation': {
    code: '1592',
    description: 'Depreciación Acumulada (baja)',
  },
  'disposal.fixed_asset.loss': {
    code: '5310',
    description: 'Pérdida en Baja de Activos',
  },
  'disposal.fixed_asset.gain': {
    code: '4245',
    description: 'Utilidad en Venta de Activos',
  },
  'disposal.fixed_asset.cash': {
    code: '1105',
    description: 'Caja (venta activo)',
  },
  // Withholding Tax (Retención en la Fuente)
  'withholding.applied.expense': {
    code: '5195',
    description: 'Gasto / Compra (base retención)',
  },
  'withholding.applied.withholding_payable': {
    code: '2365',
    description: 'Retención en la Fuente por Pagar',
  },
  'withholding.applied.accounts_payable': {
    code: '2205',
    description: 'Proveedores (neto después de retención)',
  },
  // R9 · DT-76 — retención tardía de una compra ya pagada que la empresa
  // asume: gasto propio contra el pasivo con la DIAN (2365xx por tipo).
  'withholding.late_absorbed.expense': {
    code: '5315',
    description: 'Retención asumida (gasto no deducible)',
  },
  // Withholding ENGINE (Block B) — dual-role routing by withholding_type.
  // practiced (retenedor, tenant buys → liability credit): 2365/2367/2368.
  //   The generic retefuente default is 236525 (Compras); per-concept
  //   `withholding_concepts.account_code` overrides it (e.g. 236515 honorarios,
  //   236520 servicios, 236530 arriendos).
  // suffered (retenido, tenant sells → asset debit): 1355xx.
  'withholding.practiced.retefuente_payable': {
    code: '236525',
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
  'settlement.approved.severance': {
    code: '2510',
    description: 'Cesantías Consolidadas por Pagar (drenaje liquidación)',
  },
  'settlement.approved.severance_interest': {
    code: '2515',
    description: 'Intereses sobre Cesantías por Pagar (drenaje liquidación)',
  },
  'settlement.approved.bonus': {
    code: '2520',
    description: 'Prima de Servicios por Pagar (drenaje liquidación)',
  },
  'settlement.approved.vacation': {
    code: '2525',
    description: 'Vacaciones Consolidadas por Pagar (drenaje liquidación)',
  },
  // Exceso de liquidación sobre lo provisionado (bajo-provisión) → GASTO 5105,
  // para no dejar el pasivo de provisión 25xx en negativo.
  'settlement.approved.provision_shortfall': {
    code: '5105',
    description: 'Gastos de Personal - Exceso Liquidación sobre Provisión',
  },
  'settlement.approved.pending_salary': {
    code: '5105',
    description: 'Gastos de Personal - Salario Pendiente (causación)',
  },
  'settlement.approved.indemnification': {
    code: '5105',
    description: 'Gastos de Personal - Indemnización (causación)',
  },
  'settlement.approved.salaries_payable': {
    code: '2505',
    description: 'Salarios por Pagar (causación liquidación)',
  },
  'settlement.paid.severance': {
    code: '2610',
    description: 'Cesantías Consolidadas',
  },
  'settlement.paid.severance_interest': {
    code: '2615',
    description: 'Intereses sobre Cesantías',
  },
  'settlement.paid.bonus': {
    code: '2620',
    description: 'Prima de Servicios por Pagar',
  },
  'settlement.paid.vacation': {
    code: '2625',
    description: 'Vacaciones por Pagar',
  },
  'settlement.paid.pending_salary': {
    code: '5105',
    description: 'Gastos de Personal (Salario Pendiente)',
  },
  'settlement.paid.indemnification': {
    code: '5105',
    description: 'Gastos de Personal (Indemnización)',
  },
  'settlement.paid.social_deductions': {
    code: '2370',
    description: 'Retenciones y Aportes de Nómina',
  },
  'settlement.paid.bank': {
    code: '1110',
    description: 'Bancos (Pago Liquidación)',
  },
  // Devengo: el pago SOLO drena el pasivo laboral 2505 causado en approved.
  'settlement.paid.salaries_payable': {
    code: '2505',
    description: 'Salarios por Pagar (drenaje pago liquidación)',
  },
  // Wompi Gateway (Nequi, PSE, Tarjetas locales, Bancolombia)
  'payment.received.wompi': {
    code: '1110',
    description: 'Banco (Wompi - Nequi/PSE/Tarjeta)',
  },
  // Accounts Receivable - Write-off (Castigo de Cartera)
  'ar.write_off.bad_debt': {
    code: '5199',
    description: 'Provisión Cartera Dudosa',
  },
  'ar.write_off.accounts_receivable': {
    code: '1305',
    description: 'Cuentas por Cobrar (castigo)',
  },
  // Wallet Interna (Anticipos de Clientes)
  'wallet.topup.customer_advance': {
    code: '2805',
    description: 'Anticipos de Clientes (Wallet)',
  },
  'wallet.topup.cash_bank': {
    code: '1105',
    description: 'Caja (recarga wallet)',
  },
  'wallet.debit.customer_advance': {
    code: '2805',
    description: 'Anticipos de Clientes (uso wallet)',
  },
  'wallet.debit.revenue': {
    code: '4135',
    description: 'Ingresos por Ventas (pago con wallet)',
  },
  // Accounts Payable (CxP)
  'ap.payment.accounts_payable': {
    code: '2205',
    description: 'Proveedores (pago CxP)',
  },
  'ap.payment.cash_bank': {
    code: '1110',
    description: 'Banco (pago a proveedor)',
  },
  'ap.write_off.accounts_payable': {
    code: '2205',
    description: 'Proveedores (castigo CxP)',
  },
  'ap.write_off.other_income': {
    code: '4295',
    description: 'Otros Ingresos (castigo CxP a favor)',
  },
  // Stock Transfers
  'stock_transfer.completed.inventory_origin': {
    code: '1435',
    description: 'Inventario (tienda origen)',
  },
  'stock_transfer.completed.inventory_destination': {
    code: '1435',
    description: 'Inventario (tienda destino)',
  },
  'intercompany_transfer.shipped.receivable': {
    code: '1365',
    description: 'Cuentas por cobrar a vinculados',
  },
  'intercompany_transfer.shipped.inventory': {
    code: '1435',
    description: 'Inventario transferido a vinculada',
  },
  'intercompany_transfer.received.inventory': {
    code: '1435',
    description: 'Inventario recibido de vinculada',
  },
  'intercompany_transfer.received.payable': {
    code: '2355',
    description: 'Cuentas por pagar a vinculados',
  },
  // Comisiones (Pasarelas de Pago)
  'commission.calculated.expense': {
    code: '5295',
    description: 'Gastos Diversos - Comisiones',
  },
  'commission.calculated.payable': {
    code: '2335',
    description: 'Costos y Gastos por Pagar - Comisiones',
  },
  // Nómina individual — gastos de nómina (débitos)
  'payroll.approved.transport_subsidy': {
    code: '5105',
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
    code: '2510',
    description: 'Cesantías Consolidadas por Pagar',
  },
  'payroll.approved.severance_interest_payable': {
    code: '2515',
    description: 'Intereses sobre Cesantías por Pagar',
  },
  'payroll.approved.vacation_payable': {
    code: '2525',
    description: 'Vacaciones Consolidadas por Pagar',
  },
  'payroll.approved.bonus_payable': {
    code: '2520',
    description: 'Prima de Servicios por Pagar',
  },
  // Reembolsables de incapacidad/licencia (EPS día 3+ / ARL) → CxC 1355.
  'payroll.approved.reimbursable_receivable': {
    code: '1355',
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
    code: '5205',
    description: 'Aportes SENA (Ventas)',
  },
  'payroll.approved.sena_expense.operational': {
    code: '7205',
    description: 'Aportes SENA (Operativo)',
  },
  'payroll.approved.icbf_expense.administrative': {
    code: '510575',
    description: 'Aportes ICBF (Admin)',
  },
  'payroll.approved.icbf_expense.sales': {
    code: '5205',
    description: 'Aportes ICBF (Ventas)',
  },
  'payroll.approved.icbf_expense.operational': {
    code: '7205',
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
    code: '7205',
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
    code: '2370',
    description: 'EPS Empleador por Pagar',
  },
  'payroll.approved.pension_employer_payable': {
    code: '2380',
    description: 'AFP Empleador por Pagar',
  },
  'payroll.approved.arl_payable': {
    code: '2370',
    description: 'ARL por Pagar',
  },
  'payroll.approved.sena_payable': {
    code: '2370',
    description: 'SENA por Pagar',
  },
  'payroll.approved.icbf_payable': {
    code: '2370',
    description: 'ICBF por Pagar',
  },
  'payroll.approved.compensation_fund_payable': {
    code: '2370',
    description: 'Caja Compensación por Pagar',
  },
  'payroll.approved.advance_deduction': {
    code: '1450',
    description: 'Descuento Anticipos Empleados',
  },
  // Cash Register
  'cash_register.opened.cash': { code: '1105', description: 'Caja (apertura)' },
  'cash_register.opened.cash_base': {
    code: '1110',
    description: 'Banco/Fondo base (apertura)',
  },
  'cash_register.closed.cash': { code: '1105', description: 'Caja (cierre)' },
  'cash_register.closed.bank': {
    code: '1110',
    description: 'Banco (cierre/consignación)',
  },
  'cash_register.closed.surplus': {
    code: '4295',
    description: 'Sobrante de caja',
  },
  'cash_register.closed.shortage': {
    code: '5295',
    description: 'Faltante de caja',
  },
  // Dispatch routes (planillas DSD) — cash variance reconciliation at close.
  // Recaudo y retenciones por parada ya se contabilizan vía payment.received;
  // aquí SOLO se reconoce el sobrante/faltante de efectivo del conductor.
  'dispatch_route.closed.cash': {
    code: '1105',
    description: 'Caja (cuadre planilla de ruta)',
  },
  'dispatch_route.closed.surplus': {
    code: '4295',
    description: 'Otros Ingresos (sobrante de ruta)',
  },
  'dispatch_route.closed.shortage_receivable': {
    code: '1365',
    description: 'Cuentas por Cobrar a Trabajadores (faltante de ruta, conductor)',
  },
  // Plan Despacho Economía — FASE 5 paso 17. Costo del transportador al
  // liquidar la ruta. DR 523550 (gross), CR 2205→banco (pago neto).
  'dispatch_route.settlement.transport_cost': {
    code: '523550',
    description: 'Servicio de Transporte (costo de la ruta)',
  },
  'dispatch_route.settlement.accounts_payable': {
    code: '2205',
    description: 'Proveedores (transportador por pagar)',
  },
  'cash_register.movement.cash': {
    code: '1105',
    description: 'Caja (movimiento manual)',
  },
  'cash_register.movement.other': {
    code: '2805',
    description: 'Otros (movimiento manual caja)',
  },
  // SaaS Refund (RNC-MF-3) — Reversa del ingreso cuando Vendix devuelve dinero a un tenant
  'saas_refund.revenue': {
    code: '4175',
    description: 'Devoluciones en Ventas (SaaS refund)',
  },
  'saas_refund.cash_bank': {
    code: '1110',
    description: 'Bancos (reembolso SaaS)',
  },
  // SaaS Payment Failed (RNC-MF-3) — Provisión de incobrable cuando un cobro Wompi falla
  'saas_bad_debt.expense': {
    code: '5295',
    description: 'Gasto Incobrable SaaS',
  },
  'saas_bad_debt.receivable': {
    code: '1305',
    description: 'Cuentas por Cobrar SaaS (provisión incobrable)',
  },
  // Partner Payout Paid (RNC-MF-3) — Pago de batch de comisiones a partner
  'saas_partner_payout.commissions_payable': {
    code: '2335',
    description: 'CxP Comisiones Partners',
  },
  'saas_partner_payout.cash_bank': {
    code: '1110',
    description: 'Bancos (pago comisiones partner)',
  },
  // SaaS Subscription (RNC-31) — Store-cliente side: gasto admin del cliente
  'saas_subscription_expense.expense': {
    code: '5135',
    description: 'Gasto suscripción SaaS Vendix (cliente)',
  },
  'saas_subscription_expense.cash_bank': {
    code: '1110',
    description: 'Pago a Vendix (suscripción) — banco del cliente',
  },
  // SaaS Subscription (RNC-31) — Platform side: ingreso Vendix + partner payable
  'saas_revenue.cash_bank': {
    code: '1110',
    description: 'Bancos (cobro suscripción SaaS — plataforma Vendix)',
  },
  'saas_revenue.revenue': {
    code: '4135',
    description: 'Ingreso suscripción SaaS (plataforma Vendix)',
  },
  'saas_revenue.partner_payable': {
    code: '2335',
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
 * Human label for the *event* half of a mapping key (everything before the
 * account role). `DEFAULT_ACCOUNT_MAPPINGS[key].description` already names the
 * account role, so `label = MAPPING_EVENT_LABELS[event] + ' · ' + description`
 * reproduces the label format the frontend used to hardcode.
 *
 * Adding a mapping key with a new event prefix only requires one entry here;
 * anything missing degrades to the raw prefix instead of breaking the catalog.
 */
/**
 * Whether the account a mapping points to can take the automatic entry, read
 * up front so the screen flags broken rows before anyone edits them. Same
 * three failures `assertAccountsUsableForMapping` rejects on save (QUI-1112),
 * in the same order: missing from the entity's PUC, inactive, grouping.
 */
export type MappingAccountStatus =
  | 'ok'
  | 'missing'
  | 'inactive'
  | 'not_postable';

export function mappingAccountStatus(
  account?: { is_active: boolean; accepts_entries: boolean } | null,
): MappingAccountStatus {
  if (!account) return 'missing';
  if (!account.is_active) return 'inactive';
  if (!account.accepts_entries) return 'not_postable';
  return 'ok';
}

const MAPPED_ACCOUNT_SELECT = {
  id: true,
  code: true,
  name: true,
  is_active: true,
  accepts_entries: true,
} as const;

interface ResolvedMappingAccount {
  account_code: string;
  account_id: number;
  description: string;
  account_status: MappingAccountStatus;
}

export const MAPPING_EVENT_LABELS: Record<string, string> = {
  'ap.payment': 'Pago de CxP',
  'ap.write_off': 'Castigo de CxP',
  'ar.write_off': 'Castigo de cartera (CxC)',
  'cash_register.closed': 'Cierre de caja',
  'cash_register.movement': 'Movimiento de caja',
  'cash_register.opened': 'Apertura de caja',
  'commission.calculated': 'Comisión calculada',
  'credit_note.accepted': 'Nota crédito aceptada',
  'credit_sale.created': 'Venta a crédito',
  'depreciation.monthly': 'Depreciación mensual',
  'dispatch_note.delivered': 'Remisión entregada',
  'dispatch_note.received': 'Remisión recibida',
  'dispatch_note.return': 'Remisión devuelta',
  'dispatch_route.closed': 'Cierre de planilla de ruta',
  'dispatch_route.settlement': 'Cuadre de planilla de ruta',
  'disposal.fixed_asset': 'Baja de activo fijo',
  'expense.approved': 'Gasto aprobado',
  'expense.cancelled': 'Gasto cancelado',
  'expense.paid': 'Gasto pagado',
  'expense.refunded': 'Gasto reembolsado',
  'intercompany_transfer.received': 'Transferencia intercompany recibida',
  'intercompany_transfer.shipped': 'Transferencia intercompany enviada',
  'inventory.adjusted': 'Ajuste de inventario',
  'invoice.validated': 'Factura validada',
  'kitchen.fired': 'Fired a cocina',
  'layaway.cancelled': 'Plan separe cancelado',
  'layaway.completed': 'Plan separe completado',
  'layaway.payment': 'Pago plan separe',
  'lodging.folio_payment': 'Pago de folio hotelero',
  'lodging.folio_settlement': 'Cruce de anticipos de factura de folio hotelero',
  'lodging.folio_sale': 'Venta de folio hotelero sin factura electrónica',
  'lodging.folio_sale_settlement': 'Cruce de anticipos de venta de folio hotelero',
  'lodging.deposit': 'Depósito de reserva hotelera',
  'lodging.deposit_retained': 'Penalidad retenida del depósito',
  'service_deposit.received': 'Anticipo de estación recibido',
  'service_deposit.refunded': 'Anticipo de estación devuelto',
  'lodging.reservation_payment_retained': 'Penalidad retenida del pago en línea',
  'order.completed': 'Orden completada',
  'order_item.prepared_waste': 'Merma de plato preparado',
  'order_item.prepared_reuse': 'Reuso de insumos de plato preparado',
  'order_item.prepared_disposition': 'Reclasificación de plato preparado',
  'payment.received': 'Pago recibido',
  'payroll.approved': 'Nómina aprobada',
  'payroll.paid': 'Nómina pagada',
  'production.completed': 'Producción completada',
  'purchase.vat_recognized': 'IVA descontable de compra (POP)',
  'purchase_order.payment': 'Pago orden de compra',
  'purchase_order.received': 'Orden de compra recibida',
  'refund.completed': 'Reembolso completado',
  saas_bad_debt: 'Cartera incobrable SaaS',
  saas_partner_payout: 'Pago comisión partner SaaS',
  saas_refund: 'Reembolso suscripción SaaS',
  saas_revenue: 'Ingreso suscripción SaaS',
  saas_subscription_expense: 'Gasto suscripción SaaS',
  'settlement.approved': 'Liquidación aprobada',
  'settlement.paid': 'Liquidación pagada',
  'stock_transfer.completed': 'Transferencia de stock',
  'support_document.accepted': 'Documento soporte aceptado',
  'vat.declaration': 'Declaración de IVA',
  'wallet.debit': 'Uso de wallet',
  'wallet.topup': 'Recarga de wallet',
  'withholding.applied': 'Retención aplicada',
  'withholding.late_absorbed': 'Retención tardía asumida',
  'withholding.practiced': 'Retención practicada',
  'withholding.suffered': 'Retención sufrida',
};

/** One row of the mapping-key catalog served to the frontend. */
export interface MappingKeyCatalogEntry {
  key: string;
  label: string;
  /** Event half of the key (`invoice.validated`), for grouping in the UI. */
  event: string;
  /** Account role half of the key (`accounts_receivable`). */
  role: string;
  /** PUC code the default cascade falls back to. */
  default_code: string;
  /** Raw account description from `DEFAULT_ACCOUNT_MAPPINGS`. */
  description: string;
}

/** Splits `invoice.validated.accounts_receivable` into event + role. */
function splitMappingKey(key: string): { event: string; role: string } {
  const parts = key.split('.');
  if (parts.length >= 3) {
    return { event: parts.slice(0, 2).join('.'), role: parts.slice(2).join('.') };
  }
  return { event: parts[0], role: parts.slice(1).join('.') };
}

/**
 * Canonical catalog of every mapping key the accounting engine understands.
 *
 * This is the single source of truth. The frontend used to re-declare a
 * partial copy of it (and drifted: 234 keys here vs 179 there), so it is now
 * exposed over HTTP instead of being duplicated.
 */
export function buildMappingKeyCatalog(): MappingKeyCatalogEntry[] {
  return Object.entries(DEFAULT_ACCOUNT_MAPPINGS).map(([key, def]) => {
    const { event, role } = splitMappingKey(key);
    const eventLabel = MAPPING_EVENT_LABELS[event] ?? event;
    return {
      key,
      label: `${eventLabel} · ${def.description}`,
      event,
      role,
      default_code: def.code,
      description: def.description,
    };
  });
}

@Injectable()
export class AccountMappingService {
  private readonly logger = new Logger(AccountMappingService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly fiscalScopeService: FiscalScopeService,
  ) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  private async invalidateCache(
    org_id: number,
    store_id?: number,
  ): Promise<void> {
    const pattern = `acctmap:${org_id}:${store_id || 'org'}:*`;
    const keys = await this.redis.keys(pattern);
    if (keys.length > 0) {
      await this.redis.del(...keys);
    }
    if (store_id) {
      const orgKeys = await this.redis.keys(`acctmap:${org_id}:org:*`);
      if (orgKeys.length > 0) {
        await this.redis.del(...orgKeys);
      }
    }
  }

  private async resolveEffectiveMappingStoreId(
    org_id: number,
    store_id?: number,
  ): Promise<number | undefined> {
    const fiscalScope =
      await this.fiscalScopeService.requireFiscalScope(org_id);
    if (fiscalScope === 'ORGANIZATION') {
      return undefined;
    }

    const contextStoreId = RequestContextService.getStoreId();
    const requestedStoreId = store_id ?? contextStoreId;
    if (requestedStoreId) {
      const store = await this.prisma.withoutScope().stores.findFirst({
        where: {
          id: requestedStoreId,
          organization_id: org_id,
          is_active: true,
        },
        select: { id: true },
      });
      if (!store) {
        throw new BadRequestException(
          'La tienda elegida no pertenece a esta organización.',
        );
      }
      return store.id;
    }

    const stores = await this.prisma.withoutScope().stores.findMany({
      where: { organization_id: org_id, is_active: true },
      select: { id: true },
      take: 2,
    });
    if (stores.length === 1) return stores[0].id;

    throw new BadRequestException(
      'Elige la tienda: con contabilidad por tienda, los mapeos se configuran para cada una.',
    );
  }

  /**
   * Get a single mapping with cascade resolution:
   * 1. Store override (if store_id provided)
   * 2. Org base (store_id = null)
   * 3. Fallback to DEFAULT_ACCOUNT_MAPPINGS
   */
  async getMapping(
    org_id: number,
    mapping_key: string,
    store_id?: number,
  ): Promise<{
    account_code: string;
    account_id?: number;
    source: 'store' | 'organization' | 'default';
  } | null> {
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );
    const cacheKey = `acctmap:${org_id}:${effective_store_id || 'org'}:${mapping_key}`;
    const cached = await this.cache.get<{
      account_code: string;
      account_id?: number;
      source: 'store' | 'organization' | 'default';
    }>(cacheKey);
    if (cached) return cached;

    const base_client = this.prisma.withoutScope();

    let result: {
      account_code: string;
      account_id?: number;
      source: 'store' | 'organization' | 'default';
    } | null = null;

    // 1. Check store override
    if (effective_store_id) {
      const store_mapping =
        await base_client.accounting_account_mappings.findFirst({
          where: {
            organization_id: org_id,
            store_id: effective_store_id,
            mapping_key: mapping_key,
            is_active: true,
          },
          include: { account: { select: { id: true, code: true } } },
        });

      if (store_mapping) {
        result = {
          account_code: store_mapping.account.code,
          account_id: store_mapping.account.id,
          source: 'store',
        };
      }
    }

    // 2. Check org base (store_id = null)
    if (!result && !effective_store_id) {
      const org_mapping =
        await base_client.accounting_account_mappings.findFirst({
          where: {
            organization_id: org_id,
            store_id: null,
            mapping_key: mapping_key,
            is_active: true,
          },
          include: { account: { select: { id: true, code: true } } },
        });

      if (org_mapping) {
        result = {
          account_code: org_mapping.account.code,
          account_id: org_mapping.account.id,
          source: 'organization',
        };
      }
    }

    // 3. Fallback to defaults
    if (!result) {
      const default_mapping = DEFAULT_ACCOUNT_MAPPINGS[mapping_key];
      if (!default_mapping) {
        this.logger.debug(`Mapping key '${mapping_key}' not found, skipping`);
        return null;
      }

      result = {
        account_code: default_mapping.code,
        source: 'default',
      };
    }

    if (result) {
      await this.cache.set(cacheKey, result, 300_000);
    }

    return result;
  }

  /**
   * List all mappings (merge store overrides + org base + defaults) with source indicator.
   * If prefix provided, filter by mapping_key starting with prefix.
   */
  async getMappings(
    org_id: number,
    prefix?: string,
    store_id?: number,
  ): Promise<
    Array<{
      mapping_key: string;
      account_code: string;
      account_id?: number;
      description: string;
      source: 'store' | 'organization' | 'default';
      account_status: MappingAccountStatus;
    }>
  > {
    const base_client = this.prisma.withoutScope();
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );

    // Fetch org-level mappings only when they are the current fiscal source of
    // truth. In fiscal STORE mode, store mappings fall back directly to
    // defaults instead of inheriting stale org-level mappings.
    const org_mappings = effective_store_id
      ? []
      : await base_client.accounting_account_mappings.findMany({
          where: {
            organization_id: org_id,
            store_id: null,
            is_active: true,
            ...(prefix && { mapping_key: { startsWith: prefix } }),
          },
          include: { account: { select: MAPPED_ACCOUNT_SELECT } },
        });

    // Fetch store-level mappings if store_id provided
    let store_mappings: typeof org_mappings = [];
    if (effective_store_id) {
      store_mappings = await base_client.accounting_account_mappings.findMany({
        where: {
          organization_id: org_id,
          store_id: effective_store_id,
          is_active: true,
          ...(prefix && { mapping_key: { startsWith: prefix } }),
        },
        include: { account: { select: MAPPED_ACCOUNT_SELECT } },
      });
    }

    // Build org map
    const org_map = new Map<string, ResolvedMappingAccount>();
    for (const m of org_mappings) {
      org_map.set(m.mapping_key, {
        account_code: m.account.code,
        account_id: m.account.id,
        description: m.account.name,
        account_status: mappingAccountStatus(m.account),
      });
    }

    // Build store map
    const store_map = new Map<string, ResolvedMappingAccount>();
    for (const m of store_mappings) {
      store_map.set(m.mapping_key, {
        account_code: m.account.code,
        account_id: m.account.id,
        description: m.account.name,
        account_status: mappingAccountStatus(m.account),
      });
    }

    // Merge: iterate all default keys and resolve with cascade
    const all_keys = Object.keys(DEFAULT_ACCOUNT_MAPPINGS).filter(
      (key) => !prefix || key.startsWith(prefix),
    );

    // Resolve account_id for the `default` cascade branch in a single query.
    // Without this, `default` entries return `account_code` but no `account_id`,
    // which breaks the frontend mapping selector (it binds by numeric id).
    //
    // We scope the lookup to the accounting_entity that the cascade would
    // target if the user actually persisted a default value. This matches
    // ORG vs STORE operating_scope behavior in `chart_of_accounts`.
    const default_account_by_code = new Map<
      string,
      { id: number; is_active: boolean; accepts_entries: boolean }
    >();
    try {
      const accountingEntity =
        await this.fiscalScopeService.resolveAccountingEntityForFiscal({
          organization_id: org_id,
          store_id: effective_store_id ?? null,
        });

      const default_codes = Array.from(
        new Set(all_keys.map((key) => DEFAULT_ACCOUNT_MAPPINGS[key].code)),
      );

      if (default_codes.length > 0) {
        const default_accounts = await base_client.chart_of_accounts.findMany({
          where: {
            accounting_entity_id: accountingEntity.id,
            code: { in: default_codes },
          },
          select: {
            id: true,
            code: true,
            is_active: true,
            accepts_entries: true,
          },
        });

        for (const acc of default_accounts) {
          default_account_by_code.set(acc.code, acc);
        }
      }
    } catch (err) {
      // If accounting entity is not yet materialised (e.g. wizard still in
      // progress before COA seed), fall back to undefined `account_id` on
      // default entries — the frontend tolerates that.
      this.logger.debug(
        `Could not prefetch default chart_of_accounts ids for org=${org_id} store=${effective_store_id ?? 'org'}: ${(err as Error).message}`,
      );
    }

    const result = all_keys.map((mapping_key) => {
      // Store override takes priority
      if (store_map.has(mapping_key)) {
        const store_entry = store_map.get(mapping_key)!;
        return {
          mapping_key,
          account_code: store_entry.account_code,
          account_id: store_entry.account_id,
          description: store_entry.description,
          source: 'store' as const,
          account_status: store_entry.account_status,
        };
      }

      // Then org base
      if (org_map.has(mapping_key)) {
        const org_entry = org_map.get(mapping_key)!;
        return {
          mapping_key,
          account_code: org_entry.account_code,
          account_id: org_entry.account_id,
          description: org_entry.description,
          source: 'organization' as const,
          account_status: org_entry.account_status,
        };
      }

      // Fallback to default — resolve account_id from prefetched map when the
      // PUC code already exists in chart_of_accounts; otherwise leave it
      // undefined (frontend will handle missing id).
      const default_entry = DEFAULT_ACCOUNT_MAPPINGS[mapping_key];
      const default_account = default_account_by_code.get(default_entry.code);
      return {
        mapping_key,
        account_code: default_entry.code,
        account_id: default_account?.id,
        description: default_entry.description,
        source: 'default' as const,
        account_status: mappingAccountStatus(default_account),
      };
    });

    return result;
  }

  /**
   * Create or update a single mapping.
   * Validates mapping_key exists in DEFAULT_ACCOUNT_MAPPINGS.
   * Validates account_id exists in chart_of_accounts.
   */
  async upsertMapping(
    org_id: number,
    mapping_key: string,
    account_id: number,
    store_id?: number,
  ) {
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );
    const accountingEntity =
      await this.fiscalScopeService.resolveAccountingEntityForFiscal({
        organization_id: org_id,
        store_id: effective_store_id ?? null,
      });
    // Validate mapping_key
    if (!DEFAULT_ACCOUNT_MAPPINGS[mapping_key]) {
      throw new VendixHttpException(
        ErrorCodes.ACC_MAPPING_002,
        `El concepto «${mapping_key}» no existe en el catálogo de mapeos.`,
      );
    }

    // QUI-1112: the account must exist in this entity's PUC, be active and
    // accept entries — otherwise the automatic entries would fail (or post to
    // a grouping account) the next time the event fires.
    await this.assertAccountsUsableForMapping(accountingEntity.id, [
      { mapping_key, account_id },
    ]);

    const base_client = this.prisma.withoutScope();

    // Use findFirst + create/update to handle nullable store_id safely
    // (PostgreSQL treats NULLs as distinct in unique constraints)
    const existing = await base_client.accounting_account_mappings.findFirst({
      where: {
        organization_id: org_id,
        store_id: effective_store_id ?? null,
        mapping_key: mapping_key,
      },
    });

    let result;
    if (existing) {
      result = await base_client.accounting_account_mappings.update({
        where: { id: existing.id },
        data: {
          account_id: account_id,
          is_active: true,
          updated_at: new Date(),
        },
      });
    } else {
      result = await base_client.accounting_account_mappings.create({
        data: {
          organization_id: org_id,
          store_id: effective_store_id ?? null,
          mapping_key: mapping_key,
          account_id: account_id,
        },
      });
    }

    await this.invalidateCache(org_id, effective_store_id);

    return result;
  }

  /**
   * QUI-1112 (FQ7): a mapping decides which account every automatic entry of
   * its event posts to, so it is rejected *before* saving when the account is
   * missing from the entity's PUC, inactive, or a grouping account that does
   * not accept entries. The message names the concept and the account code
   * (never internal ids) so the accountant knows which row to fix.
   */
  private async assertAccountsUsableForMapping(
    accounting_entity_id: number,
    mappings: Array<{ mapping_key: string; account_id: number }>,
  ): Promise<void> {
    const account_ids = [...new Set(mappings.map((m) => Number(m.account_id)))];
    const accounts: Array<{
      id: number;
      code: string;
      name: string;
      is_active: boolean;
      accepts_entries: boolean;
    }> = await this.prisma.chart_of_accounts.findMany({
      where: { id: { in: account_ids }, accounting_entity_id },
      select: {
        id: true,
        code: true,
        name: true,
        is_active: true,
        accepts_entries: true,
      },
    });
    const by_id = new Map(accounts.map((a) => [a.id, a]));
    const conceptLabel = (key: string) => {
      const def = DEFAULT_ACCOUNT_MAPPINGS[key];
      if (!def) return key;
      const { event } = splitMappingKey(key);
      return `${MAPPING_EVENT_LABELS[event] ?? event} · ${def.description}`;
    };

    const problems: string[] = [];
    for (const m of mappings) {
      const account = by_id.get(Number(m.account_id));
      const concept = conceptLabel(m.mapping_key);
      if (!account) {
        problems.push(
          `«${concept}»: la cuenta elegida no existe en el plan de cuentas de esta contabilidad`,
        );
      } else if (!account.is_active) {
        problems.push(
          `«${concept}»: la cuenta ${account.code} ${account.name} está inactiva`,
        );
      } else if (!account.accepts_entries) {
        problems.push(
          `«${concept}»: la cuenta ${account.code} ${account.name} es de agrupación y no acepta movimientos`,
        );
      }
    }

    if (problems.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.ACC_MAPPING_001,
        `No se guardó ningún cambio. ${problems.join('; ')}. Elige una cuenta auxiliar activa del plan de cuentas.`,
      );
    }
  }

  /**
   * Bulk create/update mappings.
   */
  async bulkUpsertMappings(
    org_id: number,
    mappings: Array<{ mapping_key: string; account_id: number }>,
    store_id?: number,
  ) {
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );
    const accountingEntity =
      await this.fiscalScopeService.resolveAccountingEntityForFiscal({
        organization_id: org_id,
        store_id: effective_store_id ?? null,
      });
    // Validate all mapping_keys
    const invalid_keys = mappings.filter(
      (m) => !DEFAULT_ACCOUNT_MAPPINGS[m.mapping_key],
    );
    if (invalid_keys.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.ACC_MAPPING_002,
        `Estos conceptos no existen en el catálogo de mapeos: ${invalid_keys.map((k) => k.mapping_key).join(', ')}.`,
      );
    }

    // QUI-1112: every account must exist in this entity's PUC, be active and
    // accept entries. Nothing is written when one of them fails.
    await this.assertAccountsUsableForMapping(accountingEntity.id, mappings);

    const base_client = this.prisma.withoutScope();

    // Fetch existing mappings for this org/store combination
    const existing_mappings =
      await base_client.accounting_account_mappings.findMany({
        where: {
          organization_id: org_id,
          store_id: effective_store_id ?? null,
          mapping_key: { in: mappings.map((m) => m.mapping_key) },
        },
      });

    const existing_map = new Map(
      existing_mappings.map((m) => [m.mapping_key, m]),
    );

    // Execute creates and updates in a transaction
    const operations = mappings.map((m) => {
      const existing = existing_map.get(m.mapping_key);
      if (existing) {
        return base_client.accounting_account_mappings.update({
          where: { id: existing.id },
          data: {
            account_id: m.account_id,
            is_active: true,
            updated_at: new Date(),
          },
        });
      }
      return base_client.accounting_account_mappings.create({
        data: {
          organization_id: org_id,
          store_id: effective_store_id ?? null,
          mapping_key: m.mapping_key,
          account_id: m.account_id,
        },
      });
    });

    const results = await base_client.$transaction(operations);

    await this.invalidateCache(org_id, effective_store_id);

    return results;
  }

  /**
   * Delete custom mappings (all for org, or just store-level overrides).
   */
  async resetToDefaults(org_id: number, store_id?: number) {
    const base_client = this.prisma.withoutScope();
    const effective_store_id = await this.resolveEffectiveMappingStoreId(
      org_id,
      store_id,
    );

    if (effective_store_id) {
      // Delete only store-level overrides
      await base_client.accounting_account_mappings.deleteMany({
        where: {
          organization_id: org_id,
          store_id: effective_store_id,
        },
      });
    } else {
      // Delete the current organization-level mapping source of truth.
      await base_client.accounting_account_mappings.deleteMany({
        where: {
          organization_id: org_id,
          store_id: null,
        },
      });
    }

    await this.invalidateCache(org_id, effective_store_id);
  }
}
