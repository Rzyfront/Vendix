import { ApiCatalogService } from './api-catalog.service';
import { createApiBridgeTools } from './api-bridge.tools';
import { changeRiskWarning } from './capability-registry.service';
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

  it('write_endpoint shows it on the card', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      permissions: ['store:payments:validate'],
      access_token: 'synthetic-test-only',
      app_type: 'STORE_ADMIN',
      store_id: 7,
      is_owner: false,
      is_super_admin: false,
    } as any);
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('offline'));
    const catalog = new ApiCatalogService({} as any, {} as any, {} as any);
    (catalog as any).entries = [
      {
        path: PATH,
        method: 'PATCH',
        area: 'store',
        domain: 'payment-center',
        controller: 'C',
        handler: 'h',
        requiredPermissions: ['store:payments:validate'],
        bodySchema: [
          { name: 'mode', type: 'string', required: false },
          { name: 'acknowledge_auto_risk', type: 'boolean', required: false },
        ],
      },
    ];
    const write = createApiBridgeTools({ catalog, attachments: {} } as any).find(
      (tool) => tool.name === 'write_endpoint',
    )!;
    const card: any = await write.preview!(
      { path: PATH, method: 'PATCH', body: { mode: 'auto', acknowledge_auto_risk: true } },
      {} as never,
    );
    expect(card.message).toContain('Puede equivocarse');
  });
});
