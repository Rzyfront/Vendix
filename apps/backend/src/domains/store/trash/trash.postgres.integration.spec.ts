import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../testing/destructive-e2e.guard';
import { CategoriesService } from '../categories/categories.service';
import { CustomersService } from '../customers/customers.service';
import { inspectTrash, readTrashCatalog } from './trash-engine';
import { TrashProductLeftoversService } from './trash-product-leftovers.service';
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
  const s3 = { deleteFile: jest.fn().mockResolvedValue(undefined) };
  const optionPricing = { resolve: jest.fn().mockResolvedValue({ unit_price_delta: 500 }) };
  const trash = new TrashService(global, new TrashProductLeftoversService(global, s3 as never, optionPricing as never));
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
  const newStore = () => newStoreOf(organization_id);
  const newStoreOf = async (organization_id: number) =>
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
    s3.deleteFile.mockClear();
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
      { type: 'products', label: 'Producto', count: 1, always_kept: false },
      { type: 'customers', label: 'Cliente', count: 1, always_kept: false },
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
        user_id: owner, store_id: store, action: 'PRODUCT_ARCHIVE', resource: 'products', resource_id: product.id,
        created_at: new Date(Date.now() - 86_400_000),
      },
    });
    expect((await list()).items[0].deleted_by).toBeNull();
  });

  it('quién y cuándo salen del borrado real, no de otra cosa con el mismo número ni de otra empresa', async () => {
    const storePrisma = new StorePrismaService();
    const s3Stub = { signUrl: async (url: unknown) => url };
    const categories = new CategoriesService(
      storePrisma, {} as never, s3Stub as never, {} as never, { emit: jest.fn() } as never, {} as never,
    );
    const customers = new CustomersService(storePrisma, { emit: jest.fn() } as never);
    const newCategory = (state: string) =>
      prisma.categories.create({ data: { store_id: store, name: 'Bebidas', slug: `c-${run}-${++next}`, state } as never });
    const category = await newCategory('active');
    const old = await newCategory('archived');
    const customer = await newCustomer({ state: 'active' });
    const product = await newProduct();
    const supplier = await prisma.suppliers.create({
      data: {
        organization_id, store_id: store, name: 'Proveedor', code: `S${run}${++next}`, state: 'archived',
        updated_at: new Date('2026-08-05T15:00:00Z'),
      } as never,
    });
    const before = Date.now();
    await asOwner(() => categories.remove(category.id, {}));
    await asOwner(() => customers.remove(store, customer.id));

    // Later rows of the interceptor: an expense category, a CRM tag or a
    // variant of this store, and anything of another company.
    const stranger = (await newUser({ first_name: 'Ajena' })).id;
    const elsewhere = await prisma.organizations.create({
      data: { name: 'Otra', slug: `other-${run}`, email: `other-${run}@example.com` },
    });
    const later = new Date(Date.now() + 3_600_000);
    const targets = [
      ['categories', category.id], ['categories', old.id], ['customers', customer.id],
      ['products', product.id], ['suppliers', supplier.id],
    ] as const;
    for (const [resource, resource_id] of targets) {
      const row = { user_id: stranger, resource, resource_id, created_at: later };
      if (resource !== 'suppliers') {
        await prisma.audit_logs.create({ data: { ...row, action: 'DELETE', store_id: store, organization_id } });
      }
      for (const action of ['DELETE', 'PRODUCT_ARCHIVE', 'CATEGORY_ARCHIVE', 'CUSTOMER_ARCHIVE']) {
        await prisma.audit_logs.create({
          data: { ...row, action, store_id: await newStoreOf(elsewhere.id), organization_id: elsewhere.id },
        });
      }
    }

    const found = new Map((await list()).items.map((item) => [`${item.type}:${item.id}`, item]));
    const archivedCategory = found.get(`categories:${category.id}`)!;
    expect(archivedCategory.deleted_by).toBe('Dueña Prueba');
    expect(archivedCategory.deleted_at!.getTime()).toBeLessThan(later.getTime() - 60_000);
    expect(archivedCategory.deleted_at!.getTime()).toBeGreaterThan(before - 60_000);
    expect(found.get(`customers:${customer.id}`)!.deleted_by).toBe('Dueña Prueba');
    // Archived before there was a reliable record: unknown, never a guess.
    expect(found.get(`categories:${old.id}`)).toMatchObject({ deleted_at: null, deleted_by: null });
    expect(found.get(`products:${product.id}`)!.deleted_by).toBeNull();
    expect(found.get(`suppliers:${supplier.id}`)).toMatchObject({
      deleted_at: new Date('2026-08-05T15:00:00Z'), deleted_by: null,
    });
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

  it('no elimina el impuesto que cobra la política de anticipos, aunque esté archivado', async () => {
    const newTax = (name: string) =>
      prisma.tax_categories.create({ data: { store_id: store, name, archived_at: new Date() } as never });
    const used = await newTax('IVA reserva');
    const free = await newTax('IVA libre');
    await prisma.store_settings.create({
      data: {
        store_id: store,
        settings: { scheduled_orders: { cancellation_policy: { mode: 'retain_all', tax_category_id: used.id } } },
      },
    });
    const reasons = new Map((await list()).items.map((item) => [item.id, item.blocked_reason]));
    expect(reasons.get(used.id)).toContain('gastos de reserva');
    expect(reasons.get(free.id)).toBeNull();
    await expect(asOwner(() => trash.deleteOne('taxes', used.id))).rejects.toEqual(failure('TRASH_ITEM_IN_USE'));
    expect(await asOwner(() => trash.empty())).toEqual({ deleted: 1, kept: 1, failed: 0, next: null });
    expect(await prisma.tax_categories.count({ where: { id: used.id } })).toBe(1);
  });

  it('la fecha de un proveedor es la de su eliminación, no la de su creación', async () => {
    const created = new Date('2026-06-11T15:00:00Z');
    const deleted = new Date('2026-07-31T15:00:00Z');
    const newSupplier = (updated_at: Date) =>
      prisma.suppliers.create({
        data: {
          organization_id, store_id: store, name: 'Proveedor', code: `S${run}${++next}`, state: 'archived',
          created_at: created, updated_at,
        } as never,
      });
    // Archived before the fix: only the audit trail knows when.
    const old = await newSupplier(created);
    await prisma.audit_logs.create({
      data: { user_id: owner, organization_id, action: 'DELETE', resource: 'suppliers', resource_id: old.id, created_at: deleted },
    });
    // Archived without an audit row: its own date.
    const silent = await newSupplier(new Date('2026-08-05T15:00:00Z'));
    expect((await list()).items.map((item) => [item.id, item.deleted_at, item.deleted_by])).toEqual([
      [silent.id, new Date('2026-08-05T15:00:00Z'), null],
      [old.id, deleted, 'Dueña Prueba'],
    ]);
  });

  it('al eliminar un producto borra sus fotos sin uso y corrige el subtotal de los carritos', async () => {
    const folder = `organizations/papelera-${organization_id}/stores/tienda-${store}/products`;
    const product = await newProduct();
    const alive = await newProduct({ state: 'active' });
    const addImage = (product_id: number, image_url: string) =>
      prisma.product_images.create({ data: { product_id, image_url } as never });
    for (const key of [`${folder}/sola.webp`, `${folder}/compartida.webp`, 'https://otro.example/foto.jpg']) {
      await addImage(product.id, key);
    }
    await addImage(alive.id, `${folder}/compartida.webp`);
    const buyer = await newUser();
    const cart = await prisma.carts.create({ data: { store_id: store, user_id: buyer.id, subtotal: 6000 } as never });
    await prisma.cart_items.createMany({
      data: [
        { cart_id: cart.id, product_id: product.id, quantity: 1, unit_price: 1000 },
        { cart_id: cart.id, product_id: alive.id, quantity: 2, unit_price: 2000, option_ids: [1] },
      ] as never,
    });

    // A photo that cannot be deleted does not undo the deletion nor skip the cart.
    s3.deleteFile.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('S3 caído'));
    await asOwner(() => trash.deleteOne('products', product.id));

    expect(s3.deleteFile.mock.calls.map(([key]) => key)).toEqual([`${folder}/sola.webp`, `${folder}/thumb_sola.webp`]);
    expect(await prisma.products.count({ where: { id: product.id } })).toBe(0);
    const after = await prisma.carts.findUniqueOrThrow({ where: { id: cart.id } });
    expect(Number(after.subtotal)).toBe(5000);
    expect(after.updated_at).toEqual(cart.updated_at);
  });

  it('un error inesperado en un elemento no detiene el vaciado', async () => {
    const [broken, fine] = [await newProduct(), await newProduct()];
    const real = global.$transaction.bind(global);
    const spy = jest
      .spyOn(global, '$transaction')
      .mockImplementationOnce(() => Promise.reject(new Error('deadlock detected')) as never)
      .mockImplementation(real as never);
    const result = await asOwner(() => trash.empty()).finally(() => spy.mockRestore());
    expect(result).toEqual({ deleted: 1, kept: 0, failed: 1, next: null });
    expect(await prisma.products.count({ where: { id: broken.id } })).toBe(1);
    expect(await prisma.products.count({ where: { id: fine.id } })).toBe(0);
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
    expect(await asOwner(() => trash.empty())).toEqual({ deleted: 3, kept: 0, failed: 0, next: null });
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

    expect(await asOwner(() => trash.empty())).toEqual({ deleted: 28, kept: 1, failed: 0, next: null });
    expect((await list()).items.map((item) => item.id)).toEqual([buyer.id]);
    expect(await prisma.products.count({ where: { id: { in: [alive.id, foreign.id] } } })).toBe(2);
  });

  it('una receta desactivada no aparece en la papelera y sobrevive al vaciado con sus ingredientes', async () => {
    const dish = await newProduct({ state: 'active', name: 'Arroz con pollo' });
    const rice = await newProduct({ state: 'active', name: 'Arroz' });
    const trashed = await newProduct();
    const recipe = await prisma.recipes.create({
      data: {
        store_id: store, product_id: dish.id, yield_quantity: 1, yield_unit: 'unit', is_active: false, status: 'archived',
      } as never,
    });
    await prisma.recipe_items.create({
      data: { recipe_id: recipe.id, component_product_id: rice.id, quantity: 1 } as never,
    });

    expect((await list()).items.map((item) => [item.type, item.id])).toEqual([['products', trashed.id]]);
    expect(await asOwner(() => trash.empty())).toEqual({ deleted: 1, kept: 0, failed: 0, next: null });
    expect(await prisma.recipes.count({ where: { id: recipe.id, status: 'archived' } })).toBe(1);
    expect(await prisma.recipe_items.count({ where: { recipe_id: recipe.id } })).toBe(1);
  });

  it('si se acaba el tiempo, entrega por dónde seguir y no repite', async () => {
    const [first, second] = [await newProduct(), await newProduct()];
    const real = Date.now;
    let calls = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => real() + (calls++ ? 60_000 : 0));
    const page = await asOwner(() => trash.empty()).finally(() => clock.mockRestore());
    expect(page).toEqual({ deleted: 1, kept: 0, failed: 0, next: `products:${first.id}` });
    expect(await asOwner(() => trash.empty(page.next!))).toEqual({ deleted: 1, kept: 0, failed: 0, next: null });
    expect(await prisma.products.count({ where: { id: second.id } })).toBe(0);
  });
});
