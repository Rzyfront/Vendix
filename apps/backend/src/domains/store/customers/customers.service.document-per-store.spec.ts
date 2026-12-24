import { CustomerLookupService } from './customer-lookup.service';
import { CustomersService } from './customers.service';

// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-1265 — Como administrador de una tienda de una organización con varias,
 * quiero usar la cédula de un cliente aunque ya exista en otra tienda.
 *
 * Organización 100 · tienda A = 1 · tienda B = 2. `users.findFirst` filtra de
 * verdad sobre `rows`, así que se prueba la regla y no el orden de las llamadas.
 */
describe('CustomersService — documento por tienda (QUI-1265)', () => {
  const ORG = 100;
  const A = 1;
  const B = 2;
  type Row = Record<string, any> & { id: number; stores: number[] };
  let rows: Row[];

  const storesOf = (id: number) => rows.find((r) => r.id === id)?.stores ?? [];
  const matches = (row: Row, where: any): boolean => {
    const same = (a: unknown, filter: any) =>
      String(a ?? '').toLowerCase() === String(filter.equals ?? filter).toLowerCase();
    if (where.organization_id !== undefined && where.organization_id !== ORG) return false;
    const inStore = where.organizations?.is?.stores?.some?.id;
    if (inStore !== undefined && (row.org ?? ORG) !== ORG) return false;
    if (where.user_roles && row.staff) return false;
    if (typeof where.id === 'number' && row.id !== where.id) return false;
    if (where.id?.not !== undefined && row.id === where.id.not) return false;
    if (where.email && !same(row.email, where.email)) return false;
    if (where.document_number && !same(row.document_number, where.document_number)) return false;
    if (where.document_type && row.document_type !== where.document_type) return false;
    const link = where.store_users?.some;
    if (!link) return true;
    const allowed: number[] = link.OR
      ? [link.OR[0].store_id, ...storesOf(link.OR[1].store.store_users.some.user_id)]
      : [link.store_id];
    return row.stores.some((s) => allowed.includes(s));
  };
  const view = (row: Row) => ({
    ...row,
    organization_id: ORG,
    addresses: [],
    user_roles: row.staff ? [] : [{ id: 1 }],
    store_users: row.stores.map((store_id) => ({ store_id, price_tier_id: null, crm_stage_id: store_id * 10 })),
  });

  const prisma: any = {
    withoutScope: () => ({ $transaction: (cb: any) => cb(prisma) }),
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
    $queryRaw: jest.fn(),
    stores: { findUnique: jest.fn(), findFirst: jest.fn() },
    roles: { findFirst: jest.fn() },
    orders: { groupBy: jest.fn(), findFirst: jest.fn() },
    users: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    store_users: { upsert: jest.fn(), create: jest.fn(), findFirst: jest.fn() },
  };
  let service: CustomersService;

  beforeEach(() => {
    jest.resetAllMocks();
    rows = [
      {
        id: 10, stores: [A], email: 'ana@x.co', first_name: 'Ana', last_name: 'Pérez',
        phone: '3001', document_type: 'CC', document_number: '12345678', person_type: 'NATURAL',
      },
    ];
    prisma.$transaction.mockImplementation((ops: Promise<unknown>[]) => Promise.all(ops));
    prisma.$queryRaw.mockResolvedValue([]);
    prisma.stores.findUnique.mockImplementation(async ({ where }: any) => ({
      id: where.id, organization_id: ORG,
    }));
    prisma.stores.findFirst.mockResolvedValue({ name: 'Centro' });
    prisma.roles.findFirst.mockResolvedValue({ id: 5 });
    prisma.orders.groupBy.mockResolvedValue([]);
    prisma.orders.findFirst.mockResolvedValue(null);
    prisma.users.findMany.mockResolvedValue([]);
    prisma.users.findFirst.mockImplementation(async ({ where, select, include }: any) => {
      const row = rows.find((r) => matches(r, where));
      if (!row) return null;
      const found = view(row);
      const only = (select ?? include)?.store_users?.where?.store_id;
      return only
        ? { ...found, store_users: found.store_users.filter((l) => l.store_id === only) }
        : found;
    });
    prisma.users.create.mockImplementation(async ({ data }: any) => ({ id: 99, ...data }));
    prisma.users.update.mockImplementation(async ({ data }: any) => data);
    service = new CustomersService(prisma, { emit: jest.fn() } as any);
  });

  const luis = {
    first_name: 'Luis', last_name: 'Gómez', document_type: 'CC', document_number: '12345678',
  } as any;
  const fail = (promise: Promise<unknown>): Promise<any> =>
    promise.then(() => { throw new Error('debía fallar'); }, (e) => e);

  describe('create()', () => {
    it('en la tienda B se crea con la cédula de un cliente de la tienda A, sin tocar al de A', async () => {
      await service.create(B, luis);
      const { data } = prisma.users.create.mock.calls[0][0];
      expect(data.document_number).toBe('12345678');
      expect(data.store_users).toEqual({ create: { store_id: B } });
      expect(prisma.users.update).not.toHaveBeenCalled();
    });

    it('en la misma tienda se bloquea y dice qué cliente la tiene', async () => {
      const error = await fail(service.create(A, luis));
      expect(error.errorCode).toBe('SYS_CONFLICT_001');
      expect(error.getResponse().message).toBe(
        'Ya existe un cliente con este documento en esta tienda: Ana Pérez',
      );
      expect(prisma.users.create).not.toHaveBeenCalled();
    });

    it('correo de un cliente de otra tienda: 409 con in_store false para ofrecer agregarlo', async () => {
      const error = await fail(service.create(B, { first_name: 'Ana', email: 'ana@x.co' } as any));
      const body = error.getResponse();
      expect(body.message).toContain('otra tienda');
      expect(body.message).toContain('desde Clientes o el POS');
      expect(body.details).toEqual({
        kind: 'email',
        value: 'ana@x.co',
        matched_by: ['email'],
        other_matches: [],
        existing_customer_id: 10,
        existing_customer: { id: 10, in_store: false },
      });
    });

    it('correo que no es de un cliente: 409 sin ficha', async () => {
      rows[0].staff = true;
      const error = await fail(service.create(A, { first_name: 'Ana', email: 'ana@x.co' } as any));
      const body = error.getResponse();
      expect(error.errorCode).toBe('SYS_CONFLICT_001');
      expect(body.details).toEqual({ kind: 'email', value: 'ana@x.co', matched_by: ['email'], other_matches: [] });
      expect(body.message).toBe('Ese correo ya está en uso en la organización; usa otro.');
    });

    it('correo de un cliente de esta tienda: conserva la ficha para seleccionarlo', async () => {
      const error = await fail(service.create(A, { first_name: 'Ana', email: 'ana@x.co' } as any));
      expect(error.getResponse().details).toMatchObject({
        existing_customer_id: 10,
        existing_customer_document_number: '12345678',
        existing_customer: { id: 10, in_store: true, phone: '3001', document_number: '12345678' },
      });
    });
  });

  it('customerHasDocument(): compara tipo y número normalizados', async () => {
    await expect(service.customerHasDocument(10, 'CC', '12.345.678')).resolves.toBe(true);
    await expect(service.customerHasDocument(10, 'CE', '12345678')).resolves.toBe(false);
    await expect(service.customerHasDocument(10, 'CC', '999')).resolves.toBe(false);
  });

  describe('update()', () => {
    beforeEach(() => {
      rows.push({ id: 20, stores: [B], first_name: 'Luis', last_name: 'Gómez', document_type: null, document_number: null });
    });
    const doc = { document_type: 'CC', document_number: '12345678' } as any;

    it('en la tienda B se le agrega la cédula que ya existe en A', async () => {
      await service.update(B, 20, doc);
      expect(prisma.users.update.mock.calls[0][0]).toMatchObject({
        where: { id: 20 },
        data: { document_type: 'CC', document_number: '12345678' },
      });
    });

    it('repetida en la misma tienda se bloquea con el nombre de quien la tiene', async () => {
      rows[0].stores = [B];
      const error = await fail(service.update(B, 20, doc));
      expect(error.getResponse()).toMatchObject({
        message: 'Ya existe un cliente con este documento en esta tienda: Ana Pérez',
        details: { kind: 'document', existing_customer_id: 10 },
      });
      expect(prisma.users.update).not.toHaveBeenCalled();
    });

    it('cliente compartido: si quien tiene la cédula también es de esta tienda, dice su nombre', async () => {
      rows[0].stores = [A, B];
      rows[1].stores = [A, B];
      const error = await fail(service.update(B, 20, doc));
      expect(error.getResponse()).toMatchObject({
        message: 'Ya existe un cliente con este documento en esta tienda: Ana Pérez',
        details: { kind: 'document', existing_customer_id: 10 },
      });
    });

    it('cliente compartido: no deja la cédula repetida en su otra tienda, y nombra la tienda', async () => {
      rows[1].stores = [A, B];
      const error = await fail(service.update(B, 20, doc));
      expect(error.getResponse().message).toContain('«Centro»');
      expect(error.getResponse().message).not.toContain('Ana');
      expect(prisma.users.update).not.toHaveBeenCalled();
    });
  });

  describe('findOrCreateByEmailOrDocument() — POS', () => {
    it('la cédula de otra tienda no se reutiliza: crea el cliente de B', async () => {
      const result = await service.findOrCreateByEmailOrDocument(B, luis);
      expect(result.was_created).toBe(true);
      expect(prisma.store_users.upsert).not.toHaveBeenCalled();
    });

    it('con la misma cédula en A y en B toma el cliente de B', async () => {
      rows.push({ ...rows[0], id: 20, stores: [B], email: null });
      const result = await service.findOrCreateByEmailOrDocument(B, luis);
      expect(result.customer.id).toBe(20);
    });

    it('«Agregar a esta tienda»: por correo enlaza al de A sin duplicarlo ni cambiar sus datos', async () => {
      const result = await service.findOrCreateByEmailOrDocument(B, {
        email: 'ana@x.co', first_name: 'Otra', phone: '3999',
      } as any);
      expect(result).toMatchObject({ was_created: false, matched_by: 'email', customer: { id: 10 } });
      expect(prisma.store_users.upsert).toHaveBeenCalledWith({
        where: { store_id_user_id: { user_id: 10, store_id: B } },
        create: { user_id: 10, store_id: B },
        update: {},
      });
      expect(prisma.users.update).not.toHaveBeenCalled();
      expect(prisma.users.create).not.toHaveBeenCalled();
    });

    it('por correo pide las direcciones de la tienda o sin tienda', async () => {
      await service.findOrCreateByEmailOrDocument(B, { email: 'ana@x.co' } as any);
      const reads = prisma.users.findFirst.mock.calls.filter(([args]: any) => args.include?.addresses);
      expect(reads.length).toBeGreaterThan(0);
      for (const [args] of reads) {
        expect(args.include.addresses.where.OR).toEqual([{ store_id: B }, { store_id: null }]);
      }
    });

    it('por documento devuelve la membresía de la tienda', async () => {
      rows[0].stores = [A, B];
      const result = await service.findOrCreateByEmailOrDocument(A, {
        document_type: 'CC', document_number: '12345678',
      } as any);
      expect(result).toMatchObject({ matched_by: 'document', customer: { id: 10 } });
      expect(result.customer.store_users).toEqual([expect.objectContaining({ store_id: A })]);
    });

    it('no lo agrega si su cédula ya la tiene otro cliente de B', async () => {
      rows.push({ id: 20, stores: [B], first_name: 'Luis', last_name: 'Gómez', document_type: 'CC', document_number: '12345678' });
      const error = await fail(service.findOrCreateByEmailOrDocument(B, { email: 'ana@x.co' } as any));
      expect(error.getResponse().message).toContain('Luis Gómez');
      expect(prisma.store_users.upsert).not.toHaveBeenCalled();
    });

    it('si el enlace falla lo dice: no responde éxito con un cliente que no quedó en la tienda', async () => {
      prisma.store_users.upsert.mockRejectedValueOnce(new Error('db down'));
      jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      await expect(
        service.findOrCreateByEmailOrDocument(B, { email: 'ana@x.co' } as any),
      ).rejects.toThrow('db down');
    });

    it('no rellena un documento vacío con el de otro cliente de la misma tienda', async () => {
      rows.push({ id: 20, stores: [A], email: 'luis@x.co', first_name: 'Luis', last_name: 'Gómez' });
      const result = await service.findOrCreateByEmailOrDocument(A, { ...luis, email: 'luis@x.co' });
      expect(result).toMatchObject({ customer: { id: 20 }, document_conflict: true });
      expect(prisma.users.update).not.toHaveBeenCalled();
    });
  });

  it('update(): el 409 por correo dice que es el correo, sin datos del otro cliente', async () => {
    rows.push({ id: 20, stores: [B], first_name: 'Luis', last_name: 'Gómez' });
    const error = await fail(service.update(B, 20, { email: ' ANA@x.co ' } as any));
    expect(error.errorCode).toBe('SYS_CONFLICT_001');
    expect(error.getResponse().details).toEqual({ kind: 'email', value: 'ana@x.co' });
    expect(error.getResponse().message).toContain('otra tienda');
    expect(error.getResponse().message).not.toContain('Ana');
    expect(prisma.users.update).not.toHaveBeenCalled();

    rows[0].stores = [B];
    const sameStore = await fail(service.update(B, 20, { email: 'ana@x.co' } as any));
    expect(sameStore.getResponse().message).toBe('Ya existe un cliente con este correo en la organización');
  });

  describe('findStoreLinkConflict() — antes de enlazar un cliente de otra tienda', () => {
    const luisEnB = {
      id: 20, stores: [B], first_name: 'Luis', last_name: 'Gómez',
      document_type: 'CC', document_number: '12345678',
    };

    it('hay conflicto si otro cliente de esta tienda ya tiene su cédula', async () => {
      rows.push(luisEnB);
      const conflict = await service.findStoreLinkConflict(10, B);
      expect(conflict?.message).toBe(
        'Ya existe un cliente con este documento en esta tienda: Luis Gómez',
      );
    });

    it('sin conflicto si la cédula está libre aquí o el cliente ya es de la tienda', async () => {
      await expect(service.findStoreLinkConflict(10, B)).resolves.toBeNull();
      rows[0].stores = [A, B];
      rows.push(luisEnB);
      await expect(service.findStoreLinkConflict(10, B)).resolves.toBeNull();
    });
  });

  describe('linkCustomerToStore()', () => {
    it('enlaza a un cliente de la organización y no repite el enlace', async () => {
      await service.linkCustomerToStore(10, B);
      expect(prisma.store_users.create).toHaveBeenCalledWith({ data: { user_id: 10, store_id: B } });
      prisma.store_users.findFirst.mockResolvedValue({ id: 1 });
      await service.linkCustomerToStore(10, B);
      expect(prisma.store_users.create).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['organización', { org: 200 }],
      ['rol', { staff: true }],
    ])('solo enlaza clientes de la organización (%s)', async (_caso, extra) => {
      Object.assign(rows[0], extra);
      await expect(service.linkCustomerToStore(10, B)).rejects.toMatchObject({ status: 404 });
      expect((await service.findStoreLinkConflict(10, B))?.getStatus()).toBe(404);
      expect(prisma.store_users.create).not.toHaveBeenCalled();
    });
  });

  it('alcance de organización: un cliente de otra tienda solo coincide por correo, no por cédula', async () => {
    jest.spyOn(service, 'resolveDuplicateStoreFilter').mockResolvedValue(null);
    const input = { document_type: 'CC', document_number: '12345678', email: 'ana@x.co' };
    prisma.users.findMany.mockResolvedValue([{ ...view(rows[0]), store_users: [] }]);
    expect(await service.findCustomerMatchesInScope(ORG, B, input)).toMatchObject([
      { id: 10, in_store: false, matched_by: ['email'] },
    ]);
    prisma.users.findMany.mockResolvedValue([{ ...view(rows[0]), store_users: [{ id: 1 }] }]);
    expect(await service.findCustomerMatchesInScope(ORG, A, input)).toMatchObject([
      { id: 10, in_store: true, matched_by: ['document', 'email'] },
    ]);
  });

  it('GET lookup: solo devuelve el cliente de la tienda y no enlaza al de otra', async () => {
    const lookup = new CustomerLookupService(service);
    await expect(lookup.lookupByDocument(B, ORG, '12345678')).resolves.toBeNull();
    expect((await lookup.lookupByDocument(A, ORG, '12345678'))?.customer.id).toBe(10);
    expect(prisma.store_users.create).not.toHaveBeenCalled();
  });

  it('GET lookup: un cliente de dos tiendas llega con la membresía de la tienda', async () => {
    rows[0].stores = [A, B];
    const found = await new CustomerLookupService(service).lookupByDocument(A, ORG, '12345678');
    expect(found?.customer.store_users).toEqual([expect.objectContaining({ store_id: A, crm_stage_id: 10 })]);
  });

  it('assertStoreCustomer(): solo acepta clientes de la tienda', async () => {
    await expect(service.assertStoreCustomer(A, 10)).resolves.toBeUndefined();
    await expect(service.assertStoreCustomer(B, 10)).rejects.toMatchObject({ status: 404 });
    rows[0].staff = true;
    await expect(service.assertStoreCustomer(A, 10)).rejects.toMatchObject({ status: 404 });
  });
});
