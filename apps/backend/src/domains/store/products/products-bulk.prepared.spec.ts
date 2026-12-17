import * as XLSX from 'xlsx';
import { RequestContextService } from '@common/context/request-context.service';
import { ProductsBulkImportHandler } from '../bulk-import/handlers/products-bulk-import.handler';
import { BulkColumnMapperService } from '../bulk-import/services/bulk-column-mapper.service';
import { ProductsBulkService } from './products-bulk.service';
import { parseProductTypeCell } from './services/product-type-cell.util';

/** QUI-1274 — «preparado» y «Estación de cocina» en la carga masiva. */
describe('ProductsBulkService — platos preparados (QUI-1274)', () => {
  const STORE = 1;
  const user = { id: 1 };
  let industries: string[];
  let stations: { id: number; name: string; is_active: boolean }[];
  let db: any[];
  let recipes: any[];
  let file: Buffer;
  let prisma: any;
  let productsService: any;
  let adjustments: any;
  let service: ProductsBulkService;

  const csv = (header: string, ...rows: string[]) =>
    Buffer.from([header, ...rows].join('\n'));
  const H = 'Nombre,SKU,Precio Venta,Tipo,Estación de cocina,Cantidad Inicial';
  const codes = (list: any[]) => list.map((e) => e.code);
  const analyze = (buffer: Buffer) => service.analyzeProducts(buffer, STORE);
  const load = (buffer: Buffer, initialLoad = false) =>
    service.uploadProducts({ products: service.parseFile(buffer) }, user, {
      initialLoad,
    });
  const product = (over: any) => ({
    state: 'active',
    base_price: 1000,
    cost_price: 0,
    track_inventory: true,
    kds_id: null,
    ...over,
  });

  beforeEach(() => {
    industries = ['restaurant'];
    stations = [
      { id: 10, name: 'Parrilla', is_active: true },
      { id: 11, name: 'Barra Fría', is_active: true },
      { id: 12, name: 'Postres', is_active: true },
      { id: 13, name: 'postres', is_active: true },
      { id: 14, name: 'Antigua', is_active: false },
    ];
    db = [];
    recipes = [];
    prisma = {
      products: {
        count: jest.fn(async () => db.length),
        findMany: jest.fn(async ({ where }: any) =>
          db
            .filter(
              (p) =>
                !where.product_type ||
                where.product_type.in.includes(p.product_type),
            )
            .map((p) => ({
              ...p,
              kds: stations.find((s) => s.id === p.kds_id) ?? null,
            })),
        ),
        findFirst: jest.fn(
          async ({ where }: any) => db.find((p) => p.sku === where.sku) ?? null,
        ),
      },
      stores: { findUnique: jest.fn(async () => ({ industries })) },
      kds: {
        findMany: jest.fn(async () => stations),
        findFirst: jest.fn(async () => stations[0]),
      },
      recipes: { findMany: jest.fn(async () => recipes) },
      product_variants: { findMany: jest.fn(async () => []) },
      product_price_tier_assignments: {
        findMany: jest.fn(async () => []),
        count: jest.fn(async () => 0),
      },
      stock_levels: {
        findMany: jest.fn(async () => []),
        findFirst: jest.fn(async () => null),
      },
      brands: { findMany: jest.fn(async () => []), findFirst: jest.fn() },
      categories: { findMany: jest.fn(async () => []), findFirst: jest.fn() },
      units_of_measure: { findMany: jest.fn(async () => []) },
    };
    productsService = {
      create: jest.fn(async (dto: any) => ({ id: 99, ...dto })),
      update: jest.fn(async (id: number, dto: any) => ({ id, ...dto })),
    };
    adjustments = { createAdjustment: jest.fn(async () => ({})) };
    service = new ProductsBulkService(
      prisma,
      productsService,
      { validateStoreAccess: jest.fn() } as any,
      {
        uploadFile: jest.fn(),
        deleteFile: jest.fn(),
        downloadImage: jest.fn(async () => file),
      } as any,
      adjustments,
      { getDefaultLocation: jest.fn(async () => ({ id: 5 })) } as any,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE, organization_id: 1 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['físico', 'physical'],
    ['FISICO', 'physical'],
    ['physical', 'physical'],
    ['Producto Físico', 'physical'],
    ['Servicio', 'service'],
    ['service', 'service'],
    ['preparado', 'prepared'],
    [' PREPARADO ', 'prepared'],
    ['Plato', 'prepared'],
    ['Plato  preparado', 'prepared'],
    ['', undefined],
    ['combo', null],
    ['constructor', null],
  ])('«%s» se lee como %s', (text, expected) => {
    expect(parseProductTypeCell(text)).toBe(expected);
  });

  it('lee «físico» en CSV UTF-8 sin BOM, con BOM y en Windows-1252', () => {
    const text = 'Nombre,SKU,Precio Venta,Tipo\nPiña,A-1,1000,físico';
    for (const buffer of [
      Buffer.from(text),
      Buffer.from('\ufeff' + text),
      Buffer.from(text, 'latin1'),
    ]) {
      expect(service.parseFile(buffer)[0]).toMatchObject({
        name: 'Piña',
        product_type: 'physical',
      });
    }
  });

  it('crea platos con su estación; mayúsculas, tildes y «plato» funcionan igual', async () => {
    const buffer = csv(
      H,
      'A,A-1,1000,preparado,parrilla,',
      'B,B-1,1000,PREPARADO,BARRA FRIA,',
      'C,C-1,1000,plato,,',
    );
    const preview = await analyze(buffer);
    expect(preview.products.map((p) => p.product_type)).toEqual([
      'prepared',
      'prepared',
      'prepared',
    ]);
    expect(preview.type_summary).toEqual({
      physical: 0,
      prepared: 3,
      service: 0,
    });
    expect(codes(preview.products[0].warnings)).toContain(
      'PREPARED_WITHOUT_RECIPE',
    );

    expect((await load(buffer)).successful).toBe(3);
    const dtos = productsService.create.mock.calls.map((c: any[]) => c[0]);
    expect(dtos.map((d: any) => d.product_type)).toEqual([
      'prepared',
      'prepared',
      'prepared',
    ]);
    expect(dtos.map((d: any) => d.kds_id)).toEqual([10, 11, undefined]);
    expect(prisma.kds.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: STORE } }),
    );
  });

  it('un tipo desconocido es error de su fila y las demás se cargan', async () => {
    const buffer = csv(H, 'A,A-1,1000,bebida,,', 'B,B-1,1000,físico,,');
    const preview = await analyze(buffer);
    expect(preview.products[0]).toMatchObject({
      status: 'error',
      product_type: null,
    });
    expect(preview.products[0].errors).toEqual([
      expect.objectContaining({
        code: 'UNKNOWN_PRODUCT_TYPE',
        message: expect.stringMatching(/bebida.*físico, servicio o preparado/),
      }),
    ]);
    expect(preview.products[1].status).not.toBe('error');
    expect(preview.type_summary.physical).toBe(1);

    const result = await load(buffer);
    expect(result).toMatchObject({ successful: 1, failed: 1 });
    expect(productsService.create).toHaveBeenCalledTimes(1);
  });

  it('una estación inexistente o inactiva marca la fila con las disponibles y no crea nada', async () => {
    const buffer = csv(H, 'A,A-1,1000,plato,Sushi,', 'B,B-1,1000,plato,Antigua,');
    const preview = await analyze(buffer);
    for (const row of preview.products) {
      expect(row.errors).toEqual([
        expect.objectContaining({
          code: 'KITCHEN_STATION_NOT_FOUND',
          message: expect.stringContaining('Parrilla, Barra Fría'),
        }),
      ]);
    }
    expect((await load(buffer)).failed).toBe(2);
    expect(productsService.create).not.toHaveBeenCalled();
  });

  it('dos estaciones con el mismo nombre marcan la fila', async () => {
    const buffer = csv(H, 'A,A-1,1000,plato,Postres,');
    expect(codes((await analyze(buffer)).products[0].errors)).toEqual([
      'KITCHEN_STATION_AMBIGUOUS',
    ]);
    expect((await load(buffer)).failed).toBe(1);
  });

  it('la estación en un producto que no es plato se avisa y se ignora', async () => {
    const buffer = csv(H, 'A,A-1,1000,físico,Parrilla,');
    expect(codes((await analyze(buffer)).products[0].warnings)).toContain(
      'KITCHEN_STATION_ONLY_PREPARED',
    );
    await load(buffer);
    expect(productsService.create.mock.calls[0][0].kds_id).toBeUndefined();
  });

  it('«Tipo» vacío o plantilla antigua sin columnas: conserva tipo y estación; nuevo = físico', async () => {
    db = [product({ id: 1, name: 'A', sku: 'A-1', product_type: 'prepared', kds_id: 10 })];
    const old = csv('Nombre,SKU,Precio Venta', 'A,A-1,2000', 'N,N-1,1000');
    for (const buffer of [old, csv(H, 'A,A-1,2000,,,', 'N,N-1,1000,,,')]) {
      productsService.update.mockClear();
      productsService.create.mockClear();
      const preview = await analyze(buffer);
      expect(preview.products.map((p) => p.product_type)).toEqual([
        'prepared',
        'physical',
      ]);
      expect(preview.with_errors).toBe(0);
      expect(preview.products[0].status).toBe('ready');

      expect((await load(buffer)).failed).toBe(0);
      const dto = productsService.update.mock.calls[0][1];
      expect(dto).not.toHaveProperty('product_type');
      expect(dto).not.toHaveProperty('kds_id');
      expect(productsService.create.mock.calls[0][0].product_type).toBe(
        'physical',
      );
    }
    // La plantilla antigua no consulta nada de cocina.
    expect(prisma.stores.findUnique).not.toHaveBeenCalled();
  });

  it('avisa antes de cambiar el tipo de un producto existente', async () => {
    db = [
      product({ id: 1, name: 'A', sku: 'A-1', product_type: 'prepared' }),
      product({ id: 2, name: 'B', sku: 'B-1', product_type: 'physical' }),
    ];
    recipes = [{ product_id: 2 }];
    const preview = await analyze(
      csv(H, 'A,A-1,1000,físico,,', 'B,B-1,1000,preparado,,'),
    );
    expect(preview.products[0]).toMatchObject({
      product_type: 'physical',
      previous_product_type: 'prepared',
    });
    expect(preview.products[0].warnings).toContainEqual(
      expect.objectContaining({
        code: 'PRODUCT_TYPE_CHANGE',
        message: expect.stringContaining('de «preparado» a «físico»'),
      }),
    );
    expect(codes(preview.products[1].warnings)).toEqual(['PRODUCT_TYPE_CHANGE']);
  });

  it('un plato con cantidad inicial avisa, no pide confirmación y no mueve inventario', async () => {
    db = [product({ id: 1, name: 'A', sku: 'A-1', product_type: 'prepared' })];
    // Uno por el archivo y otro por el tipo guardado.
    file = csv(H, 'A,A-1,1000,,,5', 'B,B-1,1000,plato,,7');
    const preview = await analyze(file);
    for (const row of preview.products) {
      expect(codes(row.warnings)).toContain('INITIAL_QUANTITY_NOT_FOR_PREPARED');
      expect(row.stock_quantity).toBe(0);
    }
    expect(preview.initial_load.requires_ack).toBe(false);

    const result = await service.uploadProductsFromSession('s', STORE, user, {
      offset: 0,
      limit: 100,
    });
    expect(result.failed).toBe(0);
    expect(result.results[0].message).toContain('cantidad inicial no aplica');
    await load(file, true);
    expect(adjustments.createAdjustment).not.toHaveBeenCalled();
  });

  it('exportar los tres tipos y volver a cargar sin cambios conserva tipo y estación', async () => {
    db = [
      product({ id: 1, name: 'Agua', sku: 'F-1', product_type: 'physical' }),
      product({ id: 2, name: 'Asado', sku: 'P-1', product_type: 'prepared', kds_id: 10 }),
      product({ id: 3, name: 'Sopa', sku: 'P-2', product_type: 'prepared' }),
      // Estación inactiva y estación con nombre repetido.
      product({ id: 4, name: 'Viejo', sku: 'P-3', product_type: 'prepared', kds_id: 14 }),
      product({ id: 5, name: 'Flan', sku: 'P-4', product_type: 'prepared', kds_id: 13 }),
      product({ id: 6, name: 'Clase', sku: 'S-1', product_type: 'service', track_inventory: false }),
    ];
    const buffer = await service.exportCurrentProductsAsTemplate();
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json<any>(wb.Sheets[wb.SheetNames[0]]);
    expect(rows.map((r) => [r.Tipo, r['Estación de cocina']])).toEqual([
      ['físico', ''],
      ['preparado', 'Parrilla'],
      ['preparado', ''],
      ['preparado', 'Antigua'],
      ['preparado', 'postres'],
      ['servicio', ''],
    ]);

    const preview = await analyze(buffer);
    expect(preview.with_errors).toBe(0);
    expect(preview.type_summary).toEqual({ physical: 1, prepared: 4, service: 1 });
    const all = preview.products.flatMap((p) => codes(p.warnings));
    expect(all).not.toContain('PRODUCT_TYPE_CHANGE');
    expect(all).not.toContain('KITCHEN_STATION_ONLY_PREPARED');

    expect((await load(buffer)).failed).toBe(0);
    for (const [id, dto] of productsService.update.mock.calls) {
      expect(dto.product_type).toBe(db.find((p) => p.id === id).product_type);
      expect(dto).not.toHaveProperty('kds_id');
    }
  });

  it('la fila-variante ignora «Tipo»: no bloquea a su producto', async () => {
    const buffer = csv(
      'Nombre,SKU,Precio Venta,Tipo,SKU Padre,Atributo 1,Valor 1',
      'A,A-1,1000,físico,,,',
      ',A-1-R,,variante,A-1,Color,Rojo',
    );
    expect((await analyze(buffer)).with_errors).toBe(0);
  });

  it('el importador asistido usa la misma regla de «Tipo» que la carga', async () => {
    const handler = new ProductsBulkImportHandler(
      prisma,
      service,
      new BulkColumnMapperService(),
    );
    const mapped = ['Plato', 'bebida'].map((product_type, i) => ({
      name: `P${i}`,
      sku: `P-${i}`,
      base_price: '1000',
      product_type,
    }));
    const out = await handler.dryRun({
      store_id: STORE,
      raw_rows: mapped.map((m, i) => ({ row_number: i + 2, raw: m, mapped: m })),
      headers: [],
      mapped_columns: [],
      unmapped_with_data: [],
      missing_required: [],
      untrusted_warnings: [],
      input: {
        entity: 'products',
        mode: 'create',
        uniqueness_rule: 'reject',
        orphan_variant_policy: 'ask',
      },
    } as any);
    expect(out.rows.map((r) => r.action)).toEqual(['create', 'error']);
    expect(codes(out.issues)).toEqual(['UNKNOWN_PRODUCT_TYPE']);
  });

  describe('tienda que no es restaurante', () => {
    beforeEach(() => {
      industries = ['retail'];
    });

    it('«preparado» es error, salvo en un producto que ya lo es', async () => {
      db = [product({ id: 1, name: 'A', sku: 'A-1', product_type: 'prepared' })];
      const buffer = csv(H, 'A,A-1,1000,preparado,,', 'B,B-1,1000,preparado,,');
      const preview = await analyze(buffer);
      expect(preview.products[0].errors).toEqual([]);
      expect(codes(preview.products[1].errors)).toEqual([
        'PREPARED_REQUIRES_RESTAURANT',
      ]);
      expect(await load(buffer)).toMatchObject({ successful: 1, failed: 1 });
    });

    it('la plantilla no trae ejemplo de plato; la de restaurante sí y se carga tal cual', async () => {
      const types = (buffer: Buffer) =>
        (service.parseFile(buffer) as any[]).map((r) => r.product_type);
      expect(types(await service.generateExcelTemplate('products'))).not.toContain(
        'prepared',
      );
      industries = ['restaurant'];
      const template = await service.generateExcelTemplate('products');
      expect(types(template)).toContain('prepared');
      expect((await analyze(template)).with_errors).toBe(0);
    });
  });
});
