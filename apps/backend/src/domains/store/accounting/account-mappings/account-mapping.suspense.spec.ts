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

  it('un 28 de otro tipo o que recibe movimientos no recibe la transitoria', async () => {
    await expect(preview([row('28', 'Otros pasivos', { account_type: 'asset' })])).resolves.toBeNull();
    await expect(preview([row('28', 'Otros pasivos', { accepts_entries: true })])).resolves.toBeNull();
  });
});

/**
 * r8 H4 — Como contador con un plan importado del 2650 que no trae el grupo
 * 28 (o lo llama «Pasivos diversos», o usa 2895 para otra cosa), quiero que
 * la transitoria «Partidas por Clasificar» se cree igual, para que ninguna
 * venta o nómina quede sin asiento (Rafael P9).
 */
describe('AccountMappingService · la transitoria se crea en todo plan importado (r8 H4)', () => {
  type Row = {
    id: number;
    code: string;
    name: string;
    account_type: string;
    nature: string;
    is_active: boolean;
    accepts_entries: boolean;
    accounting_entity_id: number | null;
    parent_id?: number | null;
    level?: number;
    organization_id?: number;
    parent?: null;
  };
  const row = (code: string, name: string, extra: Partial<Row> = {}): Row => ({
    id: Number(code),
    code,
    name,
    account_type: 'liability',
    nature: 'credit',
    is_active: true,
    accepts_entries: false,
    accounting_entity_id: 7,
    level: code.length === 1 ? 1 : code.length === 2 ? 2 : code.length === 4 ? 3 : 4,
    parent: null,
    ...extra,
  });

  /** In-memory chart: honours skipDuplicates on (org, entity, code). */
  const memoryDb = (plan: Row[]) => {
    let next = 1000;
    const db = {
      rows: plan,
      chart_of_accounts: {
        findMany: jest.fn(async ({ where }: any) =>
          db.rows.filter((a) => a.code.startsWith(where.code?.startsWith ?? '')),
        ),
        findFirst: jest.fn(async ({ where }: any) =>
          db.rows.find((a) =>
            where.id != null
              ? a.id === where.id
              : a.code === where.code && a.accounting_entity_id === where.accounting_entity_id,
          ) ?? null,
        ),
        createMany: jest.fn(async ({ data, skipDuplicates }: any) => {
          for (const d of data) {
            const dup = db.rows.some(
              (a) => a.code === d.code && a.accounting_entity_id === d.accounting_entity_id,
            );
            if (dup && skipDuplicates) continue;
            db.rows.push({ ...d, id: next++, parent: null });
          }
          return { count: data.length };
        }),
      },
    };
    return db;
  };
  const ensure = async (plan: Row[]) => {
    const db = memoryDb(plan);
    const service = new AccountMappingService(
      { withoutScope: () => db } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const account = await service.ensureSuspenseAccount(db as any, 1, 7);
    return { account, db, preview: await service.previewSuspenseAccount(1, 7) };
  };
  const byCode = (db: { rows: Row[] }, code: string) => db.rows.find((r) => r.code === code);

  it('plan sin 28: crea 28 «Otros Pasivos» bajo 2, 2895 «Diversos» y 289590', async () => {
    const two = row('2', 'Pasivo');
    const { account, db } = await ensure([two, row('2205', 'Proveedores')]);
    expect(account).toMatchObject({ code: '289590', name: 'Partidas por Clasificar', accepts_entries: true });
    const g = byCode(db, '28')!;
    const p = byCode(db, '2895')!;
    expect(g).toMatchObject({ name: 'Otros Pasivos', accepts_entries: false, parent_id: two.id, level: 2 });
    expect(p).toMatchObject({ name: 'Diversos', accepts_entries: false, parent_id: g.id, level: 3 });
    expect(byCode(db, '289590')).toMatchObject({ parent_id: p.id, level: 4 });
  });

  it('la vista previa sin 28 dice la cuenta que se creará', async () => {
    const db = memoryDb([row('2', 'Pasivo')]);
    const service = new AccountMappingService({ withoutScope: () => db } as any, {} as any, {} as any, {} as any);
    await expect(service.previewSuspenseAccount(1, 7)).resolves.toEqual({
      code: '289590',
      name: 'Partidas por Clasificar',
    });
  });

  it('28 «Pasivos diversos» (agrupación de pasivo) la recibe', async () => {
    const { account } = await ensure([row('2', 'Pasivo'), row('28', 'Pasivos diversos')]);
    expect(account?.code).toBe('289590');
  });

  it('2895 con otro significado: usa 2890 «Diversos»', async () => {
    const { account, db } = await ensure([
      row('2', 'Pasivo'),
      row('28', 'Otros pasivos'),
      row('2895', 'Ingresos recibidos para terceros'),
    ]);
    expect(account?.code).toBe('289090');
    expect(byCode(db, '2890')).toMatchObject({ name: 'Diversos', accepts_entries: false });
  });

  it('una cuenta existente que significa la transitoria se usa, sea cual sea su código', async () => {
    const { account, db } = await ensure([
      row('2', 'Pasivo'),
      row('281595', 'Partidas por clasificar', { accepts_entries: true }),
    ]);
    expect(account?.code).toBe('281595');
    expect(db.chart_of_accounts.createMany).not.toHaveBeenCalled();
  });

  it('sin clase 2 de pasivo no inventa la estructura (bandeja)', async () => {
    const { account } = await ensure([row('2', 'Pasivo', { account_type: 'asset' })]);
    expect(account).toBeNull();
  });
});
