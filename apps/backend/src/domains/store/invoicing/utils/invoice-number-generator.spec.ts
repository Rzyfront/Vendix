import {
  InvoiceNumberGenerator,
  INTERNAL_SERIES_BLOCK,
  INTERNAL_SERIES_INITIAL_RANGE,
  INTERNAL_SERIES_VALIDITY_YEARS,
  MAX_TAKEN_NUMBER_SKIPS,
  RESOLUTION_THRESHOLD_EVENT,
  thresholdNoticesFor,
} from './invoice-number-generator';
import { RESOLUTION_ROW_LOCK_NAMESPACE } from './resolution-selection.util';
import { RANGE_BOUND } from '../resolutions/dto/create-resolution.dto';
import { FakeDb, type Row } from './numbering-fake-db.testing';

/**
 * ClTec de 40 hexadecimales, la forma que emite la DIAN. Es load-bearing en los
 * fixtures de `sales_invoice`: el generador rechaza ese tipo si la resolución no
 * trae una clave utilizable, porque el 14º campo de su CUFE es esta clave y un
 * rechazo de la DIAN gasta el consecutivo autorizado sin devolverlo.
 */
const VALID_CLTEC = 'fc8eac422eba16e22ffd8c6f94b3f40a6e38162c';

const DAY_MS = 24 * 60 * 60 * 1000;
const at = (days: number) => new Date(Date.now() + days * DAY_MS);

const STORE_LOCK = 'SELECT pg_advisory_xact_lock(hashtext($1))';
const ROW_LOCK = 'SELECT pg_advisory_xact_lock($1::int4, $2::int4)';

/** Entidad de tienda (modo STORE) de la tienda 5, la de siempre en estos tests. */
const STORE_ENTITY = {
  id: 77,
  fiscal_scope: 'STORE',
  store_id: 5,
  organization_id: 1,
};
/** Entidad consolidada de la organización 9 (modo ORGANIZATION). */
const ORG_ENTITY = {
  id: 77,
  fiscal_scope: 'ORGANIZATION',
  store_id: null,
  organization_id: 9,
};
const activeStores = (organization_id: number, ids: number[]) =>
  ids.map((id) => ({
    id,
    name: id === 12 ? 'Tienda Sur' : `Tienda ${id}`,
    organization_id,
    is_active: true,
  }));

/** Fila de resolución con los defaults de un rango DIAN de factura de venta. */
const res = (partial: Row): Row => ({
  accounting_entity_id: 77,
  document_type: 'sales_invoice',
  prefix: 'FE',
  resolution_number: '18760000001',
  current_number: 10,
  range_from: 1,
  range_to: 20,
  technical_key: VALID_CLTEC,
  store_id: 5,
  ...partial,
});

describe('InvoiceNumberGenerator', () => {
  const createService = (seed: Record<string, Row[]> = {}) => {
    const db = new FakeDb({
      accounting_entities: [STORE_ENTITY],
      stores: activeStores(1, [5, 12]),
      ...seed,
    });
    const client = db.client();
    const prisma = { withoutScope: () => client };
    const fiscalScope = { resolveAccountingEntityForFiscal: jest.fn() };

    // Doble de la bóveda con la MISMA preferencia que el servicio real: la
    // copia cifrada manda y la plana sólo es respaldo. El generador valida por
    // aquí justamente para no aprobar una clave distinta de la que se hashea.
    const technicalKeyVault = {
      reveal: jest.fn(
        (stored: any) =>
          stored?.technical_key_encrypted ?? stored?.technical_key ?? null,
      ),
    };
    const eventEmitter = { emit: jest.fn() };

    const service = new InvoiceNumberGenerator(
      prisma as any,
      fiscalScope as any,
      technicalKeyVault as any,
      eventEmitter as any,
    );
    return { service, db, fiscalScope, technicalKeyVault, eventEmitter };
  };

  const emit = (
    service: InvoiceNumberGenerator,
    params: {
      store_id?: number;
      document_type?: any;
      accounting_entity_id?: number;
      organization_id?: number;
      resolution_id?: number;
    } = {},
  ) =>
    service.generateNextNumber({
      organization_id: 1,
      accounting_entity_id: 77,
      document_type: 'sales_invoice',
      ...params,
    });

  /** Estado de los cursores, para afirmar «no se quemó ningún número». */
  const cursors = (db: FakeDb) =>
    db.rows('invoice_resolutions').map((r) => [r.id, r.current_number]);

  describe('F8 · resolución por establecimiento (modo ORGANIZATION)', () => {
    const orgSeed = (rows: Row[], establishments: Row[] = []) => ({
      accounting_entities: [ORG_ENTITY],
      stores: activeStores(9, [11, 12, 13]),
      invoice_resolutions: rows,
      invoice_resolution_establishments: establishments,
    });

    it('numera solo con la resolución asignada a la tienda que emite', async () => {
      const { service, db } = createService(
        orgSeed(
          [
            res({ id: 9, store_id: null }),
            res({ id: 10, store_id: null, prefix: 'OT', current_number: 0 }),
          ],
          [
            { id: 1, invoice_resolution_id: 9, store_id: 12 },
            { id: 2, invoice_resolution_id: 10, store_id: 13 },
          ],
        ),
      );

      await expect(
        emit(service, { organization_id: 9, store_id: 12 }),
      ).resolves.toEqual({
        invoice_number: 'FE11',
        resolution_id: 9,
        recycle_id: null,
      });

      // La de la otra tienda no se toca.
      expect(db.row('invoice_resolutions', 10).current_number).toBe(0);
      expect(db.locks[0]).toEqual([
        STORE_LOCK,
        'invoice_resolution:77:sales_invoice:store:12',
      ]);
    });

    it('P2-1 · dos tiendas con resoluciones distintas numeran cada una con la suya, sin cruzar consecutivos', async () => {
      // Norte (11) tiene «FN» y Sur (12) tiene «FS», de la misma entidad de
      // organización.
      const { service, db } = createService(
        orgSeed(
          [
            res({ id: 31, prefix: 'FN', current_number: 4, range_to: 100, store_id: 11 }),
            res({ id: 32, prefix: 'FS', current_number: 500, range_from: 501, range_to: 600, store_id: 12 }),
          ],
        ),
      );
      const issue = (store_id: number) =>
        emit(service, { organization_id: 9, store_id });

      const issued: string[] = [];
      for (const store_id of [11, 12, 11, 12, 12]) {
        issued.push((await issue(store_id)).invoice_number);
      }
      expect(issued).toEqual(['FN5', 'FS501', 'FN6', 'FS502', 'FS503']);
      expect(cursors(db)).toEqual([
        [31, 6],
        [32, 503],
      ]);
      // Cada tienda serializa con SU llave: no se bloquean entre sí.
      const keys = db.locks.filter((l) => l[0] === STORE_LOCK).map((l) => l[1]);
      expect(keys).toEqual(
        expect.arrayContaining([
          'invoice_resolution:77:sales_invoice:store:11',
          'invoice_resolution:77:sales_invoice:store:12',
        ]),
      );
    });

    it.each(['sales_invoice', 'support_document', 'pos_equivalent_document'])(
      'sin resolución asignada (%s) rechaza con ESTABLISHMENT_002 y no consume consecutivo',
      async (document_type) => {
        // La entidad no tiene ninguna fila de ese tipo.
        const { service, db } = createService(orgSeed([]));

        const error = await emit(service, {
          organization_id: 9,
          store_id: 12,
          document_type,
        }).catch((e: any) => e);

        expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_002');
        expect(error.getStatus()).toBe(403);
        const { message, details } = error.getResponse();
        // P1-2: dice por qué se bloquea y que la salida es crear y asignar una
        // resolución NUEVA (la compartida con numeración usada no se reasigna).
        expect(message).toContain('Esta tienda (Tienda Sur) no puede emitir');
        expect(message).toContain('porque no tiene una resolución asignada');
        expect(message).toContain(
          'La organización debe crear una resolución nueva para esta tienda y asignársela en Organización → Facturación → Resoluciones.',
        );
        expect(message).toContain(
          'Una resolución que ya usó numeración no se puede asignar a otra tienda.',
        );
        expect(message).not.toMatch(/\b12\b/);
        const link = `/admin/invoicing/resolutions?create=${document_type}&establishment_store_id=12`;
        expect(details.remediation_link).toBe(link);
        expect(details.pending).toEqual([
          expect.objectContaining({ code: 'establishment.resolution', link }),
        ]);
        expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(0);
        expect(db.callsOf('invoice_resolutions', 'update')).toHaveLength(0);
        expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      },
    );

    it('una resolución de otra tienda no sirve: ESTABLISHMENT_002 sin tocar su cursor', async () => {
      const { service, db } = createService(
        orgSeed(
          [res({ id: 9, store_id: null })],
          [{ id: 1, invoice_resolution_id: 9, store_id: 13 }],
        ),
      );

      await expect(
        emit(service, { organization_id: 9, store_id: 12 }),
      ).rejects.toMatchObject({
        errorCode: 'INVOICING_RESOLUTION_ESTABLISHMENT_002',
      });
      expect(cursors(db)).toEqual([[9, 10]]);
    });

    it('sin tienda en el contexto no usa ninguna resolución', async () => {
      const { service, db } = createService(
        orgSeed([res({ id: 9, store_id: null })]),
      );

      const error = await emit(service, { organization_id: 9 }).catch(
        (e: any) => e,
      );

      expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_002');
      expect(error.getResponse().message).toContain('(sin tienda)');
      // Sin tienda atribuible no se consulta ninguna serie.
      expect(db.callsOf('invoice_resolutions', 'findMany')).toHaveLength(0);
      expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(0);
    });

    it('una nota sin tienda en una entidad de organización tampoco numera ni abre serie', async () => {
      const { service, db } = createService(orgSeed([]));

      await expect(
        emit(service, { organization_id: 9, document_type: 'credit_note' }),
      ).rejects.toMatchObject({
        errorCode: 'INVOICING_RESOLUTION_ESTABLISHMENT_002',
      });
      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(0);
    });

    it('las notas también numeran SOLO con la serie de la tienda que emite (POR TIENDA)', async () => {
      const { service, db } = createService(
        orgSeed([
          res({ id: 41, document_type: 'credit_note', prefix: 'NCVS', current_number: 3, store_id: 12, technical_key: null }),
          res({ id: 42, document_type: 'credit_note', prefix: 'NCX', current_number: 90, store_id: 13, technical_key: null }),
        ]),
      );

      await expect(
        emit(service, {
          organization_id: 9,
          store_id: 12,
          document_type: 'credit_note',
        }),
      ).resolves.toMatchObject({ invoice_number: 'NCVS4', resolution_id: 41 });

      expect(db.row('invoice_resolutions', 42).current_number).toBe(90);
      expect(db.locks[0]).toEqual([
        STORE_LOCK,
        'invoice_resolution:77:credit_note:store:12',
      ]);
    });

    it('en modo STORE la selección también es de la tienda que emite', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          res({ id: 9, store_id: 5 }),
          res({ id: 10, store_id: 12, prefix: 'FS', current_number: 100, range_to: 1000 }),
        ],
      });

      await expect(emit(service, { store_id: 12 })).resolves.toMatchObject({
        invoice_number: 'FS101',
        resolution_id: 10,
      });
      expect(db.row('invoice_resolutions', 9).current_number).toBe(10);
    });
  });

  it('locks and increments by accounting entity and fiscal document type', async () => {
    const { service, db, fiscalScope } = createService({
      invoice_resolutions: [res({ id: 9, document_type: 'support_document' })],
    });

    await expect(
      emit(service, { document_type: 'support_document' }),
    ).resolves.toEqual({
      invoice_number: 'FE11',
      resolution_id: 9,
      recycle_id: null,
    });

    expect(fiscalScope.resolveAccountingEntityForFiscal).not.toHaveBeenCalled();
    // Por (entidad, tipo, TIENDA): la tienda de la entidad STORE es la 5; luego
    // el candado de la resolución.
    expect(db.locks).toEqual([
      [STORE_LOCK, 'invoice_resolution:77:support_document:store:5'],
      [ROW_LOCK, RESOLUTION_ROW_LOCK_NAMESPACE, 9],
    ]);
    // CAS: ABSOLUTE assignment, `where current_number = lo leído`. El candado
    // serializa y el CAS cubre a quien numere por fuera de él.
    expect(db.callsOf('invoice_resolutions', 'updateMany')[0].args).toEqual({
      where: { id: 9, current_number: 10 },
      data: { current_number: 11 },
    });
  });

  /**
   * A resolution whose cursor drifted below its authorized floor (a fresh row left
   * at 0, a bad import) would emit numbers starting at 1 under a blind
   * `increment: 1`. The DIAN rejects every number outside the authorized range,
   * and each rejection still consumes the attempt — so the floor is what keeps a
   * drifted cursor from burning the whole block.
   */
  it('floors a drifted cursor at range_from instead of emitting out-of-range numbers', async () => {
    const { service, db } = createService({
      invoice_resolutions: [
        res({ id: 9, current_number: 0, range_from: 990, range_to: 1000 }),
      ],
    });

    await expect(emit(service)).resolves.toMatchObject({
      invoice_number: 'FE990',
      resolution_id: 9,
    });

    // First number of a drifted resolution is exactly `range_from`, not 1; el
    // CAS compara contra el valor LEÍDO (0).
    expect(db.callsOf('invoice_resolutions', 'updateMany')[0].args).toEqual({
      where: { id: 9, current_number: 0 },
      data: { current_number: 990 },
    });
  });

  it('resolves the fiscal accounting entity when not provided', async () => {
    const { service, fiscalScope } = createService({
      invoice_resolutions: [res({ id: 9, store_id: 30 })],
      stores: activeStores(1, [30]),
    });
    fiscalScope.resolveAccountingEntityForFiscal.mockResolvedValue({ id: 77 });

    await service.generateNextNumber({
      organization_id: 1,
      store_id: 30,
      document_type: 'sales_invoice',
    });

    expect(fiscalScope.resolveAccountingEntityForFiscal).toHaveBeenCalledWith({
      organization_id: 1,
      store_id: 30,
    });
  });

  describe('R1 · salto de candidatas agotadas, vencidas o inutilizables', () => {
    it('blocks exhausted fiscal ranges without allocating a number', async () => {
      const { service, db } = createService({
        invoice_resolutions: [res({ id: 9, current_number: 20 })],
      });

      await expect(emit(service)).rejects.toMatchObject({
        errorCode: 'FISCAL_RESOLUTION_EXHAUSTED',
      });
      expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(0);
      expect(cursors(db)).toEqual([[9, 20]]);
    });

    it('agotada → pasa a la siguiente de la fila sin quemar números ni mover la agotada', async () => {
      // La agotada vence antes, así que va primera en la fila.
      const { service, db } = createService({
        invoice_resolutions: [
          res({ id: 1, prefix: 'FA', current_number: 20, valid_to: at(60) }),
          res({ id: 2, prefix: 'FB', current_number: 0, range_from: 21, range_to: 40, valid_to: at(200) }),
        ],
      });

      // Antes: «agotada → error aunque exista otra candidata».
      await expect(emit(service)).resolves.toMatchObject({
        invoice_number: 'FB21',
        resolution_id: 2,
      });
      expect(cursors(db)).toEqual([
        [1, 20],
        [2, 21],
      ]);
    });

    it('vencida → siguiente: la que venció no entra a la fila', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          res({ id: 1, prefix: 'FA', valid_from: at(-400), valid_to: at(-1) }),
          res({ id: 2, prefix: 'FB', current_number: 5, valid_to: at(200) }),
        ],
      });

      await expect(emit(service)).resolves.toMatchObject({
        invoice_number: 'FB6',
        resolution_id: 2,
      });
      expect(cursors(db)).toEqual([
        [1, 10],
        [2, 6],
      ]);
    });

    it('venció entre el listado y el candado: se salta con la fila releída y se usa la siguiente', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          res({ id: 1, prefix: 'FA', valid_to: at(60) }),
          res({ id: 2, prefix: 'FB', current_number: 5, valid_to: at(200) }),
        ],
      });
      db.hooks.afterFindUnique = (table, row) => {
        if (table === 'invoice_resolutions' && row?.id === 1) {
          row.valid_to = at(-1);
        }
      };

      await expect(emit(service)).resolves.toMatchObject({
        invoice_number: 'FB6',
        resolution_id: 2,
      });
      expect(db.row('invoice_resolutions', 1).current_number).toBe(10);
    });

    it('orden determinista con 3 candidatas: vence antes → menor rango → id', async () => {
      // Una sola fecha: dos `at(100)` pueden caer en milisegundos distintos.
      const mismo_vencimiento = at(100);
      // Cada rango tiene un único número, así se ve el orden de consumo.
      const { service, db } = createService({
        invoice_resolutions: [
          res({ id: 1, prefix: 'FA', range_from: 1, range_to: 1, current_number: 0, valid_to: at(400) }),
          res({ id: 2, prefix: 'FB', range_from: 100, range_to: 100, current_number: 99, valid_to: mismo_vencimiento }),
          res({ id: 3, prefix: 'FC', range_from: 50, range_to: 50, current_number: 49, valid_to: mismo_vencimiento }),
        ],
      });

      const issued: string[] = [];
      for (let i = 0; i < 3; i++) {
        issued.push((await emit(service)).invoice_number);
      }
      // Mismo vencimiento: gana el menor rango (FC 50 antes que FB 100); la de
      // vencimiento más lejano, al final. Antes era `created_at desc`.
      expect(issued).toEqual(['FC50', 'FB100', 'FA1']);
      await expect(emit(service)).rejects.toMatchObject({
        errorCode: 'FISCAL_RESOLUTION_EXHAUSTED',
      });
      expect(cursors(db)).toEqual([
        [1, 1],
        [2, 100],
        [3, 50],
      ]);
    });

    it('ninguna utilizable → error claro que dice qué pasó con cada una y no asigna numeración', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          res({ id: 1, prefix: 'FA', resolution_number: '111', current_number: 20, valid_to: at(60) }),
          res({ id: 2, prefix: 'FB', resolution_number: '222', valid_from: at(-400), valid_to: at(-2) }),
        ],
      });

      const error: any = await emit(service).catch((e: any) => e);

      expect(error.errorCode).toBe('FISCAL_RESOLUTION_EXHAUSTED');
      const { message, details } = error.getResponse();
      expect(message).toContain('FA111 agotó su rango (1-20)');
      expect(message).toContain('FB222 venció el');
      expect(message).toContain('No se asignó numeración');
      expect(details.skipped).toEqual([{ resolution_id: 1, reason: 'exhausted' }]);
      expect(details.expired_resolution_ids).toEqual([2]);
      expect(cursors(db)).toEqual([
        [1, 20],
        [2, 10],
      ]);
    });

    it('sin ninguna resolución en modo STORE: FISCAL_RESOLUTION_MISSING con la salida (MUISCA)', async () => {
      const { service } = createService();

      const error: any = await emit(service).catch((e: any) => e);
      expect(error.errorCode).toBe('FISCAL_RESOLUTION_MISSING');
      expect(error.getResponse().message).toContain(
        'No queda ninguna resolución de numeración utilizable',
      );
      expect(error.getResponse().message).toContain('MUISCA');
    });

    it('un número ya usado en la organización se deja atrás sin duplicarlo', async () => {
      const { service, db } = createService({
        invoice_resolutions: [res({ id: 9 })],
        invoices: [{ id: 1, organization_id: 1, accounting_entity_id: 77, invoice_number: 'FE11' }],
      });

      await expect(emit(service)).resolves.toMatchObject({
        invoice_number: 'FE12',
      });
      expect(db.row('invoice_resolutions', 9).current_number).toBe(12);
    });

    it('demasiados consecutivos ya usados: FISCAL_NUMBERING_CONTENTION y nada queda movido', async () => {
      const taken = Array.from({ length: MAX_TAKEN_NUMBER_SKIPS + 5 }, (_, i) => ({
        id: i + 1,
        organization_id: 1,
        accounting_entity_id: 77,
        invoice_number: `FE${11 + i}`,
      }));
      const { service, db } = createService({
        invoice_resolutions: [res({ id: 9, range_to: 5000 })],
        invoices: taken,
      });

      await expect(emit(service)).rejects.toMatchObject({
        errorCode: 'FISCAL_NUMBERING_CONTENTION',
      });
      // La transacción se revierte: el cursor vuelve a donde estaba.
      expect(db.row('invoice_resolutions', 9).current_number).toBe(10);
    });
  });

  describe('R2 · rangos compartidos con candado por resolución y CAS', () => {
    const orgSeed = (rows: Row[], extra: Record<string, Row[]> = {}) => ({
      accounting_entities: [ORG_ENTITY],
      stores: activeStores(9, [5, 6, 7]),
      invoice_resolutions: rows,
      ...extra,
    });

    it('fila multi-asignada → la consumen sus tiendas sin duplicar', async () => {
      const { service, db } = createService(
        orgSeed([res({ id: 9, store_id: null, current_number: 0 })], {
          invoice_resolution_establishments: [
            { id: 1, invoice_resolution_id: 9, store_id: 5 },
            { id: 2, invoice_resolution_id: 9, store_id: 6 },
          ],
        }),
      );
      const issue = (store_id: number) =>
        emit(service, { organization_id: 9, store_id });

      const issued = [
        await issue(5),
        await issue(6),
        await issue(5),
        await issue(6),
      ];
      expect(issued.map((i) => i.invoice_number)).toEqual([
        'FE1',
        'FE2',
        'FE3',
        'FE4',
      ]);
      expect(new Set(issued.map((i) => i.invoice_number)).size).toBe(4);
      expect(issued.every((i) => i.resolution_id === 9)).toBe(true);
      // Sigue sin tienda (compartida): nadie la sella.
      expect(db.row('invoice_resolutions', 9).store_id).toBeNull();
      expect(db.callsOf('invoice_resolutions', 'update')).toHaveLength(0);
    });

    it('CAS: cursor cambiado entre la lectura y la escritura → no asigna y no pisa al otro', async () => {
      const { service, db } = createService({
        invoice_resolutions: [res({ id: 9 })],
      });
      // Otro proceso numera por fuera del candado justo después de la relectura
      // (su commit no se revierte con el nuestro).
      db.rollback = false;
      db.hooks.afterFindUnique = (table, _row, fake) => {
        if (table === 'invoice_resolutions') {
          fake.row('invoice_resolutions', 9).current_number = 12;
        }
      };

      const error: any = await emit(service).catch((e: any) => e);

      expect(error.errorCode).toBe('FISCAL_NUMBERING_CONTENTION');
      expect(error.getStatus()).toBe(409);
      expect(error.getResponse().message).toContain(
        'No se asignó numeración; vuelve a intentarlo.',
      );
      // El cursor queda donde lo dejó el otro: no se sobrescribe a 11.
      expect(db.row('invoice_resolutions', 9).current_number).toBe(12);
      expect(db.callsOf('invoice_resolutions', 'updateMany')[0].args).toEqual({
        where: { id: 9, current_number: 10 },
        data: { current_number: 11 },
      });
    });

    it('dos tiendas emitiendo a la vez con la misma fila nunca obtienen el mismo número', async () => {
      const { service, db } = createService(
        orgSeed([res({ id: 9, store_id: null, current_number: 0 })], {
          invoice_resolution_establishments: [
            { id: 1, invoice_resolution_id: 9, store_id: 5 },
            { id: 2, invoice_resolution_id: 9, store_id: 6 },
          ],
        }),
      );
      db.rollback = false; // sin candados reales, un rollback pisaría a la otra
      const results = await Promise.allSettled([
        emit(service, { organization_id: 9, store_id: 5 }),
        emit(service, { organization_id: 9, store_id: 6 }),
      ]);

      const numbers = results
        .filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled')
        .map((r) => r.value.invoice_number);
      const failures = results.filter((r) => r.status === 'rejected');
      expect(new Set(numbers).size).toBe(numbers.length);
      // Los perdedores del CAS fallan con contención; nunca un número repetido.
      for (const f of failures) {
        expect((f as PromiseRejectedResult).reason.errorCode).toBe(
          'FISCAL_NUMBERING_CONTENTION',
        );
      }
      expect(db.row('invoice_resolutions', 9).current_number).toBe(numbers.length);
    });

    it('fila sin asignación emitida por varias tiendas → compartida entre ellas', async () => {
      const { service, db } = createService(
        orgSeed([res({ id: 9, store_id: null, current_number: 0 })], {
          invoices: [
            { id: 1, accounting_entity_id: 77, invoice_number: 'OLD1', resolution_id: 9, store_id: 5 },
            { id: 2, accounting_entity_id: 77, invoice_number: 'OLD2', resolution_id: 9, store_id: 6 },
          ],
        }),
      );

      const a = await emit(service, { organization_id: 9, store_id: 5 });
      const b = await emit(service, { organization_id: 9, store_id: 6 });

      expect([a.invoice_number, b.invoice_number]).toEqual(['FE1', 'FE2']);
      expect(db.row('invoice_resolutions', 9).store_id).toBeNull();
      // Una tienda que nunca emitió con ella no la ve.
      await expect(
        emit(service, { organization_id: 9, store_id: 7 }),
      ).rejects.toMatchObject({
        errorCode: 'INVOICING_RESOLUTION_ESTABLISHMENT_002',
      });
    });

    it('fila sin asignación y sin uso en una organización con varias tiendas: pide asignación, no se desperdicia', async () => {
      const { service, db } = createService(
        orgSeed([res({ id: 9, store_id: null, current_number: 0 })]),
      );

      const error: any = await emit(service, {
        organization_id: 9,
        store_id: 5,
      }).catch((e: any) => e);

      expect(error.errorCode).toBe('FISCAL_RESOLUTION_MISSING');
      expect(error.getResponse().message).toContain('no está asignada a ninguna tienda');
      expect(cursors(db)).toEqual([[9, 0]]);
    });
  });

  describe('R4 · aviso de umbral tras el commit', () => {
    const rangeRow = (over: Row = {}) =>
      res({ id: 9, range_from: 1, range_to: 100, current_number: 88, valid_to: at(400), ...over });

    it('cruzar 10 % de rango restante emite UN aviso low_range; la siguiente emisión ya no', async () => {
      const { service, eventEmitter } = createService({
        invoice_resolutions: [rangeRow()],
      });

      await emit(service); // 89 → quedan 11 (11 %): sin aviso
      expect(eventEmitter.emit).not.toHaveBeenCalled();

      await emit(service); // 90 → quedan 10 (10 %): cruza
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
      const [event, notice] = eventEmitter.emit.mock.calls[0];
      expect(event).toBe(RESOLUTION_THRESHOLD_EVENT);
      expect(notice).toMatchObject({
        kind: 'low_range',
        threshold_key: 'resolution:9:low_range:10',
        store_id: 5,
        resolution_id: 9,
        remaining: 10,
        percent_remaining: 10,
        next: null,
      });

      await emit(service); // 91: ya cruzó, no se repite
      expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
    });

    it('el aviso nombra la siguiente resolución de la fila', async () => {
      const { service, eventEmitter } = createService({
        invoice_resolutions: [
          rangeRow({ current_number: 89, valid_to: at(100) }),
          res({ id: 10, prefix: 'FB', resolution_number: '999', range_from: 101, range_to: 200, current_number: 100, valid_to: at(300) }),
        ],
      });

      await emit(service);
      expect(eventEmitter.emit.mock.calls[0][1].next).toEqual({
        resolution_id: 10,
        prefix: 'FB',
        resolution_number: '999',
      });
    });

    it('a ≤ 30 días del vencimiento emite un aviso expiring con llave por fecha de vencimiento', async () => {
      const { service, eventEmitter } = createService({
        invoice_resolutions: [rangeRow({ current_number: 10, valid_to: at(20) })],
      });

      await emit(service);
      await emit(service);

      const notices = eventEmitter.emit.mock.calls.map((c: any[]) => c[1]);
      expect(notices.map((n: any) => n.kind)).toEqual(['expiring', 'expiring']);
      // Misma llave en las dos emisiones: el listener avisa una sola vez.
      expect(new Set(notices.map((n: any) => n.threshold_key)).size).toBe(1);
      expect(notices[0].threshold_key).toMatch(
        /^resolution:9:expiring:\d{4}-\d{2}-\d{2}$/,
      );
      expect(notices[0].days_left).toBeLessThanOrEqual(30);
    });

    it('no avisa si la numeración falla (nada se confirmó)', async () => {
      const { service, db, eventEmitter } = createService({
        invoice_resolutions: [rangeRow({ current_number: 89 })],
      });
      db.hooks.afterFindUnique = (table, _row, fake) => {
        if (table === 'invoice_resolutions') {
          fake.row('invoice_resolutions', 9).current_number = 95;
        }
      };

      await expect(emit(service)).rejects.toMatchObject({
        errorCode: 'FISCAL_NUMBERING_CONTENTION',
      });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('un emisor que falla no rompe la numeración', async () => {
      const { service, eventEmitter } = createService({
        invoice_resolutions: [rangeRow({ current_number: 89 })],
      });
      eventEmitter.emit.mockImplementation(() => {
        throw new Error('boom');
      });

      await expect(emit(service)).resolves.toMatchObject({
        invoice_number: 'FE90',
      });
    });

    describe('thresholdNoticesFor', () => {
      const now = new Date('2026-12-10T12:00:00Z');
      const outcome = (row: Row, number: number, cursor_before: number | null) => ({
        row,
        number,
        cursor_before,
        next: null,
        emitting_store_id: 5,
      });
      const row = (over: Row = {}) => ({
        id: 9,
        prefix: 'FE',
        resolution_number: '1',
        range_from: 1,
        range_to: 100,
        store_id: 5,
        valid_to: new Date('2027-12-10T12:00:00Z'),
        ...over,
      });

      it('rango bajo: solo la emisión que pasa de >10 % a ≤10 %', () => {
        expect(
          thresholdNoticesFor(outcome(row(), 89, 88), 'sales_invoice', now),
        ).toEqual([]);
        expect(
          thresholdNoticesFor(outcome(row(), 90, 89), 'sales_invoice', now).map(
            (n) => n.kind,
          ),
        ).toEqual(['low_range']);
        expect(
          thresholdNoticesFor(outcome(row(), 91, 90), 'sales_invoice', now),
        ).toEqual([]);
      });

      it('un número reciclado (sin cursor) nunca dispara rango bajo', () => {
        expect(
          thresholdNoticesFor(outcome(row(), 95, null), 'sales_invoice', now),
        ).toEqual([]);
      });

      it('vencimiento: justo a 30 días avisa; a 31 no', () => {
        const near = row({ valid_to: new Date(now.getTime() + 30 * DAY_MS) });
        const far = row({ valid_to: new Date(now.getTime() + 31 * DAY_MS) });
        expect(
          thresholdNoticesFor(outcome(near, 5, 4), 'sales_invoice', now).map(
            (n) => n.kind,
          ),
        ).toEqual(['expiring']);
        expect(
          thresholdNoticesFor(outcome(far, 5, 4), 'sales_invoice', now),
        ).toEqual([]);
      });

      it('las series internas de notas no avisan jamás', () => {
        const near = row({
          range_to: 10,
          valid_to: new Date(now.getTime() + DAY_MS),
        });
        expect(
          thresholdNoticesFor(outcome(near, 10, 9), 'credit_note', now),
        ).toEqual([]);
      });
    });
  });

  describe('R5 · reciclaje de consecutivos', () => {
    const recycle = (over: Row = {}) => ({
      id: 1,
      organization_id: 1,
      resolution_id: 9,
      accounting_entity_id: 77,
      prefix: 'FE',
      number: 5,
      status: 'available',
      reused_at: null,
      reused_by_document_id: null,
      ...over,
    });

    it('el número liberado se reutiliza ANTES de avanzar el cursor, el más bajo primero', async () => {
      const { service, db } = createService({
        invoice_resolutions: [res({ id: 9 })],
        invoice_number_recycles: [
          recycle({ id: 1, number: 7 }),
          recycle({ id: 2, number: 5 }),
        ],
      });

      await expect(emit(service)).resolves.toEqual({
        invoice_number: 'FE5',
        resolution_id: 9,
        recycle_id: 2,
      });
      await expect(emit(service)).resolves.toMatchObject({
        invoice_number: 'FE7',
        recycle_id: 1,
      });
      // Agotados los reciclados, avanza el cursor.
      await expect(emit(service)).resolves.toMatchObject({
        invoice_number: 'FE11',
        recycle_id: null,
      });
      expect(db.row('invoice_resolutions', 9).current_number).toBe(11);
      expect(
        db.rows('invoice_number_recycles').map((r) => r.reused_at !== null),
      ).toEqual([true, true]);
    });

    it('reciclado de una resolución vencida no se usa', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          res({ id: 9, valid_from: at(-400), valid_to: at(-1) }),
        ],
        invoice_number_recycles: [recycle()],
      });

      await expect(emit(service)).rejects.toMatchObject({
        errorCode: 'FISCAL_RESOLUTION_MISSING',
      });
      expect(db.rows('invoice_number_recycles')[0].reused_at).toBeNull();
    });

    it('un reciclado ya en poder de otro documento no se emite dos veces', async () => {
      const { service, db } = createService({
        invoice_resolutions: [res({ id: 9 })],
        invoice_number_recycles: [recycle()],
        invoices: [{ id: 50, organization_id: 1, accounting_entity_id: 77, invoice_number: 'FE5' }],
      });

      await expect(emit(service)).resolves.toMatchObject({
        invoice_number: 'FE11',
        recycle_id: null,
      });
      // r2·7: un reciclado bloqueado NUNCA queda `reused` sin documento; se
      // cierra como `burned` con la nota que dice quién lo tiene.
      const row = db.rows('invoice_number_recycles')[0];
      expect(row.status).toBe('burned');
      expect(row.reused_by_document_id ?? null).toBeNull();
      expect(String(row.note)).toContain('#50');
    });

    describe('releaseAfterFailedCreation / linkRecycled', () => {
      const context = {
        organization_id: 1,
        accounting_entity_id: 77,
        store_id: 5,
        document_type: 'sales_invoice',
      };

      it('el número tomado cuyo documento no llegó a crearse queda disponible', async () => {
        const { service, db } = createService({
          invoice_resolutions: [res({ id: 9 })],
        });
        const assigned = await emit(service); // FE11

        await service.releaseAfterFailedCreation(assigned, context);

        expect(db.rows('invoice_number_recycles')).toEqual([
          expect.objectContaining({
            resolution_id: 9,
            prefix: 'FE',
            number: 11,
            reason: 'document_creation_failed',
            reused_at: null,
          }),
        ]);
        // Y el siguiente documento lo reutiliza antes de avanzar.
        await expect(emit(service)).resolves.toMatchObject({
          invoice_number: 'FE11',
        });
      });

      it('P2-2 · liberar suelta la reserva y el número vuelve a salir de la MISMA resolución', async () => {
        // Otra tienda de la organización con el mismo prefijo y OTRO emisor
        // (entidad 78): numera aparte con su propio cursor y nunca toma el
        // reciclado de la #9 (Rafael, 11-dic: prefijo compartido, numeración
        // independiente).
        const { service, db } = createService({
          invoice_resolutions: [
            res({ id: 9 }),
            res({ id: 10, accounting_entity_id: 78, store_id: 12, current_number: 10 }),
          ],
          accounting_entities: [
            STORE_ENTITY,
            { id: 78, fiscal_scope: 'STORE', store_id: 12, organization_id: 1 },
          ],
        });
        const reservationsFor = (number: number) =>
          db
            .rows('invoice_number_reservations')
            .filter((r) => r.prefix === 'FE' && r.number === number);

        const assigned = await emit(service); // FE11 de la #9
        expect(assigned).toMatchObject({ invoice_number: 'FE11', resolution_id: 9 });
        expect(reservationsFor(11)).toEqual([
          expect.objectContaining({ resolution_id: 9, accounting_entity_id: 77 }),
        ]);

        await service.releaseAfterFailedCreation(assigned, context);

        // La reserva se suelta en la misma transacción que crea el `available`.
        expect(reservationsFor(11)).toHaveLength(0);
        expect(db.rows('invoice_number_recycles')).toEqual([
          expect.objectContaining({ resolution_id: 9, number: 11, status: 'available' }),
        ]);

        // La otra tienda (otro emisor) numera con SU cursor: su FE11 es suyo,
        // no el reciclado de la #9 (que sigue `available`).
        await expect(
          emit(service, { accounting_entity_id: 78, store_id: 12 }),
        ).resolves.toMatchObject({ resolution_id: 10, invoice_number: 'FE11', recycle_id: null });
        expect(db.rows('invoice_number_recycles')[0]).toMatchObject({ status: 'available' });

        // La misma resolución lo vuelve a dar y lo reserva otra vez.
        await expect(emit(service)).resolves.toMatchObject({
          invoice_number: 'FE11',
          resolution_id: 9,
        });
        expect(
          reservationsFor(11).map((r) => [r.accounting_entity_id, r.resolution_id]).sort(),
        ).toEqual([
          [77, 9],
          [78, 10],
        ]);
        expect(db.rows('invoice_number_recycles')[0]).toMatchObject({
          status: 'reused',
        });
      });

      it('si el número venía de un reciclado, el reciclado vuelve a la bolsa', async () => {
        const { service, db } = createService({
          invoice_resolutions: [res({ id: 9 })],
          invoice_number_recycles: [recycle()],
        });
        const assigned = await emit(service);
        expect(assigned.recycle_id).toBe(1);

        await service.releaseAfterFailedCreation(assigned, context);

        expect(db.rows('invoice_number_recycles')).toHaveLength(1);
        expect(db.rows('invoice_number_recycles')[0].reused_at).toBeNull();
      });

      it('nunca lanza: el error original es el que se propaga', async () => {
        const { service, db } = createService({
          invoice_resolutions: [res({ id: 9 })],
        });
        const assigned = await emit(service);
        db.rows('invoice_resolutions').length = 0; // la fila desapareció

        await expect(
          service.releaseAfterFailedCreation(assigned, context),
        ).resolves.toBeUndefined();
        await expect(
          service.releaseAfterFailedCreation(null, context),
        ).resolves.toBeUndefined();
      });

      it('linkRecycled anota el documento que reutilizó el número', async () => {
        const { service, db } = createService({
          invoice_resolutions: [res({ id: 9 })],
          invoice_number_recycles: [recycle()],
        });
        const assigned = await emit(service);

        await service.linkRecycled(assigned, 321);

        expect(db.rows('invoice_number_recycles')[0].reused_by_document_id).toBe(
          321,
        );
        // Sin reciclado no escribe nada.
        const before = db.callsOf('invoice_number_recycles', 'updateMany').length;
        await service.linkRecycled({ invoice_number: 'FE1', resolution_id: 9 }, 5);
        expect(db.callsOf('invoice_number_recycles', 'updateMany')).toHaveLength(
          before,
        );
      });
    });
  });

  describe('P7 · números quemados por (emisor, prefijo)', () => {
    it('salta NCVS5-7 que la DIAN aceptó con otra serie del MISMO emisor y emite NCVS8', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          res({
            id: 38,
            document_type: 'credit_note',
            prefix: 'NCVS',
            resolution_number: 'INTERNA-NCVS',
            technical_key: null,
            range_to: 10_000_000,
            current_number: 6,
            valid_to: at(36500),
          }),
        ],
        invoices: [
          ...[1, 2, 3, 4].map((n) => ({
            id: n,
            organization_id: 1,
            accounting_entity_id: 77,
            store_id: 5,
            resolution_id: 38,
            invoice_number: `NCVS${n}`,
          })),
          ...[5, 6, 7].map((n) => ({
            id: n,
            organization_id: 1,
            accounting_entity_id: 77,
            store_id: 12,
            resolution_id: 44,
            invoice_number: `NCVS${n}`,
          })),
        ],
      });

      await expect(
        emit(service, { document_type: 'credit_note', store_id: 5 }),
      ).resolves.toMatchObject({ invoice_number: 'NCVS8', resolution_id: 38 });
      expect(db.row('invoice_resolutions', 38).current_number).toBe(8);
    });

    it('Kava 11 / Licores K&K · NCVS5-7 de OTRO emisor (otro NIT) no se saltan: emite NCVS7', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          res({
            id: 38,
            document_type: 'credit_note',
            prefix: 'NCVS',
            resolution_number: 'INTERNA-NCVS',
            technical_key: null,
            range_to: 10_000_000,
            current_number: 6,
            valid_to: at(36500),
          }),
        ],
        invoices: [5, 6, 7].map((n) => ({
          id: n,
          organization_id: 1,
          accounting_entity_id: 78,
          store_id: 12,
          resolution_id: 44,
          invoice_number: `NCVS${n}`,
        })),
      });

      await expect(
        emit(service, { document_type: 'credit_note', store_id: 5 }),
      ).resolves.toMatchObject({ invoice_number: 'NCVS7', resolution_id: 38 });
      expect(db.row('invoice_resolutions', 38).current_number).toBe(7);
    });

    it('un número registrado como QUEMADO en otra resolución con el mismo prefijo no se emite', async () => {
      const { service } = createService({
        invoice_resolutions: [res({ id: 9 })],
        invoice_number_recycles: [
          { id: 1, organization_id: 1, accounting_entity_id: 77, resolution_id: 99, prefix: 'FE', number: 11, status: 'burned', reused_at: null },
        ],
      });

      await expect(emit(service)).resolves.toMatchObject({ invoice_number: 'FE12' });
    });

    it('un número EN REVISIÓN (salió a la DIAN sin certeza) tampoco se emite', async () => {
      const { service } = createService({
        invoice_resolutions: [res({ id: 9 })],
        invoice_number_recycles: [
          { id: 1, organization_id: 1, accounting_entity_id: 77, resolution_id: 9, prefix: 'FE', number: 11, status: 'pending_review', reused_at: null },
        ],
      });

      await expect(emit(service)).resolves.toMatchObject({ invoice_number: 'FE12' });
    });

    it('el mismo número en OTRA organización no cuenta', async () => {
      const { service } = createService({
        invoice_resolutions: [res({ id: 9 })],
        invoices: [{ id: 1, organization_id: 2, accounting_entity_id: 900, invoice_number: 'FE11' }],
      });

      await expect(emit(service)).resolves.toMatchObject({ invoice_number: 'FE11' });
    });

    it('el mismo número de OTRO emisor de la organización no cuenta (numeración independiente)', async () => {
      const { service } = createService({
        invoice_resolutions: [res({ id: 9 })],
        invoices: [{ id: 1, organization_id: 1, accounting_entity_id: 78, invoice_number: 'FE11' }],
        invoice_number_recycles: [
          { id: 1, organization_id: 1, accounting_entity_id: 78, resolution_id: 99, prefix: 'FE', number: 11, status: 'burned', reused_at: null },
        ],
      });

      await expect(emit(service)).resolves.toMatchObject({ invoice_number: 'FE11' });
    });

    it('muchos tomados seguidos: salta por ventanas con un CAS por ventana', async () => {
      const taken = Array.from({ length: 150 }, (_, i) => ({
        id: i + 1,
        organization_id: 1,
        accounting_entity_id: 77,
        invoice_number: `FE${11 + i}`,
      }));
      const { service, db } = createService({
        invoice_resolutions: [res({ id: 9, range_to: 1000 })],
        invoices: taken,
      });

      await expect(emit(service)).resolves.toMatchObject({ invoice_number: 'FE161' });
      expect(db.row('invoice_resolutions', 9).current_number).toBe(161);
      expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(2);
    });

    it('un reciclado cuyo número está quemado en otra resolución con el mismo prefijo no se reutiliza', async () => {
      const { service, db } = createService({
        invoice_resolutions: [res({ id: 9 })],
        invoice_number_recycles: [
          { id: 1, organization_id: 1, accounting_entity_id: 77, resolution_id: 9, prefix: 'FE', number: 5, status: 'available', reused_at: null },
          { id: 2, organization_id: 1, accounting_entity_id: 77, resolution_id: 99, prefix: 'FE', number: 5, status: 'burned', reused_at: null },
        ],
      });

      await expect(emit(service)).resolves.toMatchObject({
        invoice_number: 'FE11',
        recycle_id: null,
      });
      // r2·7: quemado en otra resolución con el mismo prefijo → se cierra como
      // `burned` (nunca `reused` sin documento).
      expect(db.row('invoice_number_recycles', 1).status).toBe('burned');
      expect(db.row('invoice_number_recycles', 1).reused_by_document_id ?? null).toBeNull();
    });

    it('dos asignaciones concurrentes no toman el mismo reciclado', async () => {
      const { service, db } = createService({
        invoice_resolutions: [res({ id: 9 })],
        invoice_number_recycles: [
          { id: 1, organization_id: 1, resolution_id: 9, prefix: 'FE', number: 5, status: 'available', reused_at: null },
        ],
      });
      db.rollback = false;

      const [a, b] = await Promise.allSettled([emit(service), emit(service)]);
      const numbers = [a, b]
        .filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled')
        .map((r) => r.value.invoice_number);
      expect(numbers).toContain('FE5');
      expect(new Set(numbers).size).toBe(numbers.length);
      expect(
        db.rows('invoice_number_recycles').filter((r) => r.status === 'reused'),
      ).toHaveLength(1);
    });
  });

  /**
   * REGRESIÓN DE UN INCIDENTE DE PRODUCCIÓN.
   *
   * Una resolución guardó una ClTec de 38 caracteres —hexadecimales válidos, dos
   * perdidos al copiarla— y nadie miró su forma. El XML salió impecable (la ClTec
   * no viaja en él), la DIAN recomputó el CUFE con la clave verdadera, los hashes
   * difirieron y rechazó la factura. El consecutivo autorizado ya estaba gastado
   * y eso no se recupera.
   *
   * Lo que estos tests fijan no es sólo que falle, sino DÓNDE: antes del
   * `updateMany` que mueve el cursor. Un fallo posterior sería indistinguible del
   * rechazo de la DIAN en lo único que importa — el número perdido.
   */
  describe('precondición de clave técnica (sales_invoice)', () => {
    const withKey = (technical_key: string | null, over: Row = {}) => ({
      invoice_resolutions: [res({ id: 9, technical_key, ...over })],
    });

    it('rechaza una clave truncada SIN asignar numeración', async () => {
      const { service, db } = createService(withKey(VALID_CLTEC.slice(0, 38)));

      await expect(emit(service)).rejects.toMatchObject({
        errorCode: 'INVOICING_RESOLUTION_011',
      });

      // Lo esencial: el cursor no se movió.
      expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(0);
    });

    /**
     * EL CASO QUE LA VERSIÓN ANTERIOR APROBABA: fila con la columna plana ya
     * corregida y la copia cifrada todavía rancia. `reveal()` PREFIERE la
     * cifrada, así que la puerta tiene que mirar exactamente lo que se hashea.
     */
    it('rechaza cuando la copia cifrada —la que se hashea— está truncada, aunque la plana esté bien', async () => {
      const { service, db, technicalKeyVault } = createService(
        withKey(VALID_CLTEC, { technical_key_encrypted: VALID_CLTEC.slice(0, 38) }),
      );

      await expect(emit(service)).rejects.toMatchObject({
        errorCode: 'INVOICING_RESOLUTION_011',
      });

      expect(technicalKeyVault.reveal).toHaveBeenCalled();
      expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(0);
    });

    it('rechaza una resolución de venta sin clave', async () => {
      const { service, db } = createService(withKey(null));

      await expect(emit(service)).rejects.toMatchObject({
        errorCode: 'INVOICING_RESOLUTION_011',
      });
      expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(0);
    });

    it('acepta la clave en mayúscula: el hex no distingue caso', async () => {
      const { service } = createService(withKey(VALID_CLTEC.toUpperCase()));

      await expect(emit(service)).resolves.toMatchObject({ resolution_id: 9 });
    });

    /**
     * El 14º campo del CUDE de una nota o un documento equivalente es el
     * Software-PIN, no la ClTec. Exigírsela bloquearía documentos que
     * legítimamente no la tienen.
     */
    it('no exige clave a los tipos que se hashean con el Software-PIN', async () => {
      const { service } = createService(
        withKey(null, { document_type: 'credit_note', prefix: 'NC' }),
      );

      await expect(
        emit(service, { document_type: 'credit_note' }),
      ).resolves.toMatchObject({ resolution_id: 9 });
    });

    it('ClTec inutilizable en la primera candidata → se salta y se usa la siguiente (R1)', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          res({ id: 1, prefix: 'FA', technical_key: 'abc', valid_to: at(60) }),
          res({ id: 2, prefix: 'FB', current_number: 0, valid_to: at(200) }),
        ],
      });

      await expect(emit(service)).resolves.toMatchObject({
        invoice_number: 'FB1',
        resolution_id: 2,
      });
      expect(db.row('invoice_resolutions', 1).current_number).toBe(10);
    });

    it('todas las candidatas con ClTec inutilizable → INVOICING_RESOLUTION_011 de siempre', async () => {
      const { service } = createService({
        invoice_resolutions: [
          res({ id: 1, prefix: 'FA', technical_key: 'abc', valid_to: at(60) }),
          res({ id: 2, prefix: 'FB', technical_key: null, valid_to: at(200) }),
        ],
      });

      await expect(emit(service)).rejects.toMatchObject({
        errorCode: 'INVOICING_RESOLUTION_011',
      });
    });
  });

  /**
   * SERIE INTERNA: la numeración que ponemos nosotros no puede bloquear.
   *
   * Emitir una nota exigía una fila de `invoice_resolutions` que nadie creaba
   * nunca, así que ninguna factura se podía corregir. La DIAN no autoriza
   * numeración de notas (Oficio 346 de 2018): el consecutivo es del emisor.
   *
   * Cada automatismo tiene su contraprueba en un tipo con rango autorizado: que
   * el generador fabrique o amplíe numeración de una factura de venta es peor
   * que el bloqueo que vino a quitar.
   */
  describe('serie interna', () => {
    const noteRow = (over: Row = {}) =>
      res({
        document_type: 'credit_note',
        prefix: 'NC',
        resolution_number: 'INTERNA-NC',
        technical_key: null,
        current_number: 7,
        range_to: 1000,
        ...over,
      });
    const emitNote = (service: InvoiceNumberGenerator, over: any = {}) =>
      emit(service, { document_type: 'credit_note', ...over });

    it('abre la serie de una nota crédito cuando no hay ninguna fila', async () => {
      const { service, db } = createService();

      await expect(emitNote(service)).resolves.toMatchObject({
        invoice_number: 'NCVS1',
      });

      expect(db.callsOf('invoice_resolutions', 'create')[0].args).toEqual({
        data: expect.objectContaining({
          accounting_entity_id: 77,
          document_type: 'credit_note',
          prefix: 'NCVS',
          resolution_number: 'INTERNA-NCVS',
          range_from: 1,
          range_to: 10_000_000,
          current_number: 0,
          // Sin ClTec: el CUDE de una nota se firma con el Software-PIN.
          technical_key: null,
          // SIEMPRE de la tienda que emite (la de la entidad STORE): nunca NULL.
          store_id: 5,
        }),
      });
    });

    it('abrir la serie interna toma el candado del emisor (NIT DIAN, prefijo, tipo) de la guarda 017, sin el tax_id', async () => {
      const { service, db } = createService({
        accounting_entities: [
          { ...STORE_ENTITY, tax_id: '901.111.111-1', dian_configurations: [{ nit: '902222222-2' }] },
        ],
      });

      await expect(emitNote(service)).resolves.toMatchObject({ invoice_number: 'NCVS1' });
      expect(db.issuerLocks).toEqual([['numbering:902222222:ncvs:credit_note']]);
    });

    it('la serie recién abierta es vigente aunque el reloj avance entre el inicio de la asignación y el alta', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-10T12:00:00.000Z') });
      try {
        const { service, db } = createService();
        // El candado de la entidad es lento: pasa tiempo antes de crear la serie.
        db.hooks.onLock = (args) => {
          if (args[1] === 'invoice_resolution:77:credit_note') {
            jest.advanceTimersByTime(50);
          }
        };

        await expect(emitNote(service)).resolves.toMatchObject({
          invoice_number: 'NCVS1',
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('orden de candados al abrir serie nueva: tienda → entidad → emisor → resolución', async () => {
      const { service, db } = createService();

      await emitNote(service);

      const created = db.callsOf('invoice_resolutions', 'create');
      expect(created).toHaveLength(1);
      const created_id = db.rows('invoice_resolutions')[0].id;
      // Dentro de la misma transacción, en este orden exacto y sin repetidos.
      expect(db.locks).toEqual([
        [STORE_LOCK, 'invoice_resolution:77:credit_note:store:5'],
        [STORE_LOCK, 'invoice_resolution:77:credit_note'],
        [ROW_LOCK, RESOLUTION_ROW_LOCK_NAMESPACE, created_id],
      ]);
      // Sin NIT legible: llave del emisor por la propia entidad.
      expect(db.timeline.filter((e) => /^(series|issuer|row):/.test(e))).toEqual([
        'series:invoice_resolution:77:credit_note:store:5',
        'series:invoice_resolution:77:credit_note',
        'issuer:numbering:entity-77:ncvs:credit_note',
        `row:${created_id}`,
      ]);
      // El emisor va antes de buscar la serie dormida y de crear la nueva.
      expect(db.timeline.indexOf('issuer:numbering:entity-77:ncvs:credit_note')).toBeLessThan(
        db.timeline.indexOf('invoice_resolutions.create'),
      );
    });

    it('la serie de notas que había se desactivó entre el listado y su candado: contención, sin abrir otra fuera de orden', async () => {
      const { service, db } = createService({
        invoice_resolutions: [noteRow({ id: 31, prefix: 'NCVS' })],
      });
      db.hooks.afterFindUnique = (table, row, fake) => {
        if (table === 'invoice_resolutions' && row?.id === 31) {
          row.is_active = false;
          fake.row('invoice_resolutions', 31).is_active = false;
        }
      };

      await expect(emitNote(service)).rejects.toMatchObject({
        errorCode: 'FISCAL_NUMBERING_CONTENTION',
      });
      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      // El de la entidad nunca se toma después del de la resolución.
      expect(db.timeline).not.toContain('series:invoice_resolution:77:credit_note');
    });

    it.each([
      ['credit_note', 'NCVS'],
      ['debit_note', 'NDVS'],
      ['support_adjustment_note', 'NASVS'],
      ['equivalent_adjustment_note', 'NAEVS'],
    ])(
      'abre la serie de %s con el prefijo %s y rotulo INTERNA-<prefijo>',
      async (document_type, prefix) => {
        const { service, db } = createService();

        await emit(service, { document_type });

        const created = db.callsOf('invoice_resolutions', 'create');
        expect(created).toHaveLength(1);
        expect(created[0].args).toEqual({
          data: expect.objectContaining({
            document_type,
            prefix,
            resolution_number: `INTERNA-${prefix}`,
          }),
        });
      },
    );

    it('abre la serie con rango 1-10.000.000, cursor en 0 y vigencia de 100 años', async () => {
      const { service, db } = createService();
      const before = Date.now();

      await emitNote(service);

      const { data } = db.callsOf('invoice_resolutions', 'create')[0].args;
      expect(INTERNAL_SERIES_INITIAL_RANGE).toBe(10_000_000);
      expect(data.range_from).toBe(1);
      expect(data.range_to).toBe(10_000_000);
      expect(data.current_number).toBe(0);
      const expected_year =
        new Date(before).getFullYear() + INTERNAL_SERIES_VALIDITY_YEARS;
      expect(INTERNAL_SERIES_VALIDITY_YEARS).toBe(100);
      expect(data.valid_to.getFullYear()).toBe(expected_year);
      expect(data.valid_to.getTime()).toBeGreaterThan(data.valid_from.getTime());
    });

    it('reactiva una serie NC inactiva sin crear otra ni tocar prefijo, rango ni cursor', async () => {
      const { service, db } = createService({
        invoice_resolutions: [noteRow({ id: 31, is_active: false })],
      });

      await expect(emitNote(service)).resolves.toMatchObject({
        invoice_number: 'NC8',
        resolution_id: 31,
      });

      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      const updates = db.callsOf('invoice_resolutions', 'update');
      expect(updates).toHaveLength(1);
      const { data, where } = updates[0].args;
      expect(where).toEqual({ id: 31 });
      expect(Object.keys(data).sort()).toEqual(
        ['is_active', 'valid_from', 'valid_to'].sort(),
      );
      expect(data.is_active).toBe(true);
    });

    it('serie activa y vigente del usuario (NCX): numera con ella sin crear ni reactivar nada', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          noteRow({ id: 44, prefix: 'NCX', current_number: 4, range_to: 500 }),
        ],
      });

      await expect(emitNote(service)).resolves.toMatchObject({
        invoice_number: 'NCX5',
        resolution_id: 44,
      });

      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      expect(db.callsOf('invoice_resolutions', 'update')).toHaveLength(0);
      // Sin abrir serie no se toma el candado de la entidad.
      expect(db.locks.map((l) => l[1])).not.toContain(
        'invoice_resolution:77:credit_note',
      );
    });

    it('la búsqueda de la dormida prefiere la serie activa: orderBy is_active desc, created_at desc', async () => {
      const { service, db } = createService();

      await emitNote(service);

      const dormant = db
        .callsOf('invoice_resolutions', 'findFirst')
        .filter((c) => c.args.where && !('is_active' in c.args.where) && 'archived_at' in c.args.where);
      expect(dormant.length).toBeGreaterThan(0);
      for (const call of dormant) {
        expect(call.args.orderBy).toEqual([
          { is_active: 'desc' },
          { created_at: 'desc' },
        ]);
        expect(call.args.where.archived_at).toBeNull();
      }
    });

    it('la búsqueda de la dormida excluye las series archivadas (no se reactivan)', async () => {
      // La archivada ocupa el prefijo NC; el de por defecto (NCVS) está libre.
      const { service, db } = createService({
        invoice_resolutions: [
          noteRow({ id: 55, archived_at: new Date(), is_active: false }),
        ],
      });

      await expect(emitNote(service)).resolves.toMatchObject({
        invoice_number: 'NCVS1',
      });

      expect(db.callsOf('invoice_resolutions', 'update')).toHaveLength(0);
      expect(db.row('invoice_resolutions', 55).is_active).toBe(false);
    });

    it('prefijo por defecto ocupado por una serie archivada: rechaza sin crear ni actualizar', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          noteRow({
            id: 55,
            prefix: 'NCVS',
            archived_at: new Date(),
            is_active: false,
          }),
        ],
      });

      const attempt = emitNote(service);
      await expect(attempt).rejects.toThrow('Crea una serie de notas nueva');
      await expect(attempt).rejects.toMatchObject({
        errorCode: 'FISCAL_RESOLUTION_MISSING',
      });

      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      expect(db.callsOf('invoice_resolutions', 'update')).toHaveLength(0);
    });

    /** CONTRAPRUEBA del auto-alta. */
    it('NO fabrica numeración para una factura de venta sin resolución', async () => {
      const { service, db } = createService();

      await expect(emit(service)).rejects.toMatchObject({
        errorCode: 'FISCAL_RESOLUTION_MISSING',
      });

      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
    });

    /**
     * Pedir una resolución concreta y no encontrarla no es «no hay serie»: es
     * que ESA fila no sirve. Abrir otra ignoraría lo que se pidió.
     */
    it('no abre serie cuando el llamador nombró una resolución que no apareció', async () => {
      const { service, db } = createService();

      await expect(
        emitNote(service, { resolution_id: 404 }),
      ).rejects.toMatchObject({ errorCode: 'FISCAL_RESOLUTION_MISSING' });

      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
    });

    /**
     * Una serie interna caducada no aparece como activa, y crear otra con el
     * MISMO prefijo reiniciaría el cursor en 1 y emitiría `NC1` por segunda vez.
     */
    it('revive la serie dormida en vez de abrir una segunda con el mismo prefijo', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          noteRow({
            id: 31,
            current_number: 42,
            valid_from: at(-800),
            valid_to: at(-10),
          }),
        ],
      });

      await expect(emitNote(service)).resolves.toMatchObject({
        invoice_number: 'NC43',
        resolution_id: 31,
      });

      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      expect(db.callsOf('invoice_resolutions', 'update')[0].args).toEqual({
        where: { id: 31 },
        data: expect.objectContaining({ is_active: true }),
      });
    });

    it('amplía el rango de una nota agotada en vez de bloquear', async () => {
      const { service, db } = createService({
        invoice_resolutions: [noteRow({ id: 31, current_number: 1000 })],
      });

      await expect(emitNote(service)).resolves.toMatchObject({
        invoice_number: 'NC1001',
        resolution_id: 31,
      });

      expect(db.callsOf('invoice_resolutions', 'update')[0].args).toEqual({
        where: { id: 31 },
        data: { range_to: 1000 + INTERNAL_SERIES_BLOCK },
      });
      expect(db.row('invoice_resolutions', 31)).toMatchObject({
        range_to: 2000,
        current_number: 1001,
      });
      // CAS contra el cursor leído (1000), no contra un techo.
      expect(db.callsOf('invoice_resolutions', 'updateMany')[0].args).toEqual({
        where: { id: 31, current_number: 1000 },
        data: { current_number: 1001 },
      });
    });

    it('la serie en el tope del tipo de columna no se amplía más: agotada, sin bucle', async () => {
      const { service, db } = createService({
        invoice_resolutions: [
          noteRow({ id: 31, current_number: RANGE_BOUND, range_to: RANGE_BOUND }),
        ],
      });

      await expect(emitNote(service)).rejects.toMatchObject({
        errorCode: 'FISCAL_RESOLUTION_EXHAUSTED',
      });
      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      expect(
        db
          .callsOf('invoice_resolutions', 'update')
          .some((c) => 'range_to' in c.args.data),
      ).toBe(false);
      expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(0);
    });

    it('contención del CAS tras ampliar: error de contención, no se reintenta a ciegas', async () => {
      const { service, db } = createService({
        invoice_resolutions: [noteRow({ id: 31, current_number: 1000 })],
      });
      db.hooks.afterFindUnique = (table, _row, fake) => {
        if (table === 'invoice_resolutions') {
          fake.row('invoice_resolutions', 31).current_number = 1003;
        }
      };

      await expect(emitNote(service)).rejects.toMatchObject({
        errorCode: 'FISCAL_NUMBERING_CONTENTION',
      });
      expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(1);
    });
  });

  describe('P2-2 · reserva del cursor en conflicto', () => {
    it('si otra resolución reserva el número entre la lectura y la reserva, salta al siguiente', async () => {
      const { service, db } = createService({
        invoice_resolutions: [res({ id: 9 })],
      });
      // Otra transacción (otra resolución del MISMO emisor, mismo prefijo)
      // confirma su reserva de FE11 justo después de que esta leyó lo ocupado:
      // el CAS ya movió el cursor y la reserva devuelve `conflict`.
      const client = (service as any).prisma.withoutScope();
      const cas = client.invoice_resolutions.updateMany;
      let injected = false;
      client.invoice_resolutions.updateMany = async (args: any) => {
        if (!injected) {
          injected = true;
          db.rows('invoice_number_reservations').push({
            id: 5000,
            organization_id: 1,
            accounting_entity_id: 77,
            store_id: 12,
            resolution_id: 99,
            document_type: 'sales_invoice',
            prefix: 'FE',
            number: 11,
          });
        }
        return cas(args);
      };

      await expect(emit(service)).resolves.toMatchObject({
        invoice_number: 'FE12',
        resolution_id: 9,
      });
      expect(injected).toBe(true);
      expect(cursors(db)).toEqual([[9, 12]]);
      // FE11 sigue siendo de la otra resolución; la #9 reservó FE12.
      expect(
        db
          .rows('invoice_number_reservations')
          .map((r) => [r.resolution_id, r.number])
          .sort(),
      ).toEqual([
        [9, 12],
        [99, 11],
      ]);
    });
  });

  /**
   * POR TIENDA (regla de Rafael): «Aunque sean por org, la debe usar por
   * tienda». Un cruce entre tiendas se ve en los números, no solo en la query.
   */
  describe('numeración por tienda', () => {
    it('Kava 11 · dos tiendas STORE con el mismo prefijo NCVS numeran cada una con SU serie', async () => {
      const { service, db } = createService({
        // NIT distinto (también el de la config DIAN): emisores distintos.
        accounting_entities: [
          { id: 108, fiscal_scope: 'STORE', store_id: 122, organization_id: 1, tax_id: '901111111-1', dian_configurations: [{ nit: '901111111' }] },
          { id: 115, fiscal_scope: 'STORE', store_id: 138, organization_id: 1, tax_id: '902222222-2', dian_configurations: [] },
        ],
        invoice_resolutions: [
          noteRowFor(38, 108, 122, 4),
          noteRowFor(44, 115, 138, 5),
        ],
      });
      const issue = (accounting_entity_id: number, store_id: number) =>
        emit(service, {
          accounting_entity_id,
          store_id,
          document_type: 'credit_note',
        });

      await expect(issue(108, 122)).resolves.toMatchObject({ invoice_number: 'NCVS5', resolution_id: 38 });
      await expect(issue(115, 138)).resolves.toMatchObject({ invoice_number: 'NCVS6', resolution_id: 44 });
      // Regla de Rafael (11-dic-2026): «No importa que diferentes tiendas
      // tengan el mismo prefijo siempre que la numeración sea independiente.»
      // Cada emisor (entidad, NIT) numera aparte: la tienda 122 NO salta el 6
      // que usó la 138; sigue 1, 2, 3… con su propia serie.
      await expect(issue(108, 122)).resolves.toMatchObject({ invoice_number: 'NCVS6', resolution_id: 38 });

      expect(cursors(db)).toEqual([
        [38, 6],
        [44, 6],
      ]);
      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      expect(db.callsOf('invoice_resolutions', 'update')).toHaveLength(0);
      expect(db.locks).toContainEqual([
        STORE_LOCK,
        'invoice_resolution:115:credit_note:store:138',
      ]);
    });

    /** Dos tiendas con el MISMO `tax_id` heredado de la organización y su NIT en la config DIAN. */
    const heredadas = (nit_a: string, nit_b: string) =>
      createService({
        accounting_entities: [
          { id: 108, fiscal_scope: 'STORE', store_id: 122, organization_id: 1, tax_id: '900999999-1', dian_configurations: [{ nit: nit_a }] },
          { id: 115, fiscal_scope: 'STORE', store_id: 138, organization_id: 1, tax_id: '900999999-1', dian_configurations: [{ nit: nit_b }] },
        ],
        invoice_resolutions: [
          noteRowFor(38, 108, 122, 4),
          noteRowFor(44, 115, 138, 4),
        ],
        // NCVS5 ya lo emitió la tienda 138.
        invoices: [
          { id: 1, organization_id: 1, accounting_entity_id: 115, store_id: 138, resolution_id: 44, invoice_number: 'NCVS5' },
        ],
      });

    it('tax_id heredado igual y NIT DIAN distinto: cada tienda numera aparte, sin saltarse los números de la otra', async () => {
      const { service, db } = heredadas('901111111-1', '902222222-2');

      await expect(
        emit(service, { accounting_entity_id: 108, store_id: 122, document_type: 'credit_note' }),
      ).resolves.toMatchObject({ invoice_number: 'NCVS5', resolution_id: 38 });
      await expect(
        emit(service, { accounting_entity_id: 115, store_id: 138, document_type: 'credit_note' }),
      ).resolves.toMatchObject({ invoice_number: 'NCVS6', resolution_id: 44 });
      expect(db.issuerLocks.map((v) => v[0])).toEqual([
        'numbering:901111111:ncvs:credit_note',
        'numbering:902222222:ncvs:credit_note',
      ]);
    });

    it('NIT DIAN igual (escrito distinto): mismo emisor, no se repite el consecutivo de la hermana', async () => {
      const { service, db } = heredadas('901.111.111-1', '901111111');

      await expect(
        emit(service, { accounting_entity_id: 108, store_id: 122, document_type: 'credit_note' }),
      ).resolves.toMatchObject({ invoice_number: 'NCVS6', resolution_id: 38 });
      await expect(
        emit(service, { accounting_entity_id: 115, store_id: 138, document_type: 'credit_note' }),
      ).resolves.toMatchObject({ invoice_number: 'NCVS7', resolution_id: 44 });
      expect(new Set(db.issuerLocks.map((v) => v[0]))).toEqual(
        new Set(['numbering:901111111:ncvs:credit_note']),
      );
    });

    it('mismo NIT en dos entidades (STORE) con NCVS cruzado heredado: cada una salta lo emitido o reservado por la hermana', async () => {
      const { service, db } = createService({
        // Mismo NIT escrito distinto: un solo emisor ante la DIAN.
        accounting_entities: [
          { id: 108, fiscal_scope: 'STORE', store_id: 122, organization_id: 1, tax_id: '901.111.111-1', dian_configurations: [] },
          { id: 115, fiscal_scope: 'STORE', store_id: 138, organization_id: 1, tax_id: '901111111', dian_configurations: [] },
        ],
        // Dato heredado: las dos series NCVS 1–10 000 000 se cruzan.
        invoice_resolutions: [
          noteRowFor(38, 108, 122, 4),
          noteRowFor(44, 115, 138, 5),
        ],
        // NCVS5 ya lo emitió la hermana (entidad 115).
        invoices: [
          { id: 1, organization_id: 1, accounting_entity_id: 115, store_id: 138, resolution_id: 44, invoice_number: 'NCVS5' },
        ],
      });
      const issue = (accounting_entity_id: number, store_id: number) =>
        emit(service, {
          accounting_entity_id,
          store_id,
          document_type: 'credit_note',
        });

      // 5 lo tiene un documento de la hermana: salta a 6.
      await expect(issue(108, 122)).resolves.toMatchObject({ invoice_number: 'NCVS6', resolution_id: 38 });
      // 6 lo reservó la hermana: salta a 7.
      await expect(issue(115, 138)).resolves.toMatchObject({ invoice_number: 'NCVS7', resolution_id: 44 });
      await expect(issue(108, 122)).resolves.toMatchObject({ invoice_number: 'NCVS8', resolution_id: 38 });

      expect(cursors(db)).toEqual([
        [38, 8],
        [44, 7],
      ]);
      const reserved = db
        .rows('invoice_number_reservations')
        .map((r) => `${r.accounting_entity_id}:${r.prefix}${r.number}`)
        .sort();
      expect(reserved).toEqual(['108:NCVS6', '108:NCVS8', '115:NCVS7']);
    });

    /**
     * Fix2 · carrera al emitir entre entidades hermanas del mismo NIT. El
     * candado del emisor (NIT, prefijo, tipo) —la llave de la guarda 017— va
     * después del de la tienda y ANTES del de la resolución y de leer los
     * números tomados, en la misma transacción que escribe la reserva.
     */
    const sameNitSiblings = (cursor_a: number, cursor_b: number) =>
      createService({
        accounting_entities: [
          { id: 108, fiscal_scope: 'STORE', store_id: 122, organization_id: 1, tax_id: '901.111.111-1', dian_configurations: [] },
          { id: 115, fiscal_scope: 'STORE', store_id: 138, organization_id: 1, tax_id: '901111111', dian_configurations: [] },
        ],
        invoice_resolutions: [
          noteRowFor(38, 108, 122, cursor_a),
          noteRowFor(44, 115, 138, cursor_b),
        ],
      });
    const issueNote = (
      service: InvoiceNumberGenerator,
      accounting_entity_id: number,
      store_id: number,
    ) =>
      emit(service, { accounting_entity_id, store_id, document_type: 'credit_note' });

    it('mismo NIT · orden: tienda → emisor → resolución → lectura de números tomados → reserva', async () => {
      const { service, db } = sameNitSiblings(4, 4);

      await expect(issueNote(service, 108, 122)).resolves.toMatchObject({ invoice_number: 'NCVS5' });

      const t = db.timeline;
      const store = t.indexOf('series:invoice_resolution:108:credit_note:store:122');
      const issuer = t.indexOf('issuer:numbering:901111111:ncvs:credit_note');
      const row = t.indexOf('row:38');
      const firstTakenRead = t.findIndex((e) =>
        /^(invoices|invoice_number_recycles|invoice_number_reservations)\.(findMany|findFirst)$/.test(e),
      );
      const reserve = t.indexOf('invoice_number_reservations.createMany');
      // El de la tienda es el primer candado.
      expect(t.findIndex((e) => /^(series|issuer|row):/.test(e))).toBe(store);
      expect(store).toBeGreaterThanOrEqual(0);
      expect(issuer).toBeGreaterThan(store);
      expect(row).toBeGreaterThan(issuer);
      expect(firstTakenRead).toBeGreaterThan(row);
      expect(reserve).toBeGreaterThan(firstTakenRead);
      // Ningún candado del emisor después del de la resolución.
      expect(t.slice(row).some((e) => e.startsWith('issuer:'))).toBe(false);
      // Sin abrir serie no se toma el de la entidad.
      expect(t).not.toContain('series:invoice_resolution:108:credit_note');
    });

    it('mismo NIT · carrera: dos hermanas con NCVS cruzado emiten A LA VEZ y no repiten número', async () => {
      const { service, db } = sameNitSiblings(4, 4);
      db.advisoryLocks = true;
      db.rollback = false;

      const [a, b] = await Promise.all([
        issueNote(service, 108, 122),
        issueNote(service, 115, 138),
      ]);

      expect([a.invoice_number, b.invoice_number].sort()).toEqual(['NCVS5', 'NCVS6']);
      const reserved = db
        .rows('invoice_number_reservations')
        .map((r) => `${r.prefix}${r.number}`)
        .sort();
      expect(reserved).toEqual(['NCVS5', 'NCVS6']);
    });

    it('mismo NIT · carrera intercalada A, B, A: nunca el mismo número', async () => {
      const { service, db } = sameNitSiblings(4, 4);
      db.advisoryLocks = true;
      db.rollback = false;

      const out = await Promise.all([
        issueNote(service, 108, 122),
        issueNote(service, 115, 138),
        issueNote(service, 108, 122),
      ]);

      const numbers = out.map((o) => o.invoice_number);
      expect(new Set(numbers).size).toBe(3);
      expect([...numbers].sort()).toEqual(['NCVS5', 'NCVS6', 'NCVS7']);
    });

    it('Kava 11 / K&K (NIT distinto) · llaves del emisor distintas: emiten a la vez sin esperarse y sin saltarse números', async () => {
      const { service, db } = createService({
        accounting_entities: [
          { id: 108, fiscal_scope: 'STORE', store_id: 122, organization_id: 1, tax_id: '901111111-1', dian_configurations: [{ nit: '901111111' }] },
          { id: 115, fiscal_scope: 'STORE', store_id: 138, organization_id: 1, tax_id: '902222222-2', dian_configurations: [] },
        ],
        invoice_resolutions: [
          noteRowFor(38, 108, 122, 4),
          noteRowFor(44, 115, 138, 4),
        ],
      });
      db.advisoryLocks = true;
      db.rollback = false;

      // Kava 11 se queda DENTRO de su candado del emisor hasta que K&K termine.
      // Si compartieran llave, K&K esperaría a Kava 11 y esto no terminaría.
      let kkDone!: () => void;
      const kkFinished = new Promise<void>((resolve) => (kkDone = resolve));
      db.hooks.afterIssuerLock = async (values) => {
        if (String(values[0]).startsWith('numbering:901111111:')) {
          await Promise.race([
            kkFinished,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('K&K esperó el candado de Kava 11')), 2000),
            ),
          ]);
        }
      };

      const kava = issueNote(service, 108, 122);
      const kk = issueNote(service, 115, 138).then((r) => {
        kkDone();
        return r;
      });
      const [a, b] = await Promise.all([kava, kk]);

      // Cada NIT numera aparte: los dos emiten su 5, ninguno salta el del otro.
      expect(a).toMatchObject({ invoice_number: 'NCVS5', resolution_id: 38 });
      expect(b).toMatchObject({ invoice_number: 'NCVS5', resolution_id: 44 });
      const keys = db.issuerLocks.map((v) => v[0]);
      expect(keys).toContain('numbering:901111111:ncvs:credit_note');
      expect(keys).toContain('numbering:902222222:ncvs:credit_note');
      expect(keys.filter((k) => k.startsWith('numbering:901111111:'))).toHaveLength(1);
      expect(keys.filter((k) => k.startsWith('numbering:902222222:'))).toHaveLength(1);
    });

    it('la fila cambió de prefijo entre el listado y su candado: contención, sin leer números ni mover cursores', async () => {
      const { service, db } = sameNitSiblings(4, 4);
      db.hooks.afterFindUnique = (table, row, fake) => {
        if (table === 'invoice_resolutions' && row?.id === 38) {
          row.prefix = 'NCX';
          fake.row('invoice_resolutions', 38).prefix = 'NCX';
        }
      };

      await expect(issueNote(service, 108, 122)).rejects.toMatchObject({
        errorCode: 'FISCAL_NUMBERING_CONTENTION',
      });
      expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(0);
      expect(db.rows('invoice_number_reservations')).toHaveLength(0);
    });

    it('ORGANIZATION · la segunda tienda recibe un prefijo derivado y nunca repite el consecutivo de la primera', async () => {
      const { service, db } = createService({
        accounting_entities: [ORG_ENTITY],
        stores: activeStores(9, [10, 138]),
      });
      const issue = (store_id: number) =>
        emit(service, {
          organization_id: 9,
          store_id,
          document_type: 'credit_note',
        });

      // Tienda A (10) abre la serie por defecto.
      await expect(issue(10)).resolves.toMatchObject({ invoice_number: 'NCVS1' });
      expect(db.callsOf('invoice_resolutions', 'create')[0].args.data).toEqual(
        expect.objectContaining({ prefix: 'NCVS', store_id: 10, accounting_entity_id: 77 }),
      );

      // Tienda B (138 → base36 «3U»): el NCVS ya está tomado en la entidad.
      const b = await issue(138);
      expect(b.invoice_number).toBe('NC3U1');
      expect(db.callsOf('invoice_resolutions', 'create')[1].args.data).toEqual(
        expect.objectContaining({
          prefix: 'NC3U',
          resolution_number: 'INTERNA-NC3U',
          store_id: 138,
          accounting_entity_id: 77,
        }),
      );

      // Siguientes: cada una con la suya, sin abrir más series.
      await expect(issue(138)).resolves.toMatchObject({ invoice_number: 'NC3U2' });
      await expect(issue(10)).resolves.toMatchObject({ invoice_number: 'NCVS2' });
      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(2);
      expect(
        db.rows('invoice_resolutions').map((r) => [r.prefix, r.store_id, r.current_number]),
      ).toEqual([
        ['NCVS', 10, 2],
        ['NC3U', 138, 2],
      ]);
    });

    describe('serie vieja sin tienda (store_id NULL)', () => {
      const legacy = noteRowFor(9, 77, null, 3);

      it('reclamable (entidad solo de la tienda, nadie más la usó): se sella a la tienda y numera', async () => {
        const { service, db } = createService({ invoice_resolutions: [legacy] });

        await expect(
          emit(service, { store_id: 5, document_type: 'credit_note' }),
        ).resolves.toMatchObject({ invoice_number: 'NCVS4', resolution_id: 9 });

        expect(db.callsOf('invoice_resolutions', 'update')).toHaveLength(1);
        expect(db.callsOf('invoice_resolutions', 'update')[0].args).toEqual({
          where: { id: 9 },
          data: { store_id: 5 },
        });
        expect(db.row('invoice_resolutions', 9).store_id).toBe(5);
        expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      });

      it('ambigua en ORGANIZATION con 2 tiendas: FISCAL_RESOLUTION_MISSING, no se sella ni se numera', async () => {
        const { service, db } = createService({
          accounting_entities: [ORG_ENTITY],
          stores: activeStores(9, [10, 11]),
          invoice_resolutions: [legacy],
        });

        await expect(
          emit(service, {
            organization_id: 9,
            store_id: 10,
            document_type: 'credit_note',
          }),
        ).rejects.toMatchObject({ errorCode: 'FISCAL_RESOLUTION_MISSING' });

        expect(db.callsOf('invoice_resolutions', 'update')).toHaveLength(0);
        expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(0);
        expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      });

      it('una tienda dada de baja no vuelve ambigua la serie de la única tienda que opera', async () => {
        const { service, db } = createService({
          accounting_entities: [ORG_ENTITY],
          stores: [
            ...activeStores(9, [10]),
            { id: 11, name: 'Cerrada', organization_id: 9, is_active: false },
          ],
          invoice_resolutions: [legacy],
        });

        await expect(
          emit(service, {
            organization_id: 9,
            store_id: 10,
            document_type: 'credit_note',
          }),
        ).resolves.toMatchObject({ invoice_number: 'NCVS4', resolution_id: 9 });
        expect(db.row('invoice_resolutions', 9).store_id).toBe(10);
      });

      it('ambigua cuando una factura de OTRA tienda ya la usó: FISCAL_RESOLUTION_MISSING', async () => {
        const { service, db } = createService({
          invoice_resolutions: [legacy],
          invoices: [
            { id: 321, accounting_entity_id: 77, invoice_number: 'NCVS1', resolution_id: 9, store_id: 6 },
          ],
        });

        await expect(
          emit(service, { store_id: 5, document_type: 'credit_note' }),
        ).rejects.toMatchObject({ errorCode: 'FISCAL_RESOLUTION_MISSING' });

        expect(db.callsOf('invoice_resolutions', 'update')).toHaveLength(0);
        expect(db.callsOf('invoice_resolutions', 'updateMany')).toHaveLength(0);
        expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      });
    });

    it('la serie dormida de OTRA tienda no se reactiva: se abre una nueva para esta tienda', async () => {
      const { service, db } = createService({
        accounting_entities: [ORG_ENTITY],
        stores: activeStores(9, [10, 138]),
        invoice_resolutions: [
          // Inactiva y de la tienda 10; la tienda 138 emite.
          { ...noteRowFor(7, 77, 10, 41), is_active: false },
        ],
      });

      await expect(
        emit(service, {
          organization_id: 9,
          store_id: 138,
          document_type: 'credit_note',
        }),
      ).resolves.toMatchObject({ invoice_number: 'NC3U1' });

      expect(db.callsOf('invoice_resolutions', 'update')).toHaveLength(0);
      expect(db.callsOf('invoice_resolutions', 'create')[0].args.data).toEqual(
        expect.objectContaining({ store_id: 138, prefix: 'NC3U' }),
      );
      // La de la tienda 10 queda intacta.
      expect(db.row('invoice_resolutions', 7)).toMatchObject({
        is_active: false,
        current_number: 41,
      });
    });

    it('la dormida PROPIA sí se reactiva y no abre otra serie', async () => {
      const { service, db } = createService({
        accounting_entities: [ORG_ENTITY],
        stores: activeStores(9, [10, 138]),
        invoice_resolutions: [
          { ...noteRowFor(7, 77, 138, 41), prefix: 'NC3U', is_active: false },
        ],
      });

      await expect(
        emit(service, {
          organization_id: 9,
          store_id: 138,
          document_type: 'credit_note',
        }),
      ).resolves.toMatchObject({ invoice_number: 'NC3U42', resolution_id: 7 });
      expect(db.callsOf('invoice_resolutions', 'create')).toHaveLength(0);
      expect(db.callsOf('invoice_resolutions', 'update')[0].args).toEqual({
        where: { id: 7 },
        data: expect.objectContaining({ is_active: true }),
      });
    });
  });

  /** Fila de serie interna NCVS de una tienda (o sin tienda). */
  function noteRowFor(
    id: number,
    accounting_entity_id: number,
    store_id: number | null,
    current_number: number,
  ): Row {
    return res({
      id,
      accounting_entity_id,
      store_id,
      document_type: 'credit_note',
      prefix: 'NCVS',
      resolution_number: 'INTERNA-NCVS',
      technical_key: null,
      current_number,
      range_to: 10_000_000,
    });
  }
});
