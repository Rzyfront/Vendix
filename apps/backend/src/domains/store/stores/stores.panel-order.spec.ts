import { StoresService } from './stores.service';

/** QUI-1392 · Las dos entradas que reemplazan los ajustes no tocan el orden del panel. */
describe('Store StoresService — orden del panel guardado', () => {
  const panel_order = { STORE_ADMIN: { modules: ['products', 'orders'], submodules: {} } };
  const received = { STORE_ADMIN: { modules: ['inventado'], submodules: {} } };

  function build(settings: Record<string, unknown> | null) {
    const calls: string[] = [];
    let stored = settings;
    const prisma: any = {
      $queryRaw: jest.fn(async (sql: TemplateStringsArray) => {
        calls.push(sql.join('?').includes('FOR UPDATE') ? 'lock' : 'query');
        return [];
      }),
      store_settings: {
        findUnique: jest.fn(async () => {
          calls.push('read');
          return stored && { settings: stored };
        }),
        upsert: jest.fn(async ({ update, create }: any) => {
          calls.push('write');
          stored = (stored ? update : create).settings;
          return { store_id: 9, settings: stored };
        }),
      },
      stores: { update: jest.fn().mockResolvedValue({ id: 9, logo_url: null }) },
    };
    prisma.$transaction = jest.fn(async (run: (tx: unknown) => unknown) => run(prisma));
    const service = new StoresService(
      prisma,
      { signUrl: jest.fn(async (key: unknown) => key) } as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 9 } as any);
    return { service, calls, saved: () => stored };
  }

  describe.each([
    ['PATCH /store/stores/:id', 'update'],
    ['PATCH /store/stores/:id/settings', 'updateStoreSettings'],
  ] as const)('%s', (_route, method) => {
    const save = (service: StoresService, settings: Record<string, unknown>) =>
      service[method](9, { settings } as any);

    it('conserva el orden guardado si no lo recibe, y reemplaza lo demás', async () => {
      const { service, calls, saved } = build({ panel_order, branding: { name: 'Vieja' } });
      await save(service, { general: { name: 'Nueva' } });
      expect(saved()).toEqual({ general: { name: 'Nueva' }, panel_order });
      expect(calls).toEqual(['lock', 'read', 'write']);
    });

    it('ignora el orden que recibe', async () => {
      const { service, saved } = build({ panel_order });
      await save(service, { panel_order: received });
      expect(saved()).toEqual({ panel_order });
    });

    it.each([
      ['sin orden guardado', {}],
      ['sin ajustes todavía', null],
    ])('%s tampoco escribe el que recibe', async (_case, stored) => {
      const { service, saved } = build(stored);
      await save(service, { general: { name: 'Nueva' }, panel_order: received });
      expect(saved()).toEqual({ general: { name: 'Nueva' } });
    });

    it('QUI-1453: conserva la regla de vencimiento de compras e ignora la que recibe', async () => {
      const purchases = { due_rule: 'next_installment', due_days: 30 };
      const { service, saved } = build({ purchases });
      await save(service, { general: { name: 'Nueva' } });
      expect(saved()).toEqual({ general: { name: 'Nueva' }, purchases });
      await save(service, { purchases: { due_rule: 'days', due_days: 5 } });
      expect(saved()).toEqual({ purchases });
    });
  });
});
