import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../testing/destructive-e2e.guard';
import { inspectTrash, readTrashCatalog } from './trash-engine';
import { TRASH_REFERENCES } from './trash-references';
import { TRASH_TYPES } from './trash-types';
import { TrashService } from './trash.service';

/**
 * Como dueño de una tienda, en Configuración › Datos › Papelera de reciclaje,
 * quiero ver lo borrado y eliminarlo para siempre sin perder ventas, facturas
 * ni inventario (QUI-1530).
 */
describeDestructiveE2E('Papelera de reciclaje contra Postgres real (QUI-1530)', () => {
  jest.setTimeout(120_000);
  const global = new GlobalPrismaService();
  const prisma = global.withoutScope();
  const trash = new TrashService(global);
  const run = Date.now();
  let organization_id: number;
  let role_id: number;
  let next = 0;
  let store: number;
  let owner: number;

  const newUser = async (data: Record<string, unknown> = {}) => {
    const key = `${run}-${++next}`;
    return prisma.users.create({
      data: {
        organization_id, email: `t-${key}@example.com`, username: `t-${key}`, password: 'x',
        first_name: 'Persona', last_name: 'Prueba', ...data,
      } as never,
    });
  };
  const newStore = async () =>
    (
      await prisma.stores.create({
        data: { organization_id, name: 'Tienda', slug: `t-${run}-${++next}`, store_code: `T${next}${run % 100000}` } as never,
      })
    ).id;
  const newProduct = async (data: Record<string, unknown> = {}) =>
    prisma.products.create({
      data: {
        store_id: store, name: 'Camión de juguete', slug: `p-${run}-${++next}`, sku: `SKU-${next}`,
        base_price: 1000, state: 'archived', updated_at: new Date(), ...data,
      } as never,
    });
  const newCustomer = async (data: Record<string, unknown> = {}) => {
    const user = await newUser({ state: 'archived', updated_at: new Date(), ...data });
    await prisma.store_users.create({ data: { store_id: store, user_id: user.id } });
    await prisma.user_roles.create({ data: { user_id: user.id, role_id, store_id: store } });
    return user;
  };
  const asOwner = <T>(work: () => Promise<T>, store_id = store) =>
    RequestContextService.runIsolated(
      { store_id, organization_id, user_id: owner, is_super_admin: false, is_owner: true } as never,
      work,
    );
  const list = (query: Record<string, unknown> = {}) =>
    asOwner(() => trash.list({ page: 1, limit: 50, ...query } as never));
  const failure = (code: string) => expect.objectContaining({ errorCode: code });

  beforeAll(async () => {
    assertDisposableDatabase();
    organization_id = (
      await prisma.organizations.create({
        data: { name: 'Papelera', slug: `trash-${run}`, email: `trash-${run}@example.com` },
      })
    ).id;
    const role = await prisma.roles.findFirst({ where: { name: 'customer', organization_id: null } });
    role_id = (role ?? (await prisma.roles.create({ data: { name: 'customer' } }))).id;
    owner = (await newUser({ first_name: 'Dueña' })).id;
  });
  beforeEach(async () => {
    store = await newStore();
  });
  afterAll(() => prisma.$disconnect());

  it('toda referencia declarada existe en la base y su condición es válida', async () => {
    for (const { table, column, when } of TRASH_REFERENCES) {
      await prisma.$queryRaw(
        Prisma.raw(`SELECT c."${column}" FROM "${table}" c WHERE c."${column}" = ANY('{0}'::int[]) AND (${when ?? 'TRUE'})`),
      );
    }
  });

  it('las consultas de todos los tipos corren y las llaves no declaradas bloquean', async () => {
    for (const type of TRASH_TYPES) await inspectTrash(prisma, type, store, [0]);
    const { byParent } = await readTrashCatalog(prisma);
    const kinds = (parent: string, table: string) =>
      byParent.get(parent)!.filter((edge) => edge.table === table).map((edge) => edge.kind);
    // En la base son ON DELETE CASCADE: un DELETE simple se las llevaría.
    for (const table of ['inventory_movements', 'purchase_order_items', 'sales_order_items', 'inventory_cost_layers']) {
      expect(kinds('products', table)).toEqual(['block']);
      expect(kinds('product_variants', table)).toEqual(['block']);
    }
    expect(kinds('users', 'orders')).toContain('block');
  });

  it('lista lo borrado con tipo, nombre, quién y cuándo; busca sin tildes y filtra por tipo', async () => {
    const product = await newProduct();
    await newProduct({ state: 'active', name: 'Vivo' });
    await newCustomer({ first_name: 'Ana', last_name: 'Ruiz' });
    await prisma.audit_logs.create({
      data: { user_id: owner, store_id: store, action: 'PRODUCT_ARCHIVE', resource: 'products', resource_id: product.id },
    });

    const all = await list();
    expect(all.total).toBe(2);
    expect(all.types).toEqual([
      { type: 'products', label: 'Producto', count: 1 },
      { type: 'customers', label: 'Cliente', count: 1 },
    ]);
    const found = await list({ search: 'camion' });
    expect(found.items).toEqual([
      {
        type: 'products', type_label: 'Producto', id: product.id, name: 'Camión de juguete', detail: product.sku,
        deleted_at: product.updated_at, deleted_by: 'Dueña Prueba', blocked_reason: null,
      },
    ]);
    const customers = await list({ type: 'customers' });
    expect(customers.items.map((item) => [item.name, item.deleted_by])).toEqual([['Ana Ruiz', null]]);
    expect(customers.types).toHaveLength(2);
    expect((await list({ search: '100%' })).total).toBe(0);
  });

  it('quien borró la vez anterior no aparece como autor de un borrado nuevo', async () => {
    const product = await newProduct();
    await prisma.audit_logs.create({
      data: {
        user_id: owner, action: 'PRODUCT_ARCHIVE', resource: 'products', resource_id: product.id,
        created_at: new Date(Date.now() - 86_400_000),
      },
    });
    expect((await list()).items[0].deleted_by).toBeNull();
  });

  it('elimina un producto con todo lo suyo y deja el rastro sin el nombre', async () => {
    const product = await newProduct();
    const image = await prisma.product_images.create({ data: { product_id: product.id, image_url: 'k' } as never });
    const variant = await prisma.product_variants.create({
      data: { product_id: product.id, sku: `V-${run}-${++next}`, image_id: image.id } as never,
    });
    const flour = await newProduct({ state: 'active', name: 'Harina' });
    const recipe = await prisma.recipes.create({
      data: { store_id: store, product_id: product.id, product_variant_id: variant.id, yield_quantity: 1, yield_unit: 'unit' } as never,
    });
    await prisma.recipe_items.create({
      data: { recipe_id: recipe.id, component_product_id: flour.id, quantity: 1 } as never,
    });

    await asOwner(() => trash.deleteOne('products', product.id));

    expect(await prisma.products.count({ where: { id: product.id } })).toBe(0);
    expect(await prisma.product_variants.count({ where: { product_id: product.id } })).toBe(0);
    expect(await prisma.product_images.count({ where: { product_id: product.id } })).toBe(0);
    expect(await prisma.recipes.count({ where: { id: recipe.id } })).toBe(0);
    expect(await prisma.products.count({ where: { id: flour.id } })).toBe(1);
    const row = await prisma.audit_logs.findFirstOrThrow({
      where: { action: 'PERMANENT_DELETE', resource: 'products', resource_id: product.id },
    });
    expect(row).toMatchObject({ user_id: owner, store_id: store, metadata: { source: 'trash', type: 'products' } });
  });

  it('un producto que tiene inventario se explica y no se elimina', async () => {
    const product = await newProduct();
    const variant = await prisma.product_variants.create({ data: { product_id: product.id, sku: `V-${run}-${++next}` } as never });
    const location = await prisma.inventory_locations.create({
      data: { organization_id, store_id: store, name: 'Bodega', code: `B${next}` } as never,
    });
    await prisma.inventory_movements.create({
      data: {
        organization_id, product_id: product.id, product_variant_id: variant.id, to_location_id: location.id,
        quantity: 1, movement_type: 'stock_in', user_id: owner,
      } as never,
    });
    const reason = 'No se puede eliminar porque tiene movimientos de inventario.';
    expect((await list()).items[0].blocked_reason).toBe(reason);
    await expect(asOwner(() => trash.deleteOne('products', product.id))).rejects.toEqual(failure('TRASH_ITEM_IN_USE'));
    expect(await prisma.inventory_movements.count({ where: { product_id: product.id } })).toBe(1);
    expect(await prisma.products.count({ where: { id: product.id } })).toBe(1);
  });

  it('un cliente sin historial se elimina; con ventas, de otra tienda o del equipo, no', async () => {
    const clean = await newCustomer();
    await prisma.addresses.create({ data: { user_id: clean.id, address_line1: 'Calle 1', city: 'X', country_code: 'CO' } as never });
    await prisma.audit_logs.create({ data: { user_id: clean.id, action: 'LOGIN', resource: 'auth' } });
    const buyer = await newCustomer();
    await prisma.orders.create({
      data: {
        store_id: store, customer_id: buyer.id, order_number: `O-${run}-${++next}`,
      } as never,
    });
    const shared = await newCustomer();
    await prisma.store_users.create({ data: { store_id: await newStore(), user_id: shared.id } });
    const staff = await newCustomer();
    const cashier = await prisma.roles.create({ data: { name: `caja-${run}`, organization_id } });
    await prisma.user_roles.create({ data: { user_id: staff.id, role_id: cashier.id, store_id: store } });

    const reasons = new Map((await list()).items.map((item) => [item.id, item.blocked_reason]));
    expect(reasons.get(clean.id)).toBeNull();
    expect(reasons.get(buyer.id)).toBe('No se puede eliminar porque tiene ventas.');
    expect(reasons.get(shared.id)).toContain('otra tienda');
    expect(reasons.get(staff.id)).toContain('equipo de trabajo');

    await asOwner(() => trash.deleteOne('customers', clean.id));
    expect(await prisma.users.count({ where: { id: clean.id } })).toBe(0);
    for (const { id } of [buyer, shared, staff]) {
      await expect(asOwner(() => trash.deleteOne('customers', id))).rejects.toEqual(failure('TRASH_ITEM_IN_USE'));
    }
  });

  it('lo que tiene documentos guardados en su ficha se conserva, aunque la base no lo relacione', async () => {
    const product = await newProduct();
    const customer = await newCustomer();
    const supplier = await prisma.suppliers.create({
      data: { organization_id, store_id: store, name: 'Proveedor', code: `S${run}${++next}`, state: 'archived' } as never,
    });
    const free = await newCustomer();
    const subjects = [['product', product.id], ['customer', customer.id], ['supplier', supplier.id]] as const;
    for (const [subject_type, subject_id] of subjects) {
      await prisma.dossiers.create({
        data: { organization_id, store_id: store, reference: `D-${++next}`, title: 'Ficha', subject_type, subject_id } as never,
      });
    }
    // Mismo número, otro tipo: no es suyo.
    await prisma.dossiers.create({
      data: { organization_id, store_id: store, reference: `D-${++next}`, title: 'Ajena', subject_type: 'order', subject_id: free.id } as never,
    });
    const reasons = new Map((await list()).items.map((item) => [`${item.type}:${item.id}`, item.blocked_reason]));
    const saved = 'No se puede eliminar porque tiene documentos guardados.';
    expect(reasons.get(`products:${product.id}`)).toBe(saved);
    expect(reasons.get(`customers:${customer.id}`)).toBe(saved);
    expect(reasons.get(`suppliers:${supplier.id}`)).toBe(saved);
    expect(reasons.get(`customers:${free.id}`)).toBeNull();
  });

  it('lo restaurado sale de la papelera y ya no se puede eliminar desde ahí; lo de otra tienda tampoco', async () => {
    const product = await newProduct();
    const other = await newStore();
    await expect(asOwner(() => trash.deleteOne('products', product.id), other)).rejects.toEqual(failure('TRASH_ITEM_NOT_FOUND'));
    expect((await asOwner(() => trash.list({ page: 1, limit: 20 }), other)).total).toBe(0);

    await prisma.products.update({ where: { id: product.id }, data: { state: 'active' } });
    expect((await list()).total).toBe(0);
    await expect(asOwner(() => trash.deleteOne('products', product.id))).rejects.toEqual(failure('TRASH_ITEM_NOT_FOUND'));
    expect(await prisma.products.count({ where: { id: product.id } })).toBe(1);
  });

  it('elimina plantillas y flujos con sus versiones y embudos con sus etapas', async () => {
    const template = await prisma.document_templates.create({
      data: {
        organization_id, store_id: store, key: `k${++next}`, name: 'Contrato', category: 'x', status: 'archived',
        draft_body: {}, created_by_user_id: owner,
      } as never,
    });
    const pipeline = await prisma.crm_pipelines.create({
      data: { store_id: store, name: 'Embudo', is_archived: true, lost_reasons: [] } as never,
    });
    await prisma.crm_pipeline_stages.create({ data: { store_id: store, pipeline_id: pipeline.id, name: 'Nuevo', sort_order: 1 } as never });
    const flow = await prisma.workflow_definitions.create({
      data: { organization_id, store_id: store, key: `f${++next}`, name: 'Flujo', status: 'archived', created_by_user_id: owner } as never,
    });
    const version = await prisma.workflow_versions.create({
      data: {
        store_id: store, definition_id: flow.id, version: 1, schema_version: '1', definition: {},
        definition_hash: 'x', published_by_user_id: owner,
      } as never,
    });
    await prisma.workflow_definitions.update({ where: { id: flow.id }, data: { published_version_id: version.id } });

    expect((await list()).items.every((item) => item.blocked_reason === null)).toBe(true);
    expect(await asOwner(() => trash.empty())).toEqual({ deleted: 3, kept: 0, next: null });
    expect(await prisma.document_templates.count({ where: { id: template.id } })).toBe(0);
    expect(await prisma.workflow_versions.count({ where: { id: version.id } })).toBe(0);
    expect(await prisma.crm_pipeline_stages.count({ where: { pipeline_id: pipeline.id } })).toBe(0);
  });

  it('vaciar elimina lo que se puede, conserva lo que está en uso y no toca otra tienda', async () => {
    const mine = store;
    const brand = await prisma.brands.create({ data: { store_id: mine, name: 'Marca', slug: `m-${run}-${++next}`, state: 'archived' } as never });
    for (let i = 0; i < 27; i++) await newProduct({ name: `Producto ${i}`, brand_id: brand.id });
    const buyer = await newCustomer();
    await prisma.orders.create({
      data: { store_id: mine, customer_id: buyer.id, order_number: `O-${run}-${++next}` } as never,
    });
    const alive = await newProduct({ state: 'active' });
    store = await newStore();
    const foreign = await newProduct();
    store = mine;

    expect(await asOwner(() => trash.empty())).toEqual({ deleted: 28, kept: 1, next: null });
    expect((await list()).items.map((item) => item.id)).toEqual([buyer.id]);
    expect(await prisma.products.count({ where: { id: { in: [alive.id, foreign.id] } } })).toBe(2);
  });

  it('si se acaba el tiempo, entrega por dónde seguir y no repite', async () => {
    const [first, second] = [await newProduct(), await newProduct()];
    const real = Date.now;
    let calls = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => real() + (calls++ ? 60_000 : 0));
    const page = await asOwner(() => trash.empty()).finally(() => clock.mockRestore());
    expect(page).toEqual({ deleted: 1, kept: 0, next: `products:${first.id}` });
    expect(await asOwner(() => trash.empty(page.next!))).toEqual({ deleted: 1, kept: 0, next: null });
    expect(await prisma.products.count({ where: { id: second.id } })).toBe(0);
  });
});
