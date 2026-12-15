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
  storeExclusiveCondition,
  storeSharedCondition,
  findStoreActiveResolution,
  findStoreDormantInternalSeries,
  compareResolutionCandidates,
  isResolutionExhausted,
  lockResolutionForMaintenance,
  RESOLUTION_ROW_LOCK_NAMESPACE,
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
import { FakeDb } from './numbering-fake-db.testing';

const VALID_CLTEC = 'fc8eac422eba16e22ffd8c6f94b3f40a6e38162c';

/**
 * Tabla `invoice_resolutions` en memoria (`FakeDb`) con cada operación envuelta
 * en `jest.fn` para poder inspeccionar las consultas. Las filas pueden traer
 * `establishments: [{ store_id }]` en línea: se vuelcan a la tabla puente.
 */
const createTable = (initial: any[], extra: Record<string, any[]> = {}) => {
  const establishments: any[] = [];
  const resolutions = initial.map((r) => {
    const { establishments: links, ...row } = r;
    for (const link of links ?? []) {
      establishments.push({
        id: establishments.length + 1,
        invoice_resolution_id: r.id,
        ...link,
      });
    }
    return row;
  });
  const db = new FakeDb({
    invoice_resolutions: resolutions,
    invoice_resolution_establishments: establishments,
    ...extra,
  });
  const tx = db.tx();
  const table: Record<string, jest.Mock> = {};
  for (const [name, fn] of Object.entries(tx.invoice_resolutions)) {
    table[name] = jest.fn(fn as any);
  }
  return { rows: db.rows('invoice_resolutions'), table, db };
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
      // R3: vence antes → menor rango → id (antes: `created_at desc`).
      expect(ACTIVE_RESOLUTION_ORDER_BY).toEqual([
        { valid_to: 'asc' },
        { range_from: 'asc' },
        { id: 'asc' },
      ]);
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

    const setup = (rows: any[], extra: Record<string, any[]> = {}) => {
      const { db } = createTable(rows, {
        // Entidad de tienda (modo STORE) de la tienda 9.
        accounting_entities: [
          { id: 5, fiscal_scope: 'STORE', store_id: 9, organization_id: 1 },
        ],
        stores: [{ id: 9, name: 'Tienda Nueve', organization_id: 1, is_active: true }],
        ...extra,
      });
      const client = db.client();
      const generator = new InvoiceNumberGenerator(
        { withoutScope: () => client } as any,
        { resolveAccountingEntityForFiscal: jest.fn() } as any,
        {
          reveal: (s: any) => s?.technical_key_encrypted ?? s?.technical_key,
        } as any,
      );
      return { generator, client, db };
    };

    it('asigna sobre la MISMA fila que el endpoint reporta (inactiva y vencida descartadas, gana la que vence antes)', async () => {
      const { generator, client } = setup([
        // Inactiva y la más nueva: no debe ganar.
        { ...base, ...valid, id: 1, document_type: 'sales_invoice', prefix: 'A', is_active: false, created_at: 400 },
        // Vencida.
        { ...base, ...valid, id: 2, document_type: 'sales_invoice', prefix: 'B', is_active: true, created_at: 300, valid_to: new Date(now.getTime() - DAY) },
        // Dos activas vigentes. R3: gana la que VENCE ANTES (D), aunque la otra
        // (C) sea más reciente — antes ganaba `created_at desc`.
        { ...base, ...valid, id: 3, document_type: 'sales_invoice', prefix: 'C', is_active: true, created_at: 300 },
        { ...base, ...valid, id: 4, document_type: 'sales_invoice', prefix: 'D', is_active: true, created_at: 100, valid_to: new Date(now.getTime() + 50 * DAY) },
      ]);
      jest.useFakeTimers().setSystemTime(now);
      try {
        // «En uso» de la entidad (sin tienda) y de la tienda: la misma fila.
        const inUse = await buildResolutionsInUse(client, {
          accounting_entity_id: 5,
          now: new Date(),
        });
        const inUseStore = await buildResolutionsInUse(client, {
          accounting_entity_id: 5,
          now: new Date(),
          store_id: 9,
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
        const store_item = inUseStore.items.find((i) => i.document_type === 'sales_invoice')!;
        expect(store_item.resolution_id).toBe(4);
        expect(store_item.next_number).toBe('D11');
        // R4b: la siguiente en la fila es la otra activa y vigente.
        expect(store_item.next_resolution).toEqual(
          expect.objectContaining({ resolution_id: 3, prefix: 'C' }),
        );
        expect(inUse.items.map((i) => i.document_type)).toEqual([
          ...FISCAL_DOCUMENT_TYPES,
        ]);
        expect(JSON.stringify(inUse)).not.toContain('technical_key');
      } finally {
        jest.useRealTimers();
      }
    });

    it('con la primera agotada, «en uso» y el generador pasan juntos a la siguiente (paridad)', async () => {
      const { generator, client, db } = setup([
        { ...base, ...valid, id: 1, document_type: 'sales_invoice', prefix: 'A', current_number: 1000, store_id: 9, valid_to: new Date(now.getTime() + 20 * DAY) },
        { ...base, ...valid, id: 2, document_type: 'sales_invoice', prefix: 'B', range_from: 2001, range_to: 3000, current_number: 2000, store_id: 9 },
      ]);
      jest.useFakeTimers().setSystemTime(now);
      try {
        const inUse = await buildResolutionsInUse(client, {
          accounting_entity_id: 5,
          now: new Date(),
          store_id: 9,
        });
        const item = inUse.items.find((i) => i.document_type === 'sales_invoice')!;
        const generated = await generator.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 5,
          document_type: 'sales_invoice',
        });

        expect(item.resolution_id).toBe(2);
        expect(item.exhausted).toBe(false);
        expect(item.next_number).toBe('B2001');
        expect(generated.invoice_number).toBe('B2001');
        expect(generated.resolution_id).toBe(item.resolution_id);
        // La agotada no se quemó.
        expect(db.row('invoice_resolutions', 1).current_number).toBe(1000);
      } finally {
        jest.useRealTimers();
      }
    });

    it('prefijo por defecto ocupado por una serie archivada: no se proyecta (none) y el generador rechaza', async () => {
      const { generator, client, db } = setup([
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
        expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('nota sin fila: el endpoint proyecta exactamente la serie que el generador abre', async () => {
      const { generator, client, db } = setup([]);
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
        const created = db.callsOf('invoice_resolutions', 'create')[0].args.data;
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

    it('R4b · «en uso» expone restantes, % usado, vencimiento y la siguiente de la fila', async () => {
      const { client } = setup([
        { ...base, ...valid, id: 1, document_type: 'sales_invoice', prefix: 'A', range_from: 1, range_to: 200, current_number: 50, store_id: 9 },
        { ...base, ...valid, id: 2, document_type: 'sales_invoice', prefix: 'B', range_from: 201, range_to: 400, current_number: 200, store_id: 9 },
      ]);
      const inUse = await buildResolutionsInUse(client, {
        accounting_entity_id: 5,
        now,
        store_id: 9,
      });
      const item = inUse.items.find((i) => i.document_type === 'sales_invoice')!;
      expect(item).toEqual(
        expect.objectContaining({
          resolution_id: 1,
          remaining: 150,
          percent_used: 25,
          valid_to: valid.valid_to.toISOString(),
          next_resolution: expect.objectContaining({ resolution_id: 2, prefix: 'B' }),
        }),
      );
      // Las series internas no reportan rango.
      const note = inUse.items.find((i) => i.document_type === 'credit_note')!;
      expect(note).toEqual(
        expect.objectContaining({ remaining: null, percent_used: null }),
      );
    });

    it('findInUse sin tienda en modo STORE: la tienda de la entidad es la que numera', async () => {
      // Sin `store_id` explícito (vista desde la entidad de la tienda), el
      // alcance cae en la tienda dueña de la entidad y no se pierden las series.
      const { client } = setup([
        { ...base, ...valid, id: 1, document_type: 'sales_invoice', prefix: 'FE', store_id: 9 },
        { ...base, ...valid, id: 2, document_type: 'sales_invoice', prefix: 'OT', store_id: 77 },
      ]);
      const inUse = await buildResolutionsInUse(client, {
        accounting_entity_id: 5,
        now,
        store_id: null,
      });
      const item = inUse.items.find((i) => i.document_type === 'sales_invoice')!;
      expect(item).toEqual(
        expect.objectContaining({ source: 'resolution', resolution_id: 1, store_id: 9 }),
      );
      expect(item.next_resolution).toBeNull();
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
      (
        where({
          accounting_entity_id: 1,
          document_type: 'sales_invoice',
          now,
          establishment: { required: true, store_id: null },
        }) as any
      ).establishments,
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
    const db = new FakeDb({
      accounting_entities: [
        { id: 1, fiscal_scope: 'ORGANIZATION', store_id: null, organization_id: 9 },
      ],
      stores: [
        { id: 12, name: 'Sur', organization_id: 9, is_active: true },
        { id: 13, name: 'Norte', organization_id: 9, is_active: true },
      ],
    });
    const client = db.client();

    const result = await buildResolutionsInUse(client, {
      accounting_entity_id: 1,
      now,
      store_id: 12,
    });

    // Todas las consultas de selección de la tienda 12 son de SUS series:
    // propias, compartidas y sin dueño (mismas condiciones que el generador).
    const lists = db
      .callsOf('invoice_resolutions', 'findMany')
      .filter((c) => c.args.where.document_type === 'sales_invoice');
    expect(lists.map((c) => c.args.where.OR ?? c.args.where.AND ?? c.args.where.store_id)).toEqual([
      storeExclusiveCondition(12).OR,
      storeSharedCondition(12).AND,
      null,
    ]);
    // POR TIENDA: las notas también se miran solo entre las series de la tienda.
    const noteLists = db
      .callsOf('invoice_resolutions', 'findMany')
      .filter((c) => c.args.where.document_type === 'credit_note');
    expect(noteLists[0].args.where.OR).toEqual(storeExclusiveCondition(12).OR);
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

    /**
     * Rafael (11-dic-2026): prefijo compartido con numeración independiente.
     * Modo STORE: la entidad 5 (tienda 10) abre su NCVS aunque la entidad 6
     * (tienda 138) de la organización ya lo tenga, si facturan con NIT
     * distinto. Con el mismo NIT sus rangos 1–10 000 000 se cruzarían: deriva.
     */
    const withEntities = (table: any, tax: Record<number, string>) => ({
      invoice_resolutions: table,
      accounting_entities: {
        findFirst: jest.fn(async ({ where }: any) =>
          tax[where.id] !== undefined ? { tax_id: tax[where.id] } : null,
        ),
        findMany: jest.fn(async ({ where }: any) =>
          where.organization_id === 94
            ? Object.entries(tax).map(([id, tax_id]) => ({ id: Number(id), tax_id }))
            : [],
        ),
      },
    });

    it('STORE · otra entidad con OTRO NIT ya tiene NCVS: esta tienda abre NCVS igual', async () => {
      const { table } = createTable([
        series({ id: 7, accounting_entity_id: 6, store_id: 138, organization_id: 94 }),
      ]);
      await expect(
        pickInternalSeriesPrefix(
          withEntities(table, { 5: '901111111-1', 6: '902222222-2' }),
          params(scopeOf({ organization_id: 94 })),
        ),
      ).resolves.toEqual({ prefix: 'NCVS', derived: false, occupying_id: null });
    });

    it('STORE · otra entidad con el MISMO NIT ya tiene NCVS: deriva el prefijo de la tienda', async () => {
      const { table } = createTable([
        series({ id: 7, accounting_entity_id: 6, store_id: 138, organization_id: 94 }),
      ]);
      await expect(
        pickInternalSeriesPrefix(
          withEntities(table, { 5: '901.111.111-1', 6: '901111111' }),
          params(scopeOf({ organization_id: 94 })),
        ),
      ).resolves.toEqual({
        prefix: derivedInternalSeriesPrefixes('credit_note', 10)[0],
        derived: true,
        occupying_id: 7,
      });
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
      ).resolves.toEqual({
        store_id: 122,
        organization_entity: false,
        sole_store_of_entity: true,
        organization_id: null,
      });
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
      ).resolves.toEqual({
        store_id: 138,
        organization_entity: true,
        sole_store_of_entity: false,
        organization_id: 1,
      });
      await expect(
        resolveStoreNumberingScope(clientWith(entity, 1), { accounting_entity_id: 77, store_id: 138 }),
      ).resolves.toEqual({
        store_id: 138,
        organization_entity: true,
        sole_store_of_entity: true,
        organization_id: 1,
      });
    });
  });

  describe('findStoreActiveResolution', () => {
    const find = (
      rows: any[],
      scope: StoreNumberingScope,
      invoices: any[] = [],
      document_type = 'credit_note',
    ) => {
      const { db } = createTable(rows, { invoices });
      const client = db.client();
      return {
        db,
        client,
        run: () =>
          findStoreActiveResolution(client, {
            accounting_entity_id: 5,
            document_type,
            now,
            scope,
          }),
      };
    };
    const dian = (over: any) =>
      series({
        document_type: 'sales_invoice',
        prefix: 'FE',
        range_from: 1,
        range_to: 100,
        current_number: 0,
        ...over,
      });

    it('solo ve las series de la tienda (por store_id o por asignación), nunca las de otra', async () => {
      const { run } = find(
        [
          series({ id: 1, store_id: 11 }),
          series({ id: 2, store_id: 10 }),
          series({ id: 3, store_id: null, establishments: [{ store_id: 10 }] }),
        ],
        scopeOf({ store_id: 10 }),
      );
      // La de la tienda 11 no es suya; entre las dos propias, el id desempata.
      await expect(run()).resolves.toEqual(
        expect.objectContaining({
          row: expect.objectContaining({ id: 2 }),
          next: expect.objectContaining({ id: 3 }),
          seal: false,
          ambiguous: null,
        }),
      );
    });

    it('serie sin tienda reclamable (entidad solo suya, sin facturas de otra tienda): se sella', async () => {
      const { run } = find([series({ id: 4, store_id: null })], scopeOf({ store_id: 10 }));
      await expect(run()).resolves.toEqual(
        expect.objectContaining({
          row: expect.objectContaining({ id: 4 }),
          seal: true,
          ambiguous: null,
        }),
      );
    });

    it('sin tienda y emitida solo por OTRA tienda: no es candidata de esta, tampoco ambigua', async () => {
      const { run } = find(
        [series({ id: 4, store_id: null })],
        scopeOf(),
        [{ id: 99, resolution_id: 4, store_id: 11, accounting_entity_id: 5 }],
      );
      await expect(run()).resolves.toEqual(
        expect.objectContaining({ row: null, ambiguous: null }),
      );
    });

    it('sin tienda, entidad compartida (ORGANIZATION con varias tiendas) y sin uso: ambigua, pide asignación', async () => {
      const { run } = find(
        [series({ id: 4, store_id: null })],
        scopeOf({ organization_entity: true, sole_store_of_entity: false }),
      );
      await expect(run()).resolves.toEqual(
        expect.objectContaining({ row: null, ambiguous: expect.objectContaining({ id: 4 }) }),
      );
    });

    it('sin asignación y emitida por varias tiendas incluida esta: COMPARTIDA, no se sella', async () => {
      const { run } = find(
        [series({ id: 4, store_id: null })],
        scopeOf({ organization_entity: true, sole_store_of_entity: false }),
        [
          { id: 1, resolution_id: 4, store_id: 10, accounting_entity_id: 5 },
          { id: 2, resolution_id: 4, store_id: 11, accounting_entity_id: 5 },
        ],
      );
      await expect(run()).resolves.toEqual(
        expect.objectContaining({
          row: expect.objectContaining({ id: 4 }),
          seal: false,
          ambiguous: null,
        }),
      );
    });

    it('sin asignación y emitida solo por esta tienda: propia, se sella', async () => {
      const { run } = find(
        [series({ id: 4, store_id: null })],
        scopeOf({ organization_entity: true, sole_store_of_entity: false }),
        [{ id: 1, resolution_id: 4, store_id: 10, accounting_entity_id: 5 }],
      );
      await expect(run()).resolves.toEqual(
        expect.objectContaining({ row: expect.objectContaining({ id: 4 }), seal: true }),
      );
    });

    it('una sin tienda pero asignada a otra tienda por la tabla puente no es «sin dueño»', async () => {
      const { run } = find(
        [series({ id: 5, store_id: null, establishments: [{ store_id: 11 }] })],
        scopeOf({ store_id: 10 }),
      );
      await expect(run()).resolves.toEqual(
        expect.objectContaining({ row: null, seal: false, ambiguous: null }),
      );
    });

    it('asignada a esta tienda y a otra: compartida (la ve y la consume)', async () => {
      const { run } = find(
        [series({ id: 5, store_id: null, establishments: [{ store_id: 10 }, { store_id: 11 }] })],
        scopeOf({ store_id: 10, organization_entity: true, sole_store_of_entity: false }),
      );
      await expect(run()).resolves.toEqual(
        expect.objectContaining({ row: expect.objectContaining({ id: 5 }), seal: false }),
      );
    });

    it('las propias van antes que las compartidas aunque la compartida venza antes', async () => {
      const { run } = find(
        [
          dian({ id: 1, store_id: null, establishments: [{ store_id: 10 }, { store_id: 11 }], valid_to: new Date('2027-01-01T00:00:00Z') }),
          dian({ id: 2, store_id: 10, valid_to: new Date('2029-01-01T00:00:00Z') }),
        ],
        scopeOf({ store_id: 10, organization_entity: true, sole_store_of_entity: false }),
        [],
        'sales_invoice',
      );
      const pick = await run();
      expect(pick.row.id).toBe(2);
      expect(pick.next.id).toBe(1);
    });

    it('orden: vence antes → menor rango → id (3 candidatas, ninguna agotada)', async () => {
      const { run } = find(
        [
          dian({ id: 1, store_id: 10, valid_to: new Date('2029-01-01T00:00:00Z') }),
          dian({ id: 2, store_id: 10, valid_to: new Date('2028-01-01T00:00:00Z'), range_from: 500, range_to: 600, current_number: 499 }),
          dian({ id: 3, store_id: 10, valid_to: new Date('2028-01-01T00:00:00Z'), range_from: 200, range_to: 300, current_number: 199 }),
        ],
        scopeOf({ store_id: 10 }),
        [],
        'sales_invoice',
      );
      const pick = await run();
      expect(pick.row.id).toBe(3);
      expect(pick.next.id).toBe(2);
    });

    it('agotada → la elegida es la siguiente utilizable y la agotada se lista aparte', async () => {
      const { run } = find(
        [
          dian({ id: 1, store_id: 10, current_number: 100, valid_to: new Date('2028-01-01T00:00:00Z') }),
          dian({ id: 2, store_id: 10, range_from: 101, range_to: 200, current_number: 100 }),
        ],
        scopeOf({ store_id: 10 }),
        [],
        'sales_invoice',
      );
      const pick = await run();
      expect(pick.row.id).toBe(2);
      expect(pick.exhausted?.map((r: any) => r.id)).toEqual([1]);
      expect(pick.next).toBeNull();
    });

    it('todas agotadas: la elegida sigue siendo la agotada (el generador explica por qué rechaza)', async () => {
      const { run } = find(
        [dian({ id: 1, store_id: 10, current_number: 100 })],
        scopeOf({ store_id: 10 }),
        [],
        'sales_invoice',
      );
      const pick = await run();
      expect(pick.row.id).toBe(1);
      expect(pick.exhausted?.map((r: any) => r.id)).toEqual([1]);
    });
  });

  describe('orden y agotamiento', () => {
    it('compareResolutionCandidates sigue el mismo orden que ACTIVE_RESOLUTION_ORDER_BY', () => {
      const early = { id: 9, range_from: 500, valid_to: '2028-01-01T00:00:00Z' };
      const late = { id: 1, range_from: 1, valid_to: '2029-01-01T00:00:00Z' };
      const low = { id: 7, range_from: 100, valid_to: '2028-01-01T00:00:00Z' };
      const sameRange = { id: 3, range_from: 100, valid_to: '2028-01-01T00:00:00Z' };
      expect([late, early, low, sameRange].sort(compareResolutionCandidates).map((r) => r.id)).toEqual([
        3, 7, 9, 1,
      ]);
    });

    it('isResolutionExhausted: DIAN agotada con el cursor ≥ range_to; el cursor bajo el piso cuenta desde range_from; las series internas nunca', () => {
      const row = { range_from: 11, range_to: 20, current_number: 20 };
      expect(isResolutionExhausted(row, 'sales_invoice')).toBe(true);
      expect(isResolutionExhausted({ ...row, current_number: 19 }, 'sales_invoice')).toBe(false);
      // Cursor derivado a 0: el piso es range_from - 1.
      expect(isResolutionExhausted({ ...row, current_number: 0 }, 'sales_invoice')).toBe(false);
      expect(isResolutionExhausted(row, 'credit_note')).toBe(false);
    });
  });

  describe('lockResolutionForMaintenance', () => {
    it('toma los candados en el orden único tienda → entidad → resolución', async () => {
      const db = new FakeDb({
        invoice_resolution_establishments: [
          { id: 1, invoice_resolution_id: 7, store_id: 11 },
          { id: 2, invoice_resolution_id: 7, store_id: 10 },
        ],
        invoices: [{ id: 1, resolution_id: 7, store_id: 12, accounting_entity_id: 5 }],
        accounting_entities: [{ id: 5, store_id: null }],
      });

      await lockResolutionForMaintenance(db.tx(), {
        id: 7,
        accounting_entity_id: 5,
        document_type: 'sales_invoice',
        store_id: null,
      });

      expect(db.locks.map((l) => l.slice(1))).toEqual([
        ['invoice_resolution:5:sales_invoice:store:10'],
        ['invoice_resolution:5:sales_invoice:store:11'],
        ['invoice_resolution:5:sales_invoice:store:12'],
        ['invoice_resolution:5:sales_invoice'],
        [RESOLUTION_ROW_LOCK_NAMESPACE, 7],
      ]);
    });

    it('una fila con tienda solo toma la de su tienda, la de la entidad y la suya', async () => {
      const db = new FakeDb();
      await lockResolutionForMaintenance(db.tx(), {
        id: 7,
        accounting_entity_id: 5,
        document_type: 'credit_note',
        store_id: 10,
      });
      expect(db.locks.map((l) => l.slice(1))).toEqual([
        ['invoice_resolution:5:credit_note:store:10'],
        ['invoice_resolution:5:credit_note'],
        [RESOLUTION_ROW_LOCK_NAMESPACE, 7],
      ]);
    });
  });

  describe('lockResolutionForMaintenance · emisor', () => {
    it('con `issuer`: tienda → entidad → emisor (NIT, prefijo, tipo) → resolución, como el generador', async () => {
      const db = new FakeDb({
        accounting_entities: [{ id: 5, organization_id: 1, tax_id: '900.123.456-7', dian_configurations: [] }],
      });
      await lockResolutionForMaintenance(
        db.tx(),
        { id: 7, accounting_entity_id: 5, document_type: 'credit_note', store_id: 10 },
        { issuer: { accounting_entity_id: 5, prefixes: ['ncx '], document_type: 'credit_note' } },
      );
      expect(db.timeline.filter((e) => /^(series|issuer|row):/.test(e))).toEqual([
        'series:invoice_resolution:5:credit_note:store:10',
        'series:invoice_resolution:5:credit_note',
        'issuer:numbering:900123456:ncx:credit_note',
        'row:7',
      ]);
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
