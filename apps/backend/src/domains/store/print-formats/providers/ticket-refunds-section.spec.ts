import { PosSaleTicketDataProvider } from './pos-sale-ticket.provider';
import { SalesOrderInvoiceDataProvider } from './sales-order-invoice.provider';
import { PrintLayoutComposerService } from '../services/print-layout-composer.service';

/**
 * CP-REFUND-FLOW-REDESIGN paso 10 — gate de sección Reembolsos/NC (pasos 9+9b).
 *
 * Los documentos originales son inmutables: la reimpresión posterior a
 * refunds agrega la sección en `custom_variables.refunds` (provider, paso 9)
 * y la pinta como `sec_refunds`/`REEMBOLSOS` (composer, paso 9b). Sin
 * refunds, el modelo y el papel salen byte-idénticos. La ruta
 * `custom_template` queda excluida por diseño (plantilla total de la tienda).
 */
describe('ticket — gate de sección Reembolsos/NC (pasos 9+9b, CP-REFUND-FLOW-REDESIGN)', () => {
  const orderRow: any = {
    id: 7,
    order_number: 'POS-0007',
    created_at: new Date('2026-08-27T09:15:00.000Z'),
    state: 'finished',
    subtotal_amount: 4629.62,
    discount_amount: 0,
    tax_amount: 370.36,
    shipping_cost: 0,
    grand_total: 5000,
    order_items: [],
    users: null,
    stores: {
      name: 'Tienda Test',
      organizations: { tax_id: '900.000.000-1' },
      addresses: [],
    },
    table_sessions: [],
    payments: [],
  };

  const refundLine = (over: any = {}) => ({
    id: 301,
    order_item_id: 11,
    quantity: 1,
    refund_amount: 2500,
    order_items: { product_name: 'Café' },
    ...over,
  });

  const refundRow = (over: any = {}) => ({
    id: 55,
    state: 'completed',
    amount: 2500,
    refund_method: 'cash',
    reason: 'cliente devolvió',
    requested_at: new Date('2026-09-01T10:00:00.000Z'),
    processed_at: new Date('2026-09-01T10:05:00.000Z'),
    refund_items: [refundLine()],
    ...over,
  });

  const bridgeRow = (over: any = {}) => ({
    refund_item_id: 301,
    covered_qty: 1,
    covered_amount: 2500,
    credit_note: { id: 12, invoice_number: 'NC-1', status: 'accepted' },
    ...over,
  });

  const makePrisma = (refunds: any[], bridge: any[] = []) =>
    ({
      orders: { findFirst: jest.fn().mockResolvedValue(orderRow) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      refunds: { findMany: jest.fn().mockResolvedValue(refunds) },
      // B17 — ambos providers resuelven la zona de la tienda
      // (`resolveStoreTimezone`) antes de formatear `date_formatted`. Sin
      // fila cae al default (`America/Bogota`); `orderRow.created_at` es un
      // instante de mañana en Bogotá (09:15 UTC), así que la fecha civil no
      // cambia de día bajo ese default.
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      withoutScope: () => ({
        credit_note_refund_items: { findMany: jest.fn().mockResolvedValue(bridge) },
        invoices: { findFirst: jest.fn().mockResolvedValue(null) },
        order_items: { findMany: jest.fn().mockResolvedValue([]) },
      }),
    }) as any;

  describe('provider pos_sale_ticket (paso 9)', () => {
    it('orden SIN refunds: sin sección y modelo byte-idéntico entre renders', async () => {
      const prisma = makePrisma([]);
      const provider = new PosSaleTicketDataProvider(prisma);

      const a = await provider.fetchDocumentData(10, 7);
      const b = await provider.fetchDocumentData(10, 7);

      expect((a as any).custom_variables?.refunds).toBeUndefined();
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
      expect(JSON.stringify(a)).not.toContain('refunds');
    });

    it('refunds sin ítems (cancelación/legacy) aportan solo a nivel orden: sin sección', async () => {
      const data = await new PosSaleTicketDataProvider(
        makePrisma([refundRow({ refund_items: [] })]),
      ).fetchDocumentData(10, 7);

      expect((data as any).custom_variables?.refunds).toBeUndefined();
    });

    it('orden CON refunds: sección no vacía y totales originales intactos', async () => {
      const withRefunds = await new PosSaleTicketDataProvider(
        makePrisma([refundRow()]),
      ).fetchDocumentData(10, 7);
      const withoutRefunds = await new PosSaleTicketDataProvider(
        makePrisma([]),
      ).fetchDocumentData(10, 7);

      const section = (withRefunds as any).custom_variables?.refunds;
      expect(section).toBeDefined();
      expect(section.lines).toEqual([
        expect.objectContaining({
          order_item_id: 11,
          product_name: 'Café',
          refunded_qty: 1,
          refunded_amount: 2500,
        }),
      ]);
      expect(section.totals).toMatchObject({ refunded_amount: 2500 });
      expect(section.refunds).toEqual([
        expect.objectContaining({ id: 55, state: 'completed', refund_method: 'cash' }),
      ]);
      // Inmutabilidad del original: mismos totales, mismos ítems, mismos impuestos.
      expect(withRefunds.totals).toEqual(withoutRefunds.totals);
      expect(withRefunds.items).toEqual(withoutRefunds.items);
      expect(withRefunds.taxes).toEqual(withoutRefunds.taxes);
    });

    it('solo la NC accepted cubre: la draft se LISTA pero no suma', async () => {
      const data = await new PosSaleTicketDataProvider(
        makePrisma([refundRow()], [bridgeRow(), bridgeRow({ credit_note: { id: 13, invoice_number: 'NC-2', status: 'draft' } })]),
      ).fetchDocumentData(10, 7);

      const line = (data as any).custom_variables.refunds.lines[0];
      expect(line.nc_covered_qty).toBe(1);
      expect(line.nc_covered_amount).toBe(2500);
      expect(line.notes).toEqual([
        expect.objectContaining({ invoice_number: 'NC-1', status: 'accepted' }),
        expect.objectContaining({ invoice_number: 'NC-2', status: 'draft' }),
      ]);
    });
  });

  describe('cubierto por NC desde la cobertura de la orden (nc-reembolso)', () => {
    // POS-2026-0012: NC aceptada NO ligada al reembolso. El puente está
    // vacío, pero la cobertura de la orden (fuente única) la cuenta.
    const coverage = (over: any = {}) => ({
      getCoverage: jest.fn().mockResolvedValue({
        order_id: 7,
        lines: [{ order_item_id: 11, nc_covered_qty: 1, nc_covered_amount: 2500, ...over }],
      }),
    });

    it('pos_sale_ticket: la NC no ligada cuenta igual que en el detalle de la orden', async () => {
      const cov = coverage();
      const data = await new PosSaleTicketDataProvider(
        makePrisma([refundRow()], []),
        undefined,
        cov as any,
      ).fetchDocumentData(10, 7);

      const section = (data as any).custom_variables.refunds;
      expect(cov.getCoverage).toHaveBeenCalledWith(7);
      expect(section.lines[0]).toMatchObject({ nc_covered_qty: 1, nc_covered_amount: 2500, notes: [] });
      expect(section.totals).toMatchObject({ nc_covered_amount: 2500, nc_covered_amount_formatted: expect.any(String) });
    });

    it('sales_order_invoice: misma cifra que el ticket POS', async () => {
      const provider = new SalesOrderInvoiceDataProvider(
        makePrisma([refundRow()], []),
        undefined,
        coverage() as any,
      );
      const model: any = { custom_variables: {} };

      await (provider as any).attachRefundsSection(7, model);

      expect(model.custom_variables.refunds.totals).toMatchObject({ nc_covered_amount: 2500 });
    });

    it('si la cobertura falla, la sección sale con el puente (nunca rompe la tirilla)', async () => {
      const failing = { getCoverage: jest.fn().mockRejectedValue(new Error('sin contexto')) };
      const data = await new PosSaleTicketDataProvider(
        makePrisma([refundRow()], [bridgeRow()]),
        undefined,
        failing as any,
      ).fetchDocumentData(10, 7);

      const line = (data as any).custom_variables.refunds.lines[0];
      expect(line).toMatchObject({ nc_covered_qty: 1, nc_covered_amount: 2500 });
    });
  });

  describe('provider sales_order_invoice (paso 9, espejo)', () => {
    it('publica la misma sección refunds en custom_variables', async () => {
      const provider = new SalesOrderInvoiceDataProvider(makePrisma([refundRow()], [bridgeRow()]));
      const model: any = { custom_variables: {} };

      await (provider as any).attachRefundsSection(7, model);

      expect(model.custom_variables.refunds.lines).toEqual([
        expect.objectContaining({ order_item_id: 11, refunded_qty: 1, nc_covered_qty: 1 }),
      ]);
      expect(model.custom_variables.refunds.totals).toMatchObject({
        refunded_amount: 2500,
        nc_covered_amount: 2500,
      });
    });

    it.each([
      ['pos_sale_ticket', PosSaleTicketDataProvider, [10, 7]],
      ['sales_order_invoice', SalesOrderInvoiceDataProvider, [7]],
    ])('%s: el neto impreso no resta otra vez lo reembolsado antes de entregar', async (_name, Provider, ids) => {
      const cancelled = refundLine({
        order_items: { product_name: 'Café', cancelled_at: new Date() },
      });
      const provider = new (Provider as any)(makePrisma([refundRow({ refund_items: [cancelled] })]));
      // El total ya bajó de 5.000 a 2.500 al cancelar la línea.
      const model: any = { totals: { grand_total: 2500 }, custom_variables: {} };

      await provider.attachRefundsSection(...ids, model);
      const html = (new PrintLayoutComposerService({
        escapeHtml: (v: unknown) => String(v ?? ''),
      } as any) as any).renderRefundsSection(model);

      const net = html.slice(html.indexOf('data-element-id="rf_net"'));
      expect(net).toContain(`$${(2500).toLocaleString('es-CO')}`);
    });

    describe.each([
      ['pos_sale_ticket', PosSaleTicketDataProvider, [10, 7]],
      ['sales_order_invoice', SalesOrderInvoiceDataProvider, [7]],
    ])('%s: propina y envío devueltos (QUI-1293)', (_name, Provider, ids) => {
      const print = async (grandTotal: number, refunds: any[]) => {
        const model: any = { totals: { grand_total: grandTotal }, custom_variables: {} };
        await (new (Provider as any)(makePrisma(refunds)) as any).attachRefundsSection(...ids, model);
        const html = (new PrintLayoutComposerService({
          escapeHtml: (v: unknown) => String(v ?? ''),
        } as any) as any).renderRefundsSection(model);
        const at = (id: string) => html.slice(html.indexOf(`data-element-id="${id}"`)).split('</tr>')[0];
        return { totals: model.custom_variables.refunds.totals, refunded: at('rf_refunded'), net: at('rf_net'), before: at('rf_before'), html };
      };
      const money = (n: number) => n.toLocaleString('es-CO');

      it('reembolso total con propina: Reembolsado = lo que salió y Neto 0', async () => {
        const out = await print(124300, [
          refundRow({ amount: 124300, refund_items: [refundLine({ refund_amount: 113000 })] }),
        ]);
        expect(out.totals.refunded_amount).toBe(124300);
        expect(out.refunded).toContain(money(124300));
        expect(out.net).toContain('>$0<');
      });

      it('QUI-1398: los intereses devueltos salen aparte y no tocan Reembolsado ni Neto', async () => {
        const out = await print(5000, [refundRow({ interest_refund: '40000.00' })]);
        expect(out.totals).toMatchObject({ refunded_amount: 2500, interest_refund: 40000 });
        expect(out.net).toContain(money(2500));
        expect(out.html).toContain('Intereses devueltos:');
        expect(out.html).toContain(`-$${money(40000)}<`);
        const plain = await print(5000, [refundRow({ interest_refund: 0 })]);
        expect(plain.html).not.toContain('rf_interest');
        expect(plain.totals).not.toHaveProperty('interest_refund');
      });

      it('línea cancelada antes de entregar: el neto resta solo propina y envío', async () => {
        const cancelled = refundLine({
          refund_amount: 2500,
          order_items: { product_name: 'Café', cancelled_at: new Date() },
        });
        const out = await print(8000, [refundRow({ amount: 3000, refund_items: [cancelled] })]);
        expect(out.totals.refunded_amount).toBe(3000);
        expect(out.net).toContain(money(7500));
      });

      // Venta de 100.000: el total ya bajó a 80.000 por los 20.000 devueltos como descuento.
      const returnedMoney = (effect: 'discount' | 'owed') =>
        refundRow({
          amount: 20000, refund_items: [], order_effect: effect,
          order_discount_amount: effect === 'discount' ? 20000 : 0,
        });
      const pesos = (row: string) => Number(row.replace(/<[^>]*>/g, '').replace(/[^0-9]/g, ''));

      it('devolución como descuento: las filas del tiquete suman y el descuento se resta una sola vez', async () => {
        const out = await print(80000, [returnedMoney('discount')]);
        expect(out.refunded).toContain(money(20000));
        expect(out.net).toContain(`>$${money(80000)}<`);
        if (_name === 'pos_sale_ticket') expect(pesos(out.before)).toBe(100000);
        else expect(out.html).not.toContain('rf_before');
      });

      it('descuento y producto devuelto juntos también suman', async () => {
        const out = await print(80000, [returnedMoney('discount'), refundRow({ id: 56 })]);
        expect(out.totals.refunded_amount).toBe(22500);
        expect(out.net).toContain(`>$${money(77500)}<`);
        if (_name === 'pos_sale_ticket') expect(pesos(out.before)).toBe(100000);
      });

      it.each([
        ['un reembolso normal', [refundRow()]],
        ['un reembolso normal y dinero que sigue debiendo', [refundRow(), returnedMoney('owed')]],
      ])('%s: no agrega filas', async (_label, rows) => {
        const out = await print(5000, rows);
        expect(out.html).not.toContain('rf_before');
        expect(out.totals).not.toHaveProperty('discounted_from_total');
        expect(out.net).toContain(money(2500));
      });

      it('una cancelación sin ítems no infla lo reembolsado', async () => {
        const out = await print(5000, [refundRow(), refundRow({ id: 56, amount: 900, refund_items: [] })]);
        expect(out.totals.refunded_amount).toBe(2500);
        expect(out.net).toContain(money(2500));
      });

      it('QUI-1300: dos reembolsos parciales en la reimpresión muestran ambos y el acumulado exacto sin duplicar', async () => {
        const model: any = { totals: { grand_total: 124300, tip_amount: 11300 }, custom_variables: {} };
        const r1 = refundRow({
          id: 81,
          amount: 61500,
          subtotal_refund: 56500,
          tax_refund: 0,
          shipping_refund: 0,
          refund_method: 'cash',
          refund_items: [refundLine({ id: 1, order_item_id: 11, quantity: 1, refund_amount: 56500 })],
        });
        const r2 = refundRow({
          id: 82,
          amount: 62800,
          subtotal_refund: 56500,
          tax_refund: 0,
          shipping_refund: 0,
          refund_method: 'bank_transfer',
          refund_items: [refundLine({ id: 2, order_item_id: 11, quantity: 1, refund_amount: 56500 })],
        });
        await (new (Provider as any)(makePrisma([r1, r2])) as any).attachRefundsSection(...ids, model);
        const html = (new PrintLayoutComposerService({
          escapeHtml: (v: unknown) => String(v ?? ''),
        } as any) as any).renderRefundsSection(model);

        expect(model.custom_variables.refunds.totals).toMatchObject({
          subtotal_refund: 113000,
          tip_refund: 11300,
          refunded_amount: 124300,
        });
        expect(html).toContain('Reembolso #81 (Completado)');
        expect(html).toContain('Reembolso #82 (Completado)');
        expect(html).toContain('Efectivo');
        expect(html).toContain('Transferencia bancaria');
        expect(html).toContain('Propina devuelta:');
        expect(html).toContain(money(11300));
        expect(html).toContain(money(124300));
        expect(html.slice(html.indexOf('data-element-id="rf_net"'))).toContain('>$0<');
      });

      it('QUI-1300: propina devuelta parcialmente en la reimpresión dice "$5.000 de $11.300"', async () => {
        const model: any = { totals: { grand_total: 124300, tip_amount: 11300 }, custom_variables: {} };
        const r1 = refundRow({
          id: 83,
          amount: 61500,
          subtotal_refund: 56500,
          tax_refund: 0,
          shipping_refund: 0,
          refund_method: 'cash',
          refund_items: [refundLine({ id: 1, order_item_id: 11, quantity: 1, refund_amount: 56500 })],
        });
        await (new (Provider as any)(makePrisma([r1])) as any).attachRefundsSection(...ids, model);
        const html = (new PrintLayoutComposerService({
          escapeHtml: (v: unknown) => String(v ?? ''),
        } as any) as any).renderRefundsSection(model);

        expect(html).toContain(`$${money(5000)} de $${money(11300)}`);
        expect(html.slice(html.indexOf('data-element-id="rf_net"'))).toContain(money(62800));
      });

      it('QUI-1300: orden facturada con propina fuera del total fiscal (tip_outside_total) imprime Neto $0 en reembolso total', async () => {
        const model: any = {
          totals: { grand_total: 113000, tip_amount: 11300, tip_outside_total: true, total_paid: 124300 },
          custom_variables: {},
        };
        const rFull = refundRow({
          id: 84,
          amount: 124300,
          subtotal_refund: 113000,
          tax_refund: 0,
          shipping_refund: 0,
          refund_items: [refundLine({ id: 1, order_item_id: 11, quantity: 2, refund_amount: 113000 })],
        });
        await (new (Provider as any)(makePrisma([rFull])) as any).attachRefundsSection(...ids, model);
        const html = (new PrintLayoutComposerService({
          escapeHtml: (v: unknown) => String(v ?? ''),
        } as any) as any).renderRefundsSection(model);

        expect(html.slice(html.indexOf('data-element-id="rf_net"'))).toContain('>$0<');
      });

      const tipOnlyRow = (over: any = {}) =>
        refundRow({
          id: 86,
          amount: 6300,
          subtotal_refund: 0,
          tax_refund: 0,
          shipping_refund: 0,
          refund_items: [],
          ...over,
        });

      it('QUI-1300 M1: el reembolso solo de propina entra al acumulado — "Propina devuelta: $11.300" y Neto $0', async () => {
        const model: any = { totals: { grand_total: 124300, tip_amount: 11300 }, custom_variables: {} };
        const allItems = refundRow({
          id: 85,
          amount: 118000,
          subtotal_refund: 113000,
          tax_refund: 0,
          shipping_refund: 0,
          refund_items: [refundLine({ id: 1, order_item_id: 11, quantity: 2, refund_amount: 113000 })],
        });
        await (new (Provider as any)(makePrisma([allItems, tipOnlyRow()])) as any).attachRefundsSection(...ids, model);
        const html = (new PrintLayoutComposerService({
          escapeHtml: (v: unknown) => String(v ?? ''),
        } as any) as any).renderRefundsSection(model);

        expect(model.custom_variables.refunds.totals).toMatchObject({
          subtotal_refund: 113000,
          tip_refund: 11300,
          refunded_amount: 124300,
        });
        const tipRow = html.slice(html.indexOf('data-element-id="rf_tip"')).split('</tr>')[0];
        expect(tipRow).toContain(money(11300));
        expect(tipRow).not.toContain(' de ');
        expect(html).toContain('Reembolso #86 (Completado)');
        expect(html.slice(html.indexOf('data-element-id="rf_net"'))).toContain('>$0<');
      });

      it('QUI-1300 M1: solo propina sin productos devueltos imprime la sección sin tabla de productos', async () => {
        const model: any = { totals: { grand_total: 124300, tip_amount: 11300 }, custom_variables: {} };
        await (new (Provider as any)(makePrisma([tipOnlyRow({ amount: 5000 })])) as any).attachRefundsSection(...ids, model);
        const html = (new PrintLayoutComposerService({
          escapeHtml: (v: unknown) => String(v ?? ''),
        } as any) as any).renderRefundsSection(model);

        expect(model.custom_variables.refunds.lines).toEqual([]);
        expect(model.custom_variables.refunds.totals).toMatchObject({ tip_refund: 5000, refunded_amount: 5000 });
        expect(html).toContain('REEMBOLSOS');
        expect(html).not.toContain('Cant. devuelta');
        expect(html).toContain(`$${money(5000)} de $${money(11300)}`);
        expect(html.slice(html.indexOf('data-element-id="rf_net"'))).toContain(money(119300));
      });

      it('QUI-1300 M1: una fila sin ítems en una orden sin propina sigue sin contar (no es solo de propina)', async () => {
        const out = await print(5000, [refundRow(), tipOnlyRow({ id: 87, amount: 900 })]);
        expect(out.totals.refunded_amount).toBe(2500);
      });

      it('QUI-1300 M1: una fila sin ítems ni desglose que supera la propina (reembolso directo del pago) no se imprime como propina', async () => {
        const model: any = { totals: { grand_total: 124300, tip_amount: 11300 }, custom_variables: {} };
        const paymentRefund = tipOnlyRow({ id: 88, amount: 60000 });
        await (new (Provider as any)(makePrisma([refundRow(), paymentRefund])) as any).attachRefundsSection(...ids, model);

        expect(model.custom_variables.refunds.totals.tip_refund ?? 0).toBe(0);
        expect(model.custom_variables.refunds.totals.refunded_amount).toBe(2500);
      });

      it('QUI-1300 MINOR-1: en una orden sin propina ninguna fila sin desglose se imprime con «Propina» en su encabezado', async () => {
        const model: any = { totals: { grand_total: 113000 }, custom_variables: {} };
        const withBreakdown = refundRow({
          id: 90,
          amount: 2500,
          subtotal_refund: 2500,
          tax_refund: 0,
          shipping_refund: 0,
        });
        // Fila antigua con productos pero sin columnas de desglose.
        const legacy = refundRow({ id: 91, amount: 4000, refund_items: [refundLine({ id: 302, refund_amount: 4000 })] });
        // Reembolso directo del pago: sin productos y columnas en 0.
        const paymentRefund = tipOnlyRow({ id: 92, amount: 60000 });
        await (new (Provider as any)(makePrisma([withBreakdown, legacy, paymentRefund])) as any).attachRefundsSection(...ids, model);
        const html = (new PrintLayoutComposerService({
          escapeHtml: (v: unknown) => String(v ?? ''),
        } as any) as any).renderRefundsSection(model);

        const rows = model.custom_variables.refunds.refunds;
        expect(rows.map((r: any) => r.tip_refund)).toEqual([0, 0, 0]);
        expect(model.custom_variables.refunds.totals.tip_refund).toBe(0);
        expect(html).toContain('Reembolso #92 (Completado)');
        expect(html).not.toContain('Propina');
      });

      it('QUI-1300 MINOR-1: la propina por fila se acota a la que la orden cobró y el acumulado es la suma de las filas', async () => {
        const model: any = { totals: { grand_total: 124300, tip_amount: 11300 }, custom_variables: {} };
        const first = refundRow({
          id: 93,
          amount: 64300,
          subtotal_refund: 56500,
          tax_refund: 0,
          shipping_refund: 0,
          refund_items: [refundLine({ id: 1, order_item_id: 11, quantity: 1, refund_amount: 56500 })],
        });
        // Fila antigua con productos y sin desglose: todo su monto queda como residuo.
        const legacy = refundRow({ id: 94, amount: 56500, refund_items: [refundLine({ id: 2, order_item_id: 11, quantity: 1, refund_amount: 56500 })] });
        await (new (Provider as any)(makePrisma([first, legacy])) as any).attachRefundsSection(...ids, model);
        const html = (new PrintLayoutComposerService({
          escapeHtml: (v: unknown) => String(v ?? ''),
        } as any) as any).renderRefundsSection(model);

        const rows = model.custom_variables.refunds.refunds;
        expect(rows.map((r: any) => r.tip_refund)).toEqual([7800, 3500]);
        expect(model.custom_variables.refunds.totals.tip_refund).toBe(11300);
        expect(html).toContain(`Propina: $${money(3500)}`);
        expect(html).not.toContain(`Propina: $${money(56500)}`);
      });
    });

    it('sin refunds deja el modelo intacto (sin llave refunds)', async () => {
      const provider = new SalesOrderInvoiceDataProvider(makePrisma([]));
      const model: any = { custom_variables: {} };

      await (provider as any).attachRefundsSection(7, model);

      expect(model.custom_variables.refunds).toBeUndefined();
    });
  });

  describe('composer (paso 9b)', () => {
    const compiler: any = {
      escapeHtml: (v: unknown) => String(v ?? ''),
      compile: jest.fn((tpl: string) => ({ compiled: `<div>${tpl}</div>` })),
    };
    const composer = () => new PrintLayoutComposerService(compiler);

    const modelWith = (over: any = {}) =>
      ({
        totals: { grand_total: 5000 },
        custom_variables: {
          refunds: {
            lines: [
              {
                order_item_id: 11,
                product_name: 'Café',
                refunded_qty: 1,
                refunded_amount: 2500,
                refunded_amount_formatted: '$2.500',
                nc_covered_qty: 1,
                nc_covered_amount: 2500,
                notes: [{ credit_note_id: 12, invoice_number: 'NC-1', status: 'accepted' }],
              },
            ],
            totals: {
              refunded_amount: 2500,
              refunded_amount_formatted: '$2.500',
              nc_covered_amount: 2500,
              nc_covered_amount_formatted: '$2.500',
            },
            refunds: [
              {
                id: 55,
                state: 'completed',
                amount: 2500,
                amount_formatted: '$2.500',
                refund_method: 'cash',
                reason: 'cliente devolvió',
              },
            ],
          },
        },
        ...over,
      }) as any;

    it('con sección: pinta sec_refunds + REEMBOLSOS + neto derivado', () => {
      const html = (composer() as any).renderRefundsSection(modelWith());

      expect(html).toContain('sec_refunds');
      expect(html).toContain('REEMBOLSOS');
      expect(html).toContain('Reembolsado:');
      expect(html).toContain('Cubierto por NC:');
      expect(html).toContain('Neto:');
      expect(html).toContain('NC-1');
      expect(html).toContain('Reembolso #55');
    });

    it('sin refunds: string vacío (salida byte-idéntica)', () => {
      expect((composer() as any).renderRefundsSection({ totals: {}, custom_variables: {} })).toBe('');
      expect((composer() as any).renderRefundsSection({ totals: {} })).toBe('');
      expect(
        (composer() as any).renderRefundsSection(modelWith({ custom_variables: { refunds: { lines: [] } } })),
      ).toBe('');
    });

    it('custom_template queda excluida por diseño (plantilla total de la tienda)', () => {
      const html = composer().compose(
        { custom_template: '<div>Mi diseño</div>', sections: [], paper: {}, styles: {} } as any,
        modelWith(),
      );

      expect(compiler.compile).toHaveBeenCalledWith('<div>Mi diseño</div>', expect.anything(), 'dummy', undefined);
      expect(html).not.toContain('sec_refunds');
      expect(html).not.toContain('REEMBOLSOS');
    });
  });
});
