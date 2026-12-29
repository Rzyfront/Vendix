// Dependencias reales del listener que el test sustituye: el proveedor SMTP/SES
// y el Print Gateway (su grafo completo no hace falta para el contrato).
jest.mock('../../../../email/email.service', () => ({ EmailService: class {} }));
jest.mock('../services/print-gateway.service', () => ({ PrintGatewayService: class {} }));

import { CashSessionBlindCloseEmailListener } from './cash-session-blind-close-email.listener';
import { buildBlindCloseEmail } from '../../cash-registers/sessions/blind-close-email.template';
import type { CashSessionCloseReport } from '../../cash-registers/sessions/interfaces/cash-session-close-report.interface';
import type { CashRegisterClosedEvent } from '../../cash-registers/sessions/sessions.service';

/**
 * QUI-1171 — «Cierre de caja ciego»: al cerrar con el flag activo, el dueño
 * recibe por correo el detalle del ticket de cierre. El envío nunca hace fallar
 * el cierre.
 */
const REPORT: CashSessionCloseReport = {
  session: {
    id: 77,
    status: 'closed',
    register: { id: 3, name: 'Caja Principal', code: 'C1' },
    opened_by: { id: 15, name: 'Ana Torres' },
    closed_by: { id: 15, name: 'Ana Torres' },
    opened_at: '2026-12-06T13:00:00.000Z',
    closed_at: '2026-12-06T23:30:00.000Z',
    closing_notes: 'Turno sin novedades',
  },
  currency: { code: 'COP', symbol: '$' },
  cash: {
    opening: 100000,
    cash_sales: 850000,
    cash_in: { count: 1, total: 20000 },
    cash_out: { count: 1, total: 50000 },
    cash_refunds: { count: 1, total: 10000 },
    expected: 910000,
    declared: 905000,
    difference: -5000,
  },
  payment_methods: [
    { method: 'cash', count: 24, total: 850000 },
    { method: 'card', count: 11, total: 430000 },
  ],
  transfers: null,
  consolidated: { rows: [], totals: { entered: 0, exited: 0, expected: 0 } },
  cash_breakdown: {
    opening: 100000,
    sales: 850000,
    cash_in: 20000,
    refunds: 10000,
    cancellations: 0,
    withdrawals: 50000,
    expected: 910000,
    counted: 905000,
    difference: -5000,
  },
  outflows: [
    {
      id: 1,
      at: '2026-12-06T18:00:00.000Z',
      kind: 'withdrawal',
      order_id: null,
      order_number: null,
      payment_method: 'cash',
      amount: 50000,
      reason: 'Pago a proveedor',
      reference: null,
      notes: 'Pago a proveedor',
      user_name: 'Ana Torres',
    },
    {
      id: 2,
      at: '2026-12-06T19:00:00.000Z',
      kind: 'refund',
      order_id: 9,
      order_number: 'POS-0009',
      payment_method: 'cash',
      amount: 10000,
      reason: null,
      reference: null,
      notes: null,
      user_name: 'Ana Torres',
    },
  ],
  inflows: [
    {
      id: 3,
      at: '2026-12-06T15:00:00.000Z',
      amount: 20000,
      reference: 'Base extra',
      notes: null,
      user_name: 'Ana Torres',
      payment_method: 'cash',
    },
  ],
  sales_summary: {
    orders_count: 35,
    payments_count: 35,
    subtotal: 1075630,
    discounts: 20000,
    product_taxes: 204370,
    shipping_taxes: 0,
    taxes: 204370,
    shipping: 0,
    tips: 0,
    grand_total: 1280000,
    orders_grand_total: 1280000,
    average_ticket: 36571.43,
    cancelled: { count: 2, total: 64000 },
  },
  integrity: { sales_match: true, notes: [] },
  sales: {
    orders_count: 35,
    payments_count: 35,
    subtotal: 1075630,
    discounts: 20000,
    product_taxes: 204370,
    shipping_taxes: 0,
    taxes: 204370,
    shipping: 0,
    tips: 0,
    grand_total: 1280000,
    average_ticket: 36571.43,
  },
  refunds: {
    count: 1,
    total: 10000,
    by_method: [],
    payment_cancellations: { count: 1, total: 15000 },
  },
  returns: {
    refunds_count: 1,
    refunds_total: 10000,
    refunds_tax: 1597,
    payments_cancelled_count: 1,
    payments_cancelled_total: 15000,
  },
  net: { net_sales: 1270000, net_taxes: 202773 },
  pending_collection: { count: 0, total: 0 },
  discounts: {
    orders_with_discount: 0,
    total: 0,
    promotions: [],
    coupons: [],
    other: { count: 0, total: 0 },
  },
  generated_at: '2026-12-06T23:30:00.000Z',
};

const EVENT: CashRegisterClosedEvent = {
  session_id: 77,
  store_id: 10,
  organization_id: 6,
  expected_amount: 910000,
  actual_amount: 905000,
  difference: -5000,
  user_id: 15,
  blind_close: true,
};

describe('buildBlindCloseEmail — detalle del ticket de cierre (QUI-1171)', () => {
  const email = buildBlindCloseEmail({
    report: REPORT,
    storeName: 'Tienda Centro',
    openedAt: '06/12/2026 08:00 a. m.',
    closedAt: '06/12/2026 06:30 p. m.',
  });

  it('el asunto nombra el cierre ciego, la caja, la tienda y la hora de cierre', () => {
    expect(email.subject).toBe(
      'Cierre de caja ciego · Caja Principal · Tienda Centro · 06/12/2026 06:30 p. m.',
    );
  });

  it('incluye contado, esperado, diferencia, cajero, caja y horas en la zona de la tienda', () => {
    expect(email.text).toContain('Caja: Caja Principal');
    expect(email.text).toContain('Cajero: Ana Torres');
    expect(email.text).toContain('Apertura: 06/12/2026 08:00 a. m.');
    expect(email.text).toContain('Cierre: 06/12/2026 06:30 p. m.');
    expect(email.text).toContain('Efectivo contado: $905.000');
    expect(email.text).toContain('Efectivo esperado: $910.000');
    expect(email.text).toContain('Faltante: $5.000');
  });

  it('incluye ventas en efectivo, cada método de pago, impuestos, devoluciones, cancelaciones y movimientos', () => {
    expect(email.text).toContain('Ventas en efectivo: $850.000');
    expect(email.text).toContain('Efectivo (24): $850.000');
    expect(email.text).toContain('Tarjeta (11): $430.000');
    expect(email.text).toContain('Impuestos: $204.370');
    expect(email.text).toContain('Devoluciones (1): $10.000');
    expect(email.text).toContain('Pagos anulados (1): $15.000');
    expect(email.text).toContain('Órdenes canceladas (2): $64.000');
    expect(email.text).toContain('Entrada $20.000 · Ana Torres · Base extra');
    expect(email.text).toContain('Retiro $50.000 (Efectivo) · Ana Torres');
    expect(email.text).toContain('Reembolso $10.000 (Efectivo) · Orden POS-0009 · Ana Torres');
    expect(email.text).toContain('Notas del cierre: Turno sin novedades');
  });
});

describe('buildBlindCloseEmail — canceladas y devueltas (QUI-1378)', () => {
  const REVERSALS: NonNullable<CashSessionCloseReport['reversals']> = {
    cancellations: { count: 17, total: 90000, tax: 4200 },
    refunds: { count: 1, total: 10000, tax: 1597 },
    money: { cash_out: 10000, other_out: 0, never_entered: 80000, unrecorded_cash: 0, to_return: 0, cash_due: 0 },
    in_both: 2,
    unassigned: 0,
    unexplained: { count: 1, total: 25000 },
    show_detail: true,
    rows: [
      { kind: 'cancellation', order_id: 8, order_number: 'POS-0008', at: '2026-12-06T18:00:00.000Z', total: 25000, reason: null, unexplained: 1 },
      { kind: 'refund', order_id: 9, order_number: 'POS-0009', at: '2026-12-06T19:00:00.000Z', total: 10000, reason: '<b>Frío</b>', unexplained: 0 },
    ],
    more: 3,
  };
  const text = (reversals?: typeof REVERSALS) =>
    buildBlindCloseEmail({
      report: { ...REPORT, reversals }, storeName: 'T', openedAt: 'a', closedAt: 'b',
    }).text;

  it('QUI-1463: trae las transferencias verificadas, las que faltan y las que no llegaron, solo si las hubo', () => {
    const transfers = { confirmed: { count: 2, total: 150000 }, missing: { count: 1, total: 30000 }, not_arrived: { count: 1, total: 20000 } };
    const body = buildBlindCloseEmail({
      report: { ...REPORT, transfers }, storeName: 'T', openedAt: 'a', closedAt: 'b',
    }).text;
    expect(body).toContain('TRANSFERENCIAS\nVerificadas (2): $150.000\nPor verificar (1): $30.000\nNo llegó (1): $20.000\nAsí estaban al generar este reporte. Solo ventas de este turno.');
    expect(text()).not.toContain('TRANSFERENCIAS');
  });

  it('trae cantidad, valor, impuesto, listado corto y lo que falta explicar', () => {
    const body = text(REVERSALS);
    expect(body).toContain('Canceladas (17): $90.000 · Impuesto: $4.200');
    // Two different figures cannot share the name.
    expect(body).toContain('Cobradas y luego anuladas (');
    expect(body).not.toContain('Órdenes canceladas (');
    expect(body).toContain('- #POS-0008: $25.000 · Sin motivo · Sin explicación');
    expect(body).toContain('Devueltas (1): $10.000 · Impuesto: $1.597');
    // Only one figure of what was given back.
    expect(body).not.toContain('Devoluciones (');
    expect(body).not.toContain('Impuesto reembolsado');
    expect(body).toContain('y 3 más');
    expect(body).toContain('2 órdenes están en los dos grupos: no las sumes dos veces');
    expect(body).toContain('Cancelado sin cobrar (nunca entró): $80.000');
    expect(body).toContain('Entregados sin explicación (1): $25.000');
  });

  it('solo totales: sin listado y con el total completo', () => {
    const body = text({ ...REVERSALS, show_detail: false });
    expect(body).toContain('Canceladas (17): $90.000');
    expect(body).not.toContain('#POS-0008');
    expect(body).not.toContain('y 3 más');
  });

  it('dice aparte lo que falta devolver y el efectivo que no ha salido de caja', () => {
    const body = text({ ...REVERSALS, money: { ...REVERSALS.money, to_return: 100000, cash_due: 50000 } });
    expect(body).toContain('Pendiente por devolver: $100.000');
    expect(body).toContain('Efectivo por salir de caja: $50.000');
    expect(text(REVERSALS)).not.toMatch(/Pendiente por devolver|Efectivo por salir de caja/);
  });

  const none = { count: 0, total: 0, tax: 0 };
  const NOTHING: typeof REVERSALS = {
    ...REVERSALS, cancellations: none, refunds: none, in_both: 0, unexplained: none, rows: [], more: 0,
    money: { cash_out: 0, other_out: 0, never_entered: 0, unrecorded_cash: 0, to_return: 0, cash_due: 0 },
  };

  it('sin nada cancelado ni devuelto dice 0 una sola vez, sin líneas vacías', () => {
    const quiet = {
      ...REPORT, reversals: NOTHING,
      returns: { refunds_count: 0, refunds_total: 0, refunds_tax: 0, payments_cancelled_count: 0, payments_cancelled_total: 0 },
      sales_summary: { ...REPORT.sales_summary, cancelled: { count: 0, total: 0 } },
    };
    const body = buildBlindCloseEmail({ report: quiet, storeName: 'T', openedAt: 'a', closedAt: 'b' }).text;
    expect(body).toContain('\n\nCANCELADAS Y DEVUELTAS\nCanceladas (0): $0\nDevueltas (0): $0\n\nMOVIMIENTOS DE CAJA');
    expect(body).not.toMatch(/DEVOLUCIONES Y CANCELACIONES|Pagos anulados|Cobradas y luego anuladas/);
    expect(body).not.toContain('\n\n\n');
  });

  it('con 0 canceladas, un pago anulado se sigue diciendo con su propio nombre', () => {
    const body = text(NOTHING);
    expect(body).toContain('DEVOLUCIONES Y CANCELACIONES\nPagos anulados (1): $15.000\nCobradas y luego anuladas (2): $64.000\n\nCANCELADAS Y DEVUELTAS\nCanceladas (0): $0');
    expect(body).not.toContain('Órdenes canceladas (');
  });

  it('con solo canceladas o solo devueltas, la otra sale en 0', () => {
    expect(text({ ...REVERSALS, refunds: none })).toMatch(/Canceladas \(17\): \$90\.000[^]*Devueltas \(0\): \$0\n/);
    expect(text({ ...REVERSALS, cancellations: none })).toMatch(/Canceladas \(0\): \$0\nDevueltas \(1\): \$10\.000/);
  });

  it('un cierre viejo sin datos no inventa un 0', () => {
    expect(text()).not.toContain('CANCELADAS Y DEVUELTAS');
    const doubt = text({ ...NOTHING, uncertain: ['refund'] });
    expect(doubt).toContain('Canceladas (0): $0\nNo se pudo confirmar si hubo devueltas: revisa el reporte por período');
    expect(doubt).not.toContain('Devueltas (');
    // What the closing did count is not hidden.
    expect(doubt).toContain('Devoluciones (1): $10.000');
    const both = text({ ...NOTHING, uncertain: ['cancellation', 'refund'] });
    expect(both).toContain('CANCELADAS Y DEVUELTAS\nNo se pudo confirmar si hubo canceladas: revisa el reporte por período\nNo se pudo confirmar si hubo devueltas');
    expect(text({ ...NOTHING, uncertain: ['refund'], refunds_elsewhere: 1 })).toContain(
      'Canceladas (0): $0\nEl reembolso que cuenta este cierre salió de otra caja o de otro turno',
    );
  });

  it('dice si no se pudieron cargar y si alguna no tiene caja', () => {
    const failed = buildBlindCloseEmail({
      report: { ...REPORT, reversals_failed: true }, storeName: 'T', openedAt: 'a', closedAt: 'b',
    }).text;
    expect(failed).toContain('No se pudieron cargar las canceladas y devueltas');
    expect(failed).toContain('Devoluciones (1): $10.000');
    expect(failed).not.toMatch(/Canceladas \(|Devueltas \(/);
    expect(text({ ...REVERSALS, unassigned: 1 })).toContain('1 cancelación o devolución de este turno no tiene caja identificada');
    expect(text(REVERSALS)).not.toContain('caja identificada');
  });
});

describe('CashSessionBlindCloseEmailListener (QUI-1171)', () => {
  const setup = (overrides: {
    owners?: { email: string | null }[];
    store?: { name: string; organization_id: number } | null;
    render?: jest.Mock;
    send?: jest.Mock;
    flowEmail?: boolean;
    enqueuedEmails?: jest.Mock;
  } = {}) => {
    const sendEmail =
      overrides.send ?? jest.fn().mockResolvedValue({ success: true });
    const renderDocument =
      overrides.render ??
      jest.fn().mockResolvedValue({ html: '<html>TICKET DE CIERRE</html>' });
    const usersFindMany = jest
      .fn()
      .mockResolvedValue(overrides.owners ?? [{ email: 'Dueno@Tienda.co' }]);
    const getCloseReport = jest.fn().mockResolvedValue(REPORT);
    const executeRaw = jest.fn().mockResolvedValue(1);
    const globalPrisma = {
      $executeRaw: executeRaw,
      users: { findMany: usersFindMany },
      stores: {
        findUnique: jest
          .fn()
          .mockResolvedValue(
            overrides.store === undefined
              ? { name: 'Tienda Centro', organization_id: 6 }
              : overrides.store,
          ),
      },
    };
    const storePrisma = {
      store_settings: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }),
      },
    };
    const storeContext = {
      runInStoreContext: jest.fn((_id: number, cb: () => Promise<unknown>) => cb()),
    };
    const enqueuedEmails =
      overrides.enqueuedEmails ?? jest.fn().mockResolvedValue(new Set());
    const moduleRef = { get: jest.fn().mockReturnValue({ getCloseReport, enqueuedEmails }) };
    // Flujo `cash_blind_close_email` sin configuración: el correo sale (como hoy).
    const resolveFlow = jest
      .fn()
      .mockResolvedValue({ email_enabled: overrides.flowEmail ?? true });
    const listener = new CashSessionBlindCloseEmailListener(
      { sendEmail } as any,
      globalPrisma as any,
      storePrisma as any,
      storeContext as any,
      moduleRef as any,
      { renderDocument } as any,
      { resolveFlow } as any,
    );
    return {
      listener,
      sendEmail,
      renderDocument,
      usersFindMany,
      getCloseReport,
      storeContext,
      resolveFlow,
      enqueuedEmails,
      executeRaw,
    };
  };

  it('envía al dueño el ticket de cierre (HTML del Print Gateway) y el detalle en texto', async () => {
    const { listener, sendEmail, renderDocument, usersFindMany, storeContext } = setup();

    await listener.handle(EVENT);

    expect(storeContext.runInStoreContext).toHaveBeenCalledWith(10, expect.any(Function));
    expect(usersFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organization_id: 6,
          state: 'active',
          user_roles: {
            some: {
              roles: {
                name: 'owner',
                OR: [{ organization_id: null }, { organization_id: 6 }],
              },
            },
          },
        }),
      }),
    );
    expect(renderDocument).toHaveBeenCalledWith(10, 'cash_session_close', 77);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, html, text] = sendEmail.mock.calls[0];
    expect(to).toBe('dueno@tienda.co');
    expect(subject).toContain('Cierre de caja ciego · Caja Principal · Tienda Centro');
    expect(html).toBe('<html>TICKET DE CIERRE</html>');
    expect(text).toContain('Efectivo esperado: $910.000');
    expect(text).toContain('Efectivo contado: $905.000');
  });

  it('el HTML del correo sale sin el <script> del diseñador de plantillas', async () => {
    const render = jest.fn().mockResolvedValue({
      html:
        '<html><body><div>TICKET DE CIERRE</div>' +
        "<script>document.addEventListener('click', function(e){ parent.postMessage({}, '*'); });</script>" +
        '<SCRIPT type="text/javascript" src="x.js"></SCRIPT></body></html>',
    });
    const { listener, sendEmail } = setup({ render });

    await listener.handle(EVENT);

    const html = sendEmail.mock.calls[0][2] as string;
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain('postMessage');
    expect(html).toBe('<html><body><div>TICKET DE CIERRE</div></body></html>');
  });

  it('QUI-1196: con el flujo del cierre ciego apagado en la tienda no envía ni arma el reporte', async () => {
    const { listener, sendEmail, getCloseReport, usersFindMany, resolveFlow } = setup({
      flowEmail: false,
    });
    await listener.handle(EVENT);
    expect(resolveFlow).toHaveBeenCalledWith(EVENT.store_id, 'cash_blind_close_email');
    expect(sendEmail).not.toHaveBeenCalled();
    expect(getCloseReport).not.toHaveBeenCalled();
    expect(usersFindMany).not.toHaveBeenCalled();
  });

  it('flag apagado (cierre normal): no envía correo', async () => {
    const { listener, sendEmail, getCloseReport } = setup();
    await listener.handle({ ...EVENT, blind_close: false });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(getCloseReport).not.toHaveBeenCalled();
  });

  it('si el ticket no se puede renderizar, el correo sale con el detalle en texto', async () => {
    const { listener, sendEmail } = setup({
      render: jest.fn().mockRejectedValue(new Error('gateway caído')),
    });
    await listener.handle(EVENT);
    const html = sendEmail.mock.calls[0][2] as string;
    expect(html).toContain('Efectivo esperado: $910.000');
    expect(html).toContain('Faltante: $5.000');
  });

  it('un fallo del envío no se propaga (el cierre no falla)', async () => {
    const { listener } = setup({
      send: jest.fn().mockRejectedValue(new Error('SMTP caído')),
    });
    await expect(listener.handle(EVENT)).resolves.toBeUndefined();
  });

  it('sin dueño con correo no envía nada y no falla', async () => {
    const { listener, sendEmail } = setup({ owners: [] });
    await expect(listener.handle(EVENT)).resolves.toBeUndefined();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('toma los dueños de la organización de la tienda, no la del evento', async () => {
    const { listener, usersFindMany } = setup({
      store: { name: 'Tienda Centro', organization_id: 9 },
    });
    await listener.handle({ ...EVENT, organization_id: 6 });
    const where = usersFindMany.mock.calls[0][0].where;
    expect(where.organization_id).toBe(9);
    expect(where.user_roles.some.roles).toEqual({
      name: 'owner',
      OR: [{ organization_id: null }, { organization_id: 9 }],
    });
  });

  it('si la tienda no existe no busca dueños ni envía', async () => {
    const { listener, sendEmail, usersFindMany } = setup({ store: null });
    await expect(listener.handle(EVENT)).resolves.toBeUndefined();
    expect(usersFindMany).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('QUI-1379: el dueño que ya tiene «Enviar cada cierre» no recibe este; los demás sí', async () => {
    const { listener, sendEmail, enqueuedEmails } = setup({
      owners: [{ email: 'A@x.co' }, { email: 'b@x.co' }],
      enqueuedEmails: jest.fn().mockResolvedValue(new Set(['a@x.co'])),
    });
    await listener.handle(EVENT);
    expect(enqueuedEmails).toHaveBeenCalledWith('cash_close_report', 10, 77, { blind_close: true });
    expect(sendEmail.mock.calls.map((c) => c[0])).toEqual(['b@x.co']);
  });

  it('QUI-1379: si no se puede saber quién tiene el nuevo, el correo sale a todos', async () => {
    const { listener, sendEmail, executeRaw } = setup({
      enqueuedEmails: jest.fn().mockRejectedValue(new Error('sin base')),
    });
    await listener.handle(EVENT);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    // Queda anotado antes de salir: el repaso no se lo repite a los dueños.
    expect(executeRaw.mock.calls[0][0].values).toEqual([77, 10]);
    expect(executeRaw.mock.invocationCallOrder[0]).toBeLessThan(sendEmail.mock.invocationCallOrder[0]);
    const known = setup();
    await known.listener.handle(EVENT);
    expect(known.executeRaw).not.toHaveBeenCalled();
  });

  it('no repite el correo a un mismo dueño', async () => {
    const { listener, sendEmail } = setup({
      owners: [{ email: 'a@x.co' }, { email: 'A@X.co ' }, { email: 'b@x.co' }],
    });
    await listener.handle(EVENT);
    expect(sendEmail.mock.calls.map((c) => c[0])).toEqual(['a@x.co', 'b@x.co']);
  });
});
