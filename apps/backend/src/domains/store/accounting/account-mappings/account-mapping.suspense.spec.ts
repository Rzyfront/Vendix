import { AccountMappingService } from './account-mapping.service';

/**
 * r3 H13 — Como contador con un plan propio, la transitoria «Partidas por
 * Clasificar» solo se cuelga de un 28 que de verdad es «Otros pasivos» (de
 * pasivo); si mi 28 es otra cosa, los asientos quedan en la bandeja con aviso
 * en vez de crear 2895 «Diversos» bajo una cuenta ajena.
 */
describe('AccountMappingService · grupo 28 de la transitoria (r3 H13)', () => {
  const row = (code: string, name: string, extra: Record<string, unknown> = {}) => ({
    id: Number(code),
    code,
    name,
    account_type: 'liability',
    nature: 'credit',
    is_active: true,
    accepts_entries: false,
    accounting_entity_id: 7,
    parent: null,
    ...extra,
  });
  const preview = (plan: any[]) => {
    const db = {
      chart_of_accounts: {
        findMany: jest.fn(async ({ where }: any) =>
          plan.filter((a) => a.code.startsWith(where.code?.startsWith ?? '')),
        ),
      },
    };
    const service = new AccountMappingService(
      { withoutScope: () => db } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return service.previewSuspenseAccount(1, 7);
  };

  it('con 28 «Otros pasivos» propone 289590', async () => {
    await expect(preview([row('28', 'Otros pasivos')])).resolves.toEqual({
      code: '289590',
      name: 'Partidas por Clasificar',
    });
  });

  it('un 28 con otro nombre o de otro tipo no recibe la transitoria', async () => {
    await expect(preview([row('28', 'Pasivos estimados')])).resolves.toBeNull();
    await expect(preview([row('28', 'Otros pasivos', { account_type: 'asset' })])).resolves.toBeNull();
  });
});
