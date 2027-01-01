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

  const print = async (
    over: any = {},
    paper: any = {},
    invoice: any = null,
    rows: { refunds?: any[]; template?: string } = {},
  ) => {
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
    // Como la base: cada consulta de pagos recibe solo los estados que pide.
    const inStates = (payments: any[], where: any) =>
      payments.filter((p) =>
        where?.state?.in ? where.state.in.includes(p.state) : p.state === where?.state,
      );
    const provider = new PosSaleTicketDataProvider({
      orders: {
        findFirst: jest.fn(async (args: any) => ({
          ...order,
          payments: inStates(order.payments, args.include.payments.where),
        })),
      },
      invoices: { findFirst: jest.fn().mockResolvedValue(invoice) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      refunds: { findMany: jest.fn().mockResolvedValue(rows.refunds ?? []) },
      payments: { findMany: jest.fn(async (args: any) => inStates(order.payments, args.where)) },
      withoutScope: () => ({ credit_note_refund_items: none }),
      order_installments: none,
      accounts_receivable: none,
      ar_payments: none,
    } as any);
    const data = await provider.fetchDocumentData(10, 683);
    const factory: any = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === 'pos_sale_ticket')!;
    const definition = JSON.parse(JSON.stringify(factory.definition));
    definition.paper = { ...definition.paper, ...paper };
    if (rows.template) definition.custom_template = rows.template;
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

  it.each(papers)('QUI-1528 · %s: un cupón que cubre la venta imprime el descuento y el total $0', async (_name, paper) => {
    const { row, html } = await print(
      {
        subtotal_amount: 12000,
        discount_amount: 12000,
        grand_total: 0,
        total_paid: 0,
        remaining_balance: 0,
        payments: [payment('cash', 0)],
      },
      paper,
    );
    // El tiquete de mostrador va sobre el bruto (`money_basis: 'gross'`): no
    // imprime la fila de subtotal; el descuento y el total sí salen.
    expect(row('f_sub')).toBeNull();
    expect(row('f_disc')).toMatch(/-\s*\$12\.000$/);
    expect(row('f_tot')).toMatch(/\$0$/);
    expect(row('f_paym')).toBe('Método de Pago (Efectivo): $0');
    expect(row('f_recv')).toBeNull();
    expect(html).not.toContain('Solicite su factura');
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

  const LAST = '(último pago en efectivo)';
  const day = (d: number) => new Date(`2026-12-${d}T15:00:00.000Z`);

  it.each([
    ['venta y abono', cashTender(10000, 0), creditTender(20000, 12000), '$20.000', '$12.000'],
    ['dos abonos, el último sin vuelto', creditTender(20000, 10000), creditTender(8000, 0), '$8.000', null],
    ['pago inicial sin datos y un abono', null, creditTender(20000, 12000), '$20.000', '$12.000'],
    ['el último no guardó los datos', cashTender(20000, 10000), null, null, null],
  ])('dos cobros en efectivo (%s): recibido y vuelto del último', async (_name, a, b, recv, chg) => {
    const { row } = await print({
      payments: [payment('cash', 10000, a), payment('cash', 8000, b)],
    });
    expect(row('f_paym')).toBe('Método de Pago (Efectivo $10.000 · Efectivo $8.000): $18.000');
    expect(row('f_recv')).toBe(recv && `Efectivo Recibido ${LAST}: ${recv}`);
    expect(row('f_chg')).toBe(chg && `Cambio / Vuelto ${LAST}: ${chg}`);
  });

  it('el último cobro en efectivo es por fecha, aunque lleguen en otro orden o pague luego la tarjeta', async () => {
    const { row } = await print({
      payments: [
        { ...payment('cash', 5000, creditTender(20000, 15000)), id: 2, paid_at: day(20) },
        { ...payment('cash', 5000, cashTender(10000, 5000)), id: 1, paid_at: day(10) },
        { ...payment('cash', 5000, cashTender(50000, 45000)), id: 9, paid_at: null },
        { ...payment('card', 3000), id: 3, paid_at: day(25) },
      ],
    });
    expect(row('f_recv')).toBe(`Efectivo Recibido ${LAST}: $20.000`);
    expect(row('f_chg')).toBe(`Cambio / Vuelto ${LAST}: $15.000`);
  });

  it('plantilla propia: con dos cobros aclara cuál; con uno sale igual que antes', async () => {
    const rows = { template: 'Vuelto: {{document.change_due_formatted}}.' };
    const second = payment('cash', 8000, creditTender(20000, 12000));
    const two = await print({ payments: [payment('cash', 10000), second] }, {}, null, rows);
    expect(two.html).toContain(`Vuelto: $12.000 ${LAST}.`);
    const one = await print({ payments: [second] }, {}, null, rows);
    expect(one.html).toContain('Vuelto: $12.000.');
  });

  describe('pago devuelto en parte', () => {
    const cash = (state: string, over: any = {}) => ({
      ...payment('cash', 10000, cashTender(20000, 10000)),
      id: 1,
      state,
      ...over,
    });
    const card = { ...payment('card', 8000), id: 2 };
    const refund = (over: any = {}) => ({
      id: 55,
      state: 'completed',
      payment_id: 1,
      amount: 3000,
      withholding_reversed: 0,
      refund_method: 'cash',
      refund_items: [
        { id: 301, order_item_id: 11, quantity: 1, refund_amount: 3000, order_items: { product_name: 'Café' } },
      ],
      ...over,
    });

    it.each(papers)('%s: sigue con lo que se pagó y la devolución va en su sección', async (_name, paper) => {
      const { row } = await print(
        { payments: [cash('partially_refunded'), card] },
        paper,
        null,
        { refunds: [refund()] },
      );
      expect(row('f_paym')).toBe('Método de Pago (Efectivo $10.000 · Datáfono $8.000): $18.000');
      expect(row('f_recv')).toBe('Efectivo Recibido: $20.000');
      expect(row('f_chg')).toBe('Cambio / Vuelto: $10.000');
      expect(row('rf_refunded')).toBe('Reembolsado: -$3.000');
      expect(row('rf_net')).toBe('Neto: $15.000');
    });

    it('devolución sin productos: nada más la diría, va junto al medio', async () => {
      const { row, html } = await print(
        { payments: [cash('partially_refunded'), card] },
        {},
        null,
        {
          refunds: [
            refund({ refund_items: [] }),
            refund({ id: 56, refund_items: [], state: 'processing' }),
            refund({ id: 57, refund_items: [], payment_id: 99 }),
          ],
        },
      );
      expect(html).not.toContain('REEMBOLSOS');
      expect(row('f_paym')).toBe(
        'Método de Pago (Efectivo $10.000 · Datáfono $8.000 · Devuelto $3.000): $18.000',
      );
    });

    it('crédito: el abono sigue en el medio y en el historial', async () => {
      const { data, row } = await print(
        {
          payment_form: '2',
          total_paid: 10000,
          remaining_balance: 8000,
          payments: [cash('partially_refunded')],
        },
        {},
        null,
        { refunds: [refund({ refund_items: [] })] },
      );
      expect(row('f_paym')).toBe('Método de Pago (Efectivo · Devuelto $3.000): $10.000');
      expect((data.custom_variables as any).credit.payments).toEqual([
        expect.objectContaining({ amount: 10000, method: 'Efectivo' }),
      ]);
    });

    it('la retención de ese pago se cuenta una sola vez', async () => {
      const { data } = await print({
        payments: [cash('partially_refunded', { withheld_amount: '250' })],
      });
      expect(data.totals.withholding_total).toBe(250);
    });

    it.each([
      ['pago devuelto completo', 'finished', 'refunded'],
      ['pago anulado', 'finished', 'cancelled'],
      ['orden reembolsada con saldo a favor', 'refunded', 'partially_refunded'],
      ['orden cancelada con saldo a favor', 'cancelled', 'partially_refunded'],
    ])('%s: sigue sin salir', async (_name, state, paymentState) => {
      const { row } = await print({ state, payments: [cash(paymentState), card] });
      expect(row('f_paym')).toBe('Método de Pago (Datáfono): $8.000');
      expect(row('f_recv')).toBeNull();
    });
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

    it.each(['-', '−'])('un solo signo aunque el dato traiga «%s» (contrato de cotización)', (sign) => {
      const composer: any = new PrintLayoutComposerService(new PrintTemplateCompilerService());
      const factory: any = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === 'quotation')!;
      const html = composer.compose(factory.definition, {
        store: {},
        document: {},
        totals: {},
        items: [
          { index: 1, product_name: 'Obra', quantity: 1, discount_amount: 2000, discount_formatted: `${sign}$2.000` },
        ],
      });
      expect(html).toContain('Desc: -$2.000<');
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
