import { InvoicingService } from './invoicing.service';
import {
  storeExclusiveCondition,
  storeOwnershipCondition,
  storeSharedCondition,
} from './utils/resolution-selection.util';

/**
 * `validate-draft` tiene que dar EL MISMO veredicto que daría «Crear factura»,
 * y el generador de numeración no se limita a buscar una resolución: para los
 * tipos con serie interna (`NASVS`, `NAEVS`) la abre o la reactiva él mismo. Si la
 * previsualización sólo mirara `invoice_resolutions`, la primera nota de ajuste
 * de una tienda saldría de «Validar» con un bloqueante que la emisión real no
 * tiene — el usuario leería «falta resolución» de un documento que sí se emite.
 *
 * Se prueba `peekResolutionForDraft` directamente y con la instancia armada por
 * prototipo: el único colaborador que este camino toca es Prisma, y pasar por
 * el constructor de 11 dependencias ataría la prueba a cambios que no le
 * incumben (fue así como un `TS2554` tumbó una suite entera sin aparecer en el
 * conteo de `Tests:`).
 */
describe('InvoicingService.peekResolutionForDraft — serie interna proyectada', () => {
  const buildService = (
    findFirst: jest.Mock,
    entity: {
      fiscal_scope: string;
      store_id: number | null;
      organization_id?: number;
    } = {
      fiscal_scope: 'STORE',
      store_id: 9,
    },
    findMany: jest.Mock = jest.fn().mockResolvedValue([]),
  ) => {
    const service = Object.create(
      InvoicingService.prototype,
    ) as InvoicingService;
    (service as any).prisma = {
      withoutScope: () => ({
        invoice_resolutions: { findFirst, findMany },
        // Emisores de las series sin tienda (selección) y de la dormida sin
        // tienda (reclamo): sin facturas previas.
        invoices: {
          findMany: jest.fn().mockResolvedValue([]),
          findFirst: jest.fn().mockResolvedValue(null),
        },
        accounting_entities: { findUnique: jest.fn().mockResolvedValue(entity) },
        stores: {
          findUnique: jest.fn().mockResolvedValue({ name: 'Tienda Sur' }),
        },
      }),
    };
    return service;
  };

  const peek = (service: InvoicingService, ...args: any[]) =>
    (service as any).peekResolutionForDraft(...args);

  it('proyecta la serie interna que el generador abriría para una nota de ajuste sin resolución', async () => {
    // Ninguna consulta encuentra fila: ni la vigente ni la dormida.
    const findFirst = jest.fn().mockResolvedValue(null);
    const service = buildService(findFirst);

    const result = await peek(service, 77, 'support_adjustment_note');

    expect(result.resolution).not.toBeNull();
    expect(result.resolution).toMatchObject({
      // Sin fila todavía: anunciar un id apuntaría un diagnóstico a una
      // resolución ajena.
      id: null,
      resolution_number: 'INTERNA-NASVS',
      prefix: 'NASVS',
      range_from: 1,
      range_to: 10_000_000,
      current_number: 0,
      is_active: true,
    });
    expect(result.projected_number).toBe('NASVS1');
    // El CUDE de estas notas se firma con el Software-PIN; inventarles una
    // ClTec haría que el prevalidador juzgara una clave que la emisión no usa.
    expect(result.resolution_secret).toEqual({
      technical_key: null,
      technical_key_encrypted: null,
    });
  });

  it('proyecta la nota de ajuste de documento equivalente con su propio prefijo', async () => {
    const service = buildService(jest.fn().mockResolvedValue(null));

    const result = await peek(service, 77, 'equivalent_adjustment_note');

    expect(result.resolution).toMatchObject({
      resolution_number: 'INTERNA-NAEVS',
      prefix: 'NAEVS',
    });
    expect(result.projected_number).toBe('NAEVS1');
  });

  it('proyecta una nota crédito sin serie con prefijo NCVS y rango inicial de 10.000.000', async () => {
    const service = buildService(jest.fn().mockResolvedValue(null));

    const result = await peek(service, 77, 'credit_note');

    expect(result.resolution).toMatchObject({
      id: null,
      resolution_number: 'INTERNA-NCVS',
      prefix: 'NCVS',
      range_from: 1,
      range_to: 10_000_000,
      current_number: 0,
    });
    expect(result.projected_number).toBe('NCVS1');
  });

  it('reactiva la serie dormida CONSERVANDO su cursor, no reabriéndola en el inicio del rango', async () => {
    const dormant = {
      id: 41,
      resolution_number: 'INTERNA-NAS',
      prefix: 'NAS',
      range_from: 1,
      range_to: 1000,
      current_number: 37,
      valid_from: new Date('2020-01-01'),
      valid_to: new Date('2021-01-01'),
      is_active: false,
      technical_key: null,
      technical_key_encrypted: null,
    };
    // La selección de vigentes (propias, compartidas y sin dueño, `findMany`)
    // no la encuentra porque está inactiva y vencida. 1.er `findFirst`: la
    // búsqueda de la dormida PROPIA de la tienda.
    const findFirst = jest.fn().mockResolvedValueOnce(dormant);
    const findMany = jest.fn().mockResolvedValue([]);
    const service = buildService(findFirst, undefined, findMany);

    const result = await peek(service, 77, 'support_adjustment_note');

    expect(result.resolution).toMatchObject({
      id: 41,
      current_number: 37,
      is_active: true,
    });
    // Reabrirla en `NAS1` reemitiría 37 consecutivos ya usados.
    expect(result.projected_number).toBe('NAS38');
    // La vigencia se proyecta renovada, que es lo que el generador escribiría.
    expect(result.resolution.valid_to.getTime()).toBeGreaterThan(Date.now());
    // Solo se mira entre las series de la tienda que emite (la 9 de la entidad).
    expect(findMany).toHaveBeenCalledTimes(3);
    expect(findFirst.mock.calls[0][0].where).toEqual(
      expect.objectContaining(storeOwnershipCondition(9)),
    );
  });

  it('NO inventa serie para un tipo cuyo rango autoriza la DIAN', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const findMany = jest.fn().mockResolvedValue([]);
    const service = buildService(findFirst, undefined, findMany);

    const result = await peek(service, 77, 'sales_invoice');

    // `RESOLUTION_MISSING` es la respuesta honesta: ese rango se pide en MUISCA.
    expect(result.resolution).toBeNull();
    expect(result.projected_number).toBe('');
    expect(result.resolution_secret).toBeNull();
    // Y no se malgasta la consulta de la serie dormida: solo las tres de
    // selección (propias, compartidas y sin dueño).
    expect(findMany).toHaveBeenCalledTimes(3);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('NO fabrica serie cuando el DTO nombró una resolución que no apareció', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const findMany = jest.fn().mockResolvedValue([]);
    const service = buildService(findFirst, undefined, findMany);

    const result = await peek(service, 77, 'support_adjustment_note', 512);

    // El problema es ESA fila —borrada, inactiva o vencida—, no la ausencia de
    // serie: `provisionInternalSeries` se niega igual.
    expect(result.resolution).toBeNull();
    // La selección buscó ESA fila y no se consultó ninguna serie dormida.
    expect(findMany.mock.calls[0][0].where.id).toBe(512);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('F8 · tienda sin resolución asignada en modo ORGANIZATION: la vista previa rechaza igual que la emisión', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const findMany = jest.fn().mockResolvedValue([]);
    const service = buildService(
      findFirst,
      { fiscal_scope: 'ORGANIZATION', store_id: null },
      findMany,
    );

    const error = await peek(service, 77, 'sales_invoice', undefined, 12).catch(
      (e: any) => e,
    );

    expect(error.errorCode).toBe('INVOICING_RESOLUTION_ESTABLISHMENT_002');
    expect(error.getResponse().message).toContain(
      'Esta tienda (Tienda Sur) no puede emitir «Factura electrónica de venta» porque no tiene una resolución asignada.',
    );
    // Solo se miraron las series de la tienda 12: propias y compartidas.
    expect(findMany.mock.calls[0][0].where.OR).toEqual(
      storeExclusiveCondition(12).OR,
    );
    expect(findMany.mock.calls[1][0].where.AND).toEqual(
      storeSharedCondition(12).AND,
    );
  });

  it('POR TIENDA · la serie proyectada es de la tienda que emite (la vista previa y la emisión coinciden)', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const service = buildService(findFirst);

    const result = await peek(service, 77, 'credit_note', undefined, 9);

    expect(result.projected_number).toBe('NCVS1');
    for (const [args] of findFirst.mock.calls.slice(0, 1)) {
      expect(args.where.OR).toEqual(storeOwnershipCondition(9).OR);
    }
  });

  it('POR TIENDA · ORGANIZATION con NCVS ya tomado por otra tienda: proyecta el prefijo derivado de la tienda', async () => {
    // Nada activo ni dormido para la tienda 138; el prefijo NCVS lo tiene otra.
    const findFirst = jest.fn(async ({ where }: any) =>
      where.prefix === 'NCVS' ? { id: 7 } : null,
    );
    // La selección no encuentra series; el listado de prefijos de la entidad
    // (`select: { prefix }`) sí ve el NCVS de la otra tienda.
    const findMany = jest.fn(async ({ select }: any) =>
      select?.prefix ? [{ prefix: 'NCVS' }] : [],
    );
    const service = buildService(
      findFirst as any,
      { fiscal_scope: 'ORGANIZATION', store_id: null },
      findMany,
    );

    const result = await peek(service, 77, 'credit_note', undefined, 138);

    expect(result.resolution).toMatchObject({ id: null, prefix: 'NC3U' });
    expect(result.projected_number).toBe('NC3U1');
  });
});
