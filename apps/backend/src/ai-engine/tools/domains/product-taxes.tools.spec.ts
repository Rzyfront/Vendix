import { RequestContextService } from '@common/context/request-context.service';
import {
  EXENTO,
  fakeStore,
  IVA_19,
  product,
  stateOf,
  STORE_ID,
} from '../../../testing/product-tax.test-helper';
import {
  APPROVED_STATE_ARG,
  type RegisteredTool,
} from '../interfaces/tool.interface';
import { createProductTaxTools } from './product-taxes.tools';

describe('product-taxes.tools (QUI-1209)', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(1);
    actAs('store:products:taxes:approve');
  });
  afterEach(() => jest.restoreAllMocks());

  const actAs = (...permissions: string[]) =>
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      is_super_admin: false,
      is_owner: false,
      permissions,
    });

  function setup(...args: Parameters<typeof fakeStore>) {
    const store = fakeStore(...args);
    const tools = new Map<string, RegisteredTool>(
      createProductTaxTools({
        taxReview: store.review,
        officialFiscal: store.official as any,
      }).map((tool) => [tool.name, tool]),
    );
    const run = async (name: string, input: Record<string, any> = {}) =>
      JSON.parse(await tools.get(name)!.handler!(input, {} as any));
    return { store, tools, run };
  }

  const mixed = () => [
    product(1, 'Queso campesino', IVA_19),
    product(2, 'Huevos de gallina', IVA_19),
    product(3, 'Leche condensada', IVA_19),
    product(4, 'Cosa rara'),
  ];

  it('leer no pide aprobación; escribir sí, y solo dueño o contador (T37.5)', () => {
    const { tools } = setup([]);
    for (const name of [
      'get_official_tax_table',
      'review_product_taxes',
      'list_product_tax_changes',
    ]) {
      expect(tools.get(name)).toMatchObject({ readOnly: true });
      expect(tools.get(name)?.requiresConfirmation).toBeFalsy();
    }
    for (const name of ['assign_product_taxes', 'revert_product_tax_changes']) {
      expect(tools.get(name)).toMatchObject({
        requiresConfirmation: true,
        fiscalResponsibility: 'strict',
        requiredPermissions: ['store:products:taxes:approve'],
      });
      expect(tools.get(name)?.preview).toBeDefined();
    }
  });

  it('«¿qué IVA lleva el queso?» responde con impuesto y norma', async () => {
    const { run } = setup([]);
    const text = JSON.stringify(
      await run('get_official_tax_table', { query: 'queso' }),
    );
    expect(text).toContain('Queso fresco');
    expect(text).toContain('Exento');
    expect(text).toContain('477');
    expect(text).not.toContain('Arroz');
  });

  it('la revisión da grupos, dudas y un paso por categoría; no escribe', async () => {
    const { run, store } = setup(mixed());
    const out = await run('review_product_taxes');
    expect(out.data.batch_steps).toHaveLength(2);
    expect(
      out.data.batch_steps.flatMap((step: any) => step.arguments.product_ids).sort(),
    ).toEqual([1, 2]);
    expect(
      new Set(out.data.batch_steps.map((s: any) => s.arguments.batch_id)).size,
    ).toBe(1);
    expect(out.data.doubts).toEqual([
      expect.objectContaining({ product_id: 3, for: 'contador' }),
    ]);
    expect(out.data.without_suggestion).toHaveLength(1);
    expect(out.summary).toContain('precio final al cliente no cambia');
    expect(out.next_step).toContain('facturas ya emitidas no cambian');
    expect(store.update).not.toHaveBeenCalled();
  });

  it('quien no aprueba impuestos ve la revisión, sin tarjeta y sabiendo quién puede', async () => {
    actAs('store:products:read', 'store:products:bulk_update');
    const { run } = setup(mixed());
    const out = await run('review_product_taxes');
    expect(out.data.groups).toHaveLength(2);
    expect(out.data.batch_steps).toEqual([]);
    expect(out.next_step).toContain('solo el dueño o el contador');
    expect(out.next_step).not.toContain('propose_write_batch');
  });

  it('tienda no responsable de IVA: un solo aviso, no una duda por producto', async () => {
    const { run } = setup(
      [
        product(1, 'Camisas'),
        product(2, 'Leche entera'),
        product(3, 'Queso campesino', IVA_19),
      ],
      { responsibilities: ['O-49'] },
    );
    const out = await run('review_product_taxes');
    expect(out.data.not_vat_responsible).toMatchObject({ products: 2 });
    expect(out.data.batch_steps).toEqual([]);
    // El que sí cobra IVA sin deber hacerlo se sigue viendo uno por uno.
    expect(out.data.doubts.map((row: any) => row.product_id)).toEqual([3]);
    expect(out.summary).toContain('1 con duda');
    expect(out.summary).toContain('no figura como responsable de IVA');
  });

  it('una carta de 50 platos hace UNA pregunta sobre el negocio, y se responde una vez', async () => {
    const dish = { product_type: 'prepared' };
    const { run, tools } = setup(
      [
        // La mitad sin impuesto y la mitad con IVA: es la misma pregunta.
        ...Array.from({ length: 50 }, (_, i) =>
          product(i + 1, `Zxqwv ${i + 1}`, i % 2 ? IVA_19 : null, dish),
        ),
        product(51, 'Leche condensada', IVA_19),
      ],
      { industries: ['restaurant', 'retail'] },
    );
    const out = await run('review_product_taxes', { limit: 100 });
    expect(out.data.doubts.map((row: any) => row.product_id)).toEqual([51]);
    const { business_question: question } = out.data;
    expect(question).toMatchObject({ products: 50, lowers_tax: 25 });
    expect(question.question).toContain('franquicia');
    expect(question.groups).toHaveLength(1);
    const [{ fiscal_category_code, product_ids }] = question.groups;
    expect(fiscal_category_code).toBe('RESTAURANTE');
    expect(product_ids).toHaveLength(50);
    expect(out.summary).toContain('1 con duda');
    expect(out.summary).toContain('50 productos esperan una sola respuesta sobre tu negocio');
    expect(out.next_step).toContain('UNA sola vez');

    const confirmed = await run('review_product_taxes', {
      proposals: product_ids.map((product_id: number) => ({
        product_id,
        fiscal_category_code,
        confidence: 'media',
        not_franchise: true,
      })),
    });
    expect(confirmed.data.business_question).toBeUndefined();
    expect(confirmed.data.batch_steps).toHaveLength(1);
    const [step] = confirmed.data.batch_steps;
    expect(step.arguments).toMatchObject({ not_franchise: true, product_ids });

    // La respuesta viaja en la tarjeta: se lee al aprobar y vale al aplicar.
    const card = await tools.get('assign_product_taxes')!.preview!(step.arguments, {} as any);
    expect(card.message).toContain('tu negocio no opera bajo franquicia');
    expect((await run('assign_product_taxes', step.arguments)).data.applied).toBe(50);
  });

  it('una carta mixta (platos, café y bar) hace UNA pregunta de franquicia', async () => {
    const { run } = setup(
      [
        product(1, 'Zxqwv', IVA_19, { product_type: 'prepared' }),
        product(2, 'Qwxzv', IVA_19, { product_type: 'prepared' }),
        product(3, 'Vzxqw', IVA_19, { product_type: 'prepared' }),
      ],
      { industries: ['restaurant'] },
    );
    const out = await run('review_product_taxes', {
      proposals: ['RESTAURANTE', 'CAFETERIA', 'BAR'].map((code, i) => ({
        product_id: i + 1,
        fiscal_category_code: code,
        confidence: 'media',
      })),
    });
    const { business_question: question } = out.data;
    expect(question).toMatchObject({ products: 3, lowers_tax: 3 });
    expect(question.groups.map((g: any) => [g.fiscal_category_code, g.product_ids])).toEqual([
      ['RESTAURANTE', [1]],
      ['CAFETERIA', [2]],
      ['BAR', [3]],
    ]);
    // «Solo lo preparado» sigue siendo de ese producto, no del negocio.
    expect(out.data.doubts.map((row: any) => row.product_id)).toEqual([2]);
    expect(out.data.doubts[0].why).toContain('Solo lo preparado');
    expect(out.summary).toContain(
      '3 productos esperan una sola respuesta sobre tu negocio y 1 de ellos, además, una propia.',
    );
    expect(out.data.batch_steps).toEqual([]);
  });

  it('con IVA y sin ser responsable no dice que está bien: avisa que no se puede vender', async () => {
    const { run } = setup([product(1, 'Camisas', IVA_19)], { responsibilities: ['O-49'] });
    const out = await run('review_product_taxes');
    expect(out.summary).toContain('0 bien');
    expect(out.summary).toContain(
      '1 producto cobra IVA, pero tu tienda no figura como responsable de IVA: así no se puede vender.',
    );
    expect(out.data.vat_not_allowed).toMatchObject({ products: 1, product_ids: [1] });
    expect(out.next_step).toContain('no digas que están bien');

    const ok = await setup([product(1, 'Camisas', IVA_19)]).run('review_product_taxes');
    expect(ok.summary).toContain('1 bien');
    expect(ok.data.vat_not_allowed).toBeUndefined();
  });

  it('las dudas de cada producto se siguen preguntando una por una', async () => {
    const { run } = setup([
      product(1, 'Leche entera chocolatada', IVA_19),
      product(2, 'Mortadela', IVA_19),
    ]);
    const out = await run('review_product_taxes');
    expect(out.data.doubts).toHaveLength(2);
    expect(out.data.business_question).toBeUndefined();
  });

  it('una lista de ids ilegible no se vuelve «todo el catálogo»', async () => {
    const { run } = setup(mixed());
    expect((await run('review_product_taxes', { product_ids: ['x'] })).error).toBeTruthy();
  });

  it('sin tabla publicada lo dice y no propone nada', async () => {
    const { run } = setup(mixed(), { official: [] });
    const out = await run('review_product_taxes');
    expect(out.data.batch_steps).toEqual([]);
    expect(out.summary).toContain('todavía no ha publicado');
  });

  it('aprobar un solo paso aplica solo ese, y Deshacer lo devuelve', async () => {
    const { run, tools, store } = setup(mixed());
    const before = store.products.map(stateOf);
    const { data } = await run('review_product_taxes');
    const step = data.batch_steps.find((s: any) =>
      s.arguments.product_ids.includes(1),
    );
    const tool = tools.get('assign_product_taxes')!;
    // El ejecutor repite el preview y compara: debe ser idéntico.
    const preview = await tool.preview!(step.arguments, {} as any);
    expect(await tool.preview!(step.arguments, {} as any)).toEqual(preview);
    expect(preview.changes).toEqual([
      expect.objectContaining({ label: 'Queso campesino' }),
    ]);
    expect(preview.message).toContain('Norma:');
    expect(preview.message).toContain(
      'Confianza alta. Motivo: Coincide con «Queso campesino»',
    );
    // Deja de cobrar 19 %: quien aprueba confirma la condición.
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('Al aprobar confirmas que se cumple:');

    const args = {
      ...step.arguments,
      [APPROVED_STATE_ARG]: preview.approvedState,
    };
    const snapshot = await tool.compensate!.capture(args, {} as any);
    const handlerOutput = await tool.handler!(args, {} as any);
    expect(JSON.parse(handlerOutput)).toMatchObject({
      data: { applied: 1 },
      verificado: true,
      quedo: {
        comprobados: 1,
        ejemplos: [{ product_id: 1, impuesto: expect.stringContaining('Exento') }],
      },
    });
    expect(stateOf(store.products[0]).assignments[0].tax_category_id).toBe(EXENTO.id);
    expect(store.products.slice(1).map(stateOf)).toEqual(before.slice(1));

    await tool.compensate!.undo({
      args,
      snapshot,
      handlerOutput,
      context: {},
    } as any);
    expect(store.products.map(stateOf)).toEqual(before);
  });

  it('si no puede releer el impuesto lo dice, sin invitar a repetir', async () => {
    const { run, tools, store } = setup(mixed());
    const { data } = await run('review_product_taxes');
    const args = data.batch_steps[0].arguments;
    const { approvedState } = await tools
      .get('assign_product_taxes')!
      .preview!(args, {} as any);
    const load = store.review.loadProducts.bind(store.review);
    jest.spyOn(store.review, 'loadProducts').mockImplementation(async (...query) => {
      if (store.update.mock.calls.length) throw new Error('timeout');
      return load(...query);
    });
    const out = await run('assign_product_taxes', {
      ...args,
      [APPROVED_STATE_ARG]: approvedState,
    });
    expect(out.error).toBeUndefined();
    expect(out).toMatchObject({ data: { applied: 1 }, verificado: false });
    expect(out.nota).toMatch(/No lo repitas/);
  });

  it('un producto que cambió después de la tarjeta no se toca', async () => {
    const { run, tools, store } = setup(mixed());
    const args = {
      fiscal_category_code: 'QUESO_FRESCO',
      product_ids: [1],
      confidence: 'alta',
    };
    const { approvedState } = await tools
      .get('assign_product_taxes')!
      .preview!(args, {} as any);
    store.products[0].product_tax_assignments = [];
    const out = await run('assign_product_taxes', {
      ...args,
      [APPROVED_STATE_ARG]: approvedState,
    });
    expect(out.error).toContain('No se cambió nada');
    expect(store.update).not.toHaveBeenCalled();
  });

  it('cada paso declara sus productos: la tarjeta suma y corta en 100', async () => {
    const { run, tools } = setup(
      Array.from({ length: 101 }, (_, i) =>
        product(i + 1, i % 2 ? 'Queso campesino' : 'Huevos de gallina', IVA_19),
      ),
    );
    const assign = tools.get('assign_product_taxes')!;
    const first = await run('review_product_taxes', { limit: 100 });
    const rest = await run('review_product_taxes', {
      after_id: first.data.next_after_id,
      batch_id: first.data.batch_id,
    });
    const countOf = async (steps: any[]) => {
      let sum = 0;
      for (const step of steps) {
        const { affectedRecords } = await assign.preview!(step.arguments, {} as any);
        sum += affectedRecords ?? 0;
      }
      return sum;
    };
    expect(first.data.batch_steps).toHaveLength(2);
    expect(await countOf(first.data.batch_steps)).toBe(100);
    expect(
      await countOf([...first.data.batch_steps, ...rest.data.batch_steps]),
    ).toBe(101);
    expect(first.next_step).toContain('hasta 100 productos');
    expect(first.next_step).not.toContain('500');
  });

  it('una tarjeta que esperó aplica lo que sigue igual a lo mostrado', async () => {
    const { run, tools, store } = setup([
      product(1, 'Queso campesino', IVA_19, { inclusive: false }),
      product(2, 'Queso campesino', IVA_19, { inclusive: false }),
    ]);
    const tool = tools.get('assign_product_taxes')!;
    expect(tool.revalidatesRows).toBe(true);
    const { data } = await run('review_product_taxes');
    const args = data.batch_steps[0].arguments;
    const { approvedState } = await tool.preview!(args, {} as any);
    // El precio final que se mostró del primero ya no es el que quedaría.
    store.products[0].base_price = 20000;
    const out = await run('assign_product_taxes', {
      ...args,
      [APPROVED_STATE_ARG]: approvedState,
    });
    expect(out.data).toMatchObject({ applied: 1, set_aside: 1 });
    expect(stateOf(store.products[0]).assignments[0].tax_category_id).toBe(IVA_19.id);
    expect(stateOf(store.products[1]).assignments[0].tax_category_id).toBe(EXENTO.id);
  });

  it.each([
    ['QUESO_FRESCO', 'baja'],
    ['LECHE', 'baja'],
    ['LECHE', 'alta'],
  ])('lo dudoso se aparta aunque el modelo lo mande a asignar (%s, %s)', async (fiscal_category_code, confidence) => {
    const { tools, run, store } = setup(mixed());
    const args = {
      fiscal_category_code,
      product_ids: [3],
      confidence,
    };
    const preview = await tools.get('assign_product_taxes')!.preview!(args, {} as any);
    expect(preview.status).toBe('error');
    expect((await run('assign_product_taxes', args)).error).toBeTruthy();
    expect(store.update).not.toHaveBeenCalled();
  });

  it('la tarjeta dice que quien aprueba confirma la condición', async () => {
    const { tools } = setup([product(1, 'Equipo Zxqwv', IVA_19)]);
    const preview = await tools.get('assign_product_taxes')!.preview!(
      {
        fiscal_category_code: 'COMPUTADOR_50',
        product_ids: [1],
        confidence: 'alta',
        condition_ok: true,
      },
      {} as any,
    );
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('Al aprobar confirmas que se cumple:');
    expect(preview.message).toContain('50 UVT');
  });

  it('un nombre dudoso solo llega a la tarjeta confirmado, y se dice cuál', async () => {
    const { run, tools, store } = setup([product(1, 'Lápiz labial', IVA_19)]);
    const first = await run('review_product_taxes');
    expect(first.data.batch_steps).toEqual([]);
    expect(first.data.doubts[0]).toMatchObject({ product_id: 1, for: 'tienda' });

    const again = await run('review_product_taxes', {
      proposals: [
        {
          product_id: 1,
          fiscal_category_code: 'LAPICES',
          confidence: 'alta',
          condition_ok: true,
        },
      ],
    });
    const [step] = again.data.batch_steps;
    const preview = await tools
      .get('assign_product_taxes')!
      .preview!(step.arguments, {} as any);
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('Confianza media.');
    expect(preview.message).toContain('Al aprobar confirmas que es «Lápices».');
    expect(preview.changes[0].to).toContain('«labial»');
    expect(store.update).not.toHaveBeenCalled();
  });

  it('un grupo con varios motivos los muestra y los guarda', async () => {
    const { run, tools, store } = setup([
      product(1, 'Pan tajado', IVA_19),
      product(2, 'Pan francés', IVA_19),
    ]);
    const { data } = await run('review_product_taxes');
    expect(data.batch_steps).toHaveLength(1);
    const args = data.batch_steps[0].arguments;
    const both = /«Pan tajado».*«Pan francés»/;
    const preview = await tools
      .get('assign_product_taxes')!
      .preview!(args, {} as any);
    expect(preview.message).toMatch(both);
    await run('assign_product_taxes', args);
    expect(store.logs[0].metadata.reason).toMatch(both);
  });

  it('deshace un cambio completo desde el historial', async () => {
    const { run, store } = setup(mixed());
    const before = store.products.map(stateOf);
    const { data } = await run('review_product_taxes');
    for (const step of data.batch_steps) {
      await run('assign_product_taxes', step.arguments);
    }
    const history = await run('list_product_tax_changes');
    expect(history.data.rows[0]).toMatchObject({
      batch_id: data.batch_id,
      products: 2,
      via: 'vex',
      approved_by: 'Ana Prueba',
    });
    const out = await run('revert_product_tax_changes', {
      batch_id: data.batch_id,
    });
    expect(out.data.applied).toBe(2);
    expect(store.products.map(stateOf)).toEqual(before);
  });

  it('al deshacer dice el motivo real de lo que no se toca', async () => {
    const { run, tools, store } = setup(mixed());
    const { data } = await run('review_product_taxes');
    for (const step of data.batch_steps) {
      await run('assign_product_taxes', step.arguments);
    }
    store.products.splice(1, 1);
    const preview = await tools
      .get('revert_product_tax_changes')!
      .preview!({ batch_id: data.batch_id }, {} as any);
    expect(preview.changes).toHaveLength(1);
    expect(preview.message).toContain('ya no está en el catálogo');
    expect(preview.message).not.toContain('ya es otro');
  });
});
