/**
 * FT2 · RT2.1/RT4.1: textos de los filtros de asientos y del libro auxiliar,
 * en un solo lugar para poder traducirlos. Nunca muestran ids (DT-68).
 */
export const ACCOUNTING_FILTER_LABELS = {
  third_party: 'Tercero',
  third_party_placeholder: 'NIT o nombre',
  third_party_search: 'Escribe el NIT o el nombre…',
  third_party_any: 'Todos los terceros',
  account: 'Cuenta (incluye subcuentas)',
  account_placeholder: 'Código PUC, ej. 1305',
  document_number: 'Número de documento origen',
  document_number_placeholder: 'Ej. FE-1045',
  document_number_hint: 'Elige el tipo de documento para encontrar también los asientos anteriores.',
  date_range: 'Fecha',
  date_from: 'Desde',
  date_to: 'Hasta',
  amount_min: 'Monto desde',
  amount_max: 'Monto hasta',
  apply: 'Aplicar',
  clear: 'Limpiar',
  more_filters: 'Más filtros',
  entry_type: 'Tipo',
  entry_type_all: 'Todos los tipos',
  cost_center: 'Centro de costo',
  cost_center_any: 'Todos los centros de costo',
  cost_center_placeholder: 'Código, ej. VEN',
  cost_center_inactive: 'inactivo',
} as const;

/** Tipos de asiento con su etiqueta en español (mismo catálogo que el backend). */
export const ENTRY_TYPE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'manual', label: 'Manual' },
  { value: 'auto_invoice', label: 'Venta' },
  { value: 'auto_payment', label: 'Pago' },
  { value: 'auto_expense', label: 'Gasto' },
  { value: 'auto_payroll', label: 'Nómina' },
  { value: 'auto_inventory', label: 'Inventario' },
  { value: 'auto_purchase', label: 'Compra' },
  { value: 'auto_return', label: 'Devolución' },
  { value: 'adjustment', label: 'Ajuste' },
  { value: 'auto_installment_payment', label: 'Abono a cuota' },
  { value: 'auto_depreciation', label: 'Depreciación' },
];

export const AUXILIARY_LEDGER_LABELS = {
  title: 'Libro auxiliar',
  account_heading: 'Cuenta',
  hint: 'Elige una cuenta, un tercero, un centro de costo o varios.',
  query: 'Consultar',
  opening_balance: 'Saldo inicial',
  closing_balance: 'Saldo final',
  total_debit: 'Débitos',
  total_credit: 'Créditos',
  nature: 'Naturaleza',
  empty: 'Sin movimientos para estos filtros',
  start: 'Elige una cuenta, un tercero o un centro de costo y presiona Consultar',
  error: 'No se pudo cargar el libro auxiliar',
  truncated: (limit: string) =>
    `Se muestran los primeros ${limit} movimientos; los saldos incluyen todos. Acota las fechas para ver el resto.`,
  columns: {
    date: 'Fecha',
    entry: 'Asiento',
    source: 'Documento origen',
    third_party: 'Tercero',
    store: 'Tienda',
    cost_center: 'Centro de costo',
    description: 'Descripción',
    debit: 'Débito',
    credit: 'Crédito',
    balance: 'Saldo',
  },
} as const;
