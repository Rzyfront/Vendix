import { readFileSync } from 'fs';
import { join } from 'path';
import { RequestContextService } from '@common/context/request-context.service';
import { CATALOG_COPY_TABLES, CatalogCopyService } from './catalog-copy.service';

/**
 * Como dueño de tienda, quiero que la tienda muestre mi cambio apenas lo guardo;
 * como cliente, quiero que la carta abra rápido y nunca con datos de otra tienda.
 */
describe('CatalogCopyService', () => {
  const saved = new Map<string, string>();
  const redis = {
    mget: jest.fn(async (keys: string[]) => keys.map((key) => saved.get(key) ?? null)),
    pipeline: () => {
      const batch = {
        set: (key: string, value: string, _px: string, _ttl: number) => {
          saved.set(key, value);
          return batch;
        },
        exec: async () => [],
      };
      return batch;
    },
  };
  let triggers: string[];
  let versions: Record<number, string>;
  const prisma = {
    $queryRaw: jest.fn(async (query: { sql: string; values: unknown[] }) =>
      query.sql.includes('pg_trigger')
        ? triggers.map((name) => ({ name }))
        : [{ version: versions[query.values[0] as number] ?? '0-0' }],
    ),
    $executeRaw: jest.fn(async () => 0),
  };
  const build = (flag?: string) =>
    new CatalogCopyService(prisma as any, redis as any, { get: () => flag } as any);
  const load = jest.fn(async (ids: number[]) => new Map(ids.map((id) => [id, { id }])));

  beforeEach(() => {
    saved.clear();
    jest.clearAllMocks();
    triggers = [...CATALOG_COPY_TABLES];
    versions = { 94: '1-10', 34: '1-10' };
  });
  afterEach(() => jest.restoreAllMocks());

  it('la migración instala el aviso en todas las tablas de la copia, y en ninguna más', () => {
    const sql = readFileSync(
      join(__dirname, '../../../../prisma/migrations/20270429090000_catalog_copy_versions/migration.sql'),
      'utf8',
    );
    const installed = [...sql.matchAll(/^\s+\['(\w+)', '\w+'\],?$/gm)].map((match) => match[1]);
    expect(installed.sort()).toEqual([...CATALOG_COPY_TABLES].sort());
  });

  it('la segunda lectura sale de la copia y trae lo mismo', async () => {
    const service = build();
    const version = (await service.version(94))!;
    const first = await service.many(94, version, 'card', [1, 2], load);
    const second = await service.many(94, version, 'card', [1, 2], load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  it('solo arma las fichas que faltan', async () => {
    const service = build();
    await service.many(94, '1-10', 'card', [1], load);
    await service.many(94, '1-10', 'card', [1, 2], load);
    expect(load).toHaveBeenLastCalledWith([2]);
  });

  it('tras editar, la copia anterior no se vuelve a usar', async () => {
    const service = build();
    await service.many(94, (await service.version(94))!, 'card', [1], load);
    versions[94] = '2-11';
    await service.many(94, (await service.version(94))!, 'card', [1], load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('una lectura en curso durante la edición no deja guardada la versión vieja', async () => {
    const service = build();
    const before = (await service.version(94))!;
    await service.many(94, before, 'card', [1], async () => {
      versions[94] = '2-11'; // alguien guarda mientras se arma la copia
      return new Map([[1, { price: 'viejo' }]]);
    });
    const fresh = await service.many(94, (await service.version(94))!, 'card', [1], async () =>
      new Map([[1, { price: 'nuevo' }]]),
    );
    expect(fresh.get(1)).toEqual({ price: 'nuevo' });
  });

  it('dos tiendas con la misma versión no comparten copia', async () => {
    const service = build();
    await service.many(94, '1-10', 'card', [1], async () => new Map([[1, { store: 94 }]]));
    const other = await service.many(34, '1-10', 'card', [1], async () => new Map([[1, { store: 34 }]]));
    expect(other.get(1)).toEqual({ store: 34 });
  });

  it('si armar la ficha falla, no guarda nada', async () => {
    const service = build();
    await expect(
      service.many(94, '1-10', 'card', [1], async () => {
        throw new Error('base');
      }),
    ).rejects.toThrow('base');
    expect(saved.size).toBe(0);
  });

  it('con Redis caído responde con la base y deja de preguntarle un momento', async () => {
    const service = build();
    redis.mget.mockRejectedValueOnce(new Error('sin conexión'));
    expect((await service.many(94, '1-10', 'card', [1], load)).get(1)).toEqual({ id: 1 });
    expect(await service.version(94)).toBeNull();
  });

  it('con Redis colgado no espera más de un instante', async () => {
    const service = build();
    redis.mget.mockReturnValueOnce(new Promise(() => undefined));
    const started = Date.now();
    expect((await service.many(94, '1-10', 'card', [1], load)).size).toBe(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('con sesión ni lee ni guarda la copia', async () => {
    const service = build();
    await service.many(94, '1-10', 'card', [1], async () => new Map([[1, { from: 'copia' }]]));
    const keys = saved.size;
    redis.mget.mockClear();
    const session = { store_id: 94, is_super_admin: false, is_owner: false, has_credentials: true };
    const seen = await RequestContextService.runIsolated(session, () =>
      service.many(94, '1-10', 'card', [1, 2], load),
    );
    expect(load).toHaveBeenCalledWith([1, 2]);
    expect(seen.get(1)).toEqual({ id: 1 });
    expect(redis.mget).not.toHaveBeenCalled();
    expect(saved.size).toBe(keys);
  });

  it('no usa la copia si está apagada, sin tienda o si la base falla', async () => {
    expect(await build('off').version(94)).toBeNull();
    expect(await build().version(null)).toBeNull();
    prisma.$queryRaw.mockRejectedValueOnce(new Error('sin tabla'));
    expect(await build().version(94)).toBeNull();
  });

  it('no usa la copia si a una tabla le falta el aviso', async () => {
    triggers = triggers.filter((name) => name !== 'tax_rates');
    expect(await build().version(94)).toBeNull();
  });
});
