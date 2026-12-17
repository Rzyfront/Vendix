import { RequestContextService } from '@common/context/request-context.service';
import { BulkColumnMapperService } from './services/bulk-column-mapper.service';
import { BulkImportSessionService } from './services/bulk-import-session.service';
import { BulkImportService } from './services/bulk-import.service';
import { SuppliersBulkImportHandler } from './handlers/suppliers-bulk-import.handler';
import { MenuItemsBulkImportHandler } from './handlers/menu-items-bulk-import.handler';
import { RecipesBulkImportHandler } from './handlers/recipes-bulk-import.handler';
import { ServicesBulkImportHandler } from './handlers/services-bulk-import.handler';
import { CustomersBulkImportHandler } from './handlers/customers-bulk-import.handler';

function createMockRedis() {
  const store = new Map<string, string>();
  return {
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string, ...args: any[]) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, v);
      return 'OK';
    }),
    del: jest.fn(async (k: string) => {
      store.delete(k);
      return 1;
    }),
    eval: jest.fn(
      async (script: string, _keys: number, key: string, token: string) => {
        if (store.get(key) !== token) return 0;
        if (script.includes("'del'")) store.delete(key);
        return 1;
      },
    ),
  };
}

const ALL_PERMISSIONS = [
  'store:inventory:suppliers:create',
  'store:menus:update',
  'store:menus:create',
  'store:recipes:create',
  'store:products:create',
  'store:reservations:update',
  'store:customers:create',
];

function runWithContext<T>(
  fn: () => Promise<T>,
  permissions: string[] = ALL_PERMISSIONS,
): Promise<T> {
  return RequestContextService.asyncLocalStorage.run(
    {
      store_id: 10,
      organization_id: 1,
      user_id: 7,
      permissions,
    } as any,
    fn,
  );
}

describe('BulkImport F2 entity handlers — 500-row batches & per-row rejections', () => {
  let service: BulkImportService;
  let prisma: any;
  let suppliersSvc: any;
  let menusSvc: any;
  let menuSectionsSvc: any;
  let productsSvc: any;
  let recipesSvc: any;
  let servicePlansSvc: any;
  let serviceStationsSvc: any;
  let customersBulkSvc: any;

  beforeEach(() => {
    const redis = createMockRedis();
    const mapper = new BulkColumnMapperService();
    const sessions = new BulkImportSessionService(redis as any);
    const attachments = { read: jest.fn() };
    const bulkUploadLogs = {
      describeFile: jest.fn().mockResolvedValue({ duplicate_of: null }),
      trackSessionPage: jest.fn().mockResolvedValue(undefined),
    };

    prisma = {
      withoutScope: jest.fn(),
      menus: { findMany: jest.fn().mockResolvedValue([]) },
      products: { findMany: jest.fn().mockResolvedValue([]) },
      recipes: { findMany: jest.fn().mockResolvedValue([]) },
      service_stations: { findMany: jest.fn().mockResolvedValue([]) },
      data_collection_templates: {
        findMany: jest.fn().mockResolvedValue([{ id: 3, name: 'Recepción General' }]),
      },
    };
    prisma.withoutScope.mockReturnValue({
      suppliers: { findMany: jest.fn().mockResolvedValue([]) },
      users: { findMany: jest.fn().mockResolvedValue([]) },
    });

    suppliersSvc = {
      create: jest.fn(async (dto: any) => ({ id: 100, ...dto })),
      update: jest.fn(async (id: number, dto: any) => ({ id, ...dto })),
    };
    menusSvc = {
      create: jest.fn(async (dto: any) => ({ id: 20, ...dto })),
    };
    menuSectionsSvc = {
      createSection: jest.fn(async (_menuId: number, dto: any) => ({ id: 30, ...dto })),
      addItem: jest.fn(async (_m: number, _s: number, dto: any) => ({ id: 40, ...dto })),
    };
    productsSvc = {
      create: jest.fn(async (dto: any) => ({ id: 50, ...dto })),
      update: jest.fn(async (id: number, dto: any) => ({ id, ...dto })),
    };
    recipesSvc = {
      create: jest.fn(async (dto: any) => ({ id: 60, ...dto })),
      replaceItems: jest.fn(async () => ({ ok: true })),
      update: jest.fn(async (id: number, dto: any) => ({ id, ...dto })),
    };
    servicePlansSvc = {
      createDeparture: jest.fn(async () => ({ id: 70 })),
    };
    serviceStationsSvc = {
      create: jest.fn(async (dto: any) => ({ id: 80, ...dto })),
      update: jest.fn(async (id: number, dto: any) => ({ id, ...dto })),
    };
    customersBulkSvc = {
      uploadCustomers: jest.fn(async ({ customers }: { customers: any[] }) => ({
        success: true,
        total_processed: customers.length,
        successful: customers.length,
        failed: 0,
        results: customers.map((c, idx) => ({
          customer: { id: 2000 + idx },
          status: 'success',
          message: 'Cliente creado',
        })),
      })),
    };

    service = new BulkImportService(
      mapper,
      sessions,
      attachments as any,
      bulkUploadLogs as any,
    );
    service.registerHandler(
      new SuppliersBulkImportHandler(prisma, suppliersSvc, mapper),
    );
    service.registerHandler(
      new MenuItemsBulkImportHandler(
        prisma,
        menusSvc,
        menuSectionsSvc,
        productsSvc,
        mapper,
      ),
    );
    service.registerHandler(
      new RecipesBulkImportHandler(prisma, recipesSvc, mapper),
    );
    service.registerHandler(
      new ServicesBulkImportHandler(
        prisma,
        productsSvc,
        servicePlansSvc,
        serviceStationsSvc,
        mapper,
      ),
    );
    service.registerHandler(
      new CustomersBulkImportHandler(prisma, customersBulkSvc, mapper),
    );
  });

  it('Proveedores: valida y aplica lote completo de 500 proveedores y rechaza filas inválidas', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({
      Proveedor: `Distribuidora ${i + 1}`,
      Codigo: `PROV-${i + 1}`,
      Correo: `contacto${i + 1}@proveedor.co`,
      Ciudad: 'Medellín',
      Direccion: `Calle ${i + 1} # 10-20`,
    }));

    await runWithContext(async () => {
      const dry = await service.dryRun('suppliers', { rows });
      expect(dry.summary.valid_rows).toBe(500);
      expect(dry.summary.invalid_rows).toBe(0);
      expect(dry.apply_endpoint).toBe('store/bulk-import/suppliers/apply');

      const applyRes = await service.apply('suppliers', 'store/bulk-import/suppliers/apply', {
        session_id: dry.session_id,
      });
      expect(applyRes.created).toBe(500);
      expect(applyRes.failed).toBe(0);
      expect(suppliersSvc.create).toHaveBeenCalledTimes(500);

      // Invalid supplier row (missing code + bad email)
      const badDry = await service.dryRun('suppliers', {
        rows: [{ Proveedor: 'Sin Codigo', Codigo: '', Correo: 'invalido' }],
      });
      expect(badDry.summary.invalid_rows).toBe(1);
      expect(badDry.issues.map((i) => i.code)).toEqual(
        expect.arrayContaining(['CODE_REQUIRED', 'INVALID_EMAIL']),
      );
    });
  });

  it('Platos y secciones (menu_items): valida naturaleza de venta, rechaza insumos puros y aplica 500 filas', async () => {
    const existingProducts = Array.from({ length: 500 }, (_, i) => ({
      id: i + 1,
      name: `Plato ${i + 1}`,
      sku: `PLATO-${i + 1}`,
      usage_nature: 'sale',
      is_ingredient: false,
      is_sellable: true,
      lodging_unit_type: null,
    }));
    existingProducts.push({
      id: 9999,
      name: 'Harina Granel',
      sku: 'INS-1',
      usage_nature: 'ingredient',
      is_ingredient: true,
      is_sellable: false,
      lodging_unit_type: null,
    });
    prisma.products.findMany.mockResolvedValue(existingProducts);

    await runWithContext(async () => {
      const rows = Array.from({ length: 500 }, (_, i) => ({
        Menu: 'Carta Principal',
        Seccion: i < 250 ? 'Entradas' : 'Fuertes',
        SKU: `PLATO-${i + 1}`,
      }));

      const dry = await service.dryRun('menu_items', { rows });
      expect(dry.summary.valid_rows).toBe(500);
      const applyRes = await service.apply('menu_items', 'store/bulk-import/menu-items/apply', {
        session_id: dry.session_id,
      });
      expect(applyRes.created).toBe(500);
      expect(menusSvc.create).toHaveBeenCalledTimes(1);
      expect(menuSectionsSvc.createSection).toHaveBeenCalledTimes(2);
      expect(menuSectionsSvc.addItem).toHaveBeenCalledTimes(500);

      // Pure ingredient rejected
      const badDry = await service.dryRun('menu_items', {
        rows: [{ Menu: 'Carta', Seccion: 'Entradas', SKU: 'INS-1' }],
      });
      expect(badDry.summary.invalid_rows).toBe(1);
      expect(badDry.issues[0].code).toBe('MENU_ITEM_NOT_SALE_NATURE');
    });
  });

  it('Recetas: agrupa ingredientes por plato, detecta ciclos BOM y aplica via RecipesService', async () => {
    prisma.products.findMany.mockResolvedValue([
      { id: 1, name: 'Hamburguesa Clásica', sku: 'HAMB-1', product_variants: [] },
      { id: 2, name: 'Carne Molida', sku: 'INS-CARNE', product_variants: [] },
      { id: 3, name: 'Pan Brioche', sku: 'INS-PAN', product_variants: [] },
      {
        id: 4,
        name: 'Queso con Variantes',
        sku: 'INS-QUESO',
        product_variants: [{ id: 11, sku: 'Q-1', name: '250g' }],
      },
    ]);

    await runWithContext(async () => {
      const dry = await service.dryRun('recipes', {
        rows: [
          {
            'SKU Plato': 'HAMB-1',
            'SKU Ingrediente': 'INS-CARNE',
            Cantidad: '0.18',
            Rendimiento: '1',
            'Unidad Rendimiento': 'unidad',
          },
          {
            'SKU Plato': 'HAMB-1',
            'SKU Ingrediente': 'INS-PAN',
            Cantidad: '1',
          },
        ],
      });
      expect(dry.summary.valid_rows).toBe(1);
      expect((dry.rows[0].data.items as any[]).length).toBe(2);

      const applyRes = await service.apply('recipes', 'store/bulk-import/recipes/apply', {
        session_id: dry.session_id,
      });
      expect(applyRes.created).toBe(1);
      expect(recipesSvc.create).toHaveBeenCalledTimes(1);
      expect(recipesSvc.replaceItems).toHaveBeenCalledTimes(1);

      // Rejects component with variants and circular BOM
      const badDry = await service.dryRun('recipes', {
        rows: [
          { 'SKU Plato': 'HAMB-1', 'SKU Ingrediente': 'INS-QUESO', Cantidad: '1' },
          { 'SKU Plato': 'INS-CARNE', 'SKU Ingrediente': 'INS-PAN', Cantidad: '1' },
          { 'SKU Plato': 'INS-PAN', 'SKU Ingrediente': 'INS-CARNE', Cantidad: '1' },
        ],
      });
      expect(badDry.issues.map((i) => i.code)).toEqual(
        expect.arrayContaining([
          'RECIPE_COMPONENT_HAS_VARIANTS',
          'RECIPE_CYCLE_DETECTED',
        ]),
      );
    });
  });

  it('Servicios: separa planes (store/bulk-import/services/apply) y estaciones (store/bulk-import/service-stations/apply) con 500 filas', async () => {
    await runWithContext(async () => {
      // 500 service plans
      const planRows = Array.from({ length: 500 }, (_, i) => ({
        Nombre: `Plan Turístico ${i + 1}`,
        Precio: '350000',
        Dias: '3',
        Noches: '2',
        'Minimo Personas': '2',
        'Maximo Personas': '10',
      }));
      const dryPlans = await service.dryRun('services', { rows: planRows });
      expect(dryPlans.apply_endpoint).toBe('store/bulk-import/services/apply');
      expect(dryPlans.summary.valid_rows).toBe(500);
      const applyPlans = await service.apply('services', 'store/bulk-import/services/apply', {
        session_id: dryPlans.session_id,
      });
      expect(applyPlans.created).toBe(500);

      // Service stations route to service-stations/apply and enforce rental block pair
      const dryStations = await service.dryRun('services', {
        service_kind: 'station',
        rows: [
          {
            Nombre: 'Bahía 1',
            'Tipo Estacion': 'carro',
            'Bloque Minutos': '60',
            'Precio Bloque': '25000',
          },
          {
            Nombre: 'Bahía Incompleta',
            'Tipo Estacion': 'carro',
            'Bloque Minutos': '60',
            'Precio Bloque': '',
          },
        ],
      });
      expect(dryStations.apply_endpoint).toBe(
        'store/bulk-import/service-stations/apply',
      );
      expect(dryStations.summary.valid_rows).toBe(1);
      expect(dryStations.summary.invalid_rows).toBe(1);
      expect(dryStations.issues[0].code).toBe('RENTAL_BLOCK_PAIR_REQUIRED');
    });
  });

  it('Clientes: valida y aplica lote de 500 clientes via CustomersBulkService', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({
      Nombre: `Cliente${i + 1}`,
      Apellido: 'Prueba',
      Documento: String(10000000 + i),
      'Tipo Documento': 'CC',
      Correo: `cliente${i + 1}@example.com`,
    }));

    await runWithContext(async () => {
      const dry = await service.dryRun('customers', { rows });
      expect(dry.summary.valid_rows).toBe(500);
      const applyRes = await service.apply('customers', 'store/bulk-import/customers/apply', {
        session_id: dry.session_id,
      });
      expect(applyRes.created).toBe(500);
      // 500 rows chunked in 5 calls of 100
      expect(customersBulkSvc.uploadCustomers).toHaveBeenCalledTimes(5);
    });
  });

  it('Clientes: la cédula se valida en la tienda y el correo en la organización (QUI-1265)', async () => {
    type Saved = { email: string | null; doc: string; store: number; state: string; role: string };
    const saved: Saved[] = [
      { email: 'ana@x.co', doc: '11111111', store: 999, state: 'active', role: 'customer' },
      { email: null, doc: '22222222', store: 10, state: 'active', role: 'customer' },
      { email: null, doc: '33333333', store: 10, state: 'archived', role: 'customer' },
      { email: null, doc: '44444444', store: 10, state: 'active', role: 'employee' },
    ];
    // Filtra de verdad por tienda, estado y rol.
    const findMany = jest.fn(async ({ where }: any) =>
      saved
        .filter(
          (u) =>
            (!where.store_users || u.store === where.store_users.some.store_id) &&
            (!where.state || u.state !== where.state.not) &&
            (!where.user_roles || u.role === where.user_roles.some.roles.name),
        )
        .map((u) => ({ email: u.email, document_type: 'CC', document_number: u.doc })),
    );
    prisma.withoutScope.mockReturnValue({ users: { findMany } });
    const row = (doc: string, email = '') => ({
      Nombre: 'Luis', Apellido: 'Gómez', Documento: doc, 'Tipo Documento': 'CC', Correo: email,
    });

    await runWithContext(async () => {
      const dry = await service.dryRun('customers', {
        rows: [row('11111111'), row('22222222'), row('33333333'), row('44444444'), row('55555555', 'ana@x.co')],
      });
      expect(
        dry.issues.filter((i) => i.severity === 'error').map((i) => [i.row, i.code]),
      ).toEqual([
        [expect.any(Number), 'DOCUMENT_ALREADY_EXISTS'],
        [expect.any(Number), 'EMAIL_ALREADY_EXISTS'],
      ]);
      expect(dry.summary).toMatchObject({ valid_rows: 3, invalid_rows: 2 });
    });
  });

  it('Permisos (hallazgo 1): una sesión de estaciones solo se aplica por service-stations/apply y con store:reservations:update', async () => {
    const stationRows = [
      {
        Nombre: 'Bahía 1',
        'Tipo Estacion': 'carro',
        'Bloque Minutos': '60',
        'Precio Bloque': '25000',
      },
    ];
    const dry = await runWithContext(() =>
      service.dryRun('services', { service_kind: 'station', rows: stationRows }),
    );
    expect(dry.apply_endpoint).toBe('store/bulk-import/service-stations/apply');

    // Rol que solo tiene store:products:create (lo que exige services/apply).
    await runWithContext(async () => {
      await expect(
        service.apply('services', 'store/bulk-import/services/apply', {
          session_id: dry.session_id,
        }),
      ).rejects.toMatchObject({ errorCode: 'SYS_FORBIDDEN_001' });
      await expect(
        service.apply('services', 'store/bulk-import/service-stations/apply', {
          session_id: dry.session_id,
        }),
      ).rejects.toMatchObject({ errorCode: 'SYS_FORBIDDEN_001' });
    }, ['store:products:create']);

    // Aun con todos los permisos, la ruta de planes no escribe una sesión de estaciones.
    await runWithContext(async () => {
      await expect(
        service.apply('services', 'store/bulk-import/services/apply', {
          session_id: dry.session_id,
        }),
      ).rejects.toThrow(/service-stations\/apply/);
    });
    expect(serviceStationsSvc.create).not.toHaveBeenCalled();
    expect(serviceStationsSvc.update).not.toHaveBeenCalled();

    // Ruta correcta + permiso exacto: aplica.
    const applied = await runWithContext(() =>
      service.apply('services', 'store/bulk-import/service-stations/apply', {
        session_id: dry.session_id,
      }),
    );
    expect(applied.created).toBe(1);
    expect(serviceStationsSvc.create).toHaveBeenCalledTimes(1);
  });

  it('Permisos (hallazgo 2): platos que exigen crear menú o plato quedan en error sin store:menus:create / store:products:create, y el apply lo revalida', async () => {
    prisma.menus.findMany.mockResolvedValue([
      {
        id: 21,
        name: 'Carta Principal',
        sections: [{ id: 31, name: 'Entradas', items: [] }],
      },
    ]);
    prisma.products.findMany.mockResolvedValue([
      {
        id: 1,
        name: 'Plato 1',
        sku: 'PLATO-1',
        usage_nature: 'sale',
        is_ingredient: false,
        is_sellable: true,
        lodging_unit_type: null,
      },
    ]);
    const rows = [
      // Menú inexistente → exige store:menus:create
      { Menu: 'Carta Nueva', Seccion: 'Entradas', SKU: 'PLATO-1' },
      // Plato inexistente → exige store:products:create
      { Menu: 'Carta Principal', Seccion: 'Entradas', Plato: 'Plato Inventado', Precio: '15000' },
      // Todo existe → válido
      { Menu: 'Carta Principal', Seccion: 'Entradas', SKU: 'PLATO-1' },
    ];

    // Dry-run con solo store:menus:update
    await runWithContext(async () => {
      const dry = await service.dryRun('menu_items', {
        rows,
        create_missing_dishes: true,
      });
      expect(dry.summary.invalid_rows).toBe(2);
      expect(dry.summary.valid_rows).toBe(1);
      expect(dry.issues.map((i) => i.code)).toEqual(
        expect.arrayContaining([
          'MENU_CREATE_PERMISSION_REQUIRED',
          'PRODUCT_CREATE_PERMISSION_REQUIRED',
        ]),
      );
    }, ['store:menus:update']);

    // Dry-run con permisos completos y apply después de perderlos: se revalida
    const fullDry = await runWithContext(() =>
      service.dryRun('menu_items', { rows, create_missing_dishes: true }),
    );
    expect(fullDry.summary.valid_rows).toBe(3);
    const applied = await runWithContext(
      () =>
        service.apply('menu_items', 'store/bulk-import/menu-items/apply', {
          session_id: fullDry.session_id,
        }),
      ['store:menus:update'],
    );
    expect(menusSvc.create).not.toHaveBeenCalled();
    expect(productsSvc.create).not.toHaveBeenCalled();
    expect(applied.created).toBe(1);
    expect(applied.failed).toBe(2);
    expect(applied.results.map((r) => r.code)).toEqual(
      expect.arrayContaining([
        'MENU_CREATE_PERMISSION_REQUIRED',
        'PRODUCT_CREATE_PERMISSION_REQUIRED',
      ]),
    );
  });
  it('Hallazgo 12 (platos): un plato nuevo repetido en varias secciones crea un solo producto, también entre páginas', async () => {
    const rows = ['Almuerzos', 'Especiales', 'Postres'].map((Seccion) => ({
      Menu: 'Carta',
      Seccion,
      Plato: 'Bandeja Paisa',
      Precio: '30000',
    }));

    await runWithContext(async () => {
      const dry = await service.dryRun('menu_items', {
        rows,
        create_missing_dishes: true,
      });
      expect(dry.summary.valid_rows).toBe(3);

      const page1 = await service.apply('menu_items', 'store/bulk-import/menu-items/apply', {
        session_id: dry.session_id,
        offset: 0,
        limit: 2,
      });
      expect(page1.created).toBe(2);
      expect(productsSvc.create).toHaveBeenCalledTimes(1);
      expect(menuSectionsSvc.addItem).toHaveBeenCalledTimes(2);
      for (const call of menuSectionsSvc.addItem.mock.calls) {
        expect(call[2].product_id).toBe(50);
      }

      // La página siguiente encuentra el plato que creó la anterior.
      prisma.products.findMany.mockResolvedValue([
        { id: 50, name: 'Bandeja Paisa', sku: null },
      ]);
      const page2 = await service.apply('menu_items', 'store/bulk-import/menu-items/apply', {
        session_id: dry.session_id,
        offset: 2,
        limit: 2,
      });
      expect(page2.created).toBe(1);
      expect(productsSvc.create).toHaveBeenCalledTimes(1);
      expect(menuSectionsSvc.addItem).toHaveBeenCalledTimes(3);
      expect(menuSectionsSvc.addItem.mock.calls[2][2].product_id).toBe(50);
    });
  });

  it('Hallazgo 14 (servicios): el update envía solo los campos de la fila y no fuerza paquete ni inventario', async () => {
    prisma.products.findMany.mockResolvedValue([
      { id: 90, name: 'Tour Cafetero', sku: null },
    ]);

    await runWithContext(async () => {
      const dry = await service.dryRun('services', {
        mode: 'upsert',
        service_kind: 'plan',
        rows: [
          { Nombre: 'Tour Cafetero', Precio: '400000' },
          { Nombre: 'Tour Nuevo', Precio: '150000' },
        ],
      });
      expect(dry.summary.will_update).toBe(1);
      expect(dry.summary.will_create).toBe(1);

      const applied = await service.apply('services', 'store/bulk-import/services/apply', {
        session_id: dry.session_id,
      });
      expect(applied.updated).toBe(1);
      expect(applied.created).toBe(1);

      expect(productsSvc.update).toHaveBeenCalledTimes(1);
      const [updatedId, updateDto] = productsSvc.update.mock.calls[0];
      expect(updatedId).toBe(90);
      expect(updateDto).toEqual({ name: 'Tour Cafetero', base_price: 400000 });

      expect(productsSvc.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Tour Nuevo',
          product_type: 'service',
          service_pricing_type: 'package',
          track_inventory: false,
        }),
      );
    });
  });

  it('Hallazgo 7 (clientes): un lote que lanza devuelve sus filas como failed y no tumba los lotes confirmados', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({
      Nombre: `Cliente${i + 1}`,
      Apellido: 'Prueba',
      Documento: String(20000000 + i),
      'Tipo Documento': 'CC',
      Correo: `lote${i + 1}@example.com`,
    }));
    const realUpload = customersBulkSvc.uploadCustomers.getMockImplementation();
    customersBulkSvc.uploadCustomers
      .mockImplementationOnce(realUpload)
      .mockImplementationOnce(async () => {
        throw new Error('pool agotado');
      });

    await runWithContext(async () => {
      const dry = await service.dryRun('customers', { rows });
      const res = await service.apply('customers', 'store/bulk-import/customers/apply', {
        session_id: dry.session_id,
      });
      expect(res.created).toBe(100);
      expect(res.failed).toBe(50);
      expect(
        res.results.filter((r) => r.code === 'APPLY_BATCH_FAILED'),
      ).toHaveLength(50);
    });
  });
});
