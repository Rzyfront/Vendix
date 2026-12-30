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
  let settings: any;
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
    settings = null;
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
      stores: { findUnique: jest.fn(async () => ({ industries, store_settings: { settings } })) },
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

  it('la estación en un servicio se avisa y se ignora', async () => {
    const buffer = csv(H, 'A,A-1,1000,servicio,Parrilla,');
    expect(codes((await analyze(buffer)).products[0].warnings)).toContain(
      'KITCHEN_STATION_ONLY_PREPARED',
    );
    await load(buffer);
    expect(productsService.create.mock.calls[0][0].kds_id).toBeUndefined();
  });

  it('QUI-1278: «Entrega por KDS» Sí con estación en un físico se carga; «No» descarta la estación', async () => {
    const HD = 'Nombre,SKU,Precio Venta,Tipo,Estación de cocina,Entrega por KDS';
    const buffer = csv(HD, 'Agua,AG-1,3000,físico,Parrilla,Sí', 'Gaseosa,GA-1,4000,físico,Parrilla,No');
    const preview = await analyze(buffer);
    expect(codes(preview.products[0].warnings)).not.toContain('KITCHEN_STATION_ONLY_PREPARED');
    expect(codes(preview.products[1].warnings)).toContain('KITCHEN_STATION_ONLY_PREPARED');
    await load(buffer);
    const [water, soda] = productsService.create.mock.calls.map((c: any[]) => c[0]);
    expect(water).toMatchObject({ kds_delivery: true, kds_id: 10 });
    expect(soda.kds_delivery).toBe(false);
    expect(soda.kds_id).toBeUndefined();
  });

  it('QUI-1518: con KDS en «No», un producto elegido para la comanda conserva la estación de la fila', async () => {
    db = [product({ id: 1, name: 'Agua', sku: 'AG-1', product_type: 'physical', kds_delivery: false, paper_delivery: true })];
    const buffer = csv(H, 'Agua,AG-1,3000,físico,Parrilla,');
    expect(codes((await analyze(buffer)).products[0].warnings)).not.toContain('KITCHEN_STATION_ONLY_PREPARED');
    await load(buffer);
    expect(productsService.update.mock.calls[0][1]).toMatchObject({ kds_id: 10 });
  });

  it.each([
    ['hybrid', 'all', null, true],
    ['hybrid', 'all', false, false],
    ['hybrid', 'selected', null, false],
    ['virtual', 'all', null, false],
  ])(
    'QUI-1518: KDS «No» en %s con la comanda en %s y el producto en %s: ¿usa la estación? %s',
    async (kitchen_mode, paper_delivery_mode, paper_delivery, applies) => {
      settings = { restaurant: { kitchen_mode, paper_delivery_mode } };
      db = [product({ id: 1, name: 'Agua', sku: 'AG-1', product_type: 'physical', kds_delivery: false, paper_delivery })];
      const buffer = csv(H, 'Agua,AG-1,3000,físico,Parrilla,');
      expect(codes((await analyze(buffer)).products[0].warnings).includes('KITCHEN_STATION_ONLY_PREPARED')).toBe(!applies);
      await load(buffer);
      expect(productsService.update.mock.calls[0][1].kds_id).toBe(applies ? 10 : undefined);

      db[0].kds_id = 10;
      const wb = XLSX.read(await service.exportCurrentProductsAsTemplate(), { type: 'buffer' });
      const [row] = XLSX.utils.sheet_to_json<any>(wb.Sheets[wb.SheetNames[0]]);
      expect(row['Estación de cocina']).toBe(applies ? 'Parrilla' : '');
    },
  );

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

  describe('control de inventario de un plato', () => {
    const HT = 'Nombre,SKU,Precio Venta,Tipo,Controla Inventario';

    it('plato nuevo con la celda vacía o sin la columna: sin control, igual en vista previa y carga', async () => {
      for (const buffer of [
        csv(HT, 'A,A-1,1000,preparado,'),
        csv('Nombre,SKU,Precio Venta,Tipo', 'A,A-1,1000,preparado'),
      ]) {
        productsService.create.mockClear();
        const [row] = (await analyze(buffer)).products;
        expect(row.track_inventory).toBe(false);
        expect(codes(row.warnings)).not.toContain('PREPARED_TRACKS_INVENTORY');
        await load(buffer);
        expect(productsService.create.mock.calls[0][0].track_inventory).toBe(
          false,
        );
      }
    });

    it('un «sí» explícito se respeta con aviso; un «no» no avisa', async () => {
      const buffer = csv(HT, 'A,A-1,1000,preparado,sí', 'B,B-1,1000,preparado,no');
      const preview = await analyze(buffer);
      expect(preview.products.map((p) => p.track_inventory)).toEqual([true, false]);
      expect(codes(preview.products[0].warnings)).toContain(
        'PREPARED_TRACKS_INVENTORY',
      );
      expect(codes(preview.products[1].warnings)).not.toContain(
        'PREPARED_TRACKS_INVENTORY',
      );
      const result = await load(buffer);
      expect(result.results[0].message).toContain('«Agotado»');
      expect(
        productsService.create.mock.calls.map((c: any[]) => c[0].track_inventory),
      ).toEqual([true, false]);
    });

    it('en un producto existente la celda vacía no toca el control', async () => {
      db = [
        product({ id: 1, name: 'A', sku: 'A-1', product_type: 'prepared' }),
        product({ id: 2, name: 'B', sku: 'B-1', product_type: 'physical' }),
      ];
      const buffer = csv(HT, 'A,A-1,1000,,', 'B,B-1,1000,preparado,');
      expect((await load(buffer)).failed).toBe(0);
      for (const [, dto] of productsService.update.mock.calls) {
        expect(dto).not.toHaveProperty('track_inventory');
      }
    });

    it('físicos y servicios nuevos conservan su valor por defecto', async () => {
      const buffer = csv(HT, 'A,A-1,1000,físico,', 'B,B-1,1000,servicio,', 'C,C-1,1000,,');
      expect(
        (await analyze(buffer)).products.map((p) => p.track_inventory),
      ).toEqual([true, false, true]);
      await load(buffer);
      expect(
        productsService.create.mock.calls.map((c: any[]) => c[0].track_inventory),
      ).toEqual([true, false, true]);
    });
  });

  it('una variante sin padre no arrastra «Tipo» ni estación', async () => {
    db = [product({ id: 1, name: 'A', sku: 'A-1', product_type: 'prepared' })];
    const preview = await analyze(
      csv(
        'Nombre,SKU,Precio Venta,Tipo,Estación de cocina,SKU Padre',
        'A,A-1,1000,físico,Parrilla,NO-EXISTE',
      ),
    );
    expect(codes(preview.products[0].errors)).toEqual(['VARIANT_PARENT_NOT_FOUND']);
    expect(codes(preview.products[0].warnings)).not.toContain('PRODUCT_TYPE_CHANGE');
    // Se rechaza: no cuenta en el resumen.
    expect(preview.type_summary).toEqual({ physical: 0, prepared: 0, service: 0 });
  });

  describe('SKU repetido en el archivo: la segunda fila parte de lo que deja la primera', () => {
    const HD = 'Nombre,SKU,Precio Venta,Tipo,Estación de cocina,Controla Inventario';

    it('físico y luego preparado: avisa el cambio y conserva el control', async () => {
      const buffer = csv(HD, 'A,A-1,1000,físico,,', 'A,A-1,1000,preparado,,');
      const [, second] = (await analyze(buffer)).products;
      expect(second).toMatchObject({
        product_type: 'prepared',
        previous_product_type: 'physical',
        track_inventory: true,
      });
      expect(codes(second.warnings)).toEqual(
        expect.arrayContaining([
          'DUPLICATE_SKU_IN_BATCH',
          'PRODUCT_TYPE_CHANGE',
          'PREPARED_WITHOUT_RECIPE',
        ]),
      );

      // La carga encuentra en la segunda fila el producto que creó la primera.
      productsService.create.mockImplementation(async (dto: any) => {
        db.push(product({ id: 99, ...dto }));
        return { id: 99, ...dto };
      });
      expect((await load(buffer)).failed).toBe(0);
      expect(productsService.create.mock.calls[0][0].track_inventory).toBe(true);
      const dto = productsService.update.mock.calls[0][1];
      expect(dto.product_type).toBe('prepared');
      expect(dto).not.toHaveProperty('track_inventory');
    });

    it('preparado y luego «Tipo» vacío: sigue siendo plato sin control', async () => {
      const buffer = csv(HD, 'A,A-1,1000,preparado,Parrilla,', 'A,A-1,1000,,,');
      const [, second] = (await analyze(buffer)).products;
      expect(second).toMatchObject({
        product_type: 'prepared',
        track_inventory: false,
      });
      expect(codes(second.warnings)).not.toContain('PRODUCT_TYPE_CHANGE');
    });

    it('una primera fila con error no cuenta', async () => {
      const buffer = csv(HD, 'A,A-1,1000,plato,Sushi,', 'A,A-1,1000,físico,,');
      const [first, second] = (await analyze(buffer)).products;
      expect(first.status).toBe('error');
      expect(codes(second.warnings)).not.toContain('PRODUCT_TYPE_CHANGE');
    });
  });

  it('una fila rechazada por su estación no crea marca ni categorías', async () => {
    const brand = jest.spyOn(service as any, 'findOrCreateBrand').mockResolvedValue(1);
    const category = jest
      .spyOn(service as any, 'findOrCreateCategory')
      .mockResolvedValue(1);
    const header = 'Nombre,SKU,Precio Venta,Tipo,Estación de cocina,Marca,Categorías';
    expect(
      (await load(csv(header, 'A,A-1,1000,plato,Sushi,Nueva,Nueva'))).failed,
    ).toBe(1);
    expect(brand).not.toHaveBeenCalled();
    expect(category).not.toHaveBeenCalled();
    await load(csv(header, 'A,A-1,1000,plato,Parrilla,Nueva,Nueva'));
    expect(brand).toHaveBeenCalledTimes(1);
    expect(category).toHaveBeenCalledTimes(1);
  });

  it('un tipo que la plantilla no conoce se exporta vacío y se conserva al recargar', async () => {
    db = [product({ id: 1, name: 'A', sku: 'A-1', product_type: 'manufactured' })];
    const buffer = await service.exportCurrentProductsAsTemplate();
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const [row] = XLSX.utils.sheet_to_json<any>(wb.Sheets[wb.SheetNames[0]]);
    expect(row.Tipo).toBe('');

    const preview = await analyze(buffer);
    expect(preview.products[0].product_type).toBeNull();
    expect(preview.type_summary).toEqual({ physical: 0, prepared: 0, service: 0 });
    expect((await load(buffer)).failed).toBe(0);
    expect(productsService.update.mock.calls[0][1]).not.toHaveProperty(
      'product_type',
    );
  });

  describe('importador asistido: valida con la misma regla de la carga', () => {
    const mapper = new BulkColumnMapperService();
    const dryRun = (rows: Record<string, string>[], mode = 'create') =>
      new ProductsBulkImportHandler(prisma, service, mapper).dryRun({
        store_id: STORE,
        raw_rows: rows.map((m, i) => {
          const mapped = { name: `P${i}`, sku: `P-${i}`, base_price: '1000', ...m };
          return { row_number: i + 2, raw: mapped, mapped };
        }),
        headers: [],
        mapped_columns: [],
        unmapped_with_data: [],
        missing_required: [],
        untrusted_warnings: [],
        input: {
          entity: 'products',
          mode,
          uniqueness_rule: 'reject',
          orphan_variant_policy: 'ask',
        },
      } as any);
    const apply = (out: any) =>
      service.uploadProducts(
        { products: out.rows.map((r: any) => ({ ...r.data })) } as any,
        user,
        { initialLoad: true, allowVariantStock: true },
      );

    it('marca el tipo desconocido', async () => {
      const out = await dryRun([{ product_type: 'Plato' }, { product_type: 'bebida' }]);
      expect(out.rows.map((r) => r.action)).toEqual(['create', 'error']);
      expect(codes(out.issues)).toEqual(['UNKNOWN_PRODUCT_TYPE']);
    });

    it('escenario A: fuera de restaurante «preparado» es error, salvo si ya lo es', async () => {
      industries = ['retail'];
      db = [product({ id: 1, name: 'P0', sku: 'P-0', product_type: 'prepared' })];
      const out = await dryRun(
        [{ product_type: 'preparado' }, { product_type: 'preparado' }],
        'upsert',
      );
      expect(out.rows.map((r) => r.action)).toEqual(['update', 'error']);
      expect(codes(out.issues)).toEqual(['PREPARED_REQUIRES_RESTAURANT']);
      expect(await apply(out)).toMatchObject({ successful: 1, failed: 1 });
      expect(prisma.stores.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: STORE } }),
      );
    });

    it.each(['upsert', 'update'])(
      'escenario B (%s): avisa el cambio de tipo; con la celda vacía no cambia nada',
      async (mode) => {
        db = [
          product({ id: 1, name: 'P0', sku: 'P-0', product_type: 'prepared', kds_id: 10 }),
          product({ id: 2, name: 'P1', sku: 'P-1', product_type: 'prepared', kds_id: 10 }),
        ];
        const out = await dryRun([{ product_type: 'físico' }, {}], mode);
        expect(out.rows.map((r) => r.action)).toEqual(['update', 'update']);
        expect(out.issues).toEqual([
          expect.objectContaining({
            row: 2,
            severity: 'warning',
            code: 'PRODUCT_TYPE_CHANGE',
            message: expect.stringContaining('de «preparado» a «físico»'),
          }),
        ]);
        await apply(out);
        const dto = productsService.update.mock.calls[1][1];
        expect(dto).not.toHaveProperty('product_type');
        expect(dto).not.toHaveProperty('kds_id');
      },
    );

    it('escenario C: la cantidad de un plato avisa y no pide confirmar la carga inicial', async () => {
      db = [product({ id: 1, name: 'P0', sku: 'P-0', product_type: 'prepared' })];
      // Uno por el tipo guardado y otro por el archivo.
      const rows: Record<string, string>[] = [
        { stock_quantity: '5' },
        { stock_quantity: '7', product_type: 'plato' },
      ];
      const out = await dryRun(rows, 'upsert');
      expect(codes(out.issues)).toEqual([
        'INITIAL_QUANTITY_NOT_FOR_PREPARED',
        'INITIAL_QUANTITY_NOT_FOR_PREPARED',
      ]);
      expect(out.initial_load_requires_ack).toBe(false);
      expect((await apply(out)).failed).toBe(0);
      expect(adjustments.createAdjustment).not.toHaveBeenCalled();

      const physical = await dryRun([...rows, { stock_quantity: '1' }], 'upsert');
      expect(physical.initial_load_requires_ack).toBe(true);
    });

    it('las existencias de las variantes de un plato avisan y no piden confirmación', async () => {
      const variants = [
        { name: 'Pizza', sku: 'Z-1', variant_size: 'S', stock_quantity: '3' },
        { name: 'Pizza', sku: 'Z-2', variant_size: 'M', stock_quantity: '4' },
      ];
      const dish = await dryRun(variants.map((v) => ({ ...v, product_type: 'plato' })));
      expect(codes(dish.issues)).toEqual(['VARIANT_STOCK_NOT_TRACKED']);
      expect(dish.variants_summary).toMatchObject({ variants_with_stock: 0 });
      expect(dish.initial_load_requires_ack).toBe(false);

      const physical = await dryRun(variants);
      expect(physical.variants_summary).toMatchObject({ variants_with_stock: 2 });
      expect(physical.initial_load_requires_ack).toBe(true);
    });

    describe('qué encabezado es «Tipo»', () => {
      const map = (headers: string[], row: Record<string, string> = {}) =>
        mapper.mapHeaders('products', headers, [row]);

      it.each(['Tipo', 'TIPO', 'Tipo producto', 'Tipo de producto', 'Tipo de artículo', 'Product type'])(
        '«%s» sí',
        (header) => {
          const { headerToField } = map(['Nombre', 'Precio', header]);
          expect(headerToField.get(header)).toBe('product_type');
        },
      );

      it('«Tipo de IVA» sin «Tipo» va a impuestos y las filas se pueden cargar', async () => {
        const row = { Nombre: 'A', Código: 'A-1', Precio: '1000', 'Tipo de IVA': '19%' };
        const { headerToField } = map(Object.keys(row), row);
        expect([...headerToField.values()]).not.toContain('product_type');
        expect(headerToField.get('Tipo de IVA')).toBe('tax_category_names');
        const out = await dryRun([mapper.applyMappingToRow(row, headerToField)]);
        expect(out.rows.map((r) => r.action)).toEqual(['create']);
      });

      it.each(['Detal', '1'])(
        '«Tipo de precio» («%s») sin «Tipo» queda sin asociar, tampoco como existencias',
        async (value) => {
          const row = { Nombre: 'A', Código: 'A-1', Precio: '1000', 'Tipo de precio': value };
          const { headerToField, unmapped_with_data } = map(Object.keys(row), row);
          expect(headerToField.has('Tipo de precio')).toBe(false);
          expect(unmapped_with_data).toEqual(['Tipo de precio']);
          const out = await dryRun([mapper.applyMappingToRow(row, headerToField)]);
          expect(out.rows.map((r) => r.action)).toEqual(['create']);
        },
      );

      it('con «Tipo» real las demás no lo desplazan y un texto desconocido sigue siendo error', async () => {
        const row = {
          'Tipo de precio': 'Detal',
          'Tipo de IVA': '19%',
          Tipo: 'bebida',
          Nombre: 'A',
          Código: 'A-1',
          Precio: '1000',
        };
        const { headerToField } = map(Object.keys(row), row);
        expect(headerToField.get('Tipo')).toBe('product_type');
        expect(headerToField.get('Tipo de IVA')).toBe('tax_category_names');
        expect(headerToField.has('Tipo de precio')).toBe(false);
        const out = await dryRun([mapper.applyMappingToRow(row, headerToField)]);
        expect(codes(out.issues)).toEqual(['UNKNOWN_PRODUCT_TYPE']);
      });

      it('la persona puede asociar a mano otra columna como «Tipo»', () => {
        const { headerToField } = mapper.mapHeaders(
          'products',
          ['Nombre', 'Precio', 'Tipo de carta'],
          [],
          { 'Tipo de carta': 'product_type' },
        );
        expect(headerToField.get('Tipo de carta')).toBe('product_type');
      });

      it('«Estación» o «Tiempo de preparación» no se toman como estación de cocina', () => {
        const { headerToField } = map(['Nombre', 'Precio', 'Estación', 'Tiempo de preparación']);
        expect([...headerToField.values()]).not.toContain('kitchen_station');
      });
    });

    it.each(['-', '--', 'NULL'])(
      '«%s» se lee como en la plantilla: sin tipo, y quita la estación',
      async (mark) => {
        db = [
          product({ id: 1, name: 'P0', sku: 'P-0', product_type: 'prepared', kds_id: 10 }),
        ];
        const out = await dryRun(
          [{ product_type: mark, kitchen_station: mark, track_inventory: mark }],
          'upsert',
        );
        expect(out.rows.map((r) => r.action)).toEqual(['update']);
        expect(out.issues).toEqual([]);
        await apply(out);
        const dto = productsService.update.mock.calls[0][1];
        expect(dto).not.toHaveProperty('product_type');
        expect(dto).not.toHaveProperty('track_inventory');
        expect(dto.kds_id).toBeNull();
      },
    );

    it.each(['x', 'verdadero'])(
      '«%s» en «Controla Inventario» de un plato nuevo es «sí», con aviso',
      async (yes) => {
        const out = await dryRun([{ product_type: 'plato', track_inventory: yes }]);
        expect(codes(out.issues)).toEqual(['PREPARED_TRACKS_INVENTORY']);
        await apply(out);
        expect(productsService.create.mock.calls[0][0].track_inventory).toBe(true);
      },
    );

    it('reconoce «Estación de cocina» y la resuelve con la misma regla', async () => {
      const { headerToField, unmapped_with_data } = mapper.mapHeaders(
        'products',
        ['Nombre', 'SKU', 'Precio Venta', 'Tipo', 'Estación de cocina'],
        [{ 'Estación de cocina': 'Parrilla' }],
      );
      expect(headerToField.get('Estación de cocina')).toBe('kitchen_station');
      expect(unmapped_with_data).toEqual([]);

      const out = await dryRun([
        { product_type: 'plato', kitchen_station: 'parrilla' },
        { product_type: 'plato', kitchen_station: 'Sushi' },
      ]);
      expect(out.rows.map((r) => r.action)).toEqual(['create', 'error']);
      expect(codes(out.issues)).toEqual(['KITCHEN_STATION_NOT_FOUND']);
      await apply(out);
      expect(productsService.create).toHaveBeenCalledTimes(1);
      expect(productsService.create.mock.calls[0][0]).toMatchObject({
        kds_id: 10,
        track_inventory: false,
      });
    });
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
