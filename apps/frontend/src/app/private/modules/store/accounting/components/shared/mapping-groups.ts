import { IconName } from '../../../../../../shared/components/icon/icons.registry';

/**
 * Flows (groups) of the account-mapping concepts, by `mapping_key` prefix.
 * Shared by the store and organization mapping screens so both group, filter
 * and label the concepts the same way.
 */
export interface MappingGroupDefinition {
  key: string;
  label: string;
  icon: IconName;
  prefixes: string[];
}

export const MAPPING_GROUP_DEFINITIONS: MappingGroupDefinition[] = [
  {
    key: 'invoicing',
    label: 'Facturación',
    icon: 'file-text',
    prefixes: ['invoice.validated.'],
  },
  {
    key: 'payments',
    label: 'Pagos',
    icon: 'credit-card',
    prefixes: ['payment.received.'],
  },
  {
    key: 'expenses',
    label: 'Gastos',
    icon: 'trending-down',
    prefixes: [
      'expense.approved.',
      'expense.paid.',
      'expense.cancelled.',
      'expense.refunded.',
    ],
  },
  {
    key: 'payroll',
    label: 'Nómina',
    icon: 'users',
    prefixes: ['payroll.approved.', 'payroll.paid.'],
  },
  {
    key: 'credit_sales',
    label: 'Ventas a Crédito',
    icon: 'file-plus',
    prefixes: [
      'credit_sale.created.',
      'credit_note.accepted.',
      // r7 H6: cuotas de ventas a crédito (abono a la cartera).
      'installment_payment.',
    ],
  },
  {
    key: 'inventory',
    label: 'Inventario',
    icon: 'package',
    prefixes: [
      'order.completed.',
      'refund.completed.',
      'purchase_order.received.',
      'support_document.accepted.',
      'purchase.vat_recognized.',
      'purchase_order.payment.',
      'inventory.adjusted.',
      'inventory.initial_load.',
      'dispatch_note.',
    ],
  },
  {
    key: 'lodging',
    label: 'Hotelería',
    icon: 'bed-double',
    prefixes: [
      'lodging.folio_payment.',
      'lodging.deposit.',
      'lodging.deposit_retained.',
      'lodging.folio_settlement.',
    ],
  },
  {
    key: 'service_deposits',
    label: 'Estaciones (anticipos)',
    icon: 'clock',
    prefixes: ['service_deposit.'],
  },
  {
    key: 'layaway',
    label: 'Plan Separe',
    icon: 'clock',
    prefixes: ['layaway.payment.', 'layaway.completed.', 'layaway.cancelled.'],
  },
  {
    key: 'fixed_assets',
    label: 'Activos Fijos',
    icon: 'hard-drive',
    prefixes: ['depreciation.monthly.', 'disposal.fixed_asset.'],
  },
  {
    key: 'withholding',
    label: 'Retención en la Fuente',
    icon: 'percent',
    prefixes: [
      'withholding.applied.',
      'withholding.practiced.',
      'withholding.suffered.',
      'withholding.self.',
      'withholding.late_absorbed.',
    ],
  },
  {
    key: 'vat_settlement',
    label: 'Liquidación de IVA',
    icon: 'percent',
    prefixes: ['vat.declaration.settled.'],
  },
  {
    key: 'restaurant_ops',
    label: 'Cocina y Producción',
    icon: 'chef-hat',
    prefixes: [
      'kitchen.fired.',
      'production.completed.',
      'order_item.prepared_waste.shrinkage',
      'order_item.prepared_reuse.inventory',
      'order_item.prepared_disposition.cogs',
    ],
  },
  {
    key: 'settlements',
    label: 'Liquidaciones',
    icon: 'user-minus',
    prefixes: ['settlement.approved.', 'settlement.paid.'],
  },
  {
    key: 'wallet',
    label: 'Wallet / Monedero',
    icon: 'wallet',
    prefixes: ['wallet.topup.', 'wallet.debit.', 'loyalty.credit_granted.'],
  },
  {
    key: 'accounts_payable',
    label: 'Cuentas por Pagar',
    icon: 'file-output',
    prefixes: ['ap.payment.', 'ap.write_off.'],
  },
  {
    key: 'accounts_receivable',
    label: 'Cuentas por Cobrar (Castigos)',
    icon: 'file-input',
    prefixes: ['ar.write_off.'],
  },
  {
    key: 'opening_balance',
    label: 'Saldos y cartera de apertura',
    icon: 'scale',
    prefixes: ['opening_balance.'],
  },
  {
    key: 'saas',
    label: 'Suscripción SaaS Vendix',
    icon: 'server',
    prefixes: [
      'saas_revenue.',
      'saas_refund.',
      'saas_bad_debt.',
      'saas_partner_payout.',
      'saas_subscription_expense.',
    ],
  },
  {
    key: 'stock_transfers',
    label: 'Transferencias de Stock',
    icon: 'repeat',
    prefixes: ['stock_transfer.completed.', 'intercompany_transfer.'],
  },
  {
    key: 'commissions',
    label: 'Comisiones',
    icon: 'award',
    prefixes: ['commission.calculated.'],
  },
  {
    key: 'cash_register',
    label: 'Caja Registradora',
    icon: 'calculator',
    prefixes: [
      'cash_register.opened.',
      'cash_register.closed.',
      'cash_register.movement.',
    ],
  },
  {
    key: 'dispatch_routes',
    label: 'Rutas (DSD)',
    icon: 'truck',
    prefixes: ['dispatch_route.closed.', 'dispatch_route.settlement.'],
  },
];

/** Flow of a concept, or `null` when no flow claims it (it is not listed). */
export function mappingGroupFor(mapping_key: string): MappingGroupDefinition | null {
  return (
    MAPPING_GROUP_DEFINITIONS.find((def) =>
      def.prefixes.some((prefix) =>
        prefix.endsWith('.') ? mapping_key.startsWith(prefix) : mapping_key === prefix,
      ),
    ) ?? null
  );
}
