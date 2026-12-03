import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { StoreApiKeysController } from './store-api-keys.controller';

function build() {
  const keys: any = {
    list: jest.fn(async () => [
      { id: 1, environment: 'live', scopes: ['workflows:read'] },
      { id: 2, environment: 'live', scopes: ['fiscal:documents:write'] },
      { id: 3, environment: 'test', scopes: ['fiscal:documents:read'] },
      {
        id: 4,
        environment: 'live',
        scopes: ['workflows:read', 'workflows:write'],
      },
      { id: 5, environment: 'test', scopes: ['workflows:read'] },
    ]),
    revoke: jest.fn(
      async (id: number, _now: Date, onlyIf?: (r: any) => boolean) => {
        const rows: Record<number, any> = {
          1: { id: 1, environment: 'live', scopes: ['workflows:read'] },
          2: { id: 2, environment: 'live', scopes: ['fiscal:documents:write'] },
          3: { id: 3, environment: 'test', scopes: ['fiscal:documents:read'] },
        };
        const row = rows[id];
        if (onlyIf && !onlyIf(row)) {
          throw new VendixHttpException(ErrorCodes.API_KEY_PARTNER_PANEL_ONLY);
        }
        return { ...row, revoked_at: new Date('2026-12-03T00:00:00Z') };
      },
    ),
    create: jest.fn(async (dto: any) => ({
      id: 1,
      environment: dto.environment ?? 'live',
      scopes: dto.scopes,
      secret: 's',
    })),
  };
  const responses: any = {
    success: (d: any) => ({ ok: true, data: d }),
    updated: (d: any) => ({ ok: true, data: d }),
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
  ])("keeps accepting today's Flujos key: %s", async (_name, body) => {
    const { ctrl, keys } = build();
    const res: any = await ctrl.create({ name: 'Flujos', ...body } as any);
    expect(keys.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Flujos', ...body }),
    );
    expect(res.data.environment).toBe('live');
    expect(res.data.secret).toBe('s');
  });

  it('lists only Flujos live keys: fiscal and test keys are left out', async () => {
    const { ctrl } = build();
    const res: any = await ctrl.list();
    expect(res.data.map((k: any) => k.id)).toEqual([1, 4]);
  });

  it.each([
    ['fiscal live key', 2],
    ['test key', 3],
  ])(
    'rejects revoking a %s with 403 API_KEY_PARTNER_PANEL_ONLY',
    async (_name, id) => {
      const { ctrl } = build();
      const e = await failure(ctrl.revoke(id));
      expect(e.getStatus()).toBe(403);
      expect((e.getResponse() as any).error_code).toBe(
        'API_KEY_PARTNER_PANEL_ONLY',
      );
    },
  );

  it('keeps revoking a Flujos live key', async () => {
    const { ctrl, keys } = build();
    const res: any = await ctrl.revoke(1);
    expect(res.data).toMatchObject({ id: 1 });
    expect(res.data.revoked_at).toBeInstanceOf(Date);
    expect(keys.revoke).toHaveBeenCalledWith(
      1,
      expect.any(Date),
      expect.any(Function),
    );
  });
});
