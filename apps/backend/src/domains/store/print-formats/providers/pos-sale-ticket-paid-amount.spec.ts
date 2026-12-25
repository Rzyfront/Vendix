import { SYSTEM_PRINT_TEMPLATES } from '../../../../../prisma/seeds/print-templates.seed';
import { PrintLayoutComposerService } from '../services/print-layout-composer.service';
import { PrintTemplateCompilerService } from '../services/print-template-compiler.service';
import { PosSaleTicketDataProvider } from './pos-sale-ticket.provider';

/**
 * El recibo dice lo que de verdad se pagó por cada medio; «Recibido» y «Vuelto»
 * van en su propia fila. Además: un solo signo menos en el descuento de la línea
 * y la talla sin comillas, también en ventas ya guardadas.
 */
describe('recibo de venta — pagado por medio, descuento y talla', () => {
  const methods = {
    cash: {
      display_name: 'Efectivo',
      system_payment_method: { name: 'cash', display_name: 'Efectivo', type: 'cash' },
    },
    card: {
      display_name: 'Datáfono',
      system_payment_method: { name: 'card', display_name: 'Tarjeta', type: 'card' },
    },
  };
  const payment = (type: keyof typeof methods, amount: number, gateway_response: any = null) => ({
    state: 'succeeded',
    amount,
    paid_at: new Date('2026-12-25T15:00:01.000Z'),
    store_payment_method: methods[type],
    gateway_response,
  });
  const cashTender = (received: number, change: number) => ({
    change,
    metadata: { amount_received: received, is_pos_payment: true },
  });

  const print = async (over: any = {}, paper: any = {}, invoice: any = null) => {
    const order = {
      id: 683,
      order_number: 'POS-2026-0683',
      created_at: new Date('2026-12-25T15:00:00.000Z'),
      state: 'finished',
      payment_form: '1',
      subtotal_amount: 18000,
      discount_amount: 0,
      tax_amount: 0,
      shipping_cost: 0,
      grand_total: 18000,
      order_items: [],
      users: null,
      stores: { name: 'Tienda Test', organizations: { tax_id: '900.000.000-1' }, addresses: [] },
      table_sessions: [],
      payments: [],
      ...over,
    };
    const none = { findMany: jest.fn().mockResolvedValue([]) };
    const provider = new PosSaleTicketDataProvider({
      orders: { findFirst: jest.fn().mockResolvedValue(order) },
      invoices: { findFirst: jest.fn().mockResolvedValue(invoice) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      refunds: none,
      payments: none,
      order_installments: none,
      accounts_receivable: none,
      ar_payments: none,
    } as any);
    const data = await provider.fetchDocumentData(10, 683);
    const factory: any = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === 'pos_sale_ticket')!;
    const definition = JSON.parse(JSON.stringify(factory.definition));
    definition.paper = { ...definition.paper, ...paper };
    const compiler = new PrintTemplateCompilerService();
    const html = new PrintLayoutComposerService(compiler).compose(definition, data);
    /** Texto de una fila de totales, sin etiquetas ni espacios de más. */
    const row = (id: string): string | null => {
      const match = html.match(new RegExp(`<tr[^>]*data-element-id="${id}"[\\s\\S]*?</tr>`));
      return match ? match[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : null;
    };
    return { data, html, row };
  };

  const papers: Array<[string, any]> = [
    ['tirilla 80', {}],
    ['tirilla 58', { format: 'thermal_58', width_mm: 58 }],
    ['media carta', { format: 'half_letter', is_roll: false, width_mm: 139.7, height_mm: 215.9 }],
    ['carta', { format: 'letter', is_roll: false, width_mm: 215.9, height_mm: 279.4 }],
  ];

  it.each(papers)('%s: crédito de $18.000 con abono de $5.000 dice $5.000', async (_name, paper) => {
    const { row } = await print(
      {
        payment_form: '2',
        total_paid: 5000,
        remaining_balance: 13000,
        payments: [payment('cash', 5000)],
      },
      paper,
    );
    expect(row('f_paym')).toBe('Método de Pago (Efectivo): $5.000');
    expect(row('f_recv')).toBeNull();
    expect(row('f_tot')).toContain('$18.000');
  });

  it.each(papers)('%s: contado de $23.800 con billete de $50.000', async (_name, paper) => {
    const { row } = await print(
      {
        subtotal_amount: 23800,
        grand_total: 23800,
        payments: [payment('cash', 23800, cashTender(50000, 26200))],
      },
      paper,
    );
    expect(row('f_paym')).toBe('Método de Pago (Efectivo): $23.800');
    expect(row('f_recv')).toBe('Efectivo Recibido: $50.000');
    expect(row('f_chg')).toBe('Cambio / Vuelto: $26.200');
  });

  it('varios medios (mesa o POS): cada medio con lo suyo y la suma de lo pagado', async () => {
    const { row } = await print({
      payments: [payment('cash', 10000, cashTender(20000, 10000)), payment('card', 8000)],
    });
    expect(row('f_paym')).toBe('Método de Pago (Efectivo $10.000 · Datáfono $8.000): $18.000');
    expect(row('f_recv')).toBe('Efectivo Recibido: $20.000');
    expect(row('f_chg')).toBe('Cambio / Vuelto: $10.000');
  });

  it('venta de contado abonada: dice lo abonado, no el total', async () => {
    const { row } = await print({
      state: 'pending_payment',
      total_paid: 7000,
      remaining_balance: 11000,
      payments: [payment('card', 7000)],
    });
    expect(row('f_paym')).toBe('Método de Pago (Datáfono): $7.000');
  });

  /** Forma que guarda el abono a crédito: el recibido va en la raíz. */
  const creditTender = (received: number | undefined, change: number) => ({
    payment_type: 'direct',
    amount_received: received,
    change,
    payment_reference: null,
    metadata: { payment_kind: 'credit_payment' },
  });

  it.each(papers)('%s: abono de $5.000 con billete de $20.000', async (_name, paper) => {
    const { row } = await print(
      {
        payment_form: '2',
        total_paid: 5000,
        remaining_balance: 13000,
        payments: [payment('cash', 5000, creditTender(20000, 15000))],
      },
      paper,
    );
    expect(row('f_paym')).toBe('Método de Pago (Efectivo): $5.000');
    expect(row('f_recv')).toBe('Efectivo Recibido: $20.000');
    expect(row('f_chg')).toBe('Cambio / Vuelto: $15.000');
  });

  it.each([
    ['venta y abono', cashTender(10000, 0), creditTender(20000, 12000)],
    ['dos abonos', creditTender(20000, 10000), creditTender(8000, 0)],
    ['un cobro viejo sin datos y un abono', null, creditTender(20000, 12000)],
  ])('dos cobros en efectivo (%s): suma lo pagado, sin recibido ni vuelto', async (_name, a, b) => {
    const { row } = await print({
      payments: [payment('cash', 10000, a), payment('cash', 8000, b)],
    });
    expect(row('f_paym')).toContain('$18.000');
    expect(row('f_recv')).toBeNull();
    expect(row('f_chg')).toBeNull();
  });

  it('orden facturada: lo pagado usa el mismo formato que sus filas vecinas', async () => {
    const { row } = await print(
      { payments: [payment('cash', 18000, cashTender(20000, 2000))] },
      {},
      {
        id: 1,
        status: 'accepted',
        subtotal_amount: 18000,
        discount_amount: 0,
        tax_amount: 0,
        shipping_amount: 0,
        total_amount: 18000,
        invoice_taxes: [],
      },
    );
    expect(row('f_paym')).toMatch(/\$\s?18\.000,00$/);
    expect(row('f_recv')).toMatch(/\$\s?20\.000,00$/);
  });

  it('un documento que no declara lo pagado (factura electrónica) queda igual', () => {
    const compiler = new PrintTemplateCompilerService();
    const composer: any = new PrintLayoutComposerService(compiler);
    const html = composer.renderTotalsSection(
      { id: 'sec_totals' },
      { totals: { grand_total: 87500 }, document: { payment_method: 'Efectivo / Tarjeta' } },
    );
    expect(html).toContain('Pago (Efectivo / Tarjeta):');
    expect(html).toContain('$87.500');
  });

  describe('línea de la venta', () => {
    const item = (over: any) => ({
      product_name: 'PW-Camiseta',
      quantity: 1,
      unit_price: 10000,
      total_price: 8000,
      discount_amount: 0,
      order_item_taxes: [],
      ...over,
    });

    it('un solo signo menos en el descuento', async () => {
      const { html } = await print({ order_items: [item({ discount_amount: 2000 })] });
      expect(html).toContain('Desc: -$2.000<');
      expect(html).not.toContain('--$');
    });

    it.each([
      ['texto guardado con comillas', '"Talla: M"', 'Talla: M'],
      ['texto normal', 'Talla: M, Color: Azul', 'Talla: M, Color: Azul'],
      ['objeto guardado', '{"Talla":"M","Color":"Azul"}', 'Talla: M, Color: Azul'],
      [
        'lista guardada',
        '[{"attribute_name":"Talla","attribute_value":"M"}]',
        'Talla: M',
      ],
      ['texto con comillas propias', 'Pantalla: 15"', 'Pantalla: 15"'],
    ])('talla: %s', async (_name, stored, expected) => {
      const { data } = await print({ order_items: [item({ variant_attributes: stored })] });
      expect(data.items[0].variant_attributes).toBe(expected);
    });
  });
});
