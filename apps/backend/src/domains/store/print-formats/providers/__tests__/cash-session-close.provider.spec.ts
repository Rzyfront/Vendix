/**
 * Proveedor del reporte de cierre de caja (`cash_session_close`).
 *
 *  1. IDOR: una sesión de OTRA tienda → PRINT_DOCUMENT_NOT_FOUND_001 y
 *     `getCloseReport` ni se invoca.
 *  2. Id inválido / sesión inexistente → 404.
 *  3. Camino feliz: las cifras son las de `getCloseReport` (sin recalcular) y
 *     las fechas salen en la zona de la tienda.
 *  4. Composer: la sección `cash_session_report` pinta los bloques y respeta
 *     el ancho (tablas `csr-table`, monto `csr-amt`).
 */
import { CashSessionCloseDataProvider } from '../cash-session-close.provider';
import { PrintLayoutComposerService } from '../../services/print-layout-composer.service';
import { PrintTemplateCompilerService } from '../../services/print-template-compiler.service';

describe('CashSessionCloseDataProvider', () => {
  const build = (opts: { owned?: boolean; report?: any; notFound?: boolean } = {}) => {
    const sample = new CashSessionCloseDataProvider({} as any, {} as any);
    const getCloseReport = jest.fn();
    const prisma: any = {
      cash_register_sessions: {
        findFirst: jest
          .fn()
          .mockResolvedValue(opts.owned === false ? null : { id: 55 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      stores: {
        findFirst: jest.fn().mockResolvedValue({
          name: 'Tienda Demo',
          legal_name: 'Demo SAS',
          logo_url: null,
          phone: '300',
          addresses: [{ address_line1: 'Calle 1', city: 'Cali' }],
          organizations: { tax_id: '900' },
        }),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: {},
          stores: { timezone: 'America/Bogota' },
        }),
      },
    };
    const sessions = { getCloseReport };
    getCloseReport.mockImplementation(async () => {
      if (opts.notFound) {
        throw Object.assign(new Error('nf'), { status: 404 });
      }
      return opts.report;
    });
    const moduleRef: any = { get: jest.fn().mockReturnValue(sessions) };
    return {
      provider: new CashSessionCloseDataProvider(prisma, moduleRef),
      prisma,
      getCloseReport,
      sample,
    };
  };

  it('sesión de otra tienda → PRINT_DOCUMENT_NOT_FOUND_001 sin llamar a getCloseReport (IDOR)', async () => {
    const { provider, prisma, getCloseReport } = build({ owned: false });
    await expect(provider.fetchDocumentData(7, 55)).rejects.toMatchObject({
      errorCode: 'PRINT_DOCUMENT_NOT_FOUND_001',
    });
    expect(prisma.cash_register_sessions.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 55, store_id: 7 } }),
    );
    expect(getCloseReport).not.toHaveBeenCalled();
  });

  it('id inválido → PRINT_DOCUMENT_NOT_FOUND_001', async () => {
    const { provider } = build();
    await expect(provider.fetchDocumentData(7, 'abc')).rejects.toMatchObject({
      errorCode: 'PRINT_DOCUMENT_NOT_FOUND_001',
    });
  });

  it('getCloseReport 404 → PRINT_DOCUMENT_NOT_FOUND_001', async () => {
    const { provider } = build({ notFound: true });
    await expect(provider.fetchDocumentData(7, 55)).rejects.toMatchObject({
      errorCode: 'PRINT_DOCUMENT_NOT_FOUND_001',
    });
  });

  it('camino feliz: cifras de getCloseReport sin recalcular, fechas en zona de la tienda', async () => {
    const base = await build().sample.getSampleData();
    const report = {
      ...(base.custom_variables as any).cash_report,
    };
    // Quitar los campos añadidos por el mapeo para reconstruir un reporte crudo.
    report.session = {
      ...report.session,
      id: 55,
      opened_at: '2026-10-14T13:00:00.000Z',
      closed_at: '2026-10-14T23:30:00.000Z',
    };
    report.cash = { ...report.cash, expected: 123456, declared: 120000, difference: -3456 };
    const { provider, getCloseReport } = build({ report });
    const model = await provider.fetchDocumentData(7, 55);

    expect(getCloseReport).toHaveBeenCalledWith(55);
    const cr = (model.custom_variables as any).cash_report;
    expect(cr.cash.expected).toBe(123456);
    expect(cr.cash.difference).toBe(-3456);
    // 13:00Z = 08:00 en Bogotá (UTC-5)
    expect(cr.session.opened_at_formatted).toContain('14/10/2026');
    expect(cr.session.opened_at_formatted).toMatch(/08:00/);
    expect(model.store.name).toBe('Tienda Demo');
    expect(model.store.tax_id).toBe('900');
    expect(model.document.number).toBe('Sesión #55');
  });

  it('composer: la sección cash_session_report pinta el reporte dentro de tablas con monto nowrap', async () => {
    const { sample } = build();
    const data = await sample.getSampleData();
    const composer = new PrintLayoutComposerService(
      new PrintTemplateCompilerService(),
    );
    const html = composer.compose(
      {
        paper: { format: 'thermal_80', width_mm: 80, is_roll: true, copies: 1 },
        styles: { font_family: 'Arial', font_size_base_pt: 8.5, primary_color: '#000' },
        sections: [
          { id: 'sec_header', type: 'header', title: 'h', enabled: true, order: 1 },
          { id: 'sec_cash_report', type: 'cash_session_report', title: 'c', enabled: true, order: 2 },
          { id: 'sec_footer', type: 'footer', title: 'f', enabled: true, order: 3 },
        ],
        columns: [],
      } as any,
      data,
    );
    expect(html).toContain('CIERRE DE CAJA');
    expect(html).toContain('Lo que debe haber');
    expect(html).toContain('Cómo se llega al efectivo');
    expect(html).toContain('Salidas de la sesión');
    expect(html).toContain('Firma cajero');
    expect(html).toContain('csr-table');
    expect(html).toContain('csr-amt');
    expect(html).toContain('Faltante');
    expect(html).toContain('-$5.000');
  });

  it('composer: respaldo legacy sin consolidado ni desglose', async () => {
    const { sample } = build();
    const data: any = await sample.getSampleData();
    delete data.custom_variables.cash_report.consolidated;
    delete data.custom_variables.cash_report.cash_breakdown;
    const composer = new PrintLayoutComposerService(
      new PrintTemplateCompilerService(),
    );
    const html = composer.compose(
      {
        paper: { format: 'thermal_80', width_mm: 80, is_roll: true, copies: 1 },
        styles: { font_family: 'Arial', font_size_base_pt: 8.5, primary_color: '#000' },
        sections: [
          { id: 'sec_cash_report', type: 'cash_session_report', title: 'c', enabled: true, order: 1 },
        ],
        columns: [],
      } as any,
      data,
    );
    expect(html).toContain('Métodos de pago');
    expect(html).toContain('Efectivo');
    expect(html).toContain('Ventas cobradas');
    expect(html).not.toContain('Lo que debe haber');
  });

  describe('composer: entradas y detalle de salidas', () => {
    const render = async (patch: (cr: any) => void) => {
      const { provider, sample } = build();
      const data: any = await sample.getSampleData();
      patch(data.custom_variables.cash_report);
      void provider;
      const composer = new PrintLayoutComposerService(
        new PrintTemplateCompilerService(),
      );
      return composer.compose(
        {
          paper: { format: 'thermal_80', width_mm: 80, is_roll: true, copies: 1 },
          styles: { font_family: 'Arial', font_size_base_pt: 8.5, primary_color: '#000' },
          sections: [
            { id: 'sec_cash_report', type: 'cash_session_report', title: 'c', enabled: true, order: 1 },
          ],
          columns: [],
        } as any,
        data,
      );
    };

    it('pinta Entradas de la sesión con referencia y notas, y salida sin repetidos', async () => {
      const html = await render((cr) => {
        cr.inflows = [
          { id: 1, at: cr.session.closed_at, at_formatted: '14/10/2026 08:00', amount: 2000, reference: 'Cambio', notes: 'Billetes', user_name: null, payment_method: 'cash' },
        ];
        cr.outflows = [
          { ...cr.outflows[0], reason: 'X', reference: 'Taxi', notes: 'X', user_name: null },
        ];
      });
      expect(html).toContain('Entradas de la sesión');
      expect(html).toContain('Cambio · Billetes');
      expect(html).toContain('X · Taxi');
      expect(html).not.toContain('X · Taxi · X');
      expect(html).not.toContain('X · X');
    });

    it('Sin entradas cuando inflows está vacío', async () => {
      const html = await render((cr) => {
        cr.inflows = [];
      });
      expect(html).toContain('Entradas de la sesión');
      expect(html).toContain('Sin entradas');
    });

    // QUI-1288 — resumen opcional de productos.
    it('QUI-1463: pinta las transferencias confirmadas y las que faltan, solo si las hubo', async () => {
      expect(await render((cr) => (cr.transfers = null))).not.toContain('Transferencias');
      const html = await render((cr) => {
        cr.transfers = { confirmed: { count: 2, total: 150000 }, missing: { count: 1, total: 30000 } };
      });
      expect(html).toContain('Transferencias');
      expect(html).toMatch(/Confirmadas \(2\)<\/td><td class="csr-amt">\$150\.000/);
      expect(html).toMatch(/Faltan por confirmar \(1\)<\/td><td class="csr-amt">\$30\.000/);
      expect(html).toContain('Así estaban al generar este reporte. Solo ventas de este turno.');
    });

    it('sin products_sold el cierre no cambia (sin «Productos vendidos»)', async () => {
      const html = await render(() => undefined);
      expect(html).not.toContain('Productos vendidos');
    });

    it('con products_sold pinta producto, cantidad neta y monto neto en tablas', async () => {
      const html = await render((cr) => {
        cr.products_sold = {
          rows: [
            { name: 'Café <grande>', unit: null, net_quantity: 2, net_amount: 6000 },
            { name: 'Queso', unit: 'kg', net_quantity: 0.75, net_amount: 10710 },
          ],
          totals: { net_quantity: 2.75, net_amount: 16710 },
        };
      });
      expect(html).toContain('Productos vendidos');
      expect(html).toContain('2 Café &lt;grande&gt;');
      expect(html).toContain('0,75 kg Queso');
      expect(html).toContain('$10.710');
      expect(html).toContain('Total productos');
      expect(html).toContain('$16.710');
    });

    // QUI-1378 — canceladas y devueltas.
    const reversals = () => ({
      cancellations: { count: 17, total: 90000, tax: 4200 },
      refunds: { count: 1, total: 10000, tax: 1597 },
      money: { cash_out: 10000, other_out: 0, never_entered: 80000, unrecorded_cash: 0, to_return: 0, cash_due: 0 },
      in_both: 1,
      unassigned: 0,
      unexplained: { count: 1, total: 25000 },
      show_detail: true,
      rows: [
        { kind: 'cancellation', order_id: 8, order_number: 'POS-0008', at: '2026-12-06T18:00:00.000Z', total: 25000, reason: null, unexplained: 1 },
        { kind: 'refund', order_id: 9, order_number: 'POS-0009', at: '2026-12-06T19:00:00.000Z', total: 10000, reason: '<b>Frío</b>', unexplained: 0 },
      ],
      more: 3,
    });

    const none = { count: 0, total: 0, tax: 0 };
    const zero = (label: string) =>
      `<tr class="csr-strong"><td class="csr-label">${label} (0)</td><td class="csr-amt">$0</td></tr>`;

    it('sin nada cancelado ni devuelto dice 0, sin impuesto, listado ni tablas vacías', async () => {
      const html = await render(() => undefined);
      const [, section] = html.split('Canceladas y devueltas');
      expect(section).toContain(zero('Canceladas'));
      expect(section).toContain(zero('Devueltas'));
      expect(section.split('Descuentos')[0]).not.toMatch(/Impuesto|Sin motivo|más/);
      expect(html).not.toContain('<table class="csr-table"></table>');
    });

    it('con solo canceladas o solo devueltas, la otra sale en 0', async () => {
      const cancelled = await render((cr) => (cr.reversals = { ...reversals(), refunds: none }));
      expect(cancelled).toContain('Canceladas (17)');
      expect(cancelled).toContain(zero('Devueltas'));
      const refunded = await render((cr) => (cr.reversals = { ...reversals(), cancellations: none }));
      expect(refunded).toContain(zero('Canceladas'));
      expect(refunded).toContain('Devueltas (1)');
    });

    it('un cierre viejo sin datos no inventa un 0', async () => {
      expect(await render((cr) => delete cr.reversals)).not.toContain('Canceladas y devueltas');
      const doubt = await render(
        (cr) => (cr.reversals = { ...reversals(), refunds: none, uncertain: ['refund'] }),
      );
      expect(doubt).not.toContain('Devueltas (');
      expect(doubt).toContain('No se pudo confirmar si hubo devueltas');
      const elsewhere = await render(
        (cr) => (cr.reversals = { ...reversals(), refunds: none, uncertain: ['refund'], refunds_elsewhere: 2 }),
      );
      expect(elsewhere).toContain('Los 2 reembolsos que cuenta este cierre salieron de otra caja o de otro turno');
    });

    it('dice si no se pudieron cargar y si alguna no tiene caja', async () => {
      const failed = await render((cr) => {
        delete cr.reversals;
        cr.reversals_failed = true;
      });
      expect(failed).toContain('No se pudieron cargar las canceladas y devueltas');
      expect(failed).not.toMatch(/Canceladas \(|Devueltas \(/);
      expect(await render((cr) => (cr.reversals = { ...reversals(), unassigned: 2 }))).toContain(
        '2 cancelaciones o devoluciones de este turno no tienen caja identificada',
      );
    });

    it('con reversals pinta cantidad, valor, impuesto, listado, «y N más» y lo que falta explicar', async () => {
      const html = await render((cr) => (cr.reversals = reversals()));
      expect(html).toContain('Canceladas y devueltas');
      expect(html).toContain('Canceladas (17)');
      expect(html).toContain('$90.000');
      expect(html).toContain('$4.200');
      expect(html).toContain('(!) #POS-0008');
      expect(html).toContain('Sin motivo · Sin explicación');
      expect(html).toContain('&lt;b&gt;Frío&lt;/b&gt;');
      expect(html).toContain('y 3 más');
      expect(html).toContain('1 orden está en los dos grupos: no la sumes dos veces');
      expect(html).toContain('Cancelado sin cobrar (nunca entró)');
      expect(html).toContain('(!) 1 entregado sin explicación');
    });

    it('dice aparte lo que falta devolver y el efectivo que no ha salido de caja', async () => {
      const money = { ...reversals().money, to_return: 100000, cash_due: 50000 };
      const html = await render((cr) => (cr.reversals = { ...reversals(), money }));
      expect(html).toMatch(/Pendiente por devolver[^$]*\$100\.000/);
      expect(html).toMatch(/Efectivo por salir de caja[^$]*\$50\.000/);
      expect(await render((cr) => (cr.reversals = reversals()))).not.toMatch(/Pendiente por devolver|Efectivo por salir de caja/);
    });

    it('solo totales: sin listado, con el total completo y lo que falta explicar', async () => {
      const html = await render((cr) => (cr.reversals = { ...reversals(), show_detail: false }));
      expect(html).toContain('Canceladas (17)');
      expect(html).not.toContain('POS-0008');
      expect(html).not.toContain('y 3 más');
      expect(html).toContain('sin explicación');
    });

    it('escapa el HTML del detalle', async () => {
      const html = await render((cr) => {
        cr.inflows = [
          { id: 1, at: cr.session.closed_at, amount: 1, reference: '<b>x</b>', notes: null, user_name: null, payment_method: 'cash' },
        ];
      });
      expect(html).not.toContain('<b>x</b>');
      expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    });
  });

  it('fetchDocumentData calcula at_formatted también para inflows', async () => {
    const base = await build().sample.getSampleData();
    const report = { ...(base.custom_variables as any).cash_report };
    report.inflows = [
      { id: 1, at: '2026-10-14T13:00:00.000Z', amount: 5, reference: null, notes: null, user_name: null, payment_method: 'cash' },
    ];
    const { provider } = build({ report });
    const model = await provider.fetchDocumentData(7, 55);
    expect((model.custom_variables as any).cash_report.inflows[0].at_formatted).toMatch(/08:00/);
  });
});
