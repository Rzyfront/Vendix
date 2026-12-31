import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { EXAMPLE_RULES, exampleDesign } from '../../../domains/store/loyalty/programs/program-rules';
import { writeBatchArgsHash } from '../../../domains/store/vex/services/write-batch.service';
import { WriteBatchExecutorService } from '../../../domains/store/vex/services/write-batch-executor.service';
import { VexiVoiceConfirmationService } from '../../../domains/store/vexi/vexi-voice-confirmation.service';
import { VexiVoiceConsentService } from '../../../domains/store/vexi/vexi-voice-consent.service';
import { AIToolRegistry, toolPreviewHash } from '../ai-tool-registry';
import { APPROVED_STATE_ARG } from '../interfaces/tool.interface';
import { conceal } from './loyalty-tools.shared';
import { createLoyaltyTools, reasonText } from './loyalty.tools';

/** QUI-1492 — Vex consulta la tarjeta de fidelidad y propone cambios. */

const CONTEXT = { organization_id: 3, store_id: 7, user_id: 11, roles: [] };
const ACTOR = { organization_id: 3, store_id: 7, user_id: 11, is_super_admin: false };
const ABOUT = { currency: 'COP', timezone: 'America/Bogota' };
const design = { name: 'Café Uno', card_title: null, icon: 'star', ...exampleDesign(null) };
const ESTIMATE = {
  reward_cost: 9_000,
  cost_basis: 'cost',
  sales_per_reward: 210_000,
  percent: 4.3,
  sales_basis: 'history',
};
const COST = 'Cerca de $9.000 por premio, según el costo del producto; se entrega uno por cada $210.000 en ventas (4,3 %)';

const program = (over: Record<string, unknown> = {}) => ({
  id: 5,
  status: 'active',
  version: 2,
  is_owner: true,
  owner_store_name: 'Sede Norte',
  ends_on: null,
  design,
  rules: { ...EXAMPLE_RULES, reward_product_id: 9 },
  reward_label: 'Capuchino gratis',
  earn_products: [],
  earn_categories: [],
  conditions: ['Sumas 1 sello por cada compra pagada.'],
  missing: null,
  counts: { cards: 12, half_way: 4, live_rewards: 3 },
  stores: [{ store_id: 7, name: 'Sede Norte', is_active: true, is_owner: true }],
  ...over,
});
const overview = (current: unknown) => ({
  store: { id: 7, name: 'Sede Norte', timezone: 'America/Bogota' },
  program: current,
  previous: null,
  example: { design, rules: EXAMPLE_RULES },
});
const card = (over: Record<string, unknown> = {}) => ({
  id: 4,
  status: 'active',
  cycle_no: 1,
  customer_name: 'Ana Prueba',
  phone: '••• 4567',
  stamps: 2,
  stamps_required: 8,
  rewards: 0,
  voidable_rewards: 0,
  last_earned_at: new Date('2030-01-02T03:00:00Z'),
  enrolled_at: new Date('2030-01-01T15:00:00Z'),
  ledger: [],
  ledger_truncated: false,
  reward_history: [],
  ...over,
});

function setup(current: unknown = program()) {
  const deps = {
    programs: {
      overview: jest.fn().mockResolvedValue(overview(current)),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      activate: jest.fn().mockResolvedValue({}),
      pause: jest.fn().mockResolvedValue({}),
      rewardOfCard: jest
        .fn()
        .mockResolvedValue({ label: 'Capuchino gratis', estimate: ESTIMATE, currency: 'COP', ended: false }),
    },
    catalog: {
      store: jest.fn().mockResolvedValue({ id: 7, name: 'Sede Norte', timezone: 'America/Bogota' }),
      currency: jest.fn().mockResolvedValue('COP'),
      estimate: jest.fn().mockResolvedValue(ESTIMATE),
      itemNames: jest.fn().mockResolvedValue({ reward: 'Capuchino', earn_products: [], earn_categories: [] }),
    },
    storeSettings: {
      read: jest.fn().mockResolvedValue({
        enabled: true,
        offer_on_store_qr: true,
        offer_after_checkout: true,
        offer_own_qr: true,
        redeem_requires_card: false,
        own_qr: { outdated: false, current_url: 'https://tienda.example.com/fidelidad' },
      }),
    },
    customers: {
      list: jest.fn(),
      detail: jest.fn().mockResolvedValue(card()),
      adjust: jest.fn().mockResolvedValue({}),
      expiringRewards: jest.fn(),
    },
    sales: { order: jest.fn() },
    results: { read: jest.fn() },
  };
  const tools = new Map(createLoyaltyTools(deps as never).map((tool) => [tool.name, tool]));
  return {
    deps,
    tools,
    run: async (name: string, args: Record<string, unknown> = {}, context: object = CONTEXT) =>
      JSON.parse(await tools.get(name)!.handler!(args, context as never)),
    preview: (name: string, args: Record<string, unknown> = {}) =>
      tools.get(name)!.preview!(args, CONTEXT as never),
    writes: () => [
      deps.programs.create,
      deps.programs.update,
      deps.programs.activate,
      deps.programs.pause,
      deps.customers.adjust,
    ],
  };
}
const ADJUST = { card_id: 4, stamps: 1, reason: 'No se registró en la caja' };
const WRITES: Array<[string, Record<string, unknown>, unknown]> = [
  ['save_loyalty_program', { min_purchase: 20_000 }, program()],
  ['activate_loyalty_program', {}, program({ status: 'paused' })],
  ['pause_loyalty_program', {}, program()],
  ['adjust_loyalty_stamps', ADJUST, program()],
];

describe('herramientas de la tarjeta de fidelidad', () => {
  it('cada una pide el permiso de su pantalla, y todo cambio pide aprobar una vista previa', () => {
    const { tools } = setup();
    const contract = [...tools.values()].map((tool) => [
      tool.name,
      tool.requiredPermissions,
      tool.readOnly ? 'consulta' : tool.requiresConfirmation && tool.preview ? 'propone' : 'SIN APROBAR',
    ]);
    expect(contract).toEqual([
      ['get_loyalty_program', ['store:loyalty:read'], 'consulta'],
      ['get_loyalty_results', ['store:loyalty:adjust'], 'consulta'],
      ['find_loyalty_card', ['store:loyalty:read'], 'consulta'],
      ['explain_loyalty_sale', ['store:loyalty:read'], 'consulta'],
      ['list_expiring_loyalty_rewards', ['store:loyalty:read'], 'consulta'],
      ['save_loyalty_program', ['store:loyalty:manage'], 'propone'],
      ['activate_loyalty_program', ['store:loyalty:manage'], 'propone'],
      ['pause_loyalty_program', ['store:loyalty:manage'], 'propone'],
      ['adjust_loyalty_stamps', ['store:loyalty:adjust'], 'propone'],
    ]);
  });

  it.each([...setup().tools.keys()])('%s: fuera de una tienda no hace nada', async (name) => {
    const { run, writes } = setup();
    expect(await run(name, {}, { organization_id: 3, user_id: 11, roles: [] })).toMatchObject({
      error: expect.stringContaining('Entra a una tienda'),
    });
    for (const write of writes()) expect(write).not.toHaveBeenCalled();
  });

  it('si Vendix no la ofrece, lo dice y no cambia nada', async () => {
    const { deps, run, preview } = setup();
    deps.programs.overview.mockRejectedValue(new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE));
    expect(await run('get_loyalty_program')).toMatchObject({ error_code: 'LOYALTY_NOT_AVAILABLE' });
    expect(await preview('pause_loyalty_program')).toMatchObject({ status: 'error', changes: [] });
    expect(await run('pause_loyalty_program')).toHaveProperty('error');
    expect(deps.programs.pause).not.toHaveBeenCalled();
  });
});

describe('lo que nunca sale', () => {
  it('tapa enlaces y celulares, y deja fechas, dinero y números de orden', () => {
    const at = new Date('2030-01-31T23:59:00Z');
    expect(
      conceal({
        link: 'Mira https://tienda.example.com/fidelidad/abc y www.example.com/x',
        phones: ['3001234567', '+57 300 123 4567', '300-123-4567', '+15551234567'],
        safe: ['2030-01-31T23:59:00-05:00', '2030-01-31', '$3.001.234.567', 'ORD-3001234567', '3000'],
        at,
      }),
    ).toEqual({
      link: 'Mira (enlace oculto) y (enlace oculto)',
      phones: ['••• 4567', '••• 4567', '••• 4567', '••• 4567'],
      safe: ['2030-01-31T23:59:00-05:00', '2030-01-31', '$3.001.234.567', 'ORD-3001234567', '3000'],
      at,
    });
  });

  it('la vista previa avisa si lo que se aprueba sale tapado', async () => {
    const { preview } = setup();
    const notice = expect.stringContaining('al aprobar se guarda completo');
    const hidden = await preview('save_loyalty_program', { terms_text: 'Escribe al 3001234567' });
    expect(JSON.stringify(hidden.changes)).toContain('••• 4567');
    expect(hidden.message).toEqual(notice);
    expect((await preview('save_loyalty_program', { terms_text: 'Solo en la tienda' })).message).not.toEqual(notice);
  });

  it('la configuración no trae el enlace del QR', async () => {
    const { run } = setup(program({ conditions: ['Escribe al 3001234567 o a https://example.com'] }));
    const answer = await run('get_loyalty_program');
    expect(answer).toMatchObject({ enabled_in_store: true, program: { reward: 'Capuchino gratis', status_label: 'Activa' } });
    expect(JSON.stringify(answer)).not.toMatch(/https?:|3001234567/);
  });
});

describe('consultas', () => {
  it('los resultados son totales: ni clientes ni cajeros', async () => {
    const { deps, run } = setup();
    deps.results.read.mockResolvedValue({
      range: { from: '2030-01-01', to: '2030-01-31' },
      currency: 'COP',
      has_data: true,
      summary: { rewards: 3 },
      campaigns: [],
      unusual: [{ cashier: 'Persona Cajera' }],
      cashiers: [{ cashier: 'Persona Cajera' }],
    });
    const answer = await run('get_loyalty_results', { date_from: '2030-01-01', date_to: '2030-01-31' });
    expect(answer).toMatchObject({ summary: { rewards: 3 }, unusual_movements: 1 });
    expect(JSON.stringify(answer)).not.toContain('Cajera');

    deps.results.read.mockClear();
    expect(await run('get_loyalty_results', { date_from: '2030-02-01', date_to: '2030-01-31' })).toHaveProperty('error');
    expect(deps.results.read).not.toHaveBeenCalled();
  });

  it('busca la tarjeta: con varias las lista, con una muestra sus movimientos', async () => {
    const { deps, run } = setup();
    expect(await run('find_loyalty_card')).toHaveProperty('error');
    expect(deps.customers.list).not.toHaveBeenCalled();

    const row = { id: 4, customer_name: 'Ana Prueba', phone: '••• 4567', stamps: 2 };
    deps.customers.list.mockResolvedValue({ total: 2, data: [row, { ...row, id: 6 }] });
    expect(await run('find_loyalty_card', { search: 'ana' })).toMatchObject({
      total: 2,
      cards: [{ card_id: 4 }, { card_id: 6 }],
    });

    deps.customers.list.mockResolvedValue({ total: 1, data: [row] });
    deps.customers.detail.mockResolvedValue(
      card({
        ledger: [
          { id: '1', kind: 'manual', stamps: 1, store: 'Sede Norte', source_number: null, reason: 'Llamó del 3001234567', actor: 'Persona Cajera', created_at: new Date('2030-01-02T03:00:00Z') },
        ],
      }),
    );
    const one = await run('find_loyalty_card', { search: 3001234567 });
    // Las 3:00 en UTC todavía son el día anterior en la tienda.
    expect(one).toMatchObject({
      card: { card_id: 4, last_earned_at: '2030-01-01' },
      movements: [{ day: '2030-01-01', kind: 'Ajuste a mano', reason: 'Llamó del ••• 4567' }],
    });
    expect(deps.customers.list).toHaveBeenLastCalledWith(ACTOR, expect.objectContaining({ search: '3001234567' }));
  });

  it('explica por qué una venta no dio sello con las cifras de la tienda', async () => {
    const { deps, run } = setup();
    const sale = {
      status: 'done',
      stamps: 0,
      reason: 'below_minimum',
      reason_facts: { min_purchase: 15_000, amount_per_stamp: null, last_stamp_at: null },
      card: null,
      rewards: [],
    };
    deps.sales.order.mockResolvedValue(sale);
    expect(await run('explain_loyalty_sale', { order_id: 8 })).toMatchObject({
      explanation: 'La compra es menor a $15.000.',
    });
    expect(deps.sales.order).toHaveBeenCalledWith(7, 8);

    deps.sales.order.mockResolvedValue({ ...sale, status: 'pending', reason: null });
    expect((await run('explain_loyalty_sale', { order_id: 8 })).explanation).toContain('Todavía no hay resultado');

    deps.storeSettings.read.mockResolvedValue({ enabled: false });
    expect((await run('explain_loyalty_sale', { order_id: 8 })).error).toContain('apagada en esta tienda');
  });

  it('la espera se dice con la hora de la tienda', () => {
    const facts = { min_purchase: 0, amount_per_stamp: null, last_stamp_at: new Date('2030-01-02T03:05:00Z') };
    expect(reasonText('cooldown', facts as never, ABOUT)).toContain('el 2030-01-01 a las 22:05');
  });

  it('los premios por vencer salen con su día y el celular oculto', async () => {
    const { deps, run } = setup();
    deps.customers.expiringRewards.mockResolvedValue({
      total: 1,
      data: [
        { card_id: 4, customer_name: 'Ana Prueba', phone: '••• 4567', label: 'Capuchino gratis', reserved: false, expires_at: new Date('2030-01-06T03:00:00Z') },
      ],
    });
    expect(await run('list_expiring_loyalty_rewards')).toEqual({
      days: 7,
      total: 1,
      rewards: [
        { card_id: 4, customer_name: 'Ana Prueba', phone: '••• 4567', reserved: false, reward: 'Capuchino gratis', expires_on: '2030-01-05' },
      ],
    });
    expect(await run('list_expiring_loyalty_rewards', { days: 90 })).toHaveProperty('error');
  });
});

describe('proponer cambios', () => {
  it.each(WRITES)('%s: la vista previa trae el costo y no escribe', async (name, args, current) => {
    const { preview, writes } = setup(current);
    const shown = await preview(name, args);
    expect(shown.status).toBe('ok');
    expect(shown.changes).toContainEqual(
      name === 'pause_loyalty_program'
        ? expect.objectContaining({ field: 'reward_cost', to: 'No genera costo' })
        : expect.objectContaining({ field: 'reward_cost', to: COST }),
    );
    for (const write of writes()) expect(write).not.toHaveBeenCalled();
  });

  it.each(WRITES)('%s: aprobado, escribe una vez y relee', async (name, args, current) => {
    const { preview, run, writes } = setup(current);
    const { approvedState } = await preview(name, args);
    // Pasa por la base como JSON, igual que la propuesta guardada.
    const signed = JSON.parse(JSON.stringify({ ...args, [APPROVED_STATE_ARG]: approvedState }));
    expect(await run(name, signed)).toMatchObject({ verificado: true });
    expect(writes().flatMap((write) => write.mock.calls)).toHaveLength(1);
  });

  it.each(WRITES)('%s: si cambió después de la vista previa, no aplica nada', async (name, args, current) => {
    const { deps, preview, run, writes } = setup(current);
    const { approvedState } = await preview(name, args);
    deps.programs.overview.mockResolvedValue(overview({ ...(current as object), version: 3 }));
    deps.customers.detail.mockResolvedValue(card({ stamps: 5 }));
    expect((await run(name, { ...args, [APPROVED_STATE_ARG]: approvedState })).error).toContain('cambió después');
    for (const write of writes()) expect(write).not.toHaveBeenCalled();
  });

  it.each(WRITES.filter(([name, , current]) => current && name !== 'adjust_loyalty_stamps'))(
    '%s: al guardar se vuelve a comparar con lo aprobado',
    async (name, args, current) => {
      const { preview, run, writes } = setup(current);
      const { approvedState } = await preview(name, args);
      await run(name, { ...args, [APPROVED_STATE_ARG]: approvedState });
      const [call] = writes().flatMap((write) => write.mock.calls);
      expect(call.at(-1)).toBe((approvedState as { program: string }).program);
    },
  );

  it.each(WRITES.slice(0, 3))('%s: solo la tienda que creó la tarjeta', async (name, args, current) => {
    const { preview, run, writes } = setup({ ...(current as object), is_owner: false });
    expect(await preview(name, args)).toMatchObject({ status: 'error', message: expect.stringContaining('Sede Norte') });
    expect(await run(name, args)).toHaveProperty('error');
    for (const write of writes()) expect(write).not.toHaveBeenCalled();
  });

  it('muestra solo lo que cambia, y qué pasa con las tarjetas empezadas', async () => {
    const { deps, preview, run } = setup();
    const shown = await preview('save_loyalty_program', { min_purchase: 20_000 });
    expect(shown.changes.map(({ field, from, to }) => [field, from, to])).toEqual([
      ['min_purchase', '$15.000', '$20.000'],
      ['reward_cost', null, COST],
    ]);
    expect(shown.message).toContain('Las tarjetas ya empezadas (12) terminan con las condiciones de antes');

    await run('save_loyalty_program', { min_purchase: 20_000 });
    // El diseño no cambió: no se manda.
    expect(deps.programs.update).toHaveBeenCalledWith(ACTOR, 5, {
      rules: expect.objectContaining({ min_purchase: 20_000, reward_product_id: 9 }),
    }, undefined, expect.any(String));
  });

  it('una tarjeta nueva queda en borrador y dice qué le falta', async () => {
    const { deps, preview, run } = setup(null);
    const shown = await preview('save_loyalty_program', { name: 'Nueva', bg_color: '#FFFFFF' });
    expect(shown.message).toContain('Queda en borrador');
    expect(shown.message).toContain('Escoge el producto que se gana.');
    // Sobre blanco, el texto se vuelve oscuro para que se lea.
    expect(shown.changes).toContainEqual(expect.objectContaining({ field: 'fg_color', to: '#000000' }));
    await run('save_loyalty_program', { name: 'Nueva', bg_color: '#FFFFFF' });
    expect(deps.programs.create).toHaveBeenCalledTimes(1);
    expect(deps.programs.activate).not.toHaveBeenCalled();
  });

  it.each([
    [{ stamps_required: 40 }, 'de 3 a 20'],
    [{ bg_color: 'rojo' }, 'Los colores van como'],
    [{ min_purchase: 15_000 }, 'ya está así'],
    [{}, 'qué cambia'],
    // Un producto no puede volverse un descuento sin decir de cuánto.
    [{ reward_type: 'percent' }, 'Escribe el valor del premio.'],
  ])('rechaza %j', async (args, message) => {
    const { deps, preview, run } = setup();
    expect(await preview('save_loyalty_program', args)).toMatchObject({
      status: 'error',
      message: expect.stringContaining(message),
    });
    expect((await run('save_loyalty_program', args)).error).toContain(message);
    expect(deps.programs.update).not.toHaveBeenCalled();
  });

  it('con varias sedes, el premio se cambia en pantalla', async () => {
    const stores = [1, 2].map((store_id) => ({ store_id, name: 'Sede', is_active: true, is_owner: store_id === 1 }));
    const { preview } = setup(program({ stores }));
    expect(await preview('save_loyalty_program', { reward_product_id: 10 })).toMatchObject({
      status: 'error',
      message: expect.stringContaining('Marketing › Fidelidad'),
    });
    expect(await preview('save_loyalty_program', { min_purchase: 20_000 })).toMatchObject({ status: 'ok' });
  });

  it('no activa un borrador incompleto ni sin confirmar la marca', async () => {
    const incomplete = setup(program({ status: 'draft', missing: 'Escoge el producto que se gana.' }));
    expect((await incomplete.run('activate_loyalty_program', { accept_brand: true })).error).toContain('Escoge el producto');

    const { deps, run } = setup(program({ status: 'draft' }));
    expect((await run('activate_loyalty_program')).error).toContain('la marca y el logo');
    expect(deps.programs.activate).not.toHaveBeenCalled();
    await run('activate_loyalty_program', { accept_brand: true });
    expect(deps.programs.activate).toHaveBeenCalledWith(ACTOR, 5, true, undefined, expect.any(String));
  });

  it('el mismo ajuste aprobado lleva la misma llave; otra vista previa, otra', async () => {
    const { deps, preview, run } = setup();
    const first = { ...ADJUST, [APPROVED_STATE_ARG]: (await preview('adjust_loyalty_stamps', ADJUST)).approvedState };
    const second = { ...ADJUST, [APPROVED_STATE_ARG]: (await preview('adjust_loyalty_stamps', ADJUST)).approvedState };
    for (const args of [first, first, second]) await run('adjust_loyalty_stamps', args);
    // El libro vuelve a compararla con la tarjeta bloqueada.
    expect(deps.customers.adjust.mock.lastCall![2].expected).toEqual({ cycle_no: card().cycle_no, stamps: card().stamps });
    const [a, again, b] = deps.customers.adjust.mock.calls.map(([, , dto]) => dto.idempotency_key);
    expect(again).toBe(a);
    expect(b).not.toBe(a);
  });

  it('avisa si el ajuste completa la tarjeta o anula un premio', async () => {
    const { deps, preview } = setup();
    deps.customers.detail.mockResolvedValue(card({ stamps: 7 }));
    expect(await preview('adjust_loyalty_stamps', ADJUST)).toMatchObject({
      status: 'warning',
      message: expect.stringContaining('gana su premio'),
    });
    const remove = { ...ADJUST, stamps: -1 };
    deps.customers.detail.mockResolvedValue(card({ stamps: 0, voidable_rewards: 1 }));
    expect(await preview('adjust_loyalty_stamps', remove)).toMatchObject({
      status: 'warning',
      message: expect.stringContaining('se anulará un premio'),
    });
    deps.customers.detail.mockResolvedValue(card({ stamps: 0 }));
    expect(await preview('adjust_loyalty_stamps', remove)).toMatchObject({ status: 'error' });
  });

  it.each([
    [{ stamps: 4 }, 'de 1 a 3'],
    [{ stamps: 0 }, 'de 1 a 3'],
    [{ reason: 'corto' }, 'motivo'],
  ])('no ajusta con %j', async (over, message) => {
    const { deps, run } = setup();
    expect((await run('adjust_loyalty_stamps', { ...ADJUST, ...over })).error).toContain(message);
    expect(deps.customers.adjust).not.toHaveBeenCalled();
  });
});

describe('aprobar un ajuste de sellos', () => {
  const TOOL = 'adjust_loyalty_stamps';
  const inStore = <T>(work: () => Promise<T>) =>
    RequestContextService.runIsolated({ ...CONTEXT, permissions: ['store:loyalty:adjust'] } as never, work);

  /** La propuesta como queda guardada, con lo que firmó su vista previa. */
  async function propose() {
    const { deps, tools } = setup();
    const confirmations = { issue: jest.fn().mockResolvedValue('token'), redeem: jest.fn().mockResolvedValue('ok') };
    const registry = new AIToolRegistry(confirmations as never);
    registry.register(tools.get(TOOL)!);
    const { arguments: args, preview } = await registry.previewForConsent(TOOL, { ...ADJUST });
    const signed = JSON.parse(JSON.stringify(args));
    return { deps, registry, confirmations, signed, preview, key: signed[APPROVED_STATE_ARG].idempotency_key };
  }

  async function approveLate({ registry, confirmations, signed, preview }: Awaited<ReturnType<typeof propose>>) {
    const step = {
      step_id: 's1',
      order: 1,
      tool: TOOL,
      arguments: signed,
      label: 'Sumar 1 sello',
      args_hash: writeBatchArgsHash(TOOL, signed),
      preview_hash: toolPreviewHash(preview),
      tool_version: '1',
      preview,
      affected_records: 1,
      compensable: false,
      status: 'pending',
    };
    const row = {
      id: 'b1',
      ...CONTEXT,
      conversation_id: 9,
      status: 'proposed',
      steps: [step],
      created_at: new Date(Date.now() - 31 * 60_000),
    };
    const executor = new WriteBatchExecutorService(
      { ai_agent_write_batches: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } } as never,
      { loadOwned: async () => row, getView: async () => ({ id: 'b1' }) } as never,
      registry,
      confirmations as never,
      {
        applyDurableEffect: async (_input: unknown, dispatch: () => Promise<string>) => ({
          output: await dispatch(),
          result: { status: 'ok', effect_status: 'applied' },
        }),
      } as never,
      { recordApplied: jest.fn(), recordAppliedNarration: jest.fn() } as never,
      { log: jest.fn() } as never,
      { consumeAIQuota: jest.fn() } as never,
      { emit: jest.fn() } as never,
    );
    await executor.approve({ batchId: 'b1', userId: CONTEXT.user_id, stepIds: ['s1'] });
  }

  it('a los 31 minutos se aplica una vez, con la llave de la propuesta', () =>
    inStore(async () => {
      const proposal = await propose();
      await approveLate(proposal);
      expect(proposal.deps.customers.adjust.mock.calls).toEqual([
        [ACTOR, ADJUST.card_id, expect.objectContaining({ stamps: 1, idempotency_key: proposal.key })],
      ]);
    }));

  it('a los 31 minutos, si la tarjeta cambió, no se aplica nada', () =>
    inStore(async () => {
      const proposal = await propose();
      proposal.deps.customers.detail.mockResolvedValue(card({ stamps: 3 }));
      await approveLate(proposal);
      expect(proposal.deps.customers.adjust).not.toHaveBeenCalled();
    }));

  it('por voz se puede aprobar la misma propuesta', () =>
    inStore(async () => {
      const { registry, signed, preview } = await propose();
      const session = { conversationId: 9, agentKey: 'vexi', objectiveId: 'o1', stepId: null };
      let proposal: Record<string, unknown> = {};
      const consent = {
        validateSession: async () => session,
        registerProposal: async (input: { arguments: unknown; preview: unknown }) => {
          proposal = {
            ...session,
            ...input,
            argumentsHash: VexiVoiceConsentService.hash(input.arguments),
            previewHash: toolPreviewHash(input.preview as never),
          };
          return { proposal_id: 'p1' };
        },
        getProposal: async () => proposal,
        issueChallenge: async () => ({ challenge_id: 'c1' }),
      };
      const authority = {
        resolveAuthority: async () => ({
          objective_id: 'o1',
          step_id: null,
          authorizedDefinitions: [{ function: { name: TOOL } }],
        }),
        assertWritable: jest.fn(),
        runAuthorized: (_current: unknown, work: () => unknown) => work(),
      };
      const voice = new VexiVoiceConfirmationService(
        consent as never,
        authority as never,
        registry,
        {} as never,
        {} as never,
        {} as never,
      );
      const challenge = await voice.challenge({
        session_id: 's1',
        tool: TOOL,
        arguments: signed,
        confirmation_token: 'token',
      });
      expect(challenge).toMatchObject({ challenge_id: 'c1', preview: { target: preview.target } });
      // El permiso firmado cubre estos mismos argumentos.
      expect(proposal.arguments).toEqual(signed);
    }));

  it('una propuesta nueva no hereda la llave que mande el modelo', () =>
    inStore(async () => {
      const { registry, signed, key } = await propose();
      const copied = () => JSON.parse(JSON.stringify(signed));
      const batch = await registry.previewForConsent(TOOL, copied());
      expect(batch.arguments[APPROVED_STATE_ARG]).not.toHaveProperty('idempotency_key', key);
      const single = await registry.executeTool(TOOL, copied()).catch((error) => error.getResponse().details);
      expect(single.arguments[APPROVED_STATE_ARG].idempotency_key).toEqual(expect.any(String));
      expect(single.arguments[APPROVED_STATE_ARG].idempotency_key).not.toBe(key);
    }));
});
