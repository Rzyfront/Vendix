import {
  ACTIVE_RESOLUTION_ORDER_BY,
  activeResolutionWhere,
  deactivateOtherActiveSeries,
  findActiveResolution,
  findDormantInternalSeries,
  dormantInternalSeriesWhere,
  DORMANT_SERIES_ORDER_BY,
  isSingleActiveDocumentType,
  lockResolutionSeries,
  resolutionSeriesLockKey,
  derivedInternalSeriesPrefixes,
  pickInternalSeriesPrefix,
  resolveStoreNumberingScope,
  storeOwnershipCondition,
  findStoreActiveResolution,
  findStoreDormantInternalSeries,
  LEGACY_UNOWNED_CONDITION,
  type StoreNumberingScope,
} from './resolution-selection.util';
import {
  buildResolutionsInUse,
  projectInternalSeries,
} from './resolutions-in-use.util';
import {
  ESTABLISHMENT_DOCUMENT_TYPES,
  resolveEstablishmentFilter,
} from './establishment-resolution.util';
import {
  InvoiceNumberGenerator,
  INTERNAL_SERIES_INITIAL_RANGE,
} from './invoice-number-generator';
import { FISCAL_DOCUMENT_TYPES } from '../fiscal-document-requirements';

const VALID_CLTEC = 'fc8eac422eba16e22ffd8c6f94b3f40a6e38162c';

/** Evalúa un `where` de Prisma (subconjunto usado por la regla) sobre una fila. */
const matches = (row: any, where: any): boolean =>
  Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === 'OR') return (cond as any[]).some((c) => matches(row, c));
    if (key === 'establishments') {
      const links: any[] = row.establishments ?? [];
      if ('some' in cond) return links.some((l) => matches(l, cond.some));
      if ('none' in cond) return !links.some((l) => matches(l, cond.none));
      return true;
    }
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('lte' in cond && !(row[key] <= cond.lte)) return false;
      if ('gte' in cond && !(row[key] >= cond.gte)) return false;
      if ('not' in cond && row[key] === cond.not) return false;
      if ('in' in cond && !cond.in.includes(row[key])) return false;
      return true;
    }
    return (row[key] ?? null) === cond;
  });

/** Tabla `invoice_resolutions` en memoria que respeta `where`/`orderBy`. */
const createTable = (initial: any[]) => {
  const rows = initial.map((r) => ({ ...r }));
  let seq = 1000;
  const table = {
    findFirst: jest.fn(async ({ where, orderBy }: any) => {
      const found = rows.filter((r) => matches(r, where));
      if (Array.isArray(orderBy)) {
        found.sort((a, b) => {
          for (const clause of orderBy) {
            const [key] = Object.keys(clause);
            const diff = Number(b[key] ?? 0) - Number(a[key] ?? 0);
            if (diff !== 0) return clause[key] === 'desc' ? diff : -diff;
          }
          return 0;
        });
      } else if (orderBy?.created_at === 'desc') {
        found.sort((a, b) => b.created_at - a.created_at);
      }
      return found[0] ?? null;
    }),
    findMany: jest.fn(async ({ where }: any) =>
      rows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
    ),
    count: jest.fn(
      async ({ where }: any) => rows.filter((r) => matches(r, where)).length,
    ),
    findUnique: jest.fn(
      async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null,
    ),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = rows.find((r) => r.id === where.id)!;
      Object.assign(row, data);
      return row;
    }),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: ++seq, created_at: Date.now(), ...data };
      rows.push(row);
      return row;
    }),
  };
  return { rows, table };
};

describe('resolution-selection.util', () => {
  const now = new Date('2026-06-01T12:00:00Z');

  describe('regla pura', () => {
    it('activeResolutionWhere arma activa + vigente y fija id solo si viene', () => {
      expect(
        activeResolutionWhere({
          accounting_entity_id: 5,
          document_type: 'sales_invoice',
          now,
        }),
      ).toEqual({
        accounting_entity_id: 5,
        document_type: 'sales_invoice',
        is_active: true,
        archived_at: null,
        valid_from: { lte: now },
        valid_to: { gte: now },
      });
      expect(
        activeResolutionWhere({
          accounting_entity_id: 5,
          document_type: 'sales_invoice',
          now,
          resolution_id: 9,
        }),
      ).toEqual(expect.objectContaining({ id: 9 }));
    });

    it('orderBy y búsqueda dormida', () => {
      expect(ACTIVE_RESOLUTION_ORDER_BY).toEqual({ created_at: 'desc' });
      expect(
        dormantInternalSeriesWhere({
          accounting_entity_id: 5,
          document_type: 'credit_note',
        }),
      ).toEqual({
        accounting_entity_id: 5,
        document_type: 'credit_note',
        archived_at: null,
      });
    });

    it('findDormantInternalSeries ordena primero por is_active desc y luego created_at desc', async () => {
      expect(DORMANT_SERIES_ORDER_BY).toEqual([
        { is_active: 'desc' },
        { created_at: 'desc' },
      ]);
      expect(ACTIVE_RESOLUTION_ORDER_BY).toEqual({ created_at: 'desc' });
      const { table } = createTable([]);
      await findDormantInternalSeries(
        { invoice_resolutions: table },
        { accounting_entity_id: 5, document_type: 'credit_note' },
      );
      expect(table.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ is_active: 'desc' }, { created_at: 'desc' }],
        }),
      );
    });

    it('findDormantInternalSeries prefiere la serie activa (vencida) sobre una inactiva más reciente', async () => {
      const { table } = createTable([
        { id: 1, accounting_entity_id: 5, document_type: 'credit_note', archived_at: null, is_active: true, created_at: 100 },
        { id: 2, accounting_entity_id: 5, document_type: 'credit_note', archived_at: null, is_active: false, created_at: 200 },
      ]);
      const found = await findDormantInternalSeries(
        { invoice_resolutions: table },
        { accounting_entity_id: 5, document_type: 'credit_note' },
      );
      expect(found.id).toBe(1);
    });

    it('ambos where excluyen las series archivadas', () => {
      expect(
        activeResolutionWhere({
          accounting_entity_id: 5,
          document_type: 'credit_note',
          now,
        }),
      ).toHaveProperty('archived_at', null);
      expect(
        dormantInternalSeriesWhere({
          accounting_entity_id: 5,
          document_type: 'credit_note',
        }),
      ).toHaveProperty('archived_at', null);
    });

    it('findActiveResolution y findDormantInternalSeries ignoran filas archivadas', async () => {
      const { table } = createTable([
        {
          id: 1,
          accounting_entity_id: 5,
          document_type: 'credit_note',
          is_active: true,
          archived_at: new Date(),
          valid_from: new Date(now.getTime() - 1000),
          valid_to: new Date(now.getTime() + 1000),
          created_at: 1,
        },
      ]);
      const client = { invoice_resolutions: table };
      expect(
        await findActiveResolution(client, {
          accounting_entity_id: 5,
          document_type: 'credit_note',
          now,
        }),
      ).toBeNull();
      expect(
        await findDormantInternalSeries(client, {
          accounting_entity_id: 5,
          document_type: 'credit_note',
        }),
      ).toBeNull();
    });

    it('isSingleActiveDocumentType: solo los 4 tipos de nota', () => {
      const single = FISCAL_DOCUMENT_TYPES.filter(isSingleActiveDocumentType);
      expect([...single].sort()).toEqual(
        [
          'credit_note',
          'debit_note',
          'support_adjustment_note',
          'equivalent_adjustment_note',
        ].sort(),
      );
      expect(isSingleActiveDocumentType('sales_invoice')).toBe(false);
    });
  });

  describe('lockResolutionSeries', () => {
    it('usa la llave y el SQL del generador', async () => {
      const tx = { $executeRawUnsafe: jest.fn() };
      await lockResolutionSeries(tx, {
        accounting_entity_id: 5,
        document_type: 'credit_note',
      });
      expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        'invoice_resolution:5:credit_note',
      );
    });

    it('con tienda la llave incluye la tienda; sin tienda (o null) es la de la entidad', async () => {
      expect(resolutionSeriesLockKey(5, 'credit_note', 138)).toBe(
        'invoice_resolution:5:credit_note:store:138',
      );
      expect(resolutionSeriesLockKey(5, 'credit_note')).toBe(
        'invoice_resolution:5:credit_note',
      );
      expect(resolutionSeriesLockKey(5, 'credit_note', null)).toBe(
        'invoice_resolution:5:credit_note',
      );
      const tx = { $executeRawUnsafe: jest.fn() };
      await lockResolutionSeries(tx, {
        accounting_entity_id: 5,
        document_type: 'credit_note',
        store_id: 138,
      });
      expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        'invoice_resolution:5:credit_note:store:138',
      );
    });
  });

  describe('deactivateOtherActiveSeries', () => {
    it('apaga las otras activas del mismo tipo y entidad, nada más', async () => {
      const { table, rows } = createTable([
        { id: 1, accounting_entity_id: 5, document_type: 'credit_note', is_active: true },
        { id: 2, accounting_entity_id: 5, document_type: 'credit_note', is_active: true },
        { id: 3, accounting_entity_id: 5, document_type: 'debit_note', is_active: true },
        { id: 4, accounting_entity_id: 6, document_type: 'credit_note', is_active: true },
      ]);
      const ids = await deactivateOtherActiveSeries(
        { invoice_resolutions: table },
        { accounting_entity_id: 5, document_type: 'credit_note', keep_id: 2 },
      );
      expect(ids).toEqual([1]);
      expect(rows.map((r) => r.is_active)).toEqual([false, true, true, true]);
    });

    it('con tienda solo apaga las de ESA tienda: activar la nota de una tienda no apaga la de otra', async () => {
      const { table, rows } = createTable([
        { id: 1, accounting_entity_id: 5, document_type: 'credit_note', is_active: true, store_id: 10 },
        { id: 2, accounting_entity_id: 5, document_type: 'credit_note', is_active: true, store_id: 10 },
        { id: 3, accounting_entity_id: 5, document_type: 'credit_note', is_active: true, store_id: 11 },
        { id: 4, accounting_entity_id: 5, document_type: 'credit_note', is_active: true, store_id: null },
      ]);
      const ids = await deactivateOtherActiveSeries(
        { invoice_resolutions: table },
        { accounting_entity_id: 5, document_type: 'credit_note', keep_id: 2, store_id: 10 },
      );
      expect(ids).toEqual([1]);
      expect(rows.map((r) => r.is_active)).toEqual([false, true, true, true]);
    });

    it('entidad exclusiva de la tienda (modo STORE): también apaga las viejas sin tienda, nunca las de otra tienda', async () => {
      const { table, rows } = createTable([
        { id: 1, accounting_entity_id: 5, document_type: 'credit_note', is_active: true, store_id: 10 },
        { id: 2, accounting_entity_id: 5, document_type: 'credit_note', is_active: true, store_id: 10 },
        { id: 3, accounting_entity_id: 5, document_type: 'credit_note', is_active: true, store_id: null },
        { id: 4, accounting_entity_id: 5, document_type: 'credit_note', is_active: true, store_id: 11 },
      ]);
      const ids = await deactivateOtherActiveSeries(
        { invoice_resolutions: table },
        {
          accounting_entity_id: 5,
          document_type: 'credit_note',
          keep_id: 2,
          store_id: 10,
          entity_owned_by_store: true,
        },
      );
      expect(ids.sort()).toEqual([1, 3]);
      expect(rows.map((r) => r.is_active)).toEqual([false, true, false, true]);
    });

    it('no hace nada para sales_invoice', async () => {
      const { table } = createTable([]);
      const ids = await deactivateOtherActiveSeries(
        { invoice_resolutions: table },
        { accounting_entity_id: 5, document_type: 'sales_invoice', keep_id: 1 },
      );
      expect(ids).toEqual([]);
      expect(table.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('generador y endpoint comparten la regla', () => {
    const DAY = 86_400_000;
    const base = {
      accounting_entity_id: 5,
      prefix: 'FE',
      range_from: 1,
      range_to: 1000,
      current_number: 10,
      resolution_number: '18764000001234',
      technical_key: VALID_CLTEC,
      technical_key_encrypted: null,
    };
    const valid = {
      valid_from: new Date(now.getTime() - 100 * DAY),
      valid_to: new Date(now.getTime() + 100 * DAY),
    };

    const setup = (rows: any[]) => {
      const { table, rows: mem } = createTable(rows);
      const accounting_entities = {
        findUnique: jest
          .fn()
          .mockResolvedValue({ fiscal_scope: 'STORE', store_id: 9 }),
      };
      // Ninguna factura de otra tienda usó estas series viejas sin tienda.
      const invoices = { findFirst: jest.fn().mockResolvedValue(null) };
      const tx = {
        $executeRawUnsafe: jest.fn(),
        invoice_resolutions: table,
        // Entidad de tienda (modo STORE): la regla de siempre.
        accounting_entities,
        invoices,
      };
      const client = {
        invoice_resolutions: table,
        accounting_entities,
        invoices,
        $transaction: async (cb: any) => cb(tx),
      };
      const generator = new InvoiceNumberGenerator(
        { withoutScope: () => client } as any,
        { resolveAccountingEntityForFiscal: jest.fn() } as any,
        {
          reveal: (s: any) => s?.technical_key_encrypted ?? s?.technical_key,
        } as any,
      );
      return { generator, client, table, mem };
    };

    it('asigna sobre la MISMA fila que el endpoint reporta (inactiva y vencida descartadas, gana la activa más reciente)', async () => {
      const { generator, client } = setup([
        // Inactiva y la más nueva: no debe ganar.
        { ...base, ...valid, id: 1, document_type: 'sales_invoice', prefix: 'A', is_active: false, created_at: 400 },
        // Vencida.
        { ...base, ...valid, id: 2, document_type: 'sales_invoice', prefix: 'B', is_active: true, created_at: 300, valid_to: new Date(now.getTime() - DAY) },
        // Dos activas vigentes: gana la de created_at mayor (id 4).
        { ...base, ...valid, id: 3, document_type: 'sales_invoice', prefix: 'C', is_active: true, created_at: 100 },
        { ...base, ...valid, id: 4, document_type: 'sales_invoice', prefix: 'D', is_active: true, created_at: 200 },
      ]);
      jest.useFakeTimers().setSystemTime(now);
      try {
        const inUse = await buildResolutionsInUse(client, {
          accounting_entity_id: 5,
          now: new Date(),
        });
        const generated = await generator.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 5,
          document_type: 'sales_invoice',
        });

        const item = inUse.items.find((i) => i.document_type === 'sales_invoice')!;
        expect(item.source).toBe('resolution');
        expect(item.resolution_id).toBe(4);
        expect(item.active_count).toBe(2);
        expect(item.next_number).toBe('D11');
        expect(generated.resolution_id).toBe(item.resolution_id);
        expect(generated.invoice_number).toBe(item.next_number);
        expect(inUse.items.map((i) => i.document_type)).toEqual([
          ...FISCAL_DOCUMENT_TYPES,
        ]);
        expect(JSON.stringify(inUse)).not.toContain('technical_key');
      } finally {
        jest.useRealTimers();
      }
    });

    it('prefijo por defecto ocupado por una serie archivada: no se proyecta (none) y el generador rechaza', async () => {
      const { generator, client, table } = setup([
        {
          ...base,
          ...valid,
          id: 7,
          document_type: 'credit_note',
          prefix: 'NCVS',
          is_active: false,
          archived_at: new Date('2026-05-01T00:00:00Z'),
          created_at: 1,
        },
      ]);
      jest.useFakeTimers().setSystemTime(now);
      try {
        const scope = await resolveStoreNumberingScope(client, {
          accounting_entity_id: 5,
          store_id: 9,
        });
        const projected = await projectInternalSeries(client, {
          accounting_entity_id: 5,
          document_type: 'credit_note',
          now: new Date(),
          scope,
        });
        expect(projected).toBeNull();

        const inUse = await buildResolutionsInUse(client, {
          accounting_entity_id: 5,
          now: new Date(),
          store_id: 9,
        });
        const item = inUse.items.find((i) => i.document_type === 'credit_note')!;
        expect(item.source).toBe('none');
        expect(item.resolution_id).toBeNull();

        await expect(
          generator.generateNextNumber({
            organization_id: 1,
            accounting_entity_id: 5,
            document_type: 'credit_note',
          }),
        ).rejects.toThrow('Crea una serie de notas nueva');
        expect(table.create).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('nota sin fila: el endpoint proyecta exactamente la serie que el generador abre', async () => {
      const { generator, client, table } = setup([]);
      jest.useFakeTimers().setSystemTime(now);
      try {
        const inUse = await buildResolutionsInUse(client, {
          accounting_entity_id: 5,
          now: new Date(),
          store_id: 9,
        });
        const item = inUse.items.find((i) => i.document_type === 'credit_note')!;
        expect(item).toEqual(
          expect.objectContaining({
            source: 'internal_series_projected',
            resolution_id: null,
            prefix: 'NCVS',
            next_number: 'NCVS1',
            is_internal_series: true,
            single_active_enforced: true,
            active_count: 0,
            store_id: 9,
          }),
        );

        const generated = await generator.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 5,
          document_type: 'credit_note',
        });
        const created = table.create.mock.calls[0][0].data;
        expect(created.prefix).toBe(item.prefix);
        // La vista previa y la serie abierta son de la MISMA tienda.
        expect(created.store_id).toBe(item.store_id);
        expect(created.store_id).toBe(9);
        expect(created.range_from).toBe(1);
        expect(created.range_to).toBe(INTERNAL_SERIES_INITIAL_RANGE);
        expect(new Date(created.valid_to).toISOString()).toBe(item.valid_to);
        expect(generated.invoice_number).toBe(item.next_number);
      } finally {
        jest.useRealTimers();
      }
    });

    it('todas las series de notas inactivas: la dormida se reporta como resolution (en uso) y coincide con la que reactiva el generador', async () => {
      const { generator, client } = setup([
        { ...base, ...valid, id: 8, document_type: 'credit_note', prefix: 'NCVS', current_number: 3, is_active: false, created_at: 100 },
        { ...base, ...valid, id: 9, document_type: 'credit_note', prefix: 'NCX', current_number: 7, is_active: false, created_at: 200 },
      ]);
      jest.useFakeTimers().setSystemTime(now);
      try {
        const inUse = await buildResolutionsInUse(client, {
          accounting_entity_id: 5,
          now: new Date(),
          store_id: 9,
        });
        const item = inUse.items.find((i) => i.document_type === 'credit_note')!;
        expect(item.source).toBe('resolution');
        expect(item.active_count).toBe(0);
        const generated = await generator.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 5,
          document_type: 'credit_note',
        });
        expect(generated.resolution_id).toBe(item.resolution_id);
        expect(generated.invoice_number).toBe(item.next_number);
      } finally {
        jest.useRealTimers();
      }
    });

    it('QUI-1141 · reporta el rango DIAN agotado aunque la fila siga seleccionada', async () => {
      const { client } = setup([
        { ...base, ...valid, id: 7, document_type: 'sales_invoice', prefix: 'FE', is_active: true, created_at: 100, current_number: 1000 },
      ]);
      const inUse = await buildResolutionsInUse(client, { accounting_entity_id: 5, now });
      const item = inUse.items.find((i) => i.document_type === 'sales_invoice')!;
      expect(item).toEqual(
        expect.objectContaining({ source: 'resolution', resolution_id: 7, exhausted: true }),
      );
    });

    it('QUI-1141 · rango con números disponibles -> exhausted false', async () => {
      const { client } = setup([
        { ...base, ...valid, id: 7, document_type: 'sales_invoice', prefix: 'FE', is_active: true, created_at: 100 },
      ]);
      const inUse = await buildResolutionsInUse(client, { accounting_entity_id: 5, now });
      expect(inUse.items.every((i) => i.exhausted === false)).toBe(true);
    });

    it('tipo sin fila ni serie interna -> none', async () => {
      const { client } = setup([]);
      const inUse = await buildResolutionsInUse(client, {
        accounting_entity_id: 5,
        now,
      });
      const item = inUse.items.find((i) => i.document_type === 'sales_invoice')!;
      expect(item).toEqual(
        expect.objectContaining({ source: 'none', resolution_id: null, next_number: null }),
      );
    });

    it('plataforma: sales_invoice toma la configurada, no la más reciente; sin configurar -> none', async () => {
      const { client } = setup([
        { ...base, ...valid, id: 3, document_type: 'sales_invoice', prefix: 'C', is_active: true, created_at: 100 },
        { ...base, ...valid, id: 4, document_type: 'sales_invoice', prefix: 'D', is_active: true, created_at: 200 },
      ]);
      const configured = await buildResolutionsInUse(client, {
        accounting_entity_id: 5,
        now,
        sales_invoice_resolution_id: 3,
      });
      expect(
        configured.items.find((i) => i.document_type === 'sales_invoice')!.resolution_id,
      ).toBe(3);
      const unset = await buildResolutionsInUse(client, {
        accounting_entity_id: 5,
        now,
        sales_invoice_resolution_id: null,
      });
      expect(
        unset.items.find((i) => i.document_type === 'sales_invoice')!.source,
      ).toBe('none');
    });
  });
});

describe('F8 · selección por establecimiento', () => {
  const where = activeResolutionWhere;

  const now = new Date('2026-12-04T12:00:00Z');
  const clientWith = (entity: any) => ({
    accounting_entities: { findUnique: jest.fn().mockResolvedValue(entity) },
  });

  it('solo factura, documento soporte y POS se numeran por establecimiento', () => {
    expect(ESTABLISHMENT_DOCUMENT_TYPES).toEqual([
      'sales_invoice',
      'support_document',
      'pos_equivalent_document',
    ]);
  });

  it('(a) modo STORE: sin filtro', async () => {
    const filter = await resolveEstablishmentFilter(
      clientWith({ fiscal_scope: 'STORE', store_id: 5 }),
      { accounting_entity_id: 1, document_type: 'sales_invoice', store_id: 5 },
    );
    expect(filter).toEqual({ required: false });
    expect(
      where({ accounting_entity_id: 1, document_type: 'sales_invoice', now, establishment: filter }),
    ).not.toHaveProperty('establishments');
  });

  it('(b) modo ORGANIZATION: exige la asignación a la tienda', async () => {
    const filter = await resolveEstablishmentFilter(
      clientWith({ fiscal_scope: 'ORGANIZATION', store_id: null }),
      { accounting_entity_id: 1, document_type: 'pos_equivalent_document', store_id: 12 },
    );
    expect(filter).toEqual({ required: true, store_id: 12 });
    expect(
      where({ accounting_entity_id: 1, document_type: 'pos_equivalent_document', now, establishment: filter }),
    ).toEqual(
      expect.objectContaining({
        // Suya por `store_id` o por asignación: la propiedad por tienda.
        ...storeOwnershipCondition(12),
        is_active: true,
        archived_at: null,
      }),
    );
  });

  it('(c/d) sin tienda: una condición que ninguna fila cumple, nunca la compartida', () => {
    expect(
      where({
        accounting_entity_id: 1,
        document_type: 'sales_invoice',
        now,
        establishment: { required: true, store_id: null },
      }).establishments,
    ).toEqual({ some: { id: { lt: 0 } } });
  });

  it('el filtro de establecimiento no aplica a las notas (su serie es por tienda, ver «numeración por tienda»)', async () => {
    const client = clientWith({ fiscal_scope: 'ORGANIZATION', store_id: null });
    const filter = await resolveEstablishmentFilter(client, {
      accounting_entity_id: 1,
      document_type: 'credit_note',
      store_id: 12,
    });
    expect(filter).toEqual({ required: false });
    expect(client.accounting_entities.findUnique).not.toHaveBeenCalled();
  });

  it('F8-R6 · in-use de la tienda usa la misma selección que el generador', async () => {
    const client: any = {
      ...clientWith({ fiscal_scope: 'ORGANIZATION', store_id: null }),
      invoice_resolutions: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    const result = await buildResolutionsInUse(client, {
      accounting_entity_id: 1,
      now,
      store_id: 12,
    });

    const salesCall = client.invoice_resolutions.findFirst.mock.calls.find(
      (call: any[]) => call[0].where.document_type === 'sales_invoice',
    );
    expect(salesCall[0].where.OR).toEqual(storeOwnershipCondition(12).OR);
    // POR TIENDA: las notas también se miran solo entre las series de la tienda.
    const noteCall = client.invoice_resolutions.findFirst.mock.calls.find(
      (call: any[]) => call[0].where.document_type === 'credit_note',
    );
    expect(noteCall[0].where.OR).toEqual(storeOwnershipCondition(12).OR);
    const sales = result.items.find((i: any) => i.document_type === 'sales_invoice')!;
    expect(sales.source).toBe('none');
    expect(sales.store_id).toBe(12);
    const note = result.items.find((i: any) => i.document_type === 'credit_note')!;
    expect(note).toEqual(
      expect.objectContaining({
        source: 'internal_series_projected',
        prefix: 'NCVS',
        store_id: 12,
      }),
    );
  });

  it('in-use sin tienda (vista de la organización) no filtra', async () => {
    const client: any = {
      ...clientWith({ fiscal_scope: 'ORGANIZATION', store_id: null }),
      invoice_resolutions: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    await buildResolutionsInUse(client, { accounting_entity_id: 1, now });

    expect(client.accounting_entities.findUnique).not.toHaveBeenCalled();
  });
});

describe('numeración por tienda · selección', () => {
  const now = new Date('2026-12-09T12:00:00Z');
  const valid = {
    valid_from: new Date('2026-01-01T00:00:00Z'),
    valid_to: new Date('2030-01-01T00:00:00Z'),
  };
  const series = (over: any) => ({
    accounting_entity_id: 5,
    document_type: 'credit_note',
    prefix: 'NCVS',
    is_active: true,
    archived_at: null,
    created_at: 1,
    ...valid,
    ...over,
  });
  const scopeOf = (over: Partial<StoreNumberingScope> = {}): StoreNumberingScope => ({
    store_id: 10,
    organization_entity: false,
    sole_store_of_entity: true,
    ...over,
  });

  describe('derivedInternalSeriesPrefixes', () => {
    it('es determinista: la tienda 138 de una nota crédito arranca en NC3U', () => {
      const first = derivedInternalSeriesPrefixes('credit_note', 138);
      expect(first[0]).toBe('NC3U');
      expect(derivedInternalSeriesPrefixes('credit_note', 138)).toEqual(first);
    });

    it('raíz por tipo, alfanumérico y de máximo 4 caracteres', () => {
      const roots: Array<[string, string]> = [
        ['credit_note', 'NC'],
        ['debit_note', 'ND'],
        ['support_adjustment_note', 'NS'],
        ['equivalent_adjustment_note', 'NE'],
      ];
      for (const [type, root] of roots) {
        for (const store_id of [1, 36, 138, 1295, 99999]) {
          const candidates = derivedInternalSeriesPrefixes(type, store_id);
          expect(candidates.length).toBeGreaterThan(0);
          for (const c of candidates.slice(0, 50)) {
            expect(c).toMatch(new RegExp(`^${root}[0-9A-Z]{2}$`));
            expect(c.length).toBeLessThanOrEqual(4);
          }
        }
      }
    });

    it('tiendas distintas arrancan en candidatos distintos y la lista no repite', () => {
      expect(derivedInternalSeriesPrefixes('credit_note', 138)[0]).not.toBe(
        derivedInternalSeriesPrefixes('credit_note', 139)[0],
      );
      const all = derivedInternalSeriesPrefixes('debit_note', 7);
      expect(new Set(all).size).toBe(all.length);
    });

    it('el mismo id da raíces distintas entre tipos: un derivado nunca choca entre tipos', () => {
      expect(derivedInternalSeriesPrefixes('credit_note', 138)[0]).toBe('NC3U');
      expect(derivedInternalSeriesPrefixes('debit_note', 138)[0]).toBe('ND3U');
    });
  });

  describe('pickInternalSeriesPrefix', () => {
    const params = (scope: StoreNumberingScope) => ({
      accounting_entity_id: 5,
      document_type: 'credit_note',
      default_prefix: 'NCVS',
      scope,
    });

    it('prefijo por defecto libre en la entidad: se usa tal cual (STORE y ORGANIZATION)', async () => {
      const { table } = createTable([]);
      for (const organization_entity of [false, true]) {
        await expect(
          pickInternalSeriesPrefix(
            { invoice_resolutions: table },
            params(scopeOf({ organization_entity })),
          ),
        ).resolves.toEqual({ prefix: 'NCVS', derived: false, occupying_id: null });
      }
    });

    it('modo STORE con el prefijo ocupado: null (no se reabre ni se inventa otro)', async () => {
      const { table } = createTable([series({ id: 7, archived_at: new Date() })]);
      await expect(
        pickInternalSeriesPrefix({ invoice_resolutions: table }, params(scopeOf())),
      ).resolves.toEqual({ prefix: null, derived: false, occupying_id: 7 });
    });

    it('modo ORGANIZATION con el prefijo ocupado por otra tienda: deriva el de la tienda (138 → NC3U)', async () => {
      const { table } = createTable([series({ id: 7, store_id: 10 })]);
      await expect(
        pickInternalSeriesPrefix(
          { invoice_resolutions: table },
          params(scopeOf({ store_id: 138, organization_entity: true, sole_store_of_entity: false })),
        ),
      ).resolves.toEqual({ prefix: 'NC3U', derived: true, occupying_id: 7 });
    });

    it('modo ORGANIZATION: salta el derivado si ya existe en la entidad (de cualquier tipo de serie)', async () => {
      const { table } = createTable([
        series({ id: 7, store_id: 10 }),
        series({ id: 8, store_id: 11, prefix: 'NC3U' }),
      ]);
      const picked = await pickInternalSeriesPrefix(
        { invoice_resolutions: table },
        params(scopeOf({ store_id: 138, organization_entity: true, sole_store_of_entity: false })),
      );
      expect(picked.derived).toBe(true);
      expect(picked.prefix).toBe(derivedInternalSeriesPrefixes('credit_note', 138)[1]);
      expect(picked.prefix).not.toBe('NC3U');
    });
  });

  describe('resolveStoreNumberingScope', () => {
    const clientWith = (entity: any, stores = 1) => ({
      accounting_entities: { findUnique: jest.fn().mockResolvedValue(entity) },
      stores: { count: jest.fn().mockResolvedValue(stores) },
    });

    it('STORE: la tienda de la entidad es la que numera y es la única que la ve', async () => {
      await expect(
        resolveStoreNumberingScope(clientWith({ fiscal_scope: 'STORE', store_id: 122 }), {
          accounting_entity_id: 108,
        }),
      ).resolves.toEqual({ store_id: 122, organization_entity: false, sole_store_of_entity: true });
    });

    it('ORGANIZATION sin tienda: null (no hay a quién atribuirle la serie)', async () => {
      await expect(
        resolveStoreNumberingScope(
          clientWith({ fiscal_scope: 'ORGANIZATION', store_id: null, organization_id: 1 }),
          { accounting_entity_id: 77 },
        ),
      ).resolves.toBeNull();
    });

    it('ORGANIZATION con 2 tiendas: no es única; con 1 sola sí', async () => {
      const entity = { fiscal_scope: 'ORGANIZATION', store_id: null, organization_id: 1 };
      await expect(
        resolveStoreNumberingScope(clientWith(entity, 2), { accounting_entity_id: 77, store_id: 138 }),
      ).resolves.toEqual({ store_id: 138, organization_entity: true, sole_store_of_entity: false });
      await expect(
        resolveStoreNumberingScope(clientWith(entity, 1), { accounting_entity_id: 77, store_id: 138 }),
      ).resolves.toEqual({ store_id: 138, organization_entity: true, sole_store_of_entity: true });
    });
  });

  describe('findStoreActiveResolution', () => {
    const find = (rows: any[], scope: StoreNumberingScope, invoices: any = null) => {
      const { table } = createTable(rows);
      const client = {
        invoice_resolutions: table,
        invoices: { findFirst: jest.fn().mockResolvedValue(invoices) },
      };
      return {
        client,
        run: () =>
          findStoreActiveResolution(client, {
            accounting_entity_id: 5,
            document_type: 'credit_note',
            now,
            scope,
          }),
      };
    };

    it('solo ve las series de la tienda (por store_id o por asignación), nunca las de otra', async () => {
      const { run } = find(
        [
          series({ id: 1, store_id: 11, created_at: 300 }),
          series({ id: 2, store_id: 10, created_at: 100 }),
          series({ id: 3, store_id: null, created_at: 200, establishments: [{ store_id: 10 }] }),
        ],
        scopeOf({ store_id: 10 }),
      );
      // La de la tienda 11 es la más reciente pero no es suya.
      await expect(run()).resolves.toEqual({
        row: expect.objectContaining({ id: 3 }),
        seal: false,
        ambiguous: null,
      });
    });

    it('serie sin tienda reclamable (entidad solo suya, sin facturas de otra tienda): se sella', async () => {
      const { run, client } = find([series({ id: 4, store_id: null })], scopeOf({ store_id: 10 }));
      await expect(run()).resolves.toEqual({
        row: expect.objectContaining({ id: 4 }),
        seal: true,
        ambiguous: null,
      });
      expect(client.invoices.findFirst).toHaveBeenCalledWith({
        where: { resolution_id: 4, store_id: { not: 10 } },
        select: { id: true },
      });
    });

    it('sin tienda pero con otra tienda que la usó: ambigua, no se asigna', async () => {
      const { run } = find([series({ id: 4, store_id: null })], scopeOf(), { id: 99 });
      await expect(run()).resolves.toEqual({
        row: null,
        seal: false,
        ambiguous: expect.objectContaining({ id: 4 }),
      });
    });

    it('sin tienda y entidad compartida (ORGANIZATION con varias tiendas): ambigua sin ni mirar las facturas', async () => {
      const { run, client } = find(
        [series({ id: 4, store_id: null })],
        scopeOf({ organization_entity: true, sole_store_of_entity: false }),
      );
      await expect(run()).resolves.toEqual(
        expect.objectContaining({ row: null, ambiguous: expect.objectContaining({ id: 4 }) }),
      );
      expect(client.invoices.findFirst).not.toHaveBeenCalled();
    });

    it('una sin tienda pero asignada a otra tienda por la tabla puente no es «sin dueño»', async () => {
      const { run } = find(
        [series({ id: 5, store_id: null, establishments: [{ store_id: 11 }] })],
        scopeOf({ store_id: 10 }),
      );
      await expect(run()).resolves.toEqual({ row: null, seal: false, ambiguous: null });
    });
  });

  describe('findStoreDormantInternalSeries', () => {
    it('nunca devuelve la dormida de OTRA tienda', async () => {
      const { table } = createTable([
        series({ id: 1, store_id: 11, is_active: false }),
      ]);
      await expect(
        findStoreDormantInternalSeries(
          { invoice_resolutions: table, invoices: { findFirst: jest.fn() } },
          { accounting_entity_id: 5, document_type: 'credit_note', scope: scopeOf({ store_id: 10 }) },
        ),
      ).resolves.toEqual({ row: null, seal: false, ambiguous: null });
      expect(table.findFirst.mock.calls[0][0].where).toEqual(
        expect.objectContaining({ ...storeOwnershipCondition(10), archived_at: null }),
      );
      expect(table.findFirst.mock.calls[1][0].where).toEqual(
        expect.objectContaining(LEGACY_UNOWNED_CONDITION),
      );
    });

    it('reactiva la propia aunque esté inactiva y prefiere la activa vencida', async () => {
      const { table } = createTable([
        series({ id: 1, store_id: 10, is_active: false, created_at: 200 }),
        series({ id: 2, store_id: 10, is_active: true, created_at: 100 }),
      ]);
      const pick = await findStoreDormantInternalSeries(
        { invoice_resolutions: table },
        { accounting_entity_id: 5, document_type: 'credit_note', scope: scopeOf({ store_id: 10 }) },
      );
      expect(pick.row.id).toBe(2);
      expect(pick.seal).toBe(false);
    });
  });
});
