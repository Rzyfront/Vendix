import { ApiCatalogService } from './api-catalog.service';
import { bridgeChargeTickets } from './bridge-charge-tickets';
import { createApiBridgeTools } from './api-bridge.tools';
import { changeRiskWarning } from './capability-registry.service';
import { PAYMENT_DISCLAIMER_TEXT } from '../../../domains/store/payment-validation/disclaimer/payment-disclaimer';
import { RequestContextService } from '../../../common/context/request-context.service';

/** The card of a proposed change warns of the same risk as its screen. */
describe('automatic validation risk on the approval card', () => {
  const PATH = 'store/payment-center/assistant/settings';
  const auto = {
    mode: 'auto',
    auto_threshold: 80,
    auto_max_amount: 2_000_000,
    ai: { enabled: true },
  };
  const warn = (
    body: Record<string, unknown>,
    current: Record<string, unknown> | null = auto,
  ) => changeRiskWarning('PATCH', PATH, body, current);

  afterEach(() => jest.restoreAllMocks());

  it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
    ['activating it', { mode: 'auto' }, { ...auto, mode: 'indicator' }, 'Vas a activar'],
    ['raising the cap', { auto_max_amount: 5_000_000 }, auto, '$5.000.000'],
    ['lowering the threshold', { auto_threshold: 60 }, auto, 'puntaje de 60 o más'],
    ['activating it with the AI off', { mode: 'auto' }, { ...auto, mode: 'indicator', ai: { enabled: false } }, 'La IA de validación se enciende'],
  ])('%s explains the risk', (_name, body, current, expected) => {
    const text = warn(body, current);
    expect(text).toContain(expected);
    expect(text).toContain('Puede equivocarse');
    expect(text).toContain('responsabilidad');
  });

  it('is silent when the change does not widen what it validates', () => {
    expect(warn({ auto_max_amount: 1_000_000, auto_threshold: 90 })).toBeUndefined();
    expect(warn({ mode: 'indicator' })).toBeUndefined();
    expect(warn({ enabled: false })).toBeUndefined();
    expect(warn({ auto_max_amount: 5_000_000 }, { ...auto, mode: 'indicator' })).toBeUndefined();
    expect(changeRiskWarning('PATCH', 'store/other', { mode: 'auto' }, null)).toBeUndefined();
  });

  it('warns when the current settings could not be read', () => {
    expect(warn({ auto_max_amount: 5_000_000 }, null)).toContain('Puede equivocarse');
  });

  it('activating it, or accepting the notice, shows the approved text; another change does not', () => {
    expect(warn({ mode: 'auto' }, { ...auto, mode: 'indicator' })).toContain(PAYMENT_DISCLAIMER_TEXT);
    expect(
      changeRiskWarning('POST', 'store/payment-center/assistant/disclaimer/accept', { version: 1 }, null),
    ).toContain(PAYMENT_DISCLAIMER_TEXT);
    expect(warn({ auto_max_amount: 5_000_000 })).not.toContain(PAYMENT_DISCLAIMER_TEXT);
  });

  it('converting the stock unit of many products says what is converted', () => {
    const bulk = (changes: Record<string, unknown>) =>
      changeRiskWarning('POST', 'store/products/bulk-edit', { ids: [1], changes }, null);
    expect(bulk({ stock_uom_id: 2, stock_uom_conversion: 'convert' })).toContain('existencias, costos, lotes y recetas');
    expect(bulk({ base_price: 1000 })).toBeUndefined();
  });

  /** The bridge over one route, for who may validate payments. */
  function writeOver(...entries: { path: string; method: string; bodySchema: unknown[] }[]) {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      permissions: ['store:payments:validate'],
      access_token: 'synthetic-test-only',
      app_type: 'STORE_ADMIN',
      store_id: 7,
      is_owner: false,
      is_super_admin: false,
    } as any);
    const fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('offline'));
    const catalog = new ApiCatalogService({} as any, {} as any, {} as any);
    (catalog as any).entries = entries.map((entry) => ({
      ...entry,
      area: 'store',
      domain: 'payment-center',
      controller: 'C',
      handler: 'h',
      requiredPermissions: ['store:payments:validate'],
    }));
    const write = createApiBridgeTools({ catalog, attachments: {} } as any).find(
      (tool) => tool.name === 'write_endpoint',
    )!;
    return { write, fetchSpy };
  }

  it('write_endpoint shows it on the card', async () => {
    const { write } = writeOver({
      path: PATH,
      method: 'PATCH',
      bodySchema: [
        { name: 'mode', type: 'string', required: false },
        { name: 'acknowledge_auto_risk', type: 'boolean', required: false },
      ],
    });
    const card: any = await write.preview!(
      { path: PATH, method: 'PATCH', body: { mode: 'auto', acknowledge_auto_risk: true } },
      {} as never,
    );
    expect(card.message).toContain('Puede equivocarse');
  });

  it.each([
    ['store/layaway/:id/payment', 'store/layaway/3/payment', { amount: 1000 }, { store_payment_method_id: 4 }],
    ['store/layaway', 'store/layaway', { down_payment_amount: 1000 }, { down_payment_method_id: 4 }],
    ['store/wallets/:customerId/topup', 'store/wallets/3/topup', { amount: 1000 }, { payment_method: 'bank_transfer' }],
    ['store/reservations/:id/deposit-payment', 'store/reservations/3/deposit-payment', { amount: 1000 }, { method: 'bank_transfer' }],
    ['store/wallets/:customerId/topup', 'store/wallets/3/topup', { amount: 1000, payment_method: 'efectivo' }, { payment_method: 'cash' }],
    ['store/wallets/:customerId/topup', 'store/wallets/3/topup', { amount: 1000, payment_method: 'caja' }, { payment_method: 'cash' }],
    ['store/dispatch-routes/:id/stops/:stopId/settle', 'store/dispatch-routes/3/stops/4/settle', { result: 'delivered', collected_amount: 1000 }, { payment_method: 'transfer' }],
    ['store/dispatch-routes/:id/stops/:stopId/settle', 'store/dispatch-routes/3/stops/4/settle', { result: 'delivered', collected_amount: 1000, payment_method: 'efectivo' }, { payment_method: 'cash' }],
    ['store/dispatch-routes/:id/scan/confirm', 'store/dispatch-routes/3/scan/confirm', { stops: [{ stop_id: 4, result: 'delivered', collected_amount: 1000 }] }, { stops: [{ stop_id: 4, result: 'delivered', collected_amount: 1000, payment_method: 'transfer' }] }],
    ['store/reservations', 'store/reservations', { deposit: { mode: 'desk', amount: 1 } }, { deposit: { mode: 'desk', amount: 1, method: 'cash' } }],
  ])('money in through %s is not proposed without its method', async (pattern, path, body, method) => {
    const { write, fetchSpy } = writeOver({ path: pattern, method: 'POST', bodySchema: [] });
    const missing: any = await write.preview!({ path, method: 'POST', body }, {} as never);
    expect(missing).toMatchObject({ status: 'error', message: expect.stringContaining('Falta el medio de pago') });
    const out = JSON.parse(await write.handler!({ path, method: 'POST', body }, {} as never));
    expect(out).toMatchObject({ applied: false, error: expect.stringContaining('Falta el medio de pago') });
    expect(fetchSpy).not.toHaveBeenCalled();
    const given: any = await write.preview!({ path, method: 'POST', body: { ...body, ...method } }, {} as never);
    expect(given.status).toBe('ok');
  });

  it('the top-up refusal names the only values that reach the drawer or the bank', async () => {
    const { write } = writeOver({ path: 'store/wallets/:customerId/topup', method: 'POST', bodySchema: [] });
    const card: any = await write.preview!({ path: 'store/wallets/3/topup', method: 'POST', body: { amount: 1000 } }, {} as never);
    expect(card.message).toContain('cash (efectivo) o bank_transfer');
  });

  it('the card of a reservation deposit says how it was paid', async () => {
    const { write } = writeOver({ path: 'store/reservations/:id/deposit-payment', method: 'POST', bodySchema: [] });
    const card: any = await write.preview!(
      { path: 'store/reservations/3/deposit-payment', method: 'POST', body: { amount: 1000, method: 'bank_transfer' } },
      {} as never,
    );
    expect(card.changes).toContainEqual(expect.objectContaining({ label: 'Medio de pago', to: 'Transferencia bancaria' }));
  });

  describe('closing a whole route', () => {
    const path = 'store/dispatch-routes/3/quick-close';
    const row = (stop_id: number, customer_name: string, over = {}) => ({
      stop_id, customer_name, dispatch_number: `REM-${stop_id}`, source: 'quick', collected_amount: 50000, payment_method: 'cash', ...over,
    });
    // Ana and Luis pay on the route; the others bring no money or were settled before.
    const rows = [row(1, 'Ana'), row(2, 'Luis'), row(3, 'Eva', { collected_amount: 0 }), row(4, 'Leo', { source: 'registered' })];
    const close = (stops?: unknown[]) => ({ path, method: 'POST', body: { preview_token: 't', received_total: 100000, stops } });
    const over = (readable = true) => {
      const kit = writeOver({ path: 'store/dispatch-routes/:id/quick-close', method: 'POST', bodySchema: [] });
      if (readable) {
        kit.fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ data: { stops: rows } }), { status: 200 }));
      }
      return kit;
    };
    const closed = (spy: jest.SpyInstance) => spy.mock.calls.filter(([url]) => !String(url).endsWith('/preview'));

    it('asks for the method of every stop that brings money, listed or not, and closes nothing', async () => {
      const { write, fetchSpy } = over();
      const args = close([{ stop_id: 1, action: 'deliver', payment_method: 'transfer' }]);
      const card: any = await write.preview!(args, {} as never);
      expect(card).toMatchObject({ status: 'error', message: expect.stringContaining('Falta el medio de pago de Luis (REM-2):') });
      expect(card.message).toContain('envía su token nuevo en preview_token');
      const out = JSON.parse(await write.handler!(args, {} as never));
      expect(out).toMatchObject({ applied: false, error: expect.stringContaining('Luis (REM-2)') });
      expect(closed(fetchSpy)).toHaveLength(0);
    });

    it('with every method said, the card shows them', async () => {
      const { write } = over();
      const card: any = await write.preview!(
        close([{ stop_id: 1, action: 'deliver', payment_method: 'transfer' }, { stop_id: 2, action: 'deliver', payment_method: 'cash' }]),
        {} as never,
      );
      expect(card.status).toBe('ok');
      expect(card.changes).toContainEqual(
        expect.objectContaining({ label: 'Medio de pago de cada parada', to: 'Ana (REM-1): Transferencia · Luis (REM-2): Efectivo' }),
      );
    });

    it('is not proposed when the route cannot be read', async () => {
      const { write } = over(false);
      const card: any = await write.preview!(close(), {} as never);
      expect(card).toMatchObject({ status: 'error', message: expect.stringContaining('No pude leer los cobros') });
    });
  });

  it.each([
    [{ display_name: 'Transferencia Bancolombia', system_payment_method: { display_name: 'Transferencia' } }, 'Transferencia Bancolombia'],
    [{ display_name: null, system_payment_method: { display_name: 'Transferencia' } }, 'Transferencia'],
    [null, 'n.º 4 (no pude leer su nombre)'],
  ])('the card of a layaway payment names the method (%j)', async (data, label) => {
    const { write, fetchSpy } = writeOver(
      { path: 'store/layaway/:id/payment', method: 'POST', bodySchema: [] },
      { path: 'store/payment-methods/:methodId', method: 'GET', bodySchema: [] },
    );
    if (data) {
      fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ data }), { status: 200 }));
    }
    const card: any = await write.preview!(
      { path: 'store/layaway/3/payment', method: 'POST', body: { amount: 50000, store_payment_method_id: 4 } },
      {} as never,
    );
    expect(card.status).toBe('ok');
    expect(card.changes).toContainEqual(expect.objectContaining({ label: 'Medio de pago', to: label }));
  });

  describe('the approved charge says which orders to print', () => {
    const settled = { result: 'delivered', collected_amount: 1000, payment_method: 'cash' };
    const stops = { stops: [{ stop_id: 4, ...settled }] };
    const paid = (order_id: number) => ({ order_id, await_payment: true });
    const routed = (order_id: number) => ({ ...paid(order_id), route: 'settle', dispatch: false });
    it.each([
      ['store/dispatch-routes/:id/stops/:stopId/settle', 'store/dispatch-routes/3/stops/4/settle', settled, { id: 4, collected_order_id: 41 }, [routed(41)]],
      ['store/dispatch-routes/:id/stops/:stopId/settle', 'store/dispatch-routes/3/stops/4/settle', settled, { id: 4 }, undefined],
      // Una planilla larga se recorta para la IA; sus cobros no.
      ['store/dispatch-routes/:id/scan/confirm', 'store/dispatch-routes/3/scan/confirm', stops, { route: 'x'.repeat(8000), collected_order_ids: [41, 42, 41] }, [routed(41), routed(42)]],
      ['store/accounts-receivable/:id/payment', 'store/accounts-receivable/9/payment', { amount: 1000, payment_method: 'cash' }, { ar: { id: 9, source_type: 'credit_sale', source_id: 43 } }, [{ order_id: 43, invoice: false }]],
      ['store/accounts-receivable/:id/payment', 'store/accounts-receivable/9/payment', { amount: 1000, payment_method: 'cash' }, { ar: { id: 9, source_type: 'manual', source_id: 43 } }, undefined],
      ['store/payment-requests/:id/confirm', 'store/payment-requests/8/confirm', {}, { order_id: 44, await_payment: true }, [paid(44)]],
      ['store/service-sessions/:id/close-pending', 'store/service-sessions/5/close-pending', {}, { id: 5, order_id: 45 }, undefined],
      ['store/service-sessions/:id/close-pending', 'store/service-sessions/5/close-pending', {}, { id: 5, order_id: 45, applied: 1000 }, [{ order_id: 45 }]],
      ['store/customers', 'store/customers', { name: 'Ana' }, { id: 6, order_id: 46 }, undefined],
    ])('%s (%s)', async (pattern, path, body, data, tickets) => {
      const { write, fetchSpy } = writeOver({ path: pattern, method: 'POST', bodySchema: [] });
      fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ data }), { status: 200 }));
      const out = JSON.parse(await write.handler!({ path, method: 'POST', body }, {} as never));
      expect(out.applied).toBe(true);
      expect(out.tickets_cobro).toEqual(tickets);
    });

    it.each([
      ['pay', { order_id: 47 }],
      ['credit-payment', { order_id: 47, invoice: false }],
      ['confirm-payment', { order_id: 47 }],
    ])('store/orders/:orderId/flow/%s prints the order of its path', (step, ticket) => {
      expect(bridgeChargeTickets(`POST store/orders/:orderId/flow/${step}`, `store/orders/47/flow/${step}`, '{}')).toEqual([ticket]);
    });
  });

  it('charging a sale goes through its own card: the generic route neither proposes nor writes it', async () => {
    const { write, fetchSpy } = writeOver({ path: 'store/payment-checks/:id/apply', method: 'POST', bodySchema: [] });
    const args = { path: 'store/payment-checks/9/apply', method: 'POST', body: { payment_ref: 'order_payment:5' } };
    const card: any = await write.preview!(args, {} as never);
    expect(card).toMatchObject({ status: 'error', message: expect.stringContaining('apply_payment_check') });
    const out = JSON.parse(await write.handler!(args, {} as never));
    expect(out).toMatchObject({ applied: false, error: expect.stringContaining('apply_payment_check') });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
