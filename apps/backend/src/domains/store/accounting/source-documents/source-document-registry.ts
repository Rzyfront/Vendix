/**
 * FT1 · RT1.1 — Catálogo de documentos origen de los asientos.
 *
 * `accounting_entries.source_type` es polimórfico (eventos como
 * `invoice.validated` y entidades como `invoice`) y `source_id` apunta a una
 * tabla distinta según el tipo. Este catálogo traduce cada `source_type` que el
 * código emite a:
 *   - una etiqueta legible en español (nunca el valor interno), y
 *   - el documento de negocio al que pertenece (`document_type`), con la forma
 *     de llegar a él desde `source_id` (`via`) cuando no es el id directo.
 *
 * `source_type`/`source_id` no se modifican (DT-30): los automáticos
 * deduplican por ese par. La trazabilidad vive en `source_document_type`,
 * `source_document_id` y `source_reference` (M4).
 *
 * Un `source_type` emitido sin entrada aquí hace fallar
 * `source-document-registry.spec.ts`.
 */

export type SourceDocumentType =
  | 'invoice'
  | 'order'
  | 'payment'
  | 'expense'
  | 'purchase_order'
  | 'payroll_run'
  | 'payroll_settlement'
  | 'refund'
  | 'return_order'
  | 'fixed_asset'
  | 'inventory_adjustment';

/**
 * Cómo llegar del `source_id` al documento cuando no es su id directo.
 *  - depreciation_entry: `source_id` es `depreciation_entries.id` → activo fijo.
 *  - purchase_order_reception: `purchase_order_receptions.id` → orden de compra.
 *  - purchase_order_payment: `purchase_order_payments.id` → orden de compra
 *    (los asientos viejos sin `payment_id` guardaron el id de la orden: si no
 *    hay pago con ese id, se toma como id de la orden).
 */
export type SourceDocumentVia =
  | 'depreciation_entry'
  | 'purchase_order_reception'
  | 'purchase_order_payment';

export interface SourceTypeEntry {
  /** Etiqueta legible de la operación (español). */
  label: string;
  /** Documento enlazable, o null cuando la operación no tiene uno navegable. */
  document_type: SourceDocumentType | null;
  via?: SourceDocumentVia;
}

export interface SourceDocumentRoute {
  path: string;
  query_params?: Record<string, string>;
}

export interface SourceDocumentTypeDefinition {
  /** Nombre del tipo de documento, en español. */
  label: string;
  /** Se ofrece en el selector del asiento manual (RT1.5). */
  selectable: boolean;
  /** Ruta del panel de tienda; `link_id` es el id del documento navegable. */
  route: (link_id: number) => SourceDocumentRoute | null;
}

export const SOURCE_DOCUMENT_TYPES: Record<
  SourceDocumentType,
  SourceDocumentTypeDefinition
> = {
  invoice: {
    label: 'Factura',
    selectable: true,
    route: (id) => ({
      path: '/admin/invoicing/invoices',
      query_params: { invoiceId: String(id) },
    }),
  },
  order: {
    label: 'Orden',
    selectable: true,
    route: (id) => ({ path: `/admin/orders/${id}` }),
  },
  payment: {
    label: 'Pago',
    selectable: true,
    // El pago se ve dentro de su orden.
    route: (order_id) => ({ path: `/admin/orders/${order_id}` }),
  },
  expense: {
    label: 'Gasto',
    selectable: true,
    route: (id) => ({ path: '/admin/expenses', query_params: { expenseId: String(id) } }),
  },
  purchase_order: {
    label: 'Compra',
    selectable: true,
    route: (id) => ({ path: `/admin/orders/purchase-orders/${id}` }),
  },
  payroll_run: {
    label: 'Nómina',
    selectable: true,
    route: (id) => ({
      path: '/admin/payroll/runs',
      query_params: { run: String(id) },
    }),
  },
  payroll_settlement: {
    label: 'Liquidación',
    selectable: true,
    route: (id) => ({
      path: '/admin/payroll/settlements',
      query_params: { settlementId: String(id) },
    }),
  },
  refund: {
    label: 'Devolución',
    selectable: true,
    route: (order_id) => ({ path: `/admin/orders/${order_id}` }),
  },
  return_order: {
    label: 'Orden de devolución',
    selectable: true,
    route: (order_id) => ({ path: `/admin/orders/${order_id}` }),
  },
  fixed_asset: {
    label: 'Activo fijo',
    selectable: true,
    route: (id) => ({
      path: '/admin/accounting/fixed-assets',
      query_params: { assetId: String(id) },
    }),
  },
  inventory_adjustment: {
    label: 'Ajuste de inventario',
    selectable: true,
    route: (id) => ({
      path: '/admin/inventory/adjustments',
      query_params: { adjustmentId: String(id) },
    }),
  },
};

/** Etiqueta del documento según su variante (tipo de factura). */
export const INVOICE_TYPE_LABELS: Record<string, string> = {
  sales_invoice: 'Factura',
  export_invoice: 'Factura de exportación',
  purchase_invoice: 'Factura de compra',
  credit_note: 'Nota crédito',
  debit_note: 'Nota débito',
  support_document: 'Documento soporte',
  support_adjustment_note: 'Nota de ajuste a documento soporte',
  pos_equivalent_document: 'Documento equivalente POS',
  equivalent_adjustment_note: 'Nota de ajuste a documento equivalente',
};

const doc = (
  label: string,
  document_type: SourceDocumentType | null,
  via?: SourceDocumentVia,
): SourceTypeEntry => (via ? { label, document_type, via } : { label, document_type });

/** Todo `source_type` que el código escribe en `accounting_entries`. */
export const SOURCE_TYPE_CATALOG: Record<string, SourceTypeEntry> = {
  // Facturación electrónica
  'invoice.validated': doc('Factura', 'invoice'),
  invoice: doc('Factura', 'invoice'),
  'credit_note.accepted': doc('Nota crédito', 'invoice'),
  'support_document.accepted': doc('Documento soporte', 'invoice'),
  'withholding.applied': doc('Retención en factura', 'invoice'),
  'invoice.self_withholding': doc('Autorretención de factura', 'invoice'),
  'credit_note.self_withholding_reversal': doc('Reversa de autorretención (nota crédito)', 'invoice'),
  purchase_vat: doc('IVA de compra', 'invoice'),
  'lodging.folio_settlement': doc('Factura de hospedaje', 'invoice'),
  // Ventas y órdenes
  'order.completed': doc('Costo de venta', 'order'),
  'credit_sale.created': doc('Venta a crédito', 'order'),
  // Su source_id es el asiento que reversan; la orden va en source_document.
  'credit_sale.voided': doc('Venta a crédito cancelada', null),
  'credit_sale.voided_rest': doc('Venta a crédito cancelada (reembolso fallido)', null),
  // Su source_id es el evento del historial; la orden va en source_document.
  'credit_sale.reduced': doc('Producto cancelado de una venta a crédito', null),
  'credit_sale.interest': doc('Intereses de venta a crédito', 'order'),
  // Su source_id es el asiento de intereses que ajusta; la orden va en source_document.
  'credit_sale.interest_adjusted': doc('Ajuste de intereses de venta a crédito', null),
  'credit_sale.reinstated': doc('Venta a crédito reactivada', null),
  // Solo en la bandeja de fallos: el aviso falló antes de tener un asiento.
  'credit_sale.lifecycle': doc('Cancelación o reactivación de venta a crédito', 'order'),
  'lodging.folio_sale': doc('Venta de hospedaje', 'order'),
  'lodging.folio_sale_settlement': doc('Venta de hospedaje', 'order'),
  'order.zero_total_sale': doc('Venta sin cobro', 'order'),
  // Pagos
  'payment.received': doc('Pago', 'payment'),
  'payment.voided': doc('Pago anulado', 'payment'),
  // Su source_id es el evento del historial; la orden va en source_document.
  'payment.sale_corrected': doc('Abonos corregidos por un producto cancelado', null),
  'lodging.folio_payment': doc('Pago de hospedaje', 'payment'),
  installment_payment: doc('Abono a cuota', 'payment'),
  'installment_payment.unapplied': doc('Saldo a favor por pago en línea', 'payment'),
  // Su source_id es el pago (devuelto) o el abono de cartera (aplicado).
  'credit_surplus.returned': doc('Sobrante de pago en línea devuelto', 'payment'),
  'credit_surplus.applied': doc('Sobrante de pago en línea aplicado', null),
  installment_withholding: doc('Retención en abono', 'payment'),
  commission: doc('Comisión de pago', 'payment'),
  // Devoluciones
  'refund.completed': doc('Devolución', 'refund'),
  'refund.restocked': doc('Costo de lo devuelto', 'refund'),
  'refund.interest': doc('Intereses devueltos', 'refund'),
  'refund.reclassification': doc('Devolución', 'refund'),
  'refund.discounted': doc('Devolución que quedó como descuento', 'refund'),
  'refund.self_withholding_reversal': doc('Reversa de autorretención (reembolso)', 'refund'),
  'return_order.refund': doc('Devolución', 'return_order'),
  'return_order.reclassification': doc('Devolución', 'return_order'),
  'return_order.self_withholding_reversal': doc('Reversa de autorretención (devolución)', 'return_order'),
  // Gastos
  'expense.approved': doc('Gasto', 'expense'),
  'expense.paid': doc('Pago de gasto', 'expense'),
  'expense.refunded': doc('Reintegro de gasto', 'expense'),
  'expense.cancelled': doc('Gasto anulado', 'expense'),
  // Compras
  'purchase_order.received': doc('Recepción de compra', 'purchase_order', 'purchase_order_reception'),
  'purchase_order.advance_reclass': doc('Anticipo de compra', 'purchase_order', 'purchase_order_reception'),
  'purchase_order.payment': doc('Pago de compra', 'purchase_order', 'purchase_order_payment'),
  'purchase_order.advance_payment': doc('Anticipo de compra', 'purchase_order', 'purchase_order_payment'),
  // Nómina
  'payroll.approved': doc('Nómina', 'payroll_run'),
  // Su source_id es la causación anulada que reemplaza; la nómina va en source_document.
  'payroll.reapproved': doc('Nómina', null),
  'payroll.paid': doc('Pago de nómina', 'payroll_run'),
  // Sin documento navegable; `source_id` del pago = employee_advance_payments.id.
  'employee_advance.delivered': doc('Anticipo a empleado', null),
  'employee_advance.payment': doc('Pago de anticipo de empleado', null),
  'employee_advance.cancelled': doc('Anticipo a empleado cancelado', null),
  // En el mapa de tipos de asiento; sin documento navegable propio.
  payroll_item: doc('Nómina', null),
  'settlement.approved': doc('Liquidación', 'payroll_settlement'),
  'settlement.paid': doc('Pago de liquidación', 'payroll_settlement'),
  // Activos fijos
  'depreciation.monthly': doc('Depreciación', 'fixed_asset'),
  'depreciation.period': doc('Depreciación', 'fixed_asset', 'depreciation_entry'),
  'disposal.fixed_asset': doc('Baja de activo fijo', 'fixed_asset'),
  // Inventario
  'inventory.adjusted': doc('Ajuste de inventario', 'inventory_adjustment'),
  // Operaciones sin documento navegable (se muestran con su etiqueta).
  'financial_account.payment_revenue': doc('Cuenta financiera', null),
  'financial_account.payment_receivable': doc('Cuenta financiera', null),
  'order_item.restocked': doc('Costo de lo devuelto', null),
  // Su source_id es el evento del historial de la cancelación por unidades.
  'order_item.restocked_units': doc('Costo de lo devuelto', null),
  'order_item.prepared_disposition': doc('Disposición de preparado', null),
  'order_item.prepared_disposition_partial': doc('Disposición parcial de preparado', null),
  // Su source_id es el renglón del reembolso (`refund_items.id`).
  'order_item.refund_dish_disposition': doc('Costo de plato devuelto', null),
  'production.completed': doc('Producción', null),
  'production.sale_cogs': doc('Costo de producción vendida', null),
  'production.sale_waste': doc('Merma de producción', null),
  'kitchen.fired': doc('Comanda de cocina', null),
  'scheduled_order.produced': doc('Pedido programado', null),
  purchase_vat_contribution: doc('IVA de compra', null),
  'layaway.payment': doc('Abono a plan separe', null),
  'layaway.completed': doc('Plan separe', null),
  'layaway.cancelled': doc('Plan separe anulado', null),
  'lodging.reservation_payment': doc('Pago de reserva', null),
  'lodging.reservation_payment_retained': doc('Pago de reserva retenido', null),
  'lodging.deposit': doc('Depósito de hospedaje', null),
  'lodging.deposit_retained': doc('Depósito de hospedaje retenido', null),
  'service_deposit.received': doc('Depósito de servicio', null),
  'service_deposit.refunded': doc('Depósito de servicio devuelto', null),
  'withholding.late_absorbed': doc('Retención asumida', null),
  cash_register_opened: doc('Apertura de caja', null),
  cash_register_closed: doc('Cierre de caja', null),
  cash_register_movement: doc('Movimiento de caja', null),
  ar_write_off: doc('Castigo de cartera', null),
  // u3-21 (Q23 = B): abono registrado en Cartera; `source_id` = ar_payments.id.
  ar_payment: doc('Pago de cartera (CxC)', null),
  ap_payment: doc('Pago a proveedor', null),
  ap_write_off: doc('Castigo de cuenta por pagar', null),
  stock_transfer: doc('Traslado de inventario', null),
  'intercompany_transfer.shipped': doc('Traslado entre empresas', null),
  'intercompany_transfer.received': doc('Traslado entre empresas', null),
  // QUI-1452 — `source_id` = stock_transfer_events.id.
  'stock_transfer.lost': doc('Pérdida en traslado', null),
  'stock_transfer.loss_charged': doc('Pérdida en traslado', null),
  'stock_transfer.loss_assumed': doc('Pérdida en traslado', null),
  'stock_transfer.recovered': doc('Mercancía recuperada de un traslado', null),
  'stock_transfer.recovery_charged': doc('Mercancía recuperada de un traslado', null),
  'stock_transfer.recovery_received': doc('Mercancía recuperada de un traslado', null),
  'dispatch_note.delivered': doc('Remisión', null),
  'dispatch_note.received': doc('Remisión', null),
  'return_decision.delivered': doc('Reposición sin cobro', null),
  'return_decision.returned': doc('Producto devuelto', null),
  'dispatch_note.void': doc('Remisión anulada', null),
  'dispatch_route.closed': doc('Ruta de despacho', null),
  'dispatch_route.settlement': doc('Liquidación de ruta', null),
  'customer_advance.carried_out': doc('Anticipo trasladado entre libros', null),
  'customer_advance.carried_in': doc('Anticipo trasladado entre libros', null),
  'credit_surplus.carried_out': doc('Anticipo trasladado entre libros', null),
  'credit_surplus.carried_in': doc('Anticipo trasladado entre libros', null),
  'wallet.carried_out': doc('Anticipo trasladado entre libros', null),
  'wallet.carried_in': doc('Anticipo trasladado entre libros', null),
  'lodging.carried_out': doc('Anticipo trasladado entre libros', 'order'),
  'lodging.carried_in': doc('Anticipo trasladado entre libros', 'order'),
  'settlement.carried_out': doc('Prestaciones trasladadas entre libros', 'payroll_settlement'),
  'settlement.carried_in': doc('Prestaciones trasladadas entre libros', 'payroll_settlement'),
  // `source_id` = employee_advance_payments.id del descuento en nómina.
  'advance_deduction.carried_out': doc('Anticipo a empleado trasladado entre libros', null),
  'advance_deduction.carried_in': doc('Anticipo a empleado trasladado entre libros', null),
  // El de una nómina aprobada de nuevo: `source_id` = el traslado anulado que reemplaza.
  'advance_deduction.recarried_out': doc('Anticipo a empleado trasladado entre libros', null),
  'advance_deduction.recarried_in': doc('Anticipo a empleado trasladado entre libros', null),
  'supplier_advance.carried_out': doc('Anticipo de compra trasladado entre libros', 'purchase_order', 'purchase_order_reception'),
  'supplier_advance.carried_in': doc('Anticipo de compra trasladado entre libros', 'purchase_order', 'purchase_order_reception'),
  'purchase_payment.carried_out': doc('Deuda con proveedor trasladada entre libros', 'purchase_order', 'purchase_order_payment'),
  'purchase_payment.carried_in': doc('Deuda con proveedor trasladada entre libros', 'purchase_order', 'purchase_order_payment'),
  'ap_payment.carried_out': doc('Deuda con proveedor trasladada entre libros', null),
  'ap_payment.carried_in': doc('Deuda con proveedor trasladada entre libros', null),
  'ap_write_off.carried_out': doc('Deuda con proveedor trasladada entre libros', null),
  'ap_write_off.carried_in': doc('Deuda con proveedor trasladada entre libros', null),
  // QUI-1499 — `source_id` = wallet_transactions.id. Los `wallet.*` son los de antes (wallets.id).
  'wallet_transaction.credited': doc('Billetera', null),
  'wallet_transaction.debited': doc('Billetera', null),
  'wallet.credited': doc('Billetera', null),
  'wallet.debited': doc('Billetera', null),
  // QUI-1492 — `source_id` = loyalty_rewards.id.
  'loyalty.credit_granted': doc('Premio en saldo a favor', null),
  'loyalty.credit_reverted': doc('Premio en saldo a favor retirado', null),
  'platform_invoice.payment_received': doc('Pago de la plataforma', null),
  'platform_invoice.payment_refunded': doc('Pago de la plataforma devuelto', null),
  'vendor_support_document.approved': doc('Documento soporte', null),
  'vendor_support_document.paid': doc('Pago de documento soporte', null),
  'vendor_support_document.voided': doc('Documento soporte anulado', null),
  'vendor_support_document.payment_voided': doc('Pago de documento soporte anulado', null),
  'vendor_support_document.adjusted': doc('Nota de ajuste a documento soporte', null),
  saas_refund: doc('Plataforma', null),
  saas_bad_debt: doc('Plataforma', null),
  saas_partner_payout: doc('Plataforma', null),
  saas_subscription_expense: doc('Plataforma', null),
  saas_revenue: doc('Plataforma', null),
  vat_declaration: doc('Liquidación de IVA', null),
  vat_declaration_correction: doc('Corrección de IVA', null),
  vat_declaration_reversal: doc('Reversión de IVA', null),
  manual_journal_entry: doc('Manual', null),
  manual_opening: doc('Manual', null),
  manual_closing: doc('Manual', null),
  // Importador universal (§6.1). `import_opening` es solo el balance.
  import_opening: doc('Saldos iniciales (importación)', null),
  import_opening_receivable: doc('Cartera de apertura', null),
  import_opening_payable: doc('Cartera de apertura', null),
  import_opening_wallet: doc('Saldo a favor de apertura', null),
  import_opening_layaway: doc('Plan separe de apertura', null),
  import_journal: doc('Asiento importado', null),
  // Conciliación bancaria (QUI-1330)
  bank_reconciliation: doc('Ajuste de conciliación bancaria', null),
  'bank_reconciliation.rounding': doc('Redondeo de conciliación bancaria', null),
};

/** `source_type` de un asiento escrito por una persona, sin documento. */
export const MANUAL_SOURCE_TYPE = 'manual_journal_entry';

/**
 * «Apertura» y «Cierre» escritos a mano (QUI-1420). La base no los tiene en
 * `accounting_entry_type_enum`: se guardan como `manual` con esta marca en
 * `source_type`, y se leen y filtran con su nombre.
 */
export const MANUAL_ENTRY_MARKS: Readonly<Record<string, string>> = {
  opening: 'manual_opening',
  closing: 'manual_closing',
};

/** Todas las marcas de un asiento escrito por una persona. */
export const MANUAL_SOURCE_TYPES: readonly string[] = [
  MANUAL_SOURCE_TYPE,
  ...Object.values(MANUAL_ENTRY_MARKS),
];

/** Tipo que se guarda en la base para el tipo que eligió la persona. */
export const storedEntryType = (entry_type: string): string =>
  entry_type in MANUAL_ENTRY_MARKS ? 'manual' : entry_type;

/** Tipo que ve la persona, según lo guardado. */
export function visibleEntryType(entry_type: string, source_type?: string | null): string {
  if (entry_type !== 'manual' || !source_type) return entry_type;
  const marked = Object.entries(MANUAL_ENTRY_MARKS).find(([, mark]) => mark === source_type);
  return marked ? marked[0] : entry_type;
}

/** `source_type` de las reversiones genéricas: `source_id` = asiento original. */
export const REVERSAL_SOURCE_TYPE = 'reversal';

/** Etiquetas en español de los tipos de asiento: el enum de la base y los marcados (RT1.2). */
export const ENTRY_TYPE_LABELS: Record<string, string> = {
  manual: 'Manual',
  auto_invoice: 'Venta',
  auto_payment: 'Pago',
  auto_expense: 'Gasto',
  auto_payroll: 'Nómina',
  auto_inventory: 'Inventario',
  auto_purchase: 'Compra',
  auto_return: 'Devolución',
  adjustment: 'Ajuste',
  auto_installment_payment: 'Abono a cuota',
  auto_depreciation: 'Depreciación',
  opening: 'Apertura',
  closing: 'Cierre',
};

export const ENTRY_STATUS_LABELS: Record<string, string> = {
  draft: 'Borrador',
  posted: 'Contabilizado',
  voided: 'Anulado',
};

export function getSourceTypeEntry(
  source_type: string | null | undefined,
): SourceTypeEntry | null {
  if (!source_type) return null;
  return SOURCE_TYPE_CATALOG[source_type] ?? null;
}

/** `source_type` del catálogo cuyo documento es `document_type`. */
export function sourceTypesForDocument(
  document_type: SourceDocumentType,
): { direct: string[]; via: Partial<Record<SourceDocumentVia, string[]>> } {
  const direct: string[] = [];
  const via: Partial<Record<SourceDocumentVia, string[]>> = {};
  for (const [source_type, entry] of Object.entries(SOURCE_TYPE_CATALOG)) {
    if (entry.document_type !== document_type) continue;
    if (entry.via) {
      (via[entry.via] ??= []).push(source_type);
      // purchase_order_payment también guardó el id de la orden (fallback).
      if (entry.via === 'purchase_order_payment') direct.push(source_type);
    } else {
      direct.push(source_type);
    }
  }
  return { direct, via };
}

export function isSourceDocumentType(value: unknown): value is SourceDocumentType {
  return typeof value === 'string' && value in SOURCE_DOCUMENT_TYPES;
}

/** Tipos del catálogo con documento (para el filtro «Sin documento origen»). */
export const CATALOG_SOURCE_TYPES = Object.keys(SOURCE_TYPE_CATALOG);

/** Tipos del catálogo que apuntan a un documento (sin `source_id` no se resuelven). */
export const CATALOG_DOCUMENT_SOURCE_TYPES = Object.entries(SOURCE_TYPE_CATALOG)
  .filter(([, entry]) => entry.document_type)
  .map(([source_type]) => source_type);
