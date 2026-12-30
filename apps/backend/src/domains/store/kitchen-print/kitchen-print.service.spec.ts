import { buildVendixPrint, inStore } from '../../../testing/vendix-print.fixture';
import {
  comandaMayBeOnPaper,
  queueComandasInTx,
  queueCorrectionInTx,
} from '../kitchen-fire/kitchen-auto-fire.util';
import { KitchenPrintListener } from './kitchen-print.listener';
import { KitchenPrintService } from './kitchen-print.service';

/**
 * QUI-1484 — la comanda sale sola donde está la impresora: una vez, aunque haya
 * varios equipos abiertos, y si no sale se nota y se puede reintentar.
 */
const STORE = 7;
const CAJA = '11111111-1111-4111-8111-111111111111';
const ON = { kitchen_mode: 'physical', kitchen_auto_fire: { enabled: true } };

const setup = (restaurant: Record<string, unknown> = ON) => {
  const vendix = buildVendixPrint();
  const { db } = vendix;
  const prisma = db.client(true);
  const notifications = { createAndBroadcast: jest.fn().mockResolvedValue(null) };
  const service = new KitchenPrintService(
    prisma,
    vendix.jobs,
    vendix.destinations,
    vendix.hub,
    notifications as any,
    vendix.agents,
    vendix.routes,
  );
  db.add('store_settings', { store_id: STORE, settings: { restaurant } });
  db.add('orders', {
    id: 500, store_id: STORE, order_number: 'ORD1', channel: 'pos', service_session_id: null,
    fulfillment_schedule: null, table_sessions: [{ id: 1 }],
  });
  db.add('kds', { id: 1, store_id: STORE, name: 'Cocina', is_active: true, is_default: true });
  const ticket = (id = 90) =>
    db.add('kitchen_tickets', {
      id, store_id: STORE, order_id: 500, kds_id: 1, daily_number: 12, status: 'pending',
      auto_printed_at: null,
      items: [1, 2, 3, 4, 5].map((n) => ({
        id: id * 10 + n, order_item_id: n, status: 'pending', product: { kds_id: null },
      })),
    });
  const at = <T>(run: () => Promise<T>) => inStore(STORE, run, 33);
  /** Como el envío a cocina: el ticket y su fila en la cola, juntos. */
  const send = (id = 90, settings: Record<string, unknown> = restaurant) =>
    at(() =>
      queueComandasInTx(prisma, {
        store_id: STORE, order_id: 500, restaurant: settings, tickets: [{ id, kds_id: 1 }], requested_by: 33,
      }),
    );
  const tasks = () => db.rows('kitchen_print_tasks');
  /** El navegador marcado pide lo suyo, como la pantalla abierta en ese equipo. */
  const claim = async () => {
    const agent = await vendix.agents.seenBrowser(CAJA);
    return agent ? ((await vendix.agentJobs.claim(agent.id, 1)) as any[]) : [];
  };
  return { ...vendix, prisma, service, notifications, ticket, at, send, tasks, claim };
};

describe('KitchenPrintService (QUI-1484)', () => {
  it('cinco productos del mismo pedido son una sola hoja y va a la impresora del área', async () => {
    const t = setup();
    const { printers } = t.linkAgent(STORE, 'Cocina');
    t.route(STORE, 'kitchen_ticket', printers[0]);
    t.ticket();
    await t.send();
    await t.at(() => t.service.dispatchPending(500));
    expect(t.db.rows('print_jobs')).toHaveLength(1);
    expect(t.db.rows('print_jobs')[0]).toMatchObject({ document_id: '90:round', printer_id: printers[0].id });
    expect(t.tasks()).toMatchObject([{ status: 'queued', requested_by: 33 }]);
    expect(t.db.rows('kitchen_tickets')[0].auto_printed_at).toBeInstanceOf(Date);
  });

  it('un área sin impresora usa la de tickets de la caja', async () => {
    const t = setup();
    const { printers } = t.linkAgent(STORE, 'Caja');
    t.route(STORE, 'pos_sale_ticket', printers[0]);
    t.ticket();
    await t.send();
    await t.at(() => t.service.dispatchPending(500));
    expect(t.db.rows('print_jobs')).toMatchObject([{ printer_id: printers[0].id }]);
  });

  it('el aviso y el repaso a la vez no la sacan dos veces', async () => {
    const t = setup();
    const { printers } = t.linkAgent(STORE, 'Cocina');
    t.route(STORE, 'kitchen_ticket', printers[0]);
    t.ticket();
    await t.send();
    await t.at(() => Promise.all([t.service.dispatchPending(500), t.service.dispatchPending()]));
    expect(t.db.rows('print_jobs')).toHaveLength(1);
  });

  it('sin app sale en el equipo marcado, una vez, aunque pregunte dos veces', async () => {
    const t = setup();
    t.ticket();
    await t.send();
    await t.at(async () => {
      // Se pidió antes de tener quién la imprimiera: al marcar el equipo, sale.
      await t.service.dispatchPending(500);
      expect(t.tasks()[0].status).toBe('waiting');
      const { device } = await t.service.markDevice(CAJA, 'Caja');
      expect(device).toEqual({ name: 'Caja', is_this: true, is_online: true });
      const claimed = (await Promise.all([t.claim(), t.claim()])).flat();
      expect(claimed).toHaveLength(1);
      const agent = (await t.agents.seenBrowser(CAJA))!;
      expect(await t.agentJobs.start(agent.id, claimed[0].id, claimed[0].claim_id)).toEqual({ can_print: true });
      await t.agentJobs.result(agent.id, claimed[0].id, { claim_id: claimed[0].claim_id, result: 'printed' });
      expect(await t.service.orderStatus(500)).toEqual({ order_id: 500, state: 'printed' });
      expect((await t.service.unmarkDevice(CAJA)).device).toBeNull();
    });
    expect(t.db.rows('print_routes')).toEqual([]);
  });

  it('si nadie la imprime avisa una vez, sigue pendiente y Reintentar la saca una vez', async () => {
    const t = setup();
    t.ticket();
    await t.send();
    const later = new Date(Date.now() + 60_000);
    await t.at(async () => {
      await t.service.dispatchPending(500);
      await t.service.settle(later);
      await t.service.settle(later);
    });
    expect(t.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
    expect(t.notifications.createAndBroadcast.mock.calls[0][1]).toBe('kitchen_dispatch_failed');
    expect(t.tasks()[0].status).toBe('waiting');

    const { printers } = t.linkAgent(STORE, 'Cocina');
    t.route(STORE, 'kitchen_ticket', printers[0]);
    await t.at(() => t.service.retry(t.tasks()[0].id));
    expect(t.db.rows('print_jobs')).toHaveLength(1);
    await expect(t.at(() => t.service.retry(t.tasks()[0].id))).rejects.toThrow();
    expect(t.db.rows('print_jobs')).toHaveLength(1);
  });

  it('lo que se cortó mientras imprimía en este equipo pregunta y no se repite solo', async () => {
    const t = setup();
    t.ticket();
    await t.send();
    await t.at(async () => {
      await t.service.dispatchPending(500);
      const taken = await t.service.take(t.tasks()[0].id);
      t.tasks()[0].lease_expires_at = new Date(0);
      await t.service.settle();
      expect(t.tasks()[0]).toMatchObject({ status: 'failed', error_code: 'unconfirmed' });
      // La respuesta llegó tarde: sí había salido.
      await t.service.finish(taken.id, taken.claim_id, true);
    });
    expect(t.tasks()[0].status).toBe('printed');
  });

  it('al ponerse al día saca una hoja por envío, de a una, cada una solo con su ronda', async () => {
    const t = setup();
    t.ticket(90);
    t.ticket(91);
    await t.send(90);
    await t.send(91);
    await t.at(async () => {
      await t.service.dispatchPending(500);
      await t.service.markDevice(CAJA, 'Caja');
      expect((await t.claim()).map((x) => x.title)).toHaveLength(1);
      expect((await t.claim()).map((x) => x.title)).toHaveLength(1);
      expect(await t.claim()).toEqual([]);
    });
    expect(t.db.rows('print_jobs').map((j) => j.document_id)).toEqual(['90:round', '91:round']);
  });

  it('quien envía la segunda ronda sabe de la suya, no de una anterior sin resolver', async () => {
    const t = setup();
    t.ticket(90);
    t.ticket(91);
    await t.send(90);
    await t.send(91);
    Object.assign(t.tasks()[0], { status: 'failed' });
    Object.assign(t.tasks()[1], { status: 'printed' });
    await t.at(async () => {
      expect((await t.service.orderStatus(500, [91])).state).toBe('printed');
      expect((await t.service.orderStatus(500, [90])).state).toBe('failed');
      expect((await t.service.orderStatus(500)).state).toBe('failed');
    });
  });

  it('si un reintento en Vendix Print vuelve a fallar, la campana avisa otra vez', async () => {
    const t = setup();
    const { printers } = t.linkAgent(STORE, 'Cocina');
    t.route(STORE, 'kitchen_ticket', printers[0]);
    t.ticket();
    await t.send();
    await t.at(async () => {
      await t.service.dispatchPending(500);
      const job = t.db.rows('print_jobs')[0];
      job.status = 'failed';
      await t.service.settle();
      await t.service.settle();
      expect(t.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
      await t.jobs.retry(job.id);
      // Mientras se reintenta no se repite el aviso.
      await t.service.settle();
      expect(t.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
      job.status = 'failed';
      await t.service.settle();
      expect(t.notifications.createAndBroadcast).toHaveBeenCalledTimes(2);
    });
  });

  it('con reglas por área, cada hoja que sale sola conserva la marca de su ronda', async () => {
    const t = setup();
    const { printers } = t.linkAgent(STORE, 'Cocina');
    t.route(STORE, 'kitchen_ticket', printers[0], { kds_id: 1 });
    t.ticket();
    await t.send();
    await t.at(() => t.service.dispatchPending(500));
    expect(t.db.rows('print_jobs')).toMatchObject([{ document_id: '90:station:1:round' }]);
  });

  it('un área con impresora y otra sin ella: se anotan juntas y la otra espera al equipo marcado', async () => {
    const t = setup();
    t.db.add('kds', { id: 2, store_id: STORE, name: 'Bar', is_active: true, is_default: false });
    const { printers } = t.linkAgent(STORE, 'Cocina');
    t.route(STORE, 'kitchen_ticket', printers[0], { kds_id: 1 });
    t.ticket();
    t.db.rows('kitchen_tickets')[0].items[4].product.kds_id = 2;
    await t.send();
    await t.at(() => t.service.dispatchPending(500));
    expect(t.tasks()).toMatchObject([
      { document_id: '90:round', status: 'queued' },
      { document_id: '90:station:2:round', status: 'waiting' },
    ]);
  });

  it('al elegir en Impresoras quién las imprime, la que esperaba sale una vez', async () => {
    const t = setup();
    t.ticket();
    await t.send();
    await t.at(() => t.service.dispatchPending(500));
    expect(t.tasks()).toMatchObject([{ status: 'waiting' }]);
    const { printers } = t.linkAgent(STORE, 'Cocina');
    t.route(STORE, 'kitchen_ticket', printers[0]);
    const listener = new KitchenPrintListener(t.prisma, t.service, {} as any, { runInStoreContext: inStore } as any);
    await listener.handleChoices({ store_id: STORE });
    await listener.handleChoices({ store_id: STORE });
    expect(t.tasks()).toMatchObject([{ status: 'queued' }]);
    expect(t.db.rows('print_jobs')).toHaveLength(1);
  });

  it('«Imprimir en este equipo» deja sin nada al equipo marcado', async () => {
    const t = setup();
    t.ticket();
    await t.send();
    await t.at(async () => {
      await t.service.dispatchPending(500);
      await t.service.take(t.tasks()[0].id);
      await t.service.markDevice(CAJA, 'Caja');
      expect(await t.claim()).toEqual([]);
      await expect(t.service.take(t.tasks()[0].id)).rejects.toThrow();
    });
  });

  it('una falla de la impresora no lanza: la comanda sigue en la cola', async () => {
    const t = setup();
    const { printers } = t.linkAgent(STORE, 'Cocina');
    t.route(STORE, 'kitchen_ticket', printers[0]);
    t.ticket();
    await t.send();
    t.render.mockRejectedValueOnce(new Error('sin plantilla'));
    await t.at(() => t.service.dispatchPending(500));
    expect(t.tasks()[0]).toMatchObject({ status: 'pending', claim_id: null });
    await t.at(() => t.service.dispatchPending(500));
    expect(t.tasks()[0].status).toBe('queued');
  });

  describe('cancelar', () => {
    const cancel = (t: ReturnType<typeof setup>, ids: number[], whole = false) => {
      const row = t.db.rows('kitchen_tickets')[0];
      for (const item of row.items) if (ids.includes(item.id)) item.status = 'cancelled';
      if (whole) row.status = 'cancelled';
    };

    it('todo el pedido ya impreso: una sola hoja «Cancelado» con todo', async () => {
      const t = setup();
      const { printers } = t.linkAgent(STORE, 'Cocina');
      t.route(STORE, 'kitchen_ticket', printers[0]);
      t.ticket();
      await t.send();
      await t.at(async () => {
        await t.service.dispatchPending(500);
        cancel(t, [901, 902, 903, 904, 905], true);
        await t.service.reconcileCancelled(90);
        await t.service.reconcileCancelled(90);
      });
      expect(t.tasks().filter((x) => x.kind === 'cancelled')).toMatchObject([
        { document_id: '90:cancelled:901', item_ids: [901, 902, 903, 904, 905], status: 'queued' },
      ]);
      expect(t.db.rows('print_jobs')).toHaveLength(2);
      expect(t.db.rows('print_jobs')[1].title).toContain('Cancelado');
    });

    it('antes de salir: no se imprime ni la comanda ni el «Cancelado»', async () => {
      const t = setup();
      t.ticket();
      await t.send();
      await t.at(async () => {
        cancel(t, [901, 902, 903, 904, 905], true);
        await t.service.reconcileCancelled(90);
        await t.service.dispatchPending(500);
      });
      expect(t.tasks().map((x) => x.status)).toEqual(['cancelled', 'cancelled']);
      expect(t.db.rows('print_jobs')).toHaveLength(0);
    });

    it('una comanda reenviada a cocina no imprime «Cancelado»', async () => {
      const t = setup();
      const { printers } = t.linkAgent(STORE, 'Cocina');
      t.route(STORE, 'kitchen_ticket', printers[0]);
      t.ticket();
      await t.send();
      await t.at(async () => {
        await t.service.dispatchPending(500);
        cancel(t, [901], false);
        t.db.add('kitchen_ticket_items', { id: 999, store_id: STORE, kitchen_ticket_id: 91, order_item_id: 1 });
        await t.service.reconcileCancelled(90);
      });
      expect(t.tasks()).toHaveLength(1);
    });
  });
});

describe('quién imprime las comandas', () => {
  const who = async (t: ReturnType<typeof setup>) => {
    const { printer_ready, areas_without_printer } = await t.at(() => t.service.status());
    return { printer_ready, areas_without_printer };
  };
  const twoAreas = (restaurant?: Record<string, unknown>) => {
    const t = setup(restaurant);
    t.db.add('kds', { id: 2, store_id: STORE, name: 'Bar', is_active: true, is_default: false });
    t.db.add('kds', { id: 3, store_id: STORE, name: 'Vieja', is_active: false, is_default: false });
    const { printers } = t.linkAgent(STORE, 'Cocina');
    t.route(STORE, 'kitchen_ticket', printers[0], { kds_id: 1 });
    return { ...t, printer: printers[0] };
  };

  it('sin ninguna impresora no hay quién imprima', async () => {
    expect(await who(setup())).toEqual({ printer_ready: false, areas_without_printer: [] });
  });
  it('dice qué área activa se quedó sin impresora', async () => {
    expect(await who(twoAreas())).toEqual({ printer_ready: false, areas_without_printer: ['Bar'] });
  });
  it.each(['kitchen_ticket', 'pos_sale_ticket'])('una regla general de %s cubre todas las áreas', async (format) => {
    const t = twoAreas();
    t.route(STORE, format, t.printer);
    expect(await who(t)).toEqual({ printer_ready: true, areas_without_printer: [] });
  });
  it('con un navegador elegido, la de tickets no cuenta: salen por él', async () => {
    const t = setup();
    const { printers } = t.linkAgent(STORE, 'Caja');
    t.route(STORE, 'pos_sale_ticket', printers[0]);
    await t.at(() => t.service.markDevice(CAJA, 'Tableta'));
    expect(await who(t)).toEqual({ printer_ready: false, areas_without_printer: [] });
    const areas = twoAreas();
    await areas.at(() => areas.service.markDevice(CAJA, 'Tableta'));
    expect(await who(areas)).toEqual({ printer_ready: false, areas_without_printer: ['Bar'] });
  });
  it('en híbrida no cuenta el área de «solo pantalla»', async () => {
    const t = twoAreas({
      ...ON, kitchen_mode: 'hybrid', hybrid_printing: { print_trigger: 'on_fire', screen_only_kds_ids: [2] },
    });
    expect(await who(t)).toEqual({ printer_ready: true, areas_without_printer: [] });
  });
});

describe('queueComandasInTx', () => {
  it('apagado: ni una consulta', async () => {
    const tx = new Proxy({}, { get: () => { throw new Error('consultó'); } }) as any;
    for (const restaurant of [
      undefined,
      { kitchen_mode: 'physical' },
      { kitchen_mode: 'physical', kitchen_auto_fire: { enabled: false } },
      { kitchen_mode: 'virtual', kitchen_auto_fire: { enabled: true } },
      { kitchen_mode: 'hybrid', kitchen_auto_fire: { enabled: true }, hybrid_printing: { print_trigger: 'on_preparation' } },
    ]) {
      await expect(
        queueComandasInTx(tx, { store_id: STORE, order_id: 1, restaurant, tickets: [{ id: 1, kds_id: 1 }] }),
      ).resolves.toBeUndefined();
    }
  });

  it('caja apagada en «Ajustar por origen»: una venta de caja la imprime quien cobra', async () => {
    const t = setup({ ...ON, kitchen_auto_fire: { enabled: true, sources: { counter: false } } });
    t.ticket();
    t.db.rows('orders')[0].table_sessions = [];
    await t.send();
    expect(t.tasks()).toHaveLength(0);
    t.db.rows('orders')[0].table_sessions = [{ id: 1 }];
    await t.send();
    expect(t.tasks()).toHaveLength(1);
  });
});

describe('queueCorrectionInTx', () => {
  const args = { store_id: STORE, order_id: 500, ticket_id: 90, document_id: '90:correction:901:1:2' };
  it('sin comanda del servidor la imprime la pantalla, como antes', async () => {
    const t = setup();
    expect(await t.at(() => queueCorrectionInTx(t.prisma, args))).toBe(false);
  });
  it('solo saca hoja si la comanda pudo salir', async () => {
    const t = setup();
    t.ticket();
    await t.send();
    expect(await t.at(() => queueCorrectionInTx(t.prisma, args))).toBe(true);
    expect(t.tasks()).toHaveLength(1);
    t.tasks()[0].status = 'printed';
    await t.at(() => queueCorrectionInTx(t.prisma, args));
    expect(t.tasks()[1]).toMatchObject({ kind: 'correction', status: 'pending' });
  });
  it('una comanda en camino a la impresora cuenta como papel', () => {
    const task = { status: 'pending', error_code: null };
    expect(comandaMayBeOnPaper({ ...task, claim_id: 'x' })).toBe(true);
    expect(comandaMayBeOnPaper({ ...task, claim_id: null })).toBe(false);
  });

  describe('QUI-1507: lo que solo va en papel', () => {
    const withSoda = (ticket: Record<string, unknown> = {}) => {
      const t = setup({ ...ON, paper_delivery_mode: 'selected' });
      const { printers } = t.linkAgent(STORE, 'Cocina');
      t.route(STORE, 'kitchen_ticket', printers[0]);
      t.db.add('stores', { id: STORE, store_id: STORE, industries: ['restaurant'] });
      const row = t.db.add('kitchen_tickets', {
        id: 90, store_id: STORE, order_id: 500, kds_id: 1, daily_number: null, status: 'delivered',
        auto_printed_at: null, items: [], ...ticket,
      });
      const line = t.db.add('order_items', {
        id: 50, store_id: STORE, order_id: 500, product_id: 5, product_variant_id: null, service_line_kind: null,
        quantity: 2, cancelled_at: null, delivered_at: null, products: { kds_id: null },
      });
      t.db.add('order_events', {
        store_id: STORE, order_id: 500, event_type: 'kitchen_fired', order_item_id: null,
        payload: { ticket_ids: [90], paper_items: [{ order_item_id: 50, product_id: 5, quantity: 2 }] },
      });
      const cancel = () => (t.db.rows('order_items').find((r) => r.id === line.id)!.cancelled_at = new Date());
      return { ...t, row, cancel };
    };

    it('una hoja sin platos sale mientras tenga algo por entregar', async () => {
      const t = withSoda();
      await t.send();
      await t.at(() => t.service.dispatchPending(500));
      expect(t.db.rows('print_jobs')).toMatchObject([{ document_id: '90:round' }]);
    });

    it('con los platos cancelados, la bebida que sigue viva sale igual', async () => {
      const t = withSoda({ status: 'cancelled', items: [{ id: 901, order_item_id: 1, status: 'cancelled' }] });
      await t.send();
      await t.at(() => t.service.dispatchPending(500));
      expect(t.db.rows('print_jobs')).toHaveLength(1);
    });

    it('cancelada antes de imprimir no gasta papel', async () => {
      const t = withSoda();
      await t.send();
      t.cancel();
      await t.at(() => t.service.dispatchPending(500));
      expect(t.db.rows('print_jobs')).toHaveLength(0);
      expect(t.tasks()).toMatchObject([{ status: 'cancelled', error_code: 'not_needed' }]);
    });

    it('cancelada después de imprimir saca su hoja «Cancelado», una sola vez', async () => {
      const t = withSoda();
      await t.send();
      await t.at(() => t.service.dispatchPending(500));
      t.cancel();
      await t.at(() => t.service.reconcilePaper(500));
      await t.at(() => t.service.reconcilePaper(500));
      expect(t.tasks().filter((task) => task.kind === 'cancelled')).toMatchObject([
        { document_id: '90:cancelled:-50', item_ids: [-50] },
      ]);
      expect(t.db.rows('print_jobs')).toHaveLength(2);
    });
  });
});
