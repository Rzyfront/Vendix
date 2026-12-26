/** Respuestas de Cartera con la forma exacta del servidor (montos Decimal como texto). */
const DAY = 24 * 60 * 60 * 1000;
export const daysFromNow = (days: number): string => new Date(Date.now() + days * DAY).toISOString();

const ranges = (over: Record<string, number>) => ({
  current: 0, days_1_30: 0, days_31_60: 0, days_61_90: 0, days_91_120: 0, days_120_plus: 0, ...over,
});

const ar_dashboard = {
  total_pending: { amount: 100000, count: 1 },
  total_overdue: { amount: 45000, count: 1 },
  due_soon: { amount: 30000, count: 1 },
  collected_this_month: 7000,
};
const ap_dashboard = {
  total_pending: { amount: 119000, count: 1 },
  total_overdue: { amount: 21000, count: 1 },
  total_scheduled: { amount: 64000, count: 2 },
  due_soon: { amount: 12000, count: 1 },
  paid_this_month: 8000,
};
const ar_aging = {
  buckets: ranges({ current: 100000, days_31_60: 45000 }),
  bucket_counts: ranges({ current: 1, days_31_60: 1 }),
  total: 145000,
  record_count: 2,
  top_customers: [{ customer_id: 1, customer_name: 'Ana Ruiz', total: 100000 }],
  breakdown: [
    { id: 1, name: 'Ana Ruiz', buckets: ranges({ current: 100000 }), total: 100000, record_count: 1 },
    { id: 2, name: null, buckets: ranges({ days_31_60: 45000 }), total: 45000, record_count: 1 },
  ],
};
const ap_aging = {
  buckets: ranges({ current: 119000, days_1_30: 21000 }),
  bucket_counts: ranges({ current: 1, days_1_30: 1 }),
  total: 140000,
  record_count: 2,
  top_suppliers: [{ supplier_id: 5, supplier_name: 'PW-Proveedor', total: 140000 }],
  breakdown: [
    { id: 5, name: 'PW-Proveedor', buckets: ranges({ current: 119000, days_1_30: 21000 }), total: 140000, record_count: 2 },
  ],
};
const receivables = [
  {
    id: 131, customer_id: 1, customer: { id: 1, name: 'Ana Ruiz' }, source_type: 'credit_sale',
    document_number: 'POS-2026-0007', original_amount: '100000', paid_amount: '0', balance: '100000',
    due_date: daysFromNow(20), days_overdue: 0, status: 'open',
  },
  {
    // El servidor marcó 0 días cuando venció y no lo volvió a subir.
    id: 132, customer_id: 2, customer: { id: 2, name: '' }, source_type: 'credit_sale',
    document_number: 'POS-2026-0003', original_amount: '45000', paid_amount: '0', balance: '45000',
    due_date: daysFromNow(-45.5), days_overdue: 0, status: 'overdue',
  },
];
const payables = [
  {
    id: 165, supplier_id: 5, supplier: { id: 5, name: 'PW-Proveedor' }, source_type: 'purchase_order',
    source_id: 188, document_number: null, source_number: 'PO-20261225-188', original_amount: '119000',
    paid_amount: '0', balance: '119000', due_date: daysFromNow(20), days_overdue: 0, status: 'open',
    priority: 'normal', ap_payments: [{ id: 1, amount: '1', payment_date: '2026-12-24T00:00:00.000Z' }],
    ap_payment_schedules: [
      { id: 898, scheduled_date: '2026-12-20T00:00:00.000Z', amount: '1000', paid_amount: '1000', pending_amount: 0, status: 'processed' },
      { id: 899, scheduled_date: '2026-12-26T00:00:00.000Z', amount: '52000', paid_amount: '0', pending_amount: 52000, status: 'scheduled' },
      { id: 900, scheduled_date: '2026-12-28T00:00:00.000Z', amount: '90000', paid_amount: '3000', pending_amount: 12000, status: 'scheduled' },
      { id: 901, scheduled_date: '2026-12-30T00:00:00.000Z', amount: '70000', paid_amount: '0', pending_amount: 0, status: 'scheduled' },
    ],
  },
];
const ap_upcoming = [
  {
    id: 900, scheduled_date: '2026-12-28T00:00:00.000Z', amount: '90000', paid_amount: '3000', pending_amount: 12000, status: 'scheduled',
    accounts_payable: { id: 165, document_number: null, source_number: 'PO-20261225-188', balance: '119000', supplier: { id: 5, name: 'PW-Proveedor' } },
  },
];
const meta = { total: 2, page: 1, limit: 20, totalPages: 1 };

/** Respuesta según el final de la ruta, igual para la tienda y la organización. */
export function carteraServerResponse(url: string): { data: unknown; meta?: unknown } {
  const payable = url.includes('/accounts-payable');
  if (url.endsWith('/dashboard')) return { data: payable ? ap_dashboard : ar_dashboard };
  if (url.endsWith('/aging')) return { data: payable ? ap_aging : ar_aging };
  if (url.endsWith('/upcoming')) return { data: payable ? ap_upcoming : [receivables[0]] };
  if (/\/\d+$/.test(url)) return { data: (payable ? payables : receivables)[0] };
  return { data: payable ? payables : receivables, meta };
}
