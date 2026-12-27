import { createHash } from 'crypto';
import {
  IMPORT_MAPPING_CACHE_PURGE_CHUNK,
  MappingCacheService,
  mappingCacheHeaderKey,
  mappingCacheHeaderText,
  mappingCacheSignature,
  mappingCacheStoreKey,
} from './mapping-cache.service';

/**
 * u2-02 · Level C (§3.3, §4 `import_mapping_cache`, D15): per store,
 * `HMAC(store key, masked header) → field`; never a header, a value or a
 * column index. Hit field by field whatever the order; a missing required
 * field is a miss.
 */

function memoryPrisma() {
  const rows: Record<string, any>[] = [];
  let id = 0;
  const match = (row: Record<string, any>, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  return {
    rows,
    import_mapping_cache: {
      findFirst: jest.fn(async ({ where }) => rows.find((r) => match(r, where)) ?? null),
      findMany: jest.fn(async ({ where, take }) =>
        rows
          .filter((r) => match(r, where))
          .sort((a, b) => b.last_used_at.getTime() - a.last_used_at.getTime())
          .slice(0, take),
      ),
      updateMany: jest.fn(async ({ where, data }) => {
        const hit = rows.filter((r) => match(r, where));
        for (const row of hit)
          for (const [k, v] of Object.entries(data as Record<string, any>))
            row[k] = v && typeof v === 'object' && 'increment' in v ? row[k] + v.increment : v;
        return { count: hit.length };
      }),
      create: jest.fn(async ({ data }) => {
        const row = { id: ++id, hits: 0, ...data };
        rows.push(row);
        return row;
      }),
    },
  };
}

const PRODUCT_GROUPS: Record<string, string[][]> = { products: [['name'], ['base_price']] };
const requiredGroupsFor = (target: string) => PRODUCT_GROUPS[target] ?? [];

const HEADERS = ['Nombre artículo', 'Precio', 'Costo', 'Referencia interna'];
const FIELDS = new Map<number, string>([
  [0, 'name'],
  [1, 'base_price'],
  [2, 'cost_price'],
  [3, 'sku'],
]);

function service(prisma: any = memoryPrisma(), global: any = {}) {
  prisma.withoutScope = () => global;
  return { prisma, cache: new MappingCacheService(prisma as any) };
}

async function remember(cache: MappingCacheService, storeId = 11, headers = HEADERS, columns = FIELDS) {
  await cache.remember({
    store_id: storeId,
    organization_id: 5,
    headers,
    format: 'sheet',
    target_key: 'products',
    movement: 'upsert',
    columns,
  });
}

describe('MappingCacheService', () => {
  it('guarda solo HMACs: ningún encabezado en claro, ni su sha256 sin sal, ni índices de columna', async () => {
    const { prisma, cache } = service();
    await remember(cache);
    expect(prisma.rows).toHaveLength(1);
    const row = prisma.rows[0];
    const stored = JSON.stringify(row);
    for (const header of HEADERS) {
      expect(stored.toLowerCase()).not.toContain(header.toLowerCase());
      expect(stored).not.toContain(mappingCacheHeaderText(header));
      expect(stored).not.toContain(createHash('sha256').update(header).digest('hex'));
      expect(stored).not.toContain(createHash('sha256').update(mappingCacheHeaderText(header)).digest('hex'));
    }
    expect(row.decision).toEqual({
      v: 1,
      target_key: 'products',
      movement: 'upsert',
      format_class: 'sheet',
      fields: expect.any(Object),
    });
    expect(Object.keys(row.decision.fields).every((k) => /^[0-9a-f]{64}$/.test(k))).toBe(true);
    expect(Object.values(row.decision.fields).sort()).toEqual(['base_price', 'cost_price', 'name', 'sku']);
    expect(row.header_keys).toEqual([...row.header_keys].sort());
    expect(row).toMatchObject({ store_id: 11, organization_id: 5 });
  });

  it('el segundo análisis del mismo archivo acierta por hash; solo touch (acierto aplicado) mueve hits / last_used_at', async () => {
    const { prisma, cache } = service();
    await remember(cache, 11, HEADERS, FIELDS);
    const before = prisma.rows[0].last_used_at.toISOString();
    const hit = await cache.lookup({ store_id: 11, headers: HEADERS, format: 'sheet', requiredGroupsFor });
    expect(hit).toMatchObject({ target_key: 'products', movement: 'upsert', entry_id: prisma.rows[0].id });
    expect([...hit!.columns]).toEqual([...FIELDS]);
    expect(prisma.rows[0].hits).toBe(0);
    expect(prisma.rows[0].last_used_at.toISOString()).toBe(before);
    await cache.touch(11, hit!.entry_id, new Date('2026-12-14T00:00:00Z'));
    expect(prisma.rows[0].hits).toBe(1);
    expect(prisma.rows[0].last_used_at.toISOString()).toBe('2026-12-14T00:00:00.000Z');
  });

  it('el mismo libro con Precio y Costo permutados → cada columna va a su campo', async () => {
    const { cache } = service();
    await remember(cache);
    const permuted = ['Nombre artículo', 'Costo', 'Precio', 'Referencia interna'];
    const hit = await cache.lookup({ store_id: 11, headers: permuted, format: 'sheet', requiredGroupsFor });
    expect([...hit!.columns]).toEqual([
      [0, 'name'],
      [1, 'cost_price'],
      [2, 'base_price'],
      [3, 'sku'],
    ]);
  });

  it('falta una columna no obligatoria → esa columna es miss, el resto acierta', async () => {
    const { cache } = service();
    await remember(cache);
    const hit = await cache.lookup({
      store_id: 11,
      headers: ['Nombre artículo', 'Precio', 'Referencia interna', 'Otra'],
      format: 'sheet',
      requiredGroupsFor,
    });
    expect([...hit!.columns]).toEqual([
      [0, 'name'],
      [1, 'base_price'],
      [2, 'sku'],
    ]);
  });

  it('falta una columna obligatoria (Precio) → miss y la tabla sigue la cascada', async () => {
    const { cache } = service();
    await remember(cache);
    const hit = await cache.lookup({
      store_id: 11,
      headers: ['Nombre artículo', 'Costo', 'Referencia interna'],
      format: 'sheet',
      requiredGroupsFor,
    });
    expect(hit).toBeNull();
  });

  it('el mismo encabezado en dos tiendas da HMAC distintos y la otra tienda no acierta', async () => {
    const { prisma, cache } = service();
    await remember(cache, 11);
    expect(cache.headerKeys(11, ['Precio'])[0]).not.toBe(cache.headerKeys(12, ['Precio'])[0]);
    const other = await cache.lookup({ store_id: 12, headers: HEADERS, format: 'sheet', requiredGroupsFor });
    expect(other).toBeNull();
    expect(prisma.import_mapping_cache.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ store_id: 12 }) }),
    );
  });

  it('el encabezado se enmascara antes del HMAC (§3.4 regla 1) y se normaliza', () => {
    expect(mappingCacheHeaderText('  Ventas juan@x.co ')).toBe(mappingCacheHeaderText('Ventas ana@y.co'));
    expect(mappingCacheHeaderText('PRECIO')).toBe(mappingCacheHeaderText('precio'));
    const key = mappingCacheStoreKey('secret', 11);
    expect(mappingCacheHeaderKey(key, 'Precio')).toMatch(/^[0-9a-f]{64}$/);
    expect(mappingCacheHeaderKey(mappingCacheStoreKey('otro', 11), 'Precio')).not.toBe(mappingCacheHeaderKey(key, 'Precio'));
    expect(mappingCacheSignature(key, ['b', 'a'], 'sheet')).toBe(mappingCacheSignature(key, ['a', 'b'], 'sheet'));
    expect(mappingCacheSignature(key, ['a', 'b'], 'sheet')).not.toBe(mappingCacheSignature(key, ['a', 'b'], 'pdf'));
  });

  it('una nueva decisión del mismo archivo reemplaza la entrada (una por firma)', async () => {
    const { prisma, cache } = service();
    await remember(cache);
    await remember(cache, 11, HEADERS, new Map([[0, 'name'], [1, 'base_price']]));
    expect(prisma.rows).toHaveLength(1);
    expect(Object.values(prisma.rows[0].decision.fields).sort()).toEqual(['base_price', 'name']);
  });

  it('carrera al crear (P2002) → actualiza la fila ya creada', async () => {
    const { prisma, cache } = service();
    prisma.import_mapping_cache.updateMany.mockResolvedValueOnce({ count: 0 });
    prisma.import_mapping_cache.create.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(remember(cache)).resolves.toBeUndefined();
    expect(prisma.import_mapping_cache.updateMany).toHaveBeenCalledTimes(2);
  });

  it('un fallo de la base es un miss, nunca un error del análisis', async () => {
    const { prisma, cache } = service();
    prisma.import_mapping_cache.findFirst.mockRejectedValueOnce(new Error('db down'));
    await expect(cache.lookup({ store_id: 11, headers: HEADERS, format: 'sheet', requiredGroupsFor })).resolves.toBeNull();
  });

  it('barrido de 180 días sin uso, por trozos, sin contexto de tienda', async () => {
    const ids = Array.from({ length: IMPORT_MAPPING_CACHE_PURGE_CHUNK }, (_, i) => ({ id: i + 1 }));
    const global = {
      import_mapping_cache: {
        findMany: jest.fn().mockResolvedValueOnce(ids).mockResolvedValueOnce([{ id: 99999 }]),
        deleteMany: jest
          .fn()
          .mockResolvedValueOnce({ count: IMPORT_MAPPING_CACHE_PURGE_CHUNK })
          .mockResolvedValueOnce({ count: 1 }),
      },
    };
    const { cache } = service(memoryPrisma(), global);
    const now = new Date('2026-12-13T00:00:00Z');
    await expect(cache.purgeUnused(now)).resolves.toBe(IMPORT_MAPPING_CACHE_PURGE_CHUNK + 1);
    const cutoff = new Date('2026-06-16T00:00:00Z');
    expect(global.import_mapping_cache.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { last_used_at: { lt: cutoff } } }),
    );
    expect(global.import_mapping_cache.deleteMany).toHaveBeenCalledTimes(2);
  });

  it('fuera de desarrollo sin IMPORT_MAPPING_CACHE_SECRET la caché se apaga (miss, nada se guarda), aunque exista JWT_SECRET', async () => {
    const env = { ...process.env };
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'jwt-secret';
    delete process.env.IMPORT_MAPPING_CACHE_SECRET;
    try {
      const { prisma, cache } = service();
      await remember(cache);
      expect(prisma.rows).toHaveLength(0);
      await expect(cache.lookup({ store_id: 11, headers: HEADERS, format: 'sheet', requiredGroupsFor })).resolves.toBeNull();
      process.env.IMPORT_MAPPING_CACHE_SECRET = 'own-secret';
      await remember(cache);
      expect(prisma.rows).toHaveLength(1);
    } finally {
      process.env = env;
    }
  });
});
