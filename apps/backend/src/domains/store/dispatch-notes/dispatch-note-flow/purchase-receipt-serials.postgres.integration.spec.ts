import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { VatResponsibilityService } from '@common/helpers/vat-responsibility.helper';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { InventorySerialNumbersService } from '../../inventory/serial-numbers/inventory-serial-numbers.service';
import { SerialNumberEnforcementService } from '../../inventory/serial-numbers/serial-number-enforcement.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../inventory/shared/services/costing.service';
import { OrderStockCommitService } from '../../inventory/shared/services/order-stock-commit.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import { PurchaseOrdersService } from '../../orders/purchase-orders/purchase-orders.service';
import { PaymentsService } from '../../payments/payments.service';
import { DispatchNoteEventsListener } from '../listeners/dispatch-note-events.listener';
import { DispatchNotesService } from '../dispatch-notes.service';
import { DispatchNoteFlowService } from './dispatch-note-flow.service';

/**
 * QUI-1424 · Como encargado de inventario, quiero que los seriales que escribo al
 * recibir una compra sean los que quedan para vender: ni apartados ni inventados.
 */
describeDestructiveE2E('Seriales al recibir una compra contra Postgres real', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const globalPrisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let sequence = 0;
  let organization_id: number;
  let user_id: number;

  const events = new EventEmitter2();
  const scope = new OperatingScopeService(prisma);
  const serials = new InventorySerialNumbersService(prisma);
  const enforcement = new SerialNumberEnforcementService(prisma, serials);
  const stock = new StockLevelManager(
    prisma,
    new InventoryTransactionsService(prisma),
    { emit: jest.fn() } as any,
    scope,
    new CostingService(prisma, globalPrisma, scope),
    new CostingMethodResolverService(globalPrisma),
  );
  const purchases = new PurchaseOrdersService(
    prisma,
    stock,
    new CostingService(prisma, globalPrisma, scope),
    new CostingMethodResolverService(globalPrisma),
    serials,
    enforcement,
    { log: async () => undefined, logCustom: async () => undefined } as any,
    {} as any,
    { getFiscalData: async () => ({ tax_responsibilities: ['O-48'] }) } as any,
    { resolveAccountingEntityForFiscal: async () => ({ id: 1 }) } as any,
    { emit: jest.fn() } as any,
    {} as any,
    new VatResponsibilityService(),
    { reserve: async () => ({ id: 1 }) } as any,
    {} as any,
  );
  const flow = new DispatchNoteFlowService(prisma, events, enforcement, serials);
  const listener = new DispatchNoteEventsListener(
    prisma, stock, {} as any, serials, events, purchases,
  );
  const notes = new DispatchNotesService(
    prisma, {} as any, {} as any, events, {} as any, {} as any, {} as any, {} as any, purchases,
  );
  let voided: Promise<unknown> = Promise.resolve();
  events.on('dispatch_note.received', (e) => listener.handleReceived(e));
  events.on('dispatch_note.voided', (e) => {
    voided = listener.handleVoided(e);
  });

  type Kind = 'serial' | 'plain';
  type World = Awaited<ReturnType<typeof world>>;
  const as = <T>(w: { store_id: number }, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        store_id: w.store_id,
        organization_id,
        user_id,
        is_super_admin: false,
        is_owner: true,
        permissions: [],
      } as never,
      fn,
    );

  /** Unidad y Docena del catálogo; en CI la base nace sin sembrar. */
  async function dozenUoms() {
    const id = async (code: string, name: string, factor_to_base: number) =>
      (
        await db.units_of_measure.upsert({
          where: { code },
          create: { code, name, dimension: 'count', factor_to_base, is_base: factor_to_base === 1 },
          update: {},
        })
      ).id;
    return {
      stock_uom_id: await id('unit', 'Unidad', 1),
      purchase_uom_id: await id('doc', 'Docena', 12),
    };
  }

  /** Tienda propia con una compra aprobada: una línea por cada entrada. */
  async function world(
    lines: Array<{
      kind: Kind;
      qty: number;
      variant?: boolean;
      same?: boolean;
      /** Se compra por docena y se cuenta por unidad, según el producto o la línea. */
      dozen?: 'product' | 'line';
    }>,
  ) {
    sequence += 1;
    const tag = `sr${run}-${sequence}`;
    const store = await db.stores.create({
      data: { name: tag, slug: tag, organization_id, store_settings: { create: { settings: {} } } },
    });
    const location = await db.inventory_locations.create({
      data: { organization_id, store_id: store.id, name: 'Principal', code: tag, is_default: true },
    });
    const supplier = await db.suppliers.create({
      data: { organization_id, store_id: store.id, name: 'Proveedor', code: tag },
    });
    const uoms = lines.some((line) => line.dozen) ? await dozenUoms() : null;
    const items: Array<{
      product_id: number;
      product_variant_id: number | null;
      qty: number;
      line_uoms?: { stock_uom_id: number; purchase_uom_id: number };
    }> = [];
    for (const [index, line] of lines.entries()) {
      if (line.same) {
        items.push({ ...items[index - 1], qty: line.qty });
        continue;
      }
      const product = await db.products.create({
        data: {
          store_id: store.id,
          name: line.kind === 'serial' ? 'Taladro' : 'Cable',
          slug: `${tag}-${index}`,
          base_price: 2000,
          track_inventory: true,
          requires_serial_numbers: line.kind === 'serial',
          ...(line.dozen === 'product' && { ...uoms, purchase_to_stock_factor: 12 }),
        },
      });
      const variant = line.variant
        ? await db.product_variants.create({
            data: { product_id: product.id, sku: `${tag}-${index}`, name: 'Rojo' },
          })
        : null;
      items.push({
        product_id: product.id,
        product_variant_id: variant?.id ?? null,
        qty: line.qty,
        ...(line.dozen === 'line' && { line_uoms: uoms! }),
      });
    }
    const po = await db.purchase_orders.create({
      data: {
        organization_id,
        supplier_id: supplier.id,
        location_id: location.id,
        order_number: tag,
        status: 'approved',
        purchase_order_items: {
          create: items.map((i) => ({
            product_id: i.product_id,
            product_variant_id: i.product_variant_id,
            quantity_ordered: i.qty,
            unit_cost: 1000,
            ...i.line_uoms,
          })),
        },
      },
      include: { purchase_order_items: { orderBy: { id: 'asc' } } },
    });
    return {
      tag,
      store_id: store.id,
      location_id: location.id,
      supplier_id: supplier.id,
      po,
      lines: po.purchase_order_items,
    };
  }

  /** Remisión de entrada por `quantities` (una por línea de la compra). */
  async function entry(w: World, quantities: number[], options: { withoutOrder?: boolean } = {}) {
    sequence += 1;
    return db.dispatch_notes.create({
      data: {
        store_id: w.store_id,
        dispatch_number: `R${run}-${sequence}`,
        status: 'draft',
        direction: 'inbound',
        subtype: 'purchase_receipt',
        supplier_id: w.supplier_id,
        purchase_order_id: options.withoutOrder ? null : w.po.id,
        to_location_id: w.location_id,
        dispatch_location_id: w.location_id,
        emission_date: new Date(),
        dispatch_note_items: {
          create: quantities.flatMap((qty, i) =>
            qty > 0
              ? [{
                  product_id: w.lines[i].product_id!,
                  product_variant_id: w.lines[i].product_variant_id,
                  location_id: w.location_id,
                  ordered_quantity: qty,
                  dispatched_quantity: qty,
                  unit_price: 1000,
                  purchase_order_item_id: options.withoutOrder ? null : w.lines[i].id,
                }]
              : [],
          ),
        },
      },
      include: { dispatch_note_items: { orderBy: { id: 'asc' } } },
    });
  }
  type Note = Awaited<ReturnType<typeof entry>>;

  const body = (note: Note, typed: string[][]) => ({
    item_serials: typed.map((serial_numbers, i) => ({
      dispatch_note_item_id: note.dispatch_note_items[i].id,
      serial_numbers,
    })),
  });
  const confirm = (w: World, note: Note, typed: string[][]) =>
    as(w, () => flow.confirm(note.id, body(note, typed)));
  const receive = (w: World, note: Note) => as(w, () => flow.receive(note.id));
  const sn = (w: World, ...numbers: number[]) => numbers.map((n) => `${w.tag}-SN-${n}`);

  /** Todos los seriales de la tienda, y las existencias de cada línea. */
  async function pool(w: World) {
    const rows = await db.inventory_serial_numbers.findMany({
      where: { product_id: { in: w.lines.map((l) => l.product_id!) } },
      include: { sales_document_serials: true },
      orderBy: { serial_number: 'asc' },
    });
    const levels = await db.stock_levels.findMany({
      where: { product_id: { in: w.lines.map((l) => l.product_id!) } },
    });
    return {
      rows,
      serials: rows.map((r) => `${r.serial_number}:${r.status}`),
      units: levels.reduce((sum, l) => sum + Number(l.quantity_on_hand), 0),
    };
  }
  const inStock = (names: string[]) => [...names].sort().map((n) => `${n}:in_stock`);
  const status = async (note: { id: number }) =>
    (await db.dispatch_notes.findUniqueOrThrow({ where: { id: note.id } })).status;

  beforeAll(async () => {
    assertDisposableDatabase();
    const org = await db.organizations.create({
      data: {
        name: `Seriales ${run}`,
        slug: `seriales-${run}`,
        email: `seriales-${run}@example.com`,
        tax_id: `SR${run}`,
        state: 'active',
      },
    });
    organization_id = org.id;
    const user = await db.users.create({
      data: {
        username: `seriales-${run}`,
        email: `seriales-u-${run}@example.com`,
        password: 'x',
        first_name: 'Ana',
        last_name: 'Prueba',
        organization_id,
      },
    });
    user_id = user.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await globalPrisma.$disconnect();
  });

  it('recibir 3 deja los 3 escritos, en stock, en su bodega y enlazados', async () => {
    const w = await world([{ kind: 'serial', qty: 3 }]);
    const note = await entry(w, [3]);
    await confirm(w, note, [sn(w, 1, 2, 3)]);

    // Mientras no llegan no se pueden vender ni quedan apartados.
    expect((await pool(w)).serials).toEqual(sn(w, 1, 2, 3).map((n) => `${n}:in_transit`));

    await receive(w, note);
    const after = await pool(w);
    expect(after.serials).toEqual(inStock(sn(w, 1, 2, 3)));
    expect(after.units).toBe(3);
    for (const row of after.rows) {
      expect(row.location_id).toBe(w.location_id);
      expect(Number(row.cost)).toBe(1000);
      expect(row.sales_document_serials).toMatchObject([
        { document_item_type: 'dispatch_note_item', document_item_id: note.dispatch_note_items[0].id },
      ]);
    }
    expect(await status(note)).toBe('received');
  });

  it('en dos partes, con variante y mezclada con un producto sin serial', async () => {
    const w = await world([
      { kind: 'serial', qty: 3, variant: true },
      { kind: 'plain', qty: 5 },
    ]);
    const first = await entry(w, [2, 5]);
    await confirm(w, first, [sn(w, 1, 2)]);
    await receive(w, first);
    expect((await pool(w)).serials).toEqual(inStock(sn(w, 1, 2)));

    const second = await entry(w, [1, 0]);
    await confirm(w, second, [sn(w, 3)]);
    await receive(w, second);
    const after = await pool(w);
    expect(after.serials).toEqual(inStock(sn(w, 1, 2, 3)));
    expect(after.units).toBe(8);
    expect(after.rows.every((r) => r.product_variant_id === w.lines[0].product_variant_id)).toBe(true);
  });

  it.each(['product', 'line'] as const)(
    'comprado por docena (unidades en: %s): 12 seriales por docena, ninguno inventado',
    async (dozen) => {
      const w = await world([{ kind: 'serial', qty: 2, dozen }]);
      const dozenOf = (start: number) => sn(w, ...Array.from({ length: 12 }, (_, i) => start + i));
      const order: any = await as(w, () => purchases.findOne(w.po.id));
      expect(order.purchase_order_items[0].purchase_factor).toBe(12);

      const first = await entry(w, [1]);
      const shown: any = await as(w, () => notes.findOne(first.id));
      expect(shown.dispatch_note_items[0].serial_units).toBe(12);
      await expect(confirm(w, first, [sn(w, 1)])).rejects.toMatchObject({
        errorCode: 'SERIAL_REQUIRED_001',
        message: expect.stringContaining('Faltan números de serie de «Taladro»: 11 de 12.'),
      });
      await confirm(w, first, [dozenOf(100)]);
      await receive(w, first);
      expect(await pool(w)).toMatchObject({ serials: inStock(dozenOf(100)), units: 12 });

      const second = await entry(w, [1]);
      await confirm(w, second, [dozenOf(200)]);
      await receive(w, second);
      expect(await pool(w)).toMatchObject({
        serials: inStock([...dozenOf(100), ...dozenOf(200)]),
        units: 24,
      });
    },
  );

  it('dos líneas del mismo producto: cada una con los suyos', async () => {
    const w = await world([{ kind: 'serial', qty: 1 }, { kind: 'serial', qty: 2, same: true }]);
    const note = await entry(w, [1, 2]);
    await confirm(w, note, [sn(w, 1), sn(w, 2, 3)]);
    await receive(w, note);
    expect((await pool(w)).serials).toEqual(inStock(sn(w, 1, 2, 3)));
  });

  it.each([
    ['repetido en la línea', [['A', 'B', ' A ']], 'SERIAL_DUP_001', /«.*A» está repetido/],
    ['menos que unidades', [['A', 'B']], 'SERIAL_REQUIRED_001', /Faltan números de serie de «Taladro»: 1 de 3/],
    ['más que unidades', [['A', 'B', 'C', 'D']], 'SERIAL_REQUIRED_001', /Sobran números de serie/],
  ])('%s: se rechaza, no guarda nada y se puede corregir', async (_name, typed, errorCode, message) => {
    const w = await world([{ kind: 'serial', qty: 3 }]);
    const note = await entry(w, [3]);
    await expect(confirm(w, note, typed)).rejects.toMatchObject({
      errorCode,
      message: expect.stringMatching(message),
    });
    expect(await status(note)).toBe('draft');
    expect((await pool(w)).serials).toEqual([]);

    await confirm(w, note, [sn(w, 1, 2, 3)]);
    await receive(w, note);
    expect((await pool(w)).serials).toEqual(inStock(sn(w, 1, 2, 3)));
  });

  it('repetido entre dos líneas, o ya registrado en la tienda: se rechaza y dice cuál', async () => {
    const w = await world([{ kind: 'serial', qty: 2 }, { kind: 'serial', qty: 1 }]);
    const note = await entry(w, [1, 1]);
    await expect(confirm(w, note, [sn(w, 1), sn(w, 1)])).rejects.toMatchObject({
      errorCode: 'SERIAL_DUP_001',
      message: expect.stringContaining(`«${sn(w, 1)[0]}» está repetido`),
    });
    await confirm(w, note, [sn(w, 1), sn(w, 2)]);
    await receive(w, note);

    const second = await entry(w, [1, 0]);
    await expect(confirm(w, second, [sn(w, 1)])).rejects.toMatchObject({
      errorCode: 'SERIAL_DUP_001',
      message: expect.stringContaining(`«${sn(w, 1)[0]}» ya está registrado`),
    });
    expect(await status(second)).toBe('draft');
    expect((await pool(w)).serials).toEqual(inStock(sn(w, 1, 2)));
  });

  it('si la recepción falla, reintentar deja los mismos seriales', async () => {
    const w = await world([{ kind: 'serial', qty: 3 }]);
    const note = await entry(w, [3]);
    await confirm(w, note, [sn(w, 1, 2, 3)]);
    const parity = jest
      .spyOn(enforcement, 'assertParityForLocation')
      .mockRejectedValueOnce(new Error('se cayó'));
    await expect(receive(w, note)).rejects.toThrow('se cayó');
    parity.mockRestore();
    expect((await pool(w)).serials).toEqual(sn(w, 1, 2, 3).map((n) => `${n}:in_transit`));

    await receive(w, note);
    const after = await pool(w);
    expect(after.serials).toEqual(inStock(sn(w, 1, 2, 3)));
    expect(after.units).toBe(3);
  });

  it('doble clic al confirmar y al recibir: una sola vez', async () => {
    const w = await world([{ kind: 'serial', qty: 3 }]);
    const note = await entry(w, [3]);
    const confirmed = await Promise.allSettled([
      confirm(w, note, [sn(w, 1, 2, 3)]),
      confirm(w, note, [sn(w, 1, 2, 3)]),
    ]);
    expect(confirmed.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const received = await Promise.allSettled([receive(w, note), receive(w, note)]);
    expect(received.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const after = await pool(w);
    expect(after.serials).toEqual(inStock(sn(w, 1, 2, 3)));
    expect(after.units).toBe(3);
  });

  it('el serial recibido sale en una remisión de venta, apartado como siempre', async () => {
    const w = await world([{ kind: 'serial', qty: 2 }]);
    const note = await entry(w, [2]);
    await confirm(w, note, [sn(w, 1, 2)]);
    await receive(w, note);

    const sale = async () => {
      sequence += 1;
      return db.dispatch_notes.create({
        data: {
          store_id: w.store_id,
          dispatch_number: `V${run}-${sequence}`,
          status: 'draft',
          direction: 'outbound',
          subtype: 'customer_delivery',
          dispatch_location_id: w.location_id,
          emission_date: new Date(),
          dispatch_note_items: {
            create: {
              product_id: w.lines[0].product_id!,
              location_id: w.location_id,
              ordered_quantity: 1,
              dispatched_quantity: 1,
            },
          },
        },
        include: { dispatch_note_items: true },
      });
    };
    const first = await sale();
    await expect(confirm(w, first, [[]])).rejects.toMatchObject({ errorCode: 'SERIAL_REQUIRED_001' });
    await confirm(w, first, [sn(w, 1)]);
    const { rows, serials: state } = await pool(w);
    expect(state).toEqual([`${sn(w, 1)[0]}:reserved`, `${sn(w, 2)[0]}:in_stock`]);
    expect(rows[0].sales_document_serials).toMatchObject([
      { document_item_id: first.dispatch_note_items[0].id },
    ]);
    // La misma unidad no sale dos veces.
    await expect(confirm(w, await sale(), [sn(w, 1)])).rejects.toMatchObject({
      errorCode: 'SERIAL_DUP_001',
    });
  });

  it('el serial recibido se cobra en el POS, elegido o escrito, y una sola vez', async () => {
    const w = await world([{ kind: 'serial', qty: 2 }]);
    const note = await entry(w, [2]);
    await confirm(w, note, [sn(w, 1, 2)]);
    const product_id = w.lines[0].product_id!;
    // Los dos pasos del cobro inmediato que tocan seriales: el control y la salida.
    const charge = (selection: { serial_ids?: number[]; serial_numbers?: string[] }) => {
      sequence += 1;
      const line = {
        id: Number(String(run).slice(-6)) * 100 + sequence,
        product_id,
        product_variant_id: null,
        quantity: 1,
      };
      return as(w, () =>
        prisma.$transaction(async (tx: any) => {
          await (PaymentsService.prototype as any).assertImmediatePosSerials(
            tx, { store_id: w.store_id, order_items: [line] }, [{ product_id, ...selection }],
          );
          const commit = Object.assign(Object.create(OrderStockCommitService.prototype), {
            prisma, serialEnforcement: enforcement, serialNumbers: serials,
          });
          await commit.consumeSerialsForLine(
            product_id, undefined, 1, line.id,
            [{ location_id: w.location_id, quantity: 1 }], selection, tx,
          );
        }),
      );
    };
    await expect(charge({ serial_numbers: sn(w, 1) })).rejects.toMatchObject({
      errorCode: 'SERIAL_REQUIRED_001',
    });

    await receive(w, note);
    const [first] = (await pool(w)).rows;
    await charge({ serial_ids: [first.id] });
    await charge({ serial_numbers: sn(w, 2) });
    expect((await pool(w)).serials).toEqual(sn(w, 1, 2).map((n) => `${n}:sold`));
    await expect(charge({ serial_ids: [first.id] })).rejects.toMatchObject({
      errorCode: 'SERIAL_REQUIRED_001',
    });
  });

  it('si los seriales de la remisión no alcanzan para lo que entra, no se inventan', async () => {
    const w = await world([{ kind: 'serial', qty: 1, dozen: 'product' }]);
    const note = await entry(w, [1]);
    const typed = sn(w, ...Array.from({ length: 12 }, (_, i) => 100 + i));
    await confirm(w, note, [typed]);
    // Cambió la conversión del producto entre confirmar y recibir.
    await db.products.update({
      where: { id: w.lines[0].product_id! },
      data: { purchase_to_stock_factor: 24 },
    });
    await expect(receive(w, note)).rejects.toMatchObject({
      errorCode: 'SERIAL_REQUIRED_001',
      message: expect.stringContaining('trae 12 número(s) de serie y entran 24 unidades'),
    });
    expect(await status(note)).toBe('confirmed');
    expect(await pool(w)).toMatchObject({
      serials: typed.map((n) => `${n}:in_transit`),
      units: 0,
    });
  });

  it('anular antes de recibir libera los seriales para escribirlos otra vez', async () => {
    const w = await world([{ kind: 'serial', qty: 2 }]);
    const note = await entry(w, [2]);
    await confirm(w, note, [sn(w, 1, 2)]);
    await as(w, async () => {
      await flow.void(note.id, { void_reason: 'Error' } as any);
      await voided;
    });
    expect((await pool(w)).serials).toEqual([]);

    const again = await entry(w, [2]);
    await confirm(w, again, [sn(w, 1, 2)]);
    await receive(w, again);
    expect((await pool(w)).serials).toEqual(inStock(sn(w, 1, 2)));
  });

  it('una remisión confirmada antes del arreglo entra con los seriales escritos', async () => {
    const w = await world([{ kind: 'serial', qty: 2 }]);
    const note = await entry(w, [2]);
    await confirm(w, note, [sn(w, 1, 2)]);
    await db.inventory_serial_numbers.updateMany({
      where: { serial_number: { in: sn(w, 1, 2) } },
      data: { status: 'reserved' },
    });
    await receive(w, note);
    expect((await pool(w)).serials).toEqual(inStock(sn(w, 1, 2)));
  });

  it('compra grande detenida a medias: lo pendiente se vuelve a escribir', async () => {
    const w = await world([{ kind: 'serial', qty: 2 }]);
    const stopped = await entry(w, [2]);
    await confirm(w, stopped, [sn(w, 1, 2)]);
    // Quedó «recibida» al encolarse, y el proceso no alcanzó esta línea.
    await db.dispatch_notes.update({ where: { id: stopped.id }, data: { status: 'received' } });

    const rest = await entry(w, [2]);
    await confirm(w, rest, [sn(w, 1, 2)]);
    await receive(w, rest);
    expect((await pool(w)).serials).toEqual(inStock(sn(w, 1, 2)));
  });

  it('compra sin orden: entran al recibir y salen al anular', async () => {
    const w = await world([{ kind: 'serial', qty: 2 }]);
    const note = await entry(w, [2], { withoutOrder: true });
    await confirm(w, note, [sn(w, 1, 2)]);
    await receive(w, note);
    const after = await pool(w);
    expect(after.serials).toEqual(inStock(sn(w, 1, 2)));
    expect(after.units).toBe(2);

    await as(w, async () => {
      await flow.void(note.id, { void_reason: 'Error' } as any);
      await voided;
    });
    expect(await pool(w)).toMatchObject({ serials: [], units: 0 });
  });

  it('recepción directa sin escribir seriales: los sigue generando', async () => {
    const w = await world([{ kind: 'serial', qty: 3 }]);
    const direct = (quantity_received: number, serial_numbers?: string[]) =>
      as(w, () =>
        purchases.receive(w.po.id, {
          items: [{ id: w.lines[0].id, quantity_received, serial_numbers }],
        } as any),
      );
    await expect(direct(2, ['X', 'X'])).rejects.toMatchObject({ errorCode: 'SERIAL_DUP_001' });
    await direct(2);
    await direct(1, sn(w, 1));
    const { rows, units } = await pool(w);
    expect(units).toBe(3);
    expect(rows.every((r) => r.status === 'in_stock')).toBe(true);
    expect(rows.filter((r) => r.serial_number.startsWith('AUTO-SN-'))).toHaveLength(2);
  });
});
