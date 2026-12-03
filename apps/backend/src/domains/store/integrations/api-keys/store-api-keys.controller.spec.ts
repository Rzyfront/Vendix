import { VendixHttpException } from '../../../../common/errors';
import { StoreApiKeysController } from './store-api-keys.controller';

function build() {
  const keys: any = {
    create: jest.fn(async (dto: any) => ({
      id: 1,
      environment: dto.environment ?? 'live',
      scopes: dto.scopes,
      secret: 's',
    })),
  };
  const responses: any = {
    created: (d: any) => ({ ok: true, data: d }),
  };
  return { ctrl: new StoreApiKeysController(keys, responses), keys };
}

async function failure(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e as VendixHttpException;
  }
  throw new Error('expected rejection');
}

describe('StoreApiKeysController (store panel, Flujos keys only — H11)', () => {
  it.each([
    ['fiscal read scope', { scopes: ['fiscal:documents:read'] }],
    ['fiscal write scope', { scopes: ['fiscal:documents:write'] }],
    [
      'fiscal scope mixed with a Flujos scope',
      { scopes: ['workflows:read', 'fiscal:documents:read'] },
    ],
    ['test environment', { scopes: ['workflows:read'], environment: 'test' }],
  ])(
    'rejects a %s with 403 API_KEY_PARTNER_PANEL_ONLY and creates nothing',
    async (_name, body) => {
      const { ctrl, keys } = build();
      const e = await failure(ctrl.create({ name: 'x', ...body } as any));
      expect(e).toBeInstanceOf(VendixHttpException);
      expect(e.getStatus()).toBe(403);
      expect((e.getResponse() as any).error_code).toBe(
        'API_KEY_PARTNER_PANEL_ONLY',
      );
      expect(keys.create).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['workflows:read', { scopes: ['workflows:read'] }],
    ['workflows:write', { scopes: ['workflows:write'] }],
    ['both Flujos scopes', { scopes: ['workflows:read', 'workflows:write'] }],
    ['explicit live', { scopes: ['workflows:read'], environment: 'live' }],
    ['with expiry', { scopes: ['workflows:read'], expires_in_days: 30 }],
  ])('keeps accepting today\'s Flujos key: %s', async (_name, body) => {
    const { ctrl, keys } = build();
    const res: any = await ctrl.create({ name: 'Flujos', ...body } as any);
    expect(keys.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Flujos', ...body }),
    );
    expect(res.data.environment).toBe('live');
    expect(res.data.secret).toBe('s');
  });
});
