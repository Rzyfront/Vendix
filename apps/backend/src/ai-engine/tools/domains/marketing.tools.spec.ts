import { createMarketingTools, MarketingToolDeps } from './marketing.tools';
import { RegisteredTool } from '../interfaces/tool.interface';

/**
 * Paso 8 (vex-agent) — contrato marketing: 3 reads + 3 writes.
 *
 * Patrón canónico T4: happy/sad con sad sin tocar deps, literales con
 * `toEqual`, `{error, next_step}` en ES, permiso por tool, `readOnly` en
 * reads y `requiresConfirmation` + `preview` con sujeto humano en writes.
 */
describe('marketing.tools · promociones y cupones', () => {
  const CONTEXT = { organization_id: 3, store_id: 7, user_id: 11 };

  const PROMO = {
    id: 8,
    name: 'Aniversario 20%',
    type: 'percentage',
    value: 20,
    state: 'draft',
  };
  const COUPON = {
    id: 3,
    code: 'BIENVENIDA10',
    name: 'Bienvenida',
    discount_type: 'PERCENTAGE',
    discount_value: 10,
  };

  function buildTools(overrides: Record<string, any> = {}) {
    const deps = {
      promotionsService: {
        findAll: jest.fn().mockResolvedValue({
          data: [PROMO],
          meta: { total: 1, page: 1, limit: 10, total_pages: 1 },
        }),
        findOne: jest.fn().mockResolvedValue(PROMO),
        resolveDraftTargets: jest
          .fn()
          .mockResolvedValue({ targets: [], skipped: [], code_problem: null }),
        create: jest.fn().mockResolvedValue({ ...PROMO, id: 9 }),
        activate: jest
          .fn()
          .mockResolvedValue({ ...PROMO, state: 'active' }),
      },
      couponsService: {
        findAll: jest.fn().mockResolvedValue({
          data: [COUPON],
          meta: { total: 1, page: 1, limit: 10, total_pages: 1 },
        }),
        create: jest.fn().mockResolvedValue({ ...COUPON, id: 4 }),
        validate: jest.fn().mockResolvedValue({
          valid: true,
          code: 'BIENVENIDA10',
          discount_amount: 5000,
        }),
      },
      ...overrides,
    } as any;
    const tools = createMarketingTools(deps as MarketingToolDeps);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    return { deps: deps as any, tools, byName };
  }

  function run(tool: RegisteredTool, args: Record<string, any> = {}) {
    return tool.handler!(args, CONTEXT).then((raw) => JSON.parse(raw));
  }

  function preview(tool: RegisteredTool, args: Record<string, any> = {}) {
    return tool.preview!(args, CONTEXT);
  }

  it('expone 3 reads + 3 writes con permisos del endpoint equivalente', () => {
    const { tools } = buildTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'activate_promotion',
        'create_coupon',
        'create_promotion',
        'list_coupons',
        'list_promotions',
        'validate_coupon',
      ].sort(),
    );
    const perms = Object.fromEntries(
      tools.map((t) => [t.name, t.requiredPermissions]),
    );
    expect(perms).toEqual({
      list_promotions: ['store:promotions:read'],
      create_promotion: ['store:promotions:create'],
      activate_promotion: ['store:promotions:create'],
      list_coupons: ['store:coupons:read'],
      create_coupon: ['store:coupons:create'],
      validate_coupon: ['store:coupons:validate'],
    });
    for (const name of [
      'list_promotions',
      'list_coupons',
      'validate_coupon',
    ]) {
      expect(tools.find((t) => t.name === name)!.readOnly).toBe(true);
    }
    for (const name of [
      'create_promotion',
      'activate_promotion',
      'create_coupon',
    ]) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.requiresConfirmation).toBe(true);
      expect(typeof tool.preview).toBe('function');
    }
  });

  it('list_promotions filtra por estado', async () => {
    const { deps, byName } = buildTools();
    const out = await run(byName.list_promotions, { state: 'draft' });
    expect(out.data).toEqual([expect.objectContaining(PROMO)]);
    expect(out).toMatchObject({ total: 1, has_more: false });
    expect(deps.promotionsService.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'draft' }),
    );
  });

  it('list_promotions y list_coupons dicen el total y que hay más', async () => {
    const meta = { total: 25, page: 1, limit: 10, total_pages: 3 };
    const { byName } = buildTools({
      promotionsService: {
        findAll: jest.fn().mockResolvedValue({ data: [PROMO], meta }),
      },
      couponsService: {
        findAll: jest.fn().mockResolvedValue({ data: [COUPON], meta }),
      },
    });
    for (const tool of [byName.list_promotions, byName.list_coupons]) {
      const out = await run(tool);
      expect(out).toMatchObject({ total: 25, has_more: true });
      expect(out.aviso).toContain('page=2');
    }
  });

  it('create_promotion previsualiza con sujeto humano y crea', async () => {
    const { deps, byName } = buildTools();
    const args = {
      name: 'Aniversario 20%',
      type: 'percentage',
      value: 20,
      start_date: '2026-10-01',
    };
    const prev = await preview(byName.create_promotion, args);
    expect(prev.status).toBe('ok');
    expect(prev.target).toContain('Aniversario 20%');
    const out = await run(byName.create_promotion, args);
    expect(out.promotion_id).toBe(9);
    expect(deps.promotionsService.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Aniversario 20%', value: 20 }),
    );
  });

  describe('create_promotion con activate: lista en una sola aprobación', () => {
    const args = {
      name: 'Bebidas 15%',
      type: 'percentage',
      value: 15,
      start_date: '2026-12-26',
      end_date: '2026-12-27',
      is_auto_apply: true,
      activate: true,
    };
    const withState = (state: string) => {
      const built = buildTools();
      Object.assign(built.deps.promotionsService, {
        previewActivation: jest.fn().mockResolvedValue(state),
        activate: jest.fn().mockResolvedValue({ ...PROMO, state }),
        findOne: jest.fn().mockResolvedValue({ ...PROMO, id: 9, state }),
        pause: jest.fn().mockResolvedValue({}),
      });
      return built;
    };

    it.each([
      ['active', 'Desde que la apruebes', 'creada y activa'],
      ['scheduled', 'empieza a aplicar el 2026-12-26', 'creada y programada'],
    ])('queda %s', async (state, shown, said) => {
      const { deps, byName } = withState(state);
      const prev = await preview(byName.create_promotion, args);
      expect(prev.status).toBe('warning');
      expect(prev.message).toContain(shown);
      expect(prev.changes.at(-1)).toMatchObject({ label: 'Activar', to: 'Sí' });
      const out = await run(byName.create_promotion, args);
      expect(out.resumen).toContain(said);
      expect(deps.promotionsService.activate).toHaveBeenCalledWith(9);
      // `activate` es una orden, no un dato de la promoción.
      expect(deps.promotionsService.create.mock.calls[0][0]).not.toHaveProperty(
        'activate',
      );
    });

    it('avisa si no se va a aplicar sola', async () => {
      const { byName } = withState('active');
      const prev = await preview(byName.create_promotion, {
        ...args,
        is_auto_apply: undefined,
      });
      expect(prev.message).toContain('No se aplica sola');
    });

    it('ya vencida: ni se propone ni se crea', async () => {
      const { deps, byName } = withState('expired');
      const prev = await preview(byName.create_promotion, args);
      expect(prev.status).toBe('error');
      expect((await run(byName.create_promotion, args)).error).toContain(
        'ya terminó',
      );
      expect(deps.promotionsService.create).not.toHaveBeenCalled();
    });

    it('si se crea pero no se activa, lo dice y no pide repetirla', async () => {
      const { deps, byName } = withState('active');
      deps.promotionsService.activate.mockRejectedValue(new Error('sin red'));
      const out = await run(byName.create_promotion, args);
      expect(out.promotion_id).toBe(9);
      expect(out.resumen).toContain('sin activar');
      expect(out.next_step).toContain('No la crees otra vez');
      // La tarjeta aplicada muestra `summary`: no puede decir solo «aplicado».
      expect(out.summary).toContain('NO se pudo activar');
    });

    it('deshacer la pausa; un borrador no ofrece deshacer', async () => {
      const { deps, byName } = withState('active');
      const { compensate, handler } = byName.create_promotion;
      expect(
        await compensate!.capture({ ...args, activate: false }, CONTEXT),
      ).toBeNull();
      const snapshot = await compensate!.capture(args, CONTEXT);
      const handlerOutput = await handler!(args, CONTEXT);
      const undo = () =>
        compensate!.undo({ args, snapshot, handlerOutput, context: CONTEXT });
      expect(await undo()).toContain('pausada');
      expect(deps.promotionsService.pause).toHaveBeenCalledWith(9);
      deps.promotionsService.findOne.mockResolvedValue({ ...PROMO, state: 'paused' });
      await expect(undo()).rejects.toThrow();
    });

    it('sin activate todo sigue igual: nace sin activar', async () => {
      const { deps, byName } = withState('active');
      const out = await run(byName.create_promotion, {
        ...args,
        activate: undefined,
      });
      expect(out.resumen).toContain('creada, sin activar');
      expect(deps.promotionsService.activate).not.toHaveBeenCalled();
      expect(deps.promotionsService.previewActivation).not.toHaveBeenCalled();
    });
  });

  it('create_promotion rechaza porcentaje mayor de 100 sin tocar deps', async () => {
    const { deps, byName } = buildTools();
    const out = await run(byName.create_promotion, {
      name: 'x',
      type: 'percentage',
      value: 150,
      start_date: '2026-10-01',
    });
    expect(out.error).toContain('100');
    expect(deps.promotionsService.create).not.toHaveBeenCalled();
  });

  describe('D2 · promoción por productos o categorías', () => {
    const BASE = {
      name: 'Cafés',
      type: 'percentage',
      value: 15,
      start_date: '2026-10-01',
    };
    const withTargets = (resolved: Record<string, any>) => ({
      promotionsService: {
        resolveDraftTargets: jest.fn().mockResolvedValue({
          targets: [],
          skipped: [],
          code_problem: null,
          ...resolved,
        }),
        create: jest.fn().mockResolvedValue({ ...PROMO, id: 9, name: 'Cafés' }),
        findOne: jest.fn().mockResolvedValue({
          ...PROMO,
          id: 9,
          name: 'Cafés',
          scope: 'product',
          promotion_products: [{ product_id: 5, products: { name: 'Café 500g' } }],
        }),
      },
    });

    it('la tarjeta nombra los productos y todo lo que se va a guardar', async () => {
      const { byName } = buildTools(
        withTargets({
          targets: [
            { id: 5, name: 'Café 500g' },
            { id: 6, name: 'Café 1kg' },
          ],
        }),
      );
      const prev = await preview(byName.create_promotion, {
        ...BASE,
        product_ids: [5, 6],
        end_date: '2026-10-31',
        usage_limit: 40,
      });
      expect(prev.status).toBe('ok');
      expect(prev.changes.map((c) => [c.label, c.to])).toEqual([
        ['Nombre', 'Cafés'],
        ['Tipo', 'percentage'],
        ['Valor', 15],
        ['Aplica a', 'Productos elegidos'],
        ['Producto', 'Café 500g'],
        ['Producto', 'Café 1kg'],
        ['Inicio', '2026-10-01'],
        ['Fin', '2026-10-31'],
        ['Usos totales', 40],
      ]);
      // Cuentan para el tope de 100 por aprobación.
      expect(prev.affectedRecords).toBe(2);
    });

    it('aparta lo que no sirve, crea con el resto y responde lo que quedó', async () => {
      const skipped = [{ item: 'producto #77', reason: 'no existe en esta tienda' }];
      const { deps, byName } = buildTools(
        withTargets({ targets: [{ id: 5, name: 'Café 500g' }], skipped }),
      );
      const args = { ...BASE, scope: 'product', product_ids: [5, 77] };
      const prev = await preview(byName.create_promotion, args);
      expect(prev.status).toBe('warning');
      expect(prev.message).toContain('producto #77 (no existe en esta tienda)');

      const out = await run(byName.create_promotion, args);
      expect(deps.promotionsService.create).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'product', product_ids: [5] }),
      );
      expect(out.apartados).toEqual(skipped);
      expect(out.verificado).toBe(true);
      expect(out.quedo.productos).toEqual(['Café 500g']);
    });

    it.each([
      ['scope product sin productos', { scope: 'product' }, /product_ids/],
      ['scope category sin categorías', { scope: 'category' }, /category_ids/],
      ['productos con scope order', { scope: 'order', product_ids: [5] }, /toda la compra/],
      ['productos y categorías a la vez', { product_ids: [5], category_ids: [2] }, /no por ambos/],
      ['fin antes del inicio', { end_date: '2026-09-01' }, /antes de empezar/],
      [
        'más de 100 productos',
        { product_ids: Array.from({ length: 101 }, (_, i) => i + 1) },
        /máximo por aprobación es 100/,
      ],
    ])('rechaza antes de aprobar: %s', async (_name, extra, message) => {
      const { deps, byName } = buildTools();
      const args = { ...BASE, ...(extra as Record<string, any>) };
      const prev = await preview(byName.create_promotion, args);
      expect(prev.status).toBe('error');
      expect(prev.message).toMatch(message);
      expect((await run(byName.create_promotion, args)).error).toMatch(message);
      expect(deps.promotionsService.create).not.toHaveBeenCalled();
    });

    it.each([
      ['código repetido', { code_problem: 'El código «CAFE» ya lo usa otro.' }, /ya lo usa/],
      [
        'ningún producto válido',
        { skipped: [{ item: 'Café viejo', reason: 'está archivado' }] },
        /Café viejo \(está archivado\)/,
      ],
    ])('rechaza antes de aprobar: %s', async (_name, resolved, message) => {
      const { deps, byName } = buildTools(withTargets(resolved));
      const args = { ...BASE, code: 'CAFE', product_ids: [5] };
      const prev = await preview(byName.create_promotion, args);
      expect(prev.status).toBe('error');
      expect(prev.message).toMatch(message);
      expect((await run(byName.create_promotion, args)).error).toMatch(message);
      expect(deps.promotionsService.create).not.toHaveBeenCalled();
    });
  });

  it('activate_promotion advierte y activa', async () => {
    const { deps, byName } = buildTools();
    const prev = await preview(byName.activate_promotion, {
      promotion_id: 8,
    });
    expect(prev.status).toBe('warning');
    expect(prev.target).toContain('Aniversario 20%');
    const out = await run(byName.activate_promotion, { promotion_id: 8 });
    expect(out.resumen).toContain('activada');
    expect(deps.promotionsService.activate).toHaveBeenCalledWith(8);
  });

  it('activate_promotion rechaza promoción ya activa', async () => {
    const { deps, byName } = buildTools({
      promotionsService: {
        findOne: jest
          .fn()
          .mockResolvedValue({ ...PROMO, state: 'active' }),
        activate: jest.fn(),
      },
    });
    const prev = await preview(byName.activate_promotion, {
      promotion_id: 8,
    });
    expect(prev.status).toBe('error');
    expect(prev.message).toContain('activa');
    expect(deps.promotionsService.activate).not.toHaveBeenCalled();
  });

  it('create_coupon previsualiza y crea', async () => {
    const { deps, byName } = buildTools();
    const args = {
      code: 'bienvenida10',
      name: 'Bienvenida',
      discount_type: 'PERCENTAGE',
      discount_value: 10,
      valid_from: '2026-10-01',
      valid_until: '2026-12-31',
    };
    const prev = await preview(byName.create_coupon, args);
    expect(prev.status).toBe('ok');
    expect(prev.target).toContain('BIENVENIDA10');
    const out = await run(byName.create_coupon, args);
    expect(out.coupon_id).toBe(4);
    expect(deps.couponsService.create).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'bienvenida10' }),
    );
  });

  it('validate_coupon simula sin consumir usos', async () => {
    const { deps, byName } = buildTools();
    const out = await run(byName.validate_coupon, {
      code: 'BIENVENIDA10',
      cart_subtotal: 50000,
    });
    expect(out).toEqual({
      valid: true,
      code: 'BIENVENIDA10',
      discount_amount: 5000,
    });
    expect(deps.couponsService.validate).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'BIENVENIDA10', cart_subtotal: 50000 }),
    );
  });
});
