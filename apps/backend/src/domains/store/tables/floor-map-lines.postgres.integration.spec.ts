import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import {
  TableAccountLineGroup,
  tableAccountLinesQuery,
} from './utils/table-account-summary.util';

/**
 * QUI-1396 — el plano suma las líneas de cada cuenta en la base. La suma debe
 * dar lo mismo que leer línea por línea, y nunca traer otra tienda.
 */
describeDestructiveE2E('Líneas de las cuentas abiertas contra Postgres real', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const stores: number[] = [];
  const sessions: number[] = [];
  const tables: number[] = [];

  beforeAll(async () => {
    assertDisposableDatabase();
    const organization = await db.organizations.create({
      data: { name: `FM ${run}`, slug: `fm-${run}`, email: `fm-${run}@test.co` },
    });
    for (const n of [0, 1]) {
      const store = await db.stores.create({
        data: { name: `FM ${n}`, slug: `fm-${run}-${n}`, organization_id: organization.id },
      });
      stores.push(store.id);
      const product = await db.products.create({
        data: { store_id: store.id, name: 'Plato', slug: `plato-${run}-${n}`, base_price: 1000 },
      });
      const kds = await db.kds.create({
        data: { store_id: store.id, name: 'Cocina', code: `K${run}-${n}` },
      });
      // Una cuenta abierta por mesa; la última mesa solo tiene una ya cerrada.
      for (const m of [0, 1, 2]) {
        const tag = `${run}-${n}-${m}`;
        const table = await db.tables.create({
          data: { store_id: store.id, name: `Mesa ${tag}`, public_token: `fm-${tag}` },
        });
        const order = await db.orders.create({
          data: { store_id: store.id, order_number: `FM-${tag}`, state: 'draft', grand_total: 1000 },
        });
        const session = await db.table_sessions.create({
          data: {
            store_id: store.id,
            table_id: table.id,
            order_id: order.id,
            closed_at: m === 2 ? new Date() : null,
          },
        });
        tables.push(table.id);
        sessions.push(session.id);
        const ticket = await db.kitchen_tickets.create({
          data: { store_id: store.id, order_id: order.id, kds_id: kds.id },
        });
        const addLine = async (
          quantity: number,
          statuses: Array<'pending' | 'ready' | 'cancelled'> = [],
          patch: { cancelled_at?: Date; delivered_at?: Date } = {},
        ) => {
          const item = await db.order_items.create({
            data: {
              order_id: order.id,
              product_id: product.id,
              product_name: 'Plato',
              quantity,
              unit_price: 1000,
              total_price: 1000 * quantity,
              item_type: 'prepared',
              ...patch,
            },
          });
          for (const status of statuses) {
            await db.kitchen_ticket_items.create({
              data: {
                kitchen_ticket_id: ticket.id,
                order_item_id: item.id,
                product_id: product.id,
                quantity,
                status,
              },
            });
          }
        };
        await addLine(2);
        await addLine(3);
        await addLine(1, ['cancelled', 'pending']); // reenviado: manda el último
        await addLine(4, ['pending', 'ready']);
        await addLine(5, ['ready'], { delivered_at: new Date() });
        await addLine(9, [], { cancelled_at: new Date() });
      }
    }
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const read = async (storeId: number, tableIds?: number[]) =>
    (await prisma.$queryRaw<TableAccountLineGroup[]>(tableAccountLinesQuery(storeId, tableIds)))
      .map((l) => [l.session_id, l.kitchen_status, l.delivered, l.quantity])
      .sort((a, b) => String(a).localeCompare(String(b)));
  const account = (sessionId: number) =>
    [
      [sessionId, null, false, 5],
      [sessionId, 'pending', false, 1],
      [sessionId, 'ready', false, 4],
      [sessionId, 'ready', true, 5],
    ].sort((a, b) => String(a).localeCompare(String(b)));

  it('suma por situación, con la última fila de cocina, sin canceladas ni cuentas cerradas', async () => {
    const rows = await read(stores[0]);
    expect(rows).toHaveLength(8);
    expect(rows).toEqual(
      expect.arrayContaining([...account(sessions[0]), ...account(sessions[1])]),
    );
  });

  it('con ids trae solo esas mesas y nunca las de otra tienda', async () => {
    expect(await read(stores[0], [tables[1]])).toEqual(account(sessions[1]));
    expect(await read(stores[0], [tables[3], tables[2]])).toEqual([]);
  });
});
