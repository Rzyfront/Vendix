import { ApiCatalogService } from './api-catalog.service';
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
    ['turning the AI off', { ai_enabled: false }, auto, 'no se revisa el comprobante'],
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
    expect(warn({ ai_enabled: false }, null)).toContain('Puede equivocarse');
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
