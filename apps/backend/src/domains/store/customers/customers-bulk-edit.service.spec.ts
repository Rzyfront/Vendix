import { CustomersBulkEditService } from './customers-bulk-edit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { CrmSegmentMembersService } from './crm/segments/crm-segment-members.service';
import {
  BulkCustomerTagActionMode,
  BulkEditCustomersDto,
} from './dto/bulk-edit-customers.dto';

/**
 * Edición masiva de clientes: preview read-only, apply tolerante a fallos,
 * multi-tenant y tarifa.
 *
 * Los mocks reproducen el contrato de `StorePrismaService`: `price_tiers`,
 * `crm_tags` y `crm_customer_tags` llegan YA filtrados por tienda, y `users`
 * no, así que el filtro de tienda de `users` vive en el `where` de este
 * servicio y es lo que se vigila aquí.
 */
describe('CustomersBulkEditService', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: 10,
    first_name: 'Ana',
    last_name: 'Díaz',
    legal_name: null,
    phone: '3001112233',
    person_type: null,
    tax_regime: null,
    is_withholding_agent: false,
    ciiu_code: null,
    fiscal_responsibilities: [],
    state: 'active',
    email: 'ana@example.com',
    document_type: 'CC',
    document_number: '10203040',
    store_users: [{ price_tier_id: null }],
    user_roles: [{ id: 1 }],
    ...over,
  });

  let contextSpy: jest.SpyInstance;
  const as = (context: Record<string, unknown>) =>
    contextSpy.mockReturnValue({ store_id: 2, user_id: 7, ...context });
  beforeEach(() => {
    contextSpy = jest.spyOn(RequestContextService, 'getContext');
    as({ is_owner: true });
  });
  afterEach(() => contextSpy.mockRestore());

  const createService = () => {
    const prisma = {
      users: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      store_users: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      orders: { groupBy: jest.fn().mockResolvedValue([]) },
      payments: { findMany: jest.fn().mockResolvedValue([]) },
      crm_consent_events: { createMany: jest.fn().mockResolvedValue({}) },
      crm_segments: { findMany: jest.fn().mockResolvedValue([]) },
      crm_segment_members: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      crm_segment_member_events: { create: jest.fn().mockResolvedValue({}) },
      price_tiers: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      crm_tags: { count: jest.fn().mockResolvedValue(0) },
      crm_customer_tags: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      // Transacción por cliente: el mock recibe el callback y le pasa el mismo
      // objeto como `Prisma.TransactionClient`.
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation(async (callback: never) =>
      (callback as unknown as (tx: unknown) => Promise<unknown>)(prisma),
    );
    const customersService = {
      update: jest.fn().mockImplementation(async (_storeId, id) => ({ id })),
      announceContactChange: jest.fn(),
    };
    const segmentMembers = new CrmSegmentMembersService(
      prisma as never,
      {} as never,
    );
    const refreshCounts = jest
      .spyOn(segmentMembers, 'refreshCounts')
      .mockResolvedValue(undefined);
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const service = new CustomersBulkEditService(
      prisma as never,
      customersService as never,
      segmentMembers,
      audit as never,
    );
    return { service, prisma, customersService, refreshCounts, audit };
  };

  const dto = (over: Partial<BulkEditCustomersDto> = {}): BulkEditCustomersDto =>
    ({
      ids: [10],
      changes: { phone: '3009998877' },
      ...over,
    }) as BulkEditCustomersDto;

  // ── Preview ───────────────────────────────────────────────────────────

  it('el preview calcula el diff y NO escribe nada', async () => {
    const { service, prisma, customersService } = createService();
    prisma.users.findMany.mockResolvedValue([row()]);

    const result = await service.preview(2, dto());

    expect(result).toMatchObject({ total: 1, ok: 1, warnings: 0, errors: 0 });
    expect(result.items[0]).toMatchObject({
      id: 10,
      name: 'Ana Díaz',
      status: 'ok',
      changes: [{ field: 'phone', current: '3001112233', next: '3009998877' }],
    });
    expect(customersService.update).not.toHaveBeenCalled();
  });

  it('un cliente de otra tienda no entra al lote (filtro de tienda en la consulta)', async () => {
    const { service, prisma } = createService();
    prisma.users.findMany.mockResolvedValue([]);

    const result = await service.preview(2, dto());

    expect(prisma.users.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: [10] },
          store_users: { some: { store_id: 2 } },
        }),
      }),
    );
    expect(result.items[0]).toMatchObject({
      status: 'error',
      code: 'CUST_FIND_001',
    });
  });

  it('staff o manager de la tienda se rechaza por fila y sin abortar el lote', async () => {
    const { service, prisma } = createService();
    prisma.users.findMany.mockResolvedValue([
      row({ id: 10 }),
      row({ id: 11, user_roles: [] }),
    ]);

    const result = await service.preview(2, dto({ ids: [10, 11] }));

    expect(result.total).toBe(2);
    expect(result.ok).toBe(1);
    expect(result.errors).toBe(1);
    expect(result.items[1]).toMatchObject({
      status: 'error',
      code: 'CUST_VALIDATE_001',
    });
    expect(result.items[1].message).toContain('staff o manager');
  });

  it('un cliente archivado no se edita en lote', async () => {
    const { service, prisma } = createService();
    prisma.users.findMany.mockResolvedValue([row({ state: 'archived' })]);

    const result = await service.preview(2, dto());

    expect(result.items[0]).toMatchObject({
      status: 'error',
      code: 'CUST_FIND_001',
    });
    expect(result.items[0].message).toContain('archivado');
  });

  it('una tarifa que no es de cliente, está inactiva o es de otra tienda se rechaza sin escribir', async () => {
    const { service, prisma, customersService } = createService();
    prisma.price_tiers.findFirst.mockResolvedValue(null);

    await expect(
      service.apply(2, dto({ changes: { price_tier_id: 99 } })),
    ).rejects.toMatchObject({ errorCode: 'CUST_PRICE_TIER_001' });
    expect(prisma.price_tiers.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 99, kind: 'customer_tier', is_active: true },
      }),
    );
    expect(customersService.update).not.toHaveBeenCalled();
  });

  it('asignar tarifa sobre una distinta cuenta la sobrescritura y la avisa', async () => {
    const { service, prisma } = createService();
    prisma.price_tiers.findFirst.mockResolvedValue({ id: 5, name: 'Mayorista' });
    prisma.price_tiers.findMany.mockResolvedValue([{ id: 3, name: 'Minorista' }]);
    prisma.users.findMany.mockResolvedValue([
      row({ store_users: [{ price_tier_id: 3 }] }),
    ]);

    const result = await service.preview(
      2,
      dto({ changes: { price_tier_id: 5 } }),
    );

    expect(result.tier_overwrite_count).toBe(1);
    expect(result.items[0].status).toBe('warning');
    expect(result.items[0].message).toContain('Minorista');
    expect(result.items[0].changes).toEqual([
      { field: 'price_tier_id', current: 3, next: 5 },
    ]);
  });

  it('«Sin tarifa» (null) limpia y no consulta el catálogo de tarifas', async () => {
    const { service, prisma } = createService();
    prisma.users.findMany.mockResolvedValue([
      row({ store_users: [{ price_tier_id: 3 }] }),
    ]);
    prisma.price_tiers.findMany.mockResolvedValue([{ id: 3, name: 'Minorista' }]);

    const result = await service.preview(
      2,
      dto({ changes: { price_tier_id: null } }),
    );

    expect(prisma.price_tiers.findFirst).not.toHaveBeenCalled();
    expect(result.items[0].changes).toEqual([
      { field: 'price_tier_id', current: 3, next: null },
    ]);
    expect(result.items[0].status).toBe('warning');
  });

  it('persona jurídica sin razón social es un error de fila, no de lote', async () => {
    const { service, prisma } = createService();
    // Documento NIT para que la compuerta que falla sea la de razón social y no
    // la de coherencia persona/documento (que tiene su propio mensaje).
    prisma.users.findMany.mockResolvedValue([
      row({ document_type: 'NIT', document_number: '900123456' }),
    ]);

    const result = await service.preview(
      2,
      dto({ changes: { person_type: 'JURIDICA' } }),
    );

    expect(result.items[0]).toMatchObject({
      status: 'error',
      code: 'CUST_VALIDATE_001',
    });
    expect(result.items[0].message).toContain('razón social');
  });

  it('un lote sin cambios se rechaza en vez de reportar éxito vacío', async () => {
    const { service, prisma } = createService();

    await expect(service.preview(2, dto({ changes: {} }))).rejects.toMatchObject(
      { errorCode: 'CUST_VALIDATE_001' },
    );
    expect(prisma.users.findMany).not.toHaveBeenCalled();
  });

  it('deduplica los ids del lote', async () => {
    const { service, prisma } = createService();
    prisma.users.findMany.mockResolvedValue([row()]);

    await service.preview(2, dto({ ids: [10, 10, 10] }));

    expect(prisma.users.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: [10] } }),
      }),
    );
  });

  // ── Apply ─────────────────────────────────────────────────────────────

  it('apply envía SIEMPRE nombre y apellido para no vaciarlos al editar un solo campo', async () => {
    const { service, prisma, customersService } = createService();
    prisma.users.findMany.mockResolvedValue([row()]);

    const result = await service.apply(2, dto({ changes: { phone: '3009998877' } }));

    expect(result).toMatchObject({ total: 1, successful: 1, failed: 0 });
    expect(customersService.update).toHaveBeenCalledWith(
      2,
      10,
      {
        first_name: 'Ana',
        last_name: 'Díaz',
        phone: '3009998877',
      },
      expect.anything(),
      { lean: true },
    );
    // QUI-1256: la Bandeja se entera del teléfono nuevo, ya confirmado.
    expect(customersService.announceContactChange).toHaveBeenCalledWith(2, 10);
  });

  it('QUI-1256: sin cambio de teléfono, o si la fila falla, no avisa a la Bandeja', async () => {
    const { service, prisma, customersService } = createService();
    prisma.users.findMany.mockResolvedValue([row()]);
    await service.apply(2, dto({ changes: { first_name: 'Luisa' } }));
    customersService.update.mockRejectedValueOnce(new Error('no'));
    await service.apply(2, dto({ changes: { phone: '3009998877' } }));
    expect(customersService.announceContactChange).not.toHaveBeenCalled();
  });

  it('un cliente que ya tenía los valores se reporta como omitido y no se escribe', async () => {
    const { service, prisma, customersService } = createService();
    prisma.users.findMany.mockResolvedValue([
      row({ phone: '3009998877' }),
    ]);

    const result = await service.apply(2, dto({ changes: { phone: '3009998877' } }));

    expect(result).toMatchObject({ total: 1, successful: 0, skipped: 1, failed: 0 });
    expect(result.results[0]).toMatchObject({ id: 10, status: 'skipped' });
    // Reenviar el mismo valor no debe tocar `updated_at` ni disparar queries
    // de escritura: el resumen tiene que decir «omitido», no «editado».
    expect(customersService.update).not.toHaveBeenCalled();
  });

  it('la fila que falla no aborta el resto y se reporta con su motivo', async () => {
    const { service, prisma, customersService } = createService();
    prisma.users.findMany.mockResolvedValue([row({ id: 10 }), row({ id: 11 })]);
    customersService.update.mockImplementation(async (_storeId, id) => {
      if (id === 10) {
        throw Object.assign(new Error('documento duplicado'), {
          errorCode: 'SYS_CONFLICT_001',
        });
      }
      return { id };
    });

    const result = await service.apply(2, dto({ ids: [10, 11] }));

    expect(result.total).toBe(2);
    expect(result.successful).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.results[0]).toMatchObject({
      id: 10,
      name: 'Ana Díaz',
      status: 'error',
      message: 'documento duplicado',
    });
    expect(result.results[1]).toMatchObject({ id: 11, status: 'ok' });
  });

  it('las etiquetas se aplican como unión y respetan las que ya tenía el cliente', async () => {
    const { service, prisma } = createService();
    prisma.users.findMany.mockResolvedValue([row()]);
    prisma.crm_tags.count.mockResolvedValue(1);
    prisma.crm_customer_tags.findMany.mockResolvedValue([
      { customer_id: 10, tag_id: 7 },
    ]);

    const result = await service.apply(
      2,
      dto({
        changes: {
          tag_action: { mode: BulkCustomerTagActionMode.ADD, ids: [8] },
        },
      }),
    );

    expect(result.successful).toBe(1);
    expect(prisma.crm_customer_tags.deleteMany).toHaveBeenCalledWith({
      where: { customer_id: 10, tag_id: { notIn: [7, 8] } },
    });
    expect(prisma.crm_customer_tags.createMany).toHaveBeenCalledWith({
      data: [
        { store_id: 2, customer_id: 10, tag_id: 7 },
        { store_id: 2, customer_id: 10, tag_id: 8 },
      ],
      skipDuplicates: true,
    });
  });

  it('quitar una etiqueta la elimina y no reescribe las demás', async () => {
    const { service, prisma } = createService();
    prisma.users.findMany.mockResolvedValue([row()]);
    prisma.crm_tags.count.mockResolvedValue(1);
    prisma.crm_customer_tags.findMany.mockResolvedValue([
      { customer_id: 10, tag_id: 7 },
      { customer_id: 10, tag_id: 8 },
    ]);

    await service.apply(
      2,
      dto({
        changes: {
          tag_action: { mode: BulkCustomerTagActionMode.REMOVE, ids: [7] },
        },
      }),
    );

    expect(prisma.crm_customer_tags.deleteMany).toHaveBeenCalledWith({
      where: { customer_id: 10, tag_id: { notIn: [8] } },
    });
  });

  // ── Transacción por cliente ──────────────────────────────────────────

  it('update y etiquetas van en la misma transacción por cliente', async () => {
    const { service, prisma, customersService } = createService();
    prisma.users.findMany.mockResolvedValue([row()]);
    prisma.crm_tags.count.mockResolvedValue(1);
    prisma.crm_customer_tags.findMany.mockResolvedValue([]);

    await service.apply(
      2,
      dto({
        changes: {
          phone: '3009998877',
          tag_action: { mode: BulkCustomerTagActionMode.ADD, ids: [8] },
        },
      }),
    );

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // El cliente Prisma de la transacción es el que hace las dos escrituras.
    expect(customersService.update.mock.calls[0][3]).toBeDefined();
  });

  it('si las etiquetas fallan, la fila se reporta como error total (rollback)', async () => {
    const { service, prisma } = createService();
    prisma.users.findMany.mockResolvedValue([row()]);
    prisma.crm_tags.count.mockResolvedValue(1);
    prisma.crm_customer_tags.findMany.mockResolvedValue([]);
    prisma.crm_customer_tags.deleteMany.mockRejectedValue(
      Object.assign(new Error('tag rota'), { errorCode: 'SYS_UNEXPECTED_001' }),
    );

    const result = await service.apply(
      2,
      dto({
        changes: {
          phone: '3009998877',
          tag_action: { mode: BulkCustomerTagActionMode.ADD, ids: [8] },
        },
      }),
    );

    expect(result.failed).toBe(1);
    expect(result.successful).toBe(0);
    expect(result.results[0].message).toBe('tag rota');
    // Ya no se afirma que los datos quedaron guardados: la transacción revierte.
    expect(result.results[0].message).not.toContain('se guardaron');
  });

  it('vaciar el nombre lo borra de verdad y no revierte al valor anterior', async () => {
    const { service, prisma, customersService } = createService();
    prisma.users.findMany.mockResolvedValue([row()]);

    await service.apply(2, dto({ changes: { first_name: null } }));

    expect(customersService.update).toHaveBeenCalledWith(
      2,
      10,
      expect.objectContaining({ first_name: '', last_name: 'Díaz' }),
      expect.anything(),
      { lean: true },
    );
  });

  it('una etiqueta que no existe en la tienda rechaza el lote entero', async () => {
    const { service, prisma, customersService } = createService();
    prisma.crm_tags.count.mockResolvedValue(0);

    await expect(
      service.preview(2, dto({ changes: { tag_action: { mode: BulkCustomerTagActionMode.ADD, ids: [99] } } })),
    ).rejects.toMatchObject({ errorCode: 'CRM_TAG_001' });
    expect(customersService.update).not.toHaveBeenCalled();
  });

  // ── Selección por filtro ──────────────────────────────────────────────

  it('los ids del filtro aplican scope de tienda, rol customer y excluyen archivados', async () => {
    const { service, prisma } = createService();
    prisma.users.count.mockResolvedValue(2);
    prisma.users.findMany.mockResolvedValue([{ id: 12 }, { id: 11 }]);

    const result = await service.listIds(2, {
      search: 'ana',
      tag_ids: [4],
      customer_ids: [11, 12],
    });

    expect(result).toEqual({ ids: [12, 11], total: 2, capped: false });
    const where = prisma.users.count.mock.calls[0][0].where;
    expect(where.AND).toEqual(
      expect.arrayContaining([
        { store_users: { some: { store_id: 2 } } },
        { user_roles: { some: { roles: { name: 'customer' } } } },
        { state: { not: 'archived' } },
        {
          crm_customer_tags: {
            some: { store_id: 2, tag_id: { in: [4] } },
          },
        },
        { id: { in: [11, 12] } },
      ]),
    );
  });

  it('marca capped cuando el filtro supera el tope del endpoint de ids', async () => {
    const { service, prisma } = createService();
    prisma.users.count.mockResolvedValue(5000);
    prisma.users.findMany.mockResolvedValue([{ id: 1 }]);

    const result = await service.listIds(2, {});

    expect(result.capped).toBe(true);
    expect(prisma.users.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 1000 }),
    );
  });

  it('lista y filtros usan las direcciones de la tienda o sin tienda (QUI-1281)', async () => {
    const { service, prisma } = createService();
    await service.listPage(2, {
      city: ['Cali'],
      state_province: ['Valle'],
    });

    const { where, select } = prisma.users.findMany.mock.calls[0][0];
    const own = { OR: [{ store_id: 2 }, { store_id: null }] };
    expect(select.addresses.where).toMatchObject(own);
    const filters = where.AND.filter((f: any) => f.addresses);
    expect(filters).toHaveLength(2);
    for (const filter of filters) expect(filter.addresses.some).toMatchObject(own);
  });

  // ── QUI-1411: activar y desactivar ────────────────────────────────────

  /** `loadRows` pide `store_users`; las demás lecturas solo piden el id. */
  const withAccounts = (
    prisma: ReturnType<typeof createService>['prisma'],
    rows: ReturnType<typeof row>[],
    matches: {
      staff?: number[];
      debt?: number[];
      credit?: number[];
      other_store?: number[];
    } = {},
  ) =>
    prisma.users.findMany.mockImplementation(async ({ where, select }) => {
      if (select?.store_users) return rows;
      const condition = where.AND?.[2] ?? {};
      const ids = condition.user_roles
        ? matches.staff
        : condition.wallets
          ? matches.credit
          : condition.OR
            ? matches.debt
            : condition.store_users?.some?.store_id?.not
              ? matches.other_store
              : [];
      return (ids ?? []).map((id) => ({ id }));
    });

  it('desactivar avisa si el cliente debe o tiene saldo a favor', async () => {
    const { service, prisma } = createService();
    withAccounts(prisma, [row({ id: 10 }), row({ id: 11 }), row({ id: 12 })], {
      debt: [10],
      credit: [11],
    });

    const result = await service.preview(2, {
      ids: [10, 11, 12],
      changes: { state: 'inactive' },
    });

    expect(result.deactivate_with_balance_count).toBe(2);
    expect(result.items.map((item) => item.status)).toEqual([
      'warning',
      'warning',
      'ok',
    ]);
    expect(result.items[0].message).toContain('Debe dinero');
    expect(result.items[1].message).toContain('saldo a favor');
  });

  it('desactivar a quien también es de otra tienda avisa que allá puede tener deuda o saldo', async () => {
    const { service, prisma } = createService();
    withAccounts(prisma, [row({ id: 10 })], { other_store: [10] });

    const result = await service.preview(2, {
      ids: [10],
      changes: { state: 'inactive' },
    });

    expect(result.items[0].status).toBe('warning');
    expect(result.items[0].message).toContain('donde puede tener deuda o saldo');
  });

  it('busca el sobrante de pagos en línea y descarta el que ya se resolvió', async () => {
    const { service, prisma } = createService();
    withAccounts(prisma, [row({ id: 10 })]);
    const payment = (customer_id: number, over: object = {}, refunds: object[] = []) => ({
      id: customer_id,
      state: 'succeeded',
      amount: 30000,
      gateway_response: {
        reconciliation_required: true,
        applied_amount: 10000,
        ...over,
      },
      orders: { customer_id, payment_form: '2' },
      refunds,
    });
    prisma.payments.findMany.mockResolvedValue([
      payment(10),
      payment(11, { surplus_resolutions: [{ kind: 'returned', amount: 20000 }] }),
      payment(12, {}, [
        { state: 'completed', payment_id: 12, refund_method: 'original_payment' },
      ]),
    ]);

    await service.preview(2, { ids: [10, 11, 12], changes: { state: 'inactive' } });

    expect(prisma.payments.findMany.mock.calls[0][0].where.orders).toEqual({
      store_id: 2,
      payment_form: '2',
      customer_id: { in: [10, 11, 12] },
    });
    const conditions = prisma.users.findMany.mock.calls.map(
      ([args]: any[]) => args.where.AND?.[2],
    );
    expect(conditions).toContainEqual({
      OR: [
        { wallets: { some: { store_id: 2, balance: { gt: 0 } } } },
        { id: { in: [10] } },
      ],
    });
  });

  it('activar devuelve la cuenta a como estaba y no toca a quien ya está activo', async () => {
    const { service, prisma } = createService();
    withAccounts(prisma, [
      row({ id: 10, state: 'inactive', email_verified: true }),
      row({ id: 11, state: 'inactive', email_verified: false }),
      row({ id: 12, state: 'pending_verification' }),
    ]);

    const result = await service.apply(2, {
      ids: [10, 11, 12],
      changes: { state: 'active' },
    });

    expect(result).toMatchObject({ successful: 2, skipped: 1, failed: 0 });
    expect(
      prisma.users.updateMany.mock.calls.map(([args]) => [
        args.where,
        args.data.state,
      ]),
    ).toEqual([
      [{ id: 10, state: 'inactive' }, 'active'],
      [{ id: 11, state: 'inactive' }, 'pending_verification'],
    ]);
  });

  it('no cambia el acceso de quien trabaja en la tienda ni de un suspendido', async () => {
    const { service, prisma, customersService } = createService();
    withAccounts(prisma, [row({ id: 10 }), row({ id: 11, state: 'suspended' })], {
      staff: [10],
    });

    const result = await service.apply(2, {
      ids: [10, 11],
      changes: { state: 'inactive' },
    });

    expect(result.failed).toBe(2);
    expect(prisma.users.updateMany).not.toHaveBeenCalled();
    expect(customersService.update).not.toHaveBeenCalled();
  });

  // ── QUI-1411: permisos ────────────────────────────────────────────────

  it('no registra permisos sin decir de dónde salió la autorización', async () => {
    const { service, prisma } = createService();
    await expect(
      service.apply(2, {
        ids: [10],
        changes: { consent_action: { contact: 'grant' } },
      }),
    ).rejects.toMatchObject({ errorCode: 'CUST_VALIDATE_001' });
    expect(prisma.crm_consent_events.createMany).not.toHaveBeenCalled();
  });

  it('registra el permiso con su origen en el historial y retirarlo no lo exige', async () => {
    const { service, prisma } = createService();
    const consents = {
      whatsapp_consent: 'unknown',
      sms_consent: 'unknown',
      email_consent: 'unknown',
      ai_ads_consent: 'opted_in',
    };
    prisma.users.findMany.mockResolvedValue([
      row({ store_users: [{ price_tier_id: null, ...consents }] }),
    ]);
    prisma.store_users.findFirst.mockResolvedValue({ id: 1, ...consents });

    await service.apply(2, {
      ids: [10],
      changes: {
        consent_action: {
          contact: 'grant',
          smart_ads: 'revoke',
          origin: 'Firmaron la planilla de la feria',
        },
      },
    });
    const events = prisma.crm_consent_events.createMany.mock.calls[0][0].data;
    expect(events).toHaveLength(4);
    for (const event of events) {
      expect(event).toMatchObject({
        source: 'bulk_edit',
        actor_user_id: 7,
        note: 'Firmaron la planilla de la feria',
      });
    }

    const revoke = await service.apply(2, {
      ids: [10],
      changes: { consent_action: { contact: 'revoke' } },
    });
    expect(revoke.successful).toBe(1);
  });

  // ── QUI-1411: canal, responsable y segmentos ──────────────────────────

  it('cambia el canal solo en la tienda y lo deja en la auditoría', async () => {
    const { service, prisma, audit } = createService();
    prisma.users.findMany.mockResolvedValue([row()]);

    await service.apply(2, { ids: [10], changes: { source: 'referral' } });

    expect(prisma.store_users.updateMany).toHaveBeenCalledWith({
      where: { store_id: 2, user_id: 10 },
      data: { crm_source: 'referral' },
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: 10,
        newValues: { source: 'referral' },
      }),
    );
  });

  it('solo asigna responsable quien puede asignar en el CRM', async () => {
    const { service } = createService();
    as({ permissions: ['store:customers:update'] });
    await expect(
      service.preview(2, { ids: [10], changes: { owner_user_id: 9 } }),
    ).rejects.toMatchObject({ errorCode: 'CRM_PROFILE_001' });
  });

  it('agrega a un segmento solo a quien no estaba y recalcula el conteo una vez', async () => {
    const { service, prisma, refreshCounts } = createService();
    prisma.users.findMany.mockResolvedValue([row({ id: 10 }), row({ id: 11 })]);
    prisma.crm_segments.findMany.mockResolvedValue([{ id: 3, name: 'VIP' }]);
    prisma.crm_segment_members.findMany.mockResolvedValue([
      { customer_id: 10, segment_id: 3 },
    ]);

    const result = await service.apply(2, {
      ids: [10, 11],
      changes: {
        segment_action: { mode: BulkCustomerTagActionMode.ADD, ids: [3] },
      },
    });

    expect(result).toMatchObject({ successful: 1, skipped: 1 });
    expect(prisma.crm_segment_members.createMany).toHaveBeenCalledTimes(1);
    expect(refreshCounts).toHaveBeenCalledTimes(1);
  });

  it('mover de segmento en grupo exige poder manejar segmentos', async () => {
    const { service, prisma } = createService();
    const lote = {
      ids: [10],
      changes: {
        segment_action: { mode: BulkCustomerTagActionMode.ADD, ids: [3] },
      },
    };
    prisma.users.findMany.mockResolvedValue([row()]);
    prisma.crm_segments.findMany.mockResolvedValue([{ id: 3, name: 'VIP' }]);

    as({ permissions: ['store:customers:update'] });
    await expect(service.apply(2, lote)).rejects.toMatchObject({
      errorCode: 'AUTH_PERM_001',
    });
    expect(prisma.crm_segment_members.createMany).not.toHaveBeenCalled();

    as({ permissions: ['store:customers:update', 'store:crm_segments:manage'] });
    await expect(service.apply(2, lote)).resolves.toMatchObject({ successful: 1 });
  });

  it('un cliente sin nombre se puede desactivar o etiquetar', async () => {
    const { service, prisma } = createService();
    withAccounts(prisma, [row({ first_name: '', last_name: '' })]);
    const result = await service.preview(2, {
      ids: [10],
      changes: { state: 'inactive' },
    });
    expect(result.items[0].status).toBe('ok');
  });

  // ── QUI-1411: filtros que necesitan permiso o una suma ────────────────

  it('filtrar por deuda o saldo exige poder ver esos datos', async () => {
    const { service, prisma } = createService();
    as({ permissions: ['store:customers:read'] });
    await expect(service.listIds(2, { has_debt: true })).rejects.toMatchObject({
      errorCode: 'AUTH_PERM_001',
    });
    await expect(service.listPage(2, { has_credit: false })).rejects.toMatchObject(
      { errorCode: 'AUTH_PERM_001' },
    );
    expect(prisma.users.findMany).not.toHaveBeenCalled();
  });

  it('cuánto ha comprado: sin mínimo, quien nunca compró también cumple', async () => {
    const { service, prisma } = createService();
    prisma.orders.groupBy.mockResolvedValue([{ customer_id: 5 }]);

    await service.listIds(2, { spent_min: 100, spent_max: 900 });
    expect(prisma.orders.groupBy.mock.calls[0][0].having).toEqual({
      grand_total: { _sum: { gte: 100, lte: 900 } },
    });
    expect(prisma.users.count.mock.calls[0][0].where.AND).toContainEqual({
      id: { in: [5] },
    });

    await service.listIds(2, { spent_max: 900 });
    expect(prisma.users.count.mock.calls[1][0].where.AND).toContainEqual({
      id: { notIn: [5] },
    });
  });
});
