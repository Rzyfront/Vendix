import {
  createCustomerWriteTools,
  createInventoryWriteTools,
  createOrderWriteTools,
  createProductWriteTools,
} from './writes.tools';

/**
 * Spec de contrato (alcance: upsert_customer, fix F1 del review PR #874).
 *
 * `writes.tools.ts` es legacy sin spec completa (gap pre-existente, no de este
 * PR): este archivo pinnea únicamente la rama JURIDICA del alta —razón social
 * en vez de nombres, según JuridicaNameRule— y la regresión NATURAL. La
 * cobertura total de writes queda como follow-up.
 */
describe('writes.tools · upsert_customer JURIDICA (F1)', () => {
  const customersService = {
    findOrganizationIdByStoreForAgent: jest.fn(async () => 6),
    findUserByEmailInOrganizationForAgent: jest.fn(async () => null),
    findByDocumentInOrganization: jest.fn(async () => null),
    findOne: jest.fn(async () => null),
  } as any;

  const [tool] = createCustomerWriteTools({ customersService });
  const ctx = { store_id: 10, organization_id: 6 } as any;

  beforeEach(() => jest.clearAllMocks());

  it('crea empresa con solo legal_name (preview propone, target = razón social)', async () => {
    const preview = await tool.preview!(
      { person_type: 'JURIDICA', legal_name: 'Acerías S.A.S.' },
      ctx,
    );
    // warning (no ok) porque va sin documento: por diseño, igual que NATURAL.
    expect(preview.status).toBe('warning');
    expect(preview.target).toBe('Acerías S.A.S.');
    expect(preview.changes.map((c) => c.field)).toContain('legal_name');
    expect(preview.changes.map((c) => c.label)).toContain('Razón social');
  });

  it('JURIDICA sin legal_name falla con guía accionable (sin dead-end)', async () => {
    const preview = await tool.preview!({ person_type: 'JURIDICA' }, ctx);
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('razón social');
    expect(preview.message).toContain('legal_name');
  });

  it('JURIDICA con first_name falla: uno u otro, nunca ambos', async () => {
    const preview = await tool.preview!(
      {
        person_type: 'JURIDICA',
        legal_name: 'Acerías S.A.S.',
        first_name: 'Juan',
      },
      ctx,
    );
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('solo con razón social');
  });

  it('NATURAL con nombres sigue creando (regresión)', async () => {
    const preview = await tool.preview!(
      { first_name: 'Juan', last_name: 'Pérez' },
      ctx,
    );
    expect(preview.status).toBe('warning');
    expect(preview.target).toBe('Juan Pérez');
  });

  it('NATURAL sin nombres sigue fallando con guía (regresión)', async () => {
    const preview = await tool.preview!({ first_name: 'Juan' }, ctx);
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('nombres y los apellidos');
  });
});

/**
 * QUI-1265 — Como administrador de la tienda B, quiero que el asistente valide
 * la cédula por tienda, sin enseñarme clientes de otra tienda.
 */
describe('writes.tools · upsert_customer documento por tienda (QUI-1265)', () => {
  const ana = { id: 10, first_name: 'Ana', last_name: 'Pérez' };
  const customersService = {
    findOrganizationIdByStoreForAgent: jest.fn(),
    findUserByEmailInOrganizationForAgent: jest.fn(),
    findByDocumentInOrganization: jest.fn(),
    documentConflict: jest.fn(),
    findOne: jest.fn(),
  };
  const [tool] = createCustomerWriteTools({ customersService: customersService as any });
  const ctx = { store_id: 2, organization_id: 6 } as any;
  const doc = { document_type: 'CC', document_number: '12345678' };

  beforeEach(() => {
    jest.resetAllMocks();
    customersService.findOne.mockResolvedValue({
      id: 20, first_name: 'Luis', last_name: 'Gómez', organization_id: 6,
      document_type: null, document_number: null,
    });
  });

  it('editar: responde el motivo del servicio y no arma uno con los datos del otro cliente', async () => {
    // El servicio decide si se puede nombrar (ver document-per-store.spec).
    const reason = 'Este cliente también es de la tienda «Centro», donde otro cliente ya tiene este documento';
    customersService.findByDocumentInOrganization.mockResolvedValue(ana);
    customersService.documentConflict.mockResolvedValue(new Error(reason));
    const preview = await tool.preview!({ customer_id: 20, ...doc }, ctx);
    expect(customersService.findByDocumentInOrganization).toHaveBeenCalledWith(6, '12345678', 'CC', 2, 20);
    expect(customersService.documentConflict).toHaveBeenCalledWith(2, 20, ana);
    expect(preview.status).toBe('error');
    expect(preview.message).toContain(reason);
    expect(JSON.stringify(preview)).not.toMatch(/Ana|Pérez|\b10\b/);
  });

  it('crear: busca la cédula solo en esta tienda', async () => {
    customersService.findByDocumentInOrganization.mockResolvedValue(null);
    await tool.preview!({ first_name: 'Luis', last_name: 'Gómez', ...doc }, ctx);
    expect(customersService.findByDocumentInOrganization).toHaveBeenCalledWith(6, '12345678', 'CC', 2);
  });

  it.each([
    ['de otra tienda: «Agregar a esta tienda»', 1, 'Agregar a esta tienda', 'find_customer'],
    ['de esta tienda: find_customer', 2, 'find_customer', 'Agregar a esta tienda'],
  ])('crear con el correo de un cliente %s', async (_name, store_id, expected, absent) => {
    customersService.findUserByEmailInOrganizationForAgent.mockResolvedValue({
      ...ana, user_roles: [{ id: 1 }], store_users: [{ store_id }],
    });
    const preview = JSON.stringify(
      await tool.preview!({ first_name: 'Ana', last_name: 'Pérez', email: 'ana@x.co' }, ctx),
    );
    expect(preview).toContain(expected);
    expect(preview).not.toContain(absent);
  });

  describe.each([
    ['crear', { first_name: 'Luis', last_name: 'Gómez' }],
    ['editar', { customer_id: 20 }],
  ])('%s: correo en uso (QUI-1281)', (_name, args) => {
    const previewWith = async (owner: object) => {
      customersService.findUserByEmailInOrganizationForAgent.mockResolvedValue({ ...ana, ...owner });
      const preview = await tool.preview!({ ...args, email: 'uso@x.co' }, ctx);
      expect(preview.status).toBe('error');
      return JSON.stringify(preview);
    };

    it.each([
      ['cliente de otra tienda', { user_roles: [{ id: 1 }], store_users: [{ store_id: 1 }] }],
      ['personal', { user_roles: [], store_users: [{ store_id: 2 }] }],
    ])('%s: responde sin ficha', async (_owner, owner) => {
      const preview = await previewWith(owner);
      expect(preview).toContain('uso@x.co');
      expect(preview).not.toMatch(/Ana|Pérez|usuario 10/);
    });

    it('cliente de esta tienda: lo nombra', async () => {
      expect(await previewWith({ user_roles: [{ id: 1 }], store_users: [{ store_id: 2 }] })).toContain('Ana Pérez');
    });
  });
});

describe('writes.tools · adjust_stock pre-verificación guiada del conteo', () => {
  const PRODUCT = {
    id: 9,
    name: 'Café molido',
    sku: 'CAF-1',
    state: 'active',
    track_inventory: true,
    product_variants: [],
  };
  const LEVEL = {
    location_id: 4,
    quantity_on_hand: 20,
    quantity_reserved: 0,
    inventory_locations: { name: 'Bodega central' },
  };

  function build() {
    const adjustmentsService = {
      findProductForStockAdjustmentForAgent: jest.fn(async () => PRODUCT),
      findStockLevelsForAdjustmentForAgent: jest.fn(async () => [LEVEL]),
      createAdjustment: jest.fn(async (dto: any) => ({
        id: 77,
        product_id: dto.product_id,
        product_variant_id: null,
        location_id: dto.location_id,
        adjustment_type: dto.type,
        quantity_before: 20,
        quantity_after: dto.quantity_after,
        quantity_change: dto.quantity_after - 20,
      })),
    } as any;
    const [tool] = createInventoryWriteTools({ adjustmentsService });
    return { tool, adjustmentsService };
  }

  const ctx = { store_id: 10, organization_id: 6, user_id: 3 } as any;

  it('conteo con diferencia: preview en error con la señal y handler no ajusta', async () => {
    const { tool, adjustmentsService } = build();
    const args = {
      product_id: 9,
      quantity_after: 17,
      adjustment_type: 'count_variance',
    };
    const preview = await tool.preview!(args, ctx);
    expect(preview.status).toBe('error');
    expect(preview.discrepancy).toEqual(
      expect.objectContaining({
        process: 'inventory_count',
        unit: 'unidades',
        expected: 20,
        actual: 17,
        difference: -3,
        direction: 'shortage',
        tolerance: 0,
      }),
    );
    expect(preview.discrepancy!.reads_to_run).toEqual([
      'get_stock_movements',
      'get_stock_levels',
      'list_purchase_orders',
      'list_orders',
    ]);
    const out = JSON.parse(await tool.handler!(args, ctx));
    expect(out.discrepancy.direction).toBe('shortage');
    expect(adjustmentsService.createAdjustment).not.toHaveBeenCalled();
  });

  it('sin tipo (corrección manual por defecto) también se guía; sobrante = surplus', async () => {
    const { tool } = build();
    const preview = await tool.preview!(
      { product_id: 9, quantity_after: 25 },
      ctx,
    );
    expect(preview.status).toBe('error');
    expect(preview.discrepancy!.direction).toBe('surplus');
  });

  it('avería no dispara la compuerta: la persona ya dio el motivo', async () => {
    const { tool, adjustmentsService } = build();
    const args = { product_id: 9, quantity_after: 17, adjustment_type: 'damage' };
    const preview = await tool.preview!(args, ctx);
    expect(preview.status).toBe('warning');
    expect(preview.discrepancy).toBeUndefined();
    await tool.handler!(args, ctx);
    expect(adjustmentsService.createAdjustment).toHaveBeenCalled();
  });

  it('revisada sin motivo: pide el motivo', async () => {
    const { tool } = build();
    const preview = await tool.preview!(
      {
        product_id: 9,
        quantity_after: 17,
        adjustment_type: 'count_variance',
        discrepancy_reviewed: true,
      },
      ctx,
    );
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('discrepancy_reason');
  });

  it('revisada con motivo: propone y deja el motivo en la traza del ajuste', async () => {
    const { tool, adjustmentsService } = build();
    const args = {
      product_id: 9,
      quantity_after: 17,
      adjustment_type: 'count_variance',
      reason: 'Conteo del lunes',
      discrepancy_reviewed: true,
      discrepancy_reason: 'Tres bolsas se vendieron sin registrar',
    };
    const preview = await tool.preview!(args, ctx);
    expect(preview.status).toBe('warning');
    expect(preview.changes).toContainEqual({
      field: 'discrepancy_reason',
      label: 'Motivo de la diferencia',
      from: null,
      to: 'Tres bolsas se vendieron sin registrar',
    });
    const out = JSON.parse(await tool.handler!(args, ctx));
    expect(out.error).toBeUndefined();
    expect(adjustmentsService.createAdjustment).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'count_variance',
        quantity_after: 17,
        description:
          'Conteo del lunes — Motivo de la diferencia: Tres bolsas se vendieron sin registrar',
      }),
    );
  });

  it('expone los parámetros de reconocimiento sin volverlos obligatorios', () => {
    const { tool } = build();
    expect(tool.parameters.properties.discrepancy_reviewed.type).toBe(
      'boolean',
    );
    expect(tool.parameters.properties.discrepancy_reason.type).toBe('string');
    expect(tool.parameters.required).toEqual(['product_id', 'quantity_after']);
  });
});

describe('writes.tools · update_product_price compensate (T36)', () => {
  const ctx = { store_id: 10, organization_id: 6, user_id: 1 } as any;
  const baseProduct = (over: Record<string, unknown> = {}) => ({
    id: 5,
    name: 'Café',
    sku: 'CAF-1',
    state: 'active',
    base_price: 100,
    sale_price: null,
    is_on_sale: false,
    product_tax_assignments: [],
    product_variants: [],
    ...over,
  });

  function build(product: any) {
    const productsService = {
      findProductForPriceChangeForAgent: jest.fn(async () => product),
      hasActiveStockReservationsForAgent: jest.fn(async () => false),
      update: jest.fn(async () => ({})),
      updateVariant: jest.fn(async () => ({})),
    } as any;
    const tool = createProductWriteTools({ productsService }).find(
      (t) => t.name === 'update_product_price',
    )!;
    return { productsService, tool };
  }

  it('declares compensate and is not irreversible', () => {
    const { tool } = build(baseProduct());
    expect(tool.compensate?.label).toBe('Restaurar el precio anterior');
    expect(tool.irreversible).toBeFalsy();
  });

  it('capture returns the previous base price and the applied one', async () => {
    const { tool } = build(baseProduct());
    const snap = await tool.compensate!.capture(
      { product_id: 5, new_price: 120 },
      ctx,
    );
    expect(snap).toEqual({
      product_id: 5,
      variant_id: null,
      field: 'base_price',
      previous: 100,
      applied: 120,
    });
  });

  it('capture returns null (not reversible) for the sale price', async () => {
    const { tool } = build(baseProduct());
    const snap = await tool.compensate!.capture(
      { product_id: 5, new_price: 80, apply_to: 'sale' },
      ctx,
    );
    expect(snap).toBeNull();
  });

  it('capture returns null for a variant that inherited the product price', async () => {
    const { tool } = build(
      baseProduct({
        product_variants: [{ id: 9, name: 'XL', price_override: null }],
      }),
    );
    const snap = await tool.compensate!.capture(
      { product_id: 5, product_variant_id: 9, new_price: 130 },
      ctx,
    );
    expect(snap).toBeNull();
  });

  it('undo restores the previous base price when the value is still the applied one', async () => {
    const { tool, productsService } = build(baseProduct({ base_price: 120 }));
    const out = await tool.compensate!.undo({
      args: {},
      snapshot: {
        product_id: 5,
        variant_id: null,
        field: 'base_price',
        previous: 100,
        applied: 120,
      },
      handlerOutput: '',
      context: ctx,
    });
    expect(productsService.update).toHaveBeenCalledTimes(1);
    expect(productsService.update.mock.calls[0][0]).toBe(5);
    expect(productsService.update.mock.calls[0][1]).toMatchObject({
      base_price: 100,
    });
    expect(out).toBe('Precio restaurado a 100.');
  });

  it('undo restores a variant override', async () => {
    const { tool, productsService } = build(
      baseProduct({
        product_variants: [{ id: 9, name: 'XL', price_override: 130 }],
      }),
    );
    await tool.compensate!.undo({
      args: {},
      snapshot: {
        product_id: 5,
        variant_id: 9,
        field: 'price_override',
        previous: 110,
        applied: 130,
      },
      handlerOutput: '',
      context: ctx,
    });
    expect(productsService.updateVariant).toHaveBeenCalledWith(
      9,
      expect.objectContaining({ price_override: 110 }),
    );
  });

  it('undo throws and writes nothing when the price changed after the batch', async () => {
    const { tool, productsService } = build(baseProduct({ base_price: 150 }));
    await expect(
      tool.compensate!.undo({
        args: {},
        snapshot: {
          product_id: 5,
          variant_id: null,
          field: 'base_price',
          previous: 100,
          applied: 120,
        },
        handlerOutput: '',
        context: ctx,
      }),
    ).rejects.toThrow();
    expect(productsService.update).not.toHaveBeenCalled();
    expect(productsService.updateVariant).not.toHaveBeenCalled();
  });
});

describe('writes.tools · create_product insumo y unidad (QUI-1296)', () => {
  const ctx = { store_id: 10, organization_id: 6, user_id: 1 } as any;
  const catalog = [
    { id: 1, code: 'g', name: 'Gramo', is_stock_eligible: true },
    { id: 2, code: 'kg', name: 'Kilogramo', is_stock_eligible: true },
    { id: 3, code: 'ml', name: 'Mililitro', is_stock_eligible: true },
    { id: 4, code: 'L', name: 'Litro', is_stock_eligible: true },
    { id: 5, code: 'unit', name: 'Unidad', is_stock_eligible: true },
    { id: 6, code: 'gal', name: 'Galón', is_stock_eligible: false },
    { id: 7, code: 'mg', name: 'Miligramo', is_stock_eligible: false },
  ];

  function build() {
    const productsService = {
      findProductUniquenessConflictsForAgent: jest.fn(async () => ({
        slug: null,
        sku: null,
        barcodeProduct: null,
        barcodeVariant: null,
      })),
      listActiveStockUomsForAgent: jest.fn(async () => catalog),
      create: jest.fn(async (dto: any) => ({
        id: 77,
        name: dto.name,
        sku: dto.sku ?? null,
        is_ingredient: dto.is_ingredient ?? false,
        is_sellable: dto.is_sellable ?? true,
        stock_uom_id: dto.stock_uom_id ?? null,
        stock_unit: null,
      })),
    } as any;
    const tool = createProductWriteTools({ productsService }).find(
      (t) => t.name === 'create_product',
    )!;
    return { productsService, tool };
  }

  it('crea un insumo para receta con is_ingredient, is_sellable=false y stock_unit válido', async () => {
    const { tool, productsService } = build();
    const args = {
      name: 'Carne de res molida',
      base_price: 0,
      cost_price: 18,
      is_ingredient: true,
      is_sellable: false,
      stock_unit: 'g',
    };

    const preview = await tool.preview!(args, ctx);
    expect(preview.status).toBe('ok');
    expect(preview.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'is_ingredient', to: 'Sí' }),
        expect.objectContaining({ field: 'is_sellable', to: 'No' }),
        expect.objectContaining({ field: 'stock_uom_id', to: 'Gramo (g)' }),
      ]),
    );

    const raw = await tool.handler!(args, ctx);
    const parsed = JSON.parse(raw);
    expect(productsService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Carne de res molida',
        base_price: 0,
        is_ingredient: true,
        is_sellable: false,
        stock_uom_id: 1,
      }),
    );
    expect(parsed.data).toMatchObject({
      product_id: 77,
      is_ingredient: true,
      is_sellable: false,
      stock_uom_id: 1,
      stock_unit: 'g',
    });
  });

  it('acepta el código sin distinguir mayúsculas o el nombre en español del catálogo', async () => {
    const { tool, productsService } = build();

    await tool.handler!(
      {
        name: 'Pan brioche',
        base_price: 0,
        is_ingredient: true,
        is_sellable: false,
        stock_unit: 'Unidad',
      },
      ctx,
    );
    expect(productsService.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ stock_uom_id: 5 }),
    );

    await tool.handler!(
      {
        name: 'Aceite vegetal',
        base_price: 0,
        is_ingredient: true,
        is_sellable: false,
        stock_unit: 'l',
      },
      ctx,
    );
    expect(productsService.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ stock_uom_id: 4 }),
    );
  });

  it('rechaza una unidad inexistente en el catálogo e indica las válidas', async () => {
    const { tool, productsService } = build();
    const preview = await tool.preview!(
      {
        name: 'Sal marina',
        base_price: 0,
        is_ingredient: true,
        is_sellable: false,
        stock_unit: 'cucharada',
      },
      ctx,
    );
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('no existe en el catálogo');
    expect(preview.message).toContain('g (Gramo)');
    expect(productsService.create).not.toHaveBeenCalled();
  });

  it('rechaza una unidad del catálogo que no es elegible para stock (p. ej. galón)', async () => {
    const { tool, productsService } = build();
    const preview = await tool.preview!(
      {
        name: 'Salsa BBQ',
        base_price: 0,
        is_ingredient: true,
        is_sellable: false,
        stock_unit: 'gal',
      },
      ctx,
    );
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('factor de conversión no es entero');
    expect(productsService.create).not.toHaveBeenCalled();
  });

  it('rechaza marcar un servicio como insumo', async () => {
    const { tool } = build();
    const preview = await tool.preview!(
      {
        name: 'Domicilio',
        base_price: 5000,
        product_type: 'service',
        is_ingredient: true,
      },
      ctx,
    );
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('servicio');
  });

  it('advierte en preview si se crea un insumo sin stock_unit', async () => {
    const { tool } = build();
    const preview = await tool.preview!(
      {
        name: 'Lechuga',
        base_price: 0,
        is_ingredient: true,
        is_sellable: false,
      },
      ctx,
    );
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('sin unidad de medida');
  });

  it('producto vendible normal no consulta UoMs si no envía stock_unit (regresión)', async () => {
    const { tool, productsService } = build();
    const preview = await tool.preview!(
      { name: 'Hamburguesa clásica', base_price: 22000, product_type: 'prepared' },
      ctx,
    );
    expect(preview.status).toBe('ok');
    expect(productsService.listActiveStockUomsForAgent).not.toHaveBeenCalled();
  });
});

/**
 * QUI-1361 — Como administrador, quiero que el asistente no reactive a medias un
 * crédito cancelado, para que Cartera y los libros muestren la misma deuda.
 */
describe('writes.tools · update_order_status sobre un crédito cancelado (QUI-1361)', () => {
  const build = (payment_form: string) => {
    const orderFlowService = {
      findOrderForStatusTransitionForAgent: jest.fn(async () => ({
        id: 7, order_number: 'CR-7', state: 'cancelled', remaining_balance: 119000, payment_form,
      })),
      forceOrderState: jest.fn(async () => ({})),
    } as any;
    const tool = createOrderWriteTools({ orderFlowService, dispatchNotesService: {} as any })
      .find((item) => item.name === 'update_order_status')!;
    return { orderFlowService, tool };
  };
  const args = { order_id: 7, new_state: 'processing' };
  const ctx = { store_id: 10, organization_id: 6 } as any;

  it('la propuesta sale bloqueada y lleva a «Reactivar»; confirmarla tampoco la cambia', async () => {
    const { tool, orderFlowService } = build('2');
    const preview = await tool.preview!(args, ctx);
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('«Reactivar»');
    expect(String(await tool.handler!(args, ctx))).toContain('Reactivar');
    expect(orderFlowService.forceOrderState).not.toHaveBeenCalled();
  });

  it('una venta de contado cancelada sigue igual', async () => {
    const { tool, orderFlowService } = build('1');
    expect((await tool.preview!(args, ctx)).status).toBe('ok');
    await tool.handler!(args, ctx);
    expect(orderFlowService.forceOrderState).toHaveBeenCalledWith(7, 'processing', expect.anything());
  });
});
