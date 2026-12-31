import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { getDefaultStoreSettings } from '../settings/defaults/default-store-settings';
import {
  autoFiresSource,
  awaitKitchenAutoFire,
  goesToKitchenOnSave,
  qrAutoFires,
} from '../kitchen-fire/kitchen-auto-fire.util';
import { dueSchedulesWhere, scheduleSendExpired } from './kitchen-print.constants';
import { KitchenAutoFireService } from './kitchen-auto-fire.service';
import { KitchenPrintListener } from './kitchen-print.listener';

const setup = (opts: { order?: Record<string, unknown>; fire?: unknown; on?: Record<string, unknown>; dishes?: unknown[] } = {}) => {
  const order = {
    state: 'processing', channel: 'ecommerce', order_number: 'ORD9', fulfillment_schedule: null,
    table_sessions: [], payments: [], ...opts.order,
  };
  const prisma = {
    store_settings: {
      findFirst: jest.fn().mockResolvedValue({
        settings: { restaurant: { kitchen_auto_fire: opts.on ?? { enabled: true } } },
      }),
    },
    orders: { findFirst: jest.fn().mockResolvedValue(order) },
    order_items: { findMany: jest.fn().mockResolvedValue(opts.dishes ?? [{ id: 1 }, { id: 2 }]) },
    order_fulfillment_schedules: { findMany: jest.fn().mockResolvedValue([{ id: 4, order_id: 9, order }]) },
  };
  const fire = { fireOrderItems: jest.fn(), sendPendingDeliveryLines: jest.fn() };
  const scheduled = { sendToKitchen: jest.fn() };
  if (opts.fire) {
    fire.fireOrderItems.mockRejectedValue(opts.fire);
    scheduled.sendToKitchen.mockRejectedValue(opts.fire);
  }
  const notifications = { createAndBroadcast: jest.fn() };
  const service = new KitchenAutoFireService(
    prisma as any, fire as any, scheduled as any, notifications as any,
  );
  const listener = new KitchenPrintListener(
    prisma as any, {} as any, service,
    { runInStoreContext: (_id: number, run: () => unknown) => run() } as any,
  );
  return { service, listener, fire, scheduled, notifications, unsent: prisma.order_items.findMany };
};
/** Franja que empieza y termina a tantas horas de ahora. */
const slot = (start: number, end: number, status = 'scheduled') => ({
  id: 4, status,
  scheduled_start: new Date(Date.now() + start * 3_600_000),
  scheduled_end: new Date(Date.now() + end * 3_600_000),
});
const taken = () => new VendixHttpException(ErrorCodes.KITCHEN_FIRE_ALL_ALREADY_CONSUMED);
const request = { store_id: 7, order_id: 9, source: 'online' as const };
const paid = { store_id: 7, order_id: 9, old_state: 'pending_payment', new_state: 'processing' };

describe('KitchenAutoFireService (QUI-1484)', () => {
  it('nace apagado en toda tienda', () => {
    const { restaurant } = getDefaultStoreSettings() as any;
    expect(autoFiresSource(restaurant, 'online')).toBe(false);
    expect(autoFiresSource({}, 'counter')).toBe(false);
  });

  it('encendido incluye todos los orígenes salvo el que se apague', () => {
    const restaurant = { kitchen_auto_fire: { enabled: true, sources: { online: false } } };
    expect(autoFiresSource(restaurant, 'vex')).toBe(true);
    expect(autoFiresSource(restaurant, 'online')).toBe(false);
  });

  it('el QR en cocina física solo envía con la opción general', () => {
    const qr = { qr_auto_fire: true, kitchen_mode: 'physical' };
    expect(qrAutoFires(qr)).toBe(false);
    expect(qrAutoFires({ ...qr, kitchen_auto_fire: { enabled: true } })).toBe(true);
    expect(qrAutoFires({ qr_auto_fire: true })).toBe(true);
  });

  it('en línea entra a cocina al quedar pagada, con todos los platos juntos', async () => {
    const t = setup();
    await t.listener.handleStatusChanged(paid);
    expect(t.fire.fireOrderItems).toHaveBeenCalledTimes(1);
    expect(t.fire.fireOrderItems).toHaveBeenCalledWith(
      { order_id: 9, order_item_ids: [1, 2] },
      { fromServer: true },
    );
  });

  // Se guardan con canal `pos`: sin la marca pasarían por ventas de caja y, con
  // «Caja» apagada, la comanda no saldría en ningún lado.
  it.each(['delivery_chat', 'vex'] as const)('%s con «Caja» apagada sale por la cola', async (source) => {
    const on = { enabled: true, sources: { counter: false } };
    const dishes = setup({ order: { channel: 'pos' }, on });
    await dishes.service.send({ ...request, source });
    expect(dishes.fire.fireOrderItems).toHaveBeenCalledWith(expect.anything(), { fromServer: true });
    const drinks = setup({ order: { channel: 'pos' }, on, dishes: [] });
    await drinks.service.send({ ...request, source });
    expect(drinks.fire.sendPendingDeliveryLines).toHaveBeenCalledWith(9, { fromServer: true });
  });

  it.each([
    ['sin pagar', { state: 'pending_payment' }],
    ['programado', { fulfillment_schedule: slot(1, 3) }],
    ['de una mesa', { table_sessions: [{ id: 1 }] }],
    ['cancelado', { state: 'cancelled' }],
  ])('un pedido en línea %s no entra', async (_name, order) => {
    const t = setup({ order });
    await t.service.send(request);
    expect(t.fire.fireOrderItems).not.toHaveBeenCalled();
  });

  it('contra entrega entra al pedir: la plata llega con la entrega', async () => {
    const cod = { state: 'pending_payment', payments: [{ id: 1 }] };
    const t = setup({ order: cod });
    await t.service.send(request);
    expect(t.fire.fireOrderItems).toHaveBeenCalledTimes(1);
    // Programado contra entrega: también a su hora.
    await t.service.sendDueScheduled(7);
    expect(t.scheduled.sendToKitchen).toHaveBeenCalledWith(4);
  });

  it('un pedido apenas creado no entra aunque tenga un pago pendiente', async () => {
    const t = setup({ order: { state: 'created', payments: [{ id: 1 }] } });
    await t.service.send(request);
    expect(t.fire.fireOrderItems).not.toHaveBeenCalled();
  });

  // La pide quien cobra: «Procesar orden completa» emite este mismo aviso.
  it('el cambio de estado de una venta de caja no la envía por sí solo', async () => {
    const t = setup({ order: { channel: 'pos' } });
    await t.listener.handleStatusChanged(paid);
    expect(t.fire.fireOrderItems).not.toHaveBeenCalled();
  });

  it('el domicilio de caja ya pagado entra a cocina; con «Caja» apagada, no', async () => {
    const t = setup({ order: { channel: 'pos' } });
    await t.listener.handleAutoFire({ ...request, source: 'counter' });
    expect(t.fire.fireOrderItems).toHaveBeenCalledTimes(1);
    const off = setup({ order: { channel: 'pos' }, on: { enabled: true, sources: { counter: false } } });
    await off.listener.handleAutoFire({ ...request, source: 'counter' });
    expect(off.fire.fireOrderItems).not.toHaveBeenCalled();
  });

  it('QUI-1533: el pedido de WhatsApp que registró la tienda entra sin pagar; el del cliente espera el pago', async () => {
    const draft = { channel: 'whatsapp', state: 'draft' };
    const staff = setup({ order: { ...draft, created_by_user_id: 5 } });
    await staff.listener.handleAutoFire({ ...request, source: 'counter' });
    expect(staff.fire.fireOrderItems).toHaveBeenCalledTimes(1);
    const customer = setup({ order: { ...draft, created_by_user_id: null } });
    await customer.listener.handleAutoFire(request);
    expect(customer.fire.fireOrderItems).not.toHaveBeenCalled();
  });

  it('apagado no envía nada', async () => {
    const t = setup({ on: { enabled: false } });
    await t.service.send(request);
    await t.service.sendDueScheduled(7);
    expect(t.fire.fireOrderItems).not.toHaveBeenCalled();
    expect(t.scheduled.sendToKitchen).not.toHaveBeenCalled();
  });

  it('si no se puede enviar avisa y no lanza; si otro ya lo envió, calla', async () => {
    const failed = setup({ fire: new VendixHttpException(ErrorCodes.INV_STOCK_002) });
    await failed.service.send(request);
    expect(failed.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
    const already = setup({ fire: taken() });
    already.unsent.mockResolvedValueOnce([{ id: 1 }]).mockResolvedValue([]);
    await already.service.send(request);
    expect(already.fire.fireOrderItems).toHaveBeenCalledTimes(1);
    expect(already.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('si otro envío tomó solo uno de los platos, envía los que quedaron', async () => {
    const t = setup();
    t.fire.fireOrderItems.mockRejectedValueOnce(taken());
    t.unsent.mockResolvedValueOnce([{ id: 1 }, { id: 2 }]).mockResolvedValue([{ id: 2 }]);
    await t.service.send(request);
    expect(t.fire.fireOrderItems.mock.calls.map(([dto]) => dto.order_item_ids)).toEqual([[1, 2], [2]]);
    expect(t.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('si siguen quedando platos sin enviar, la tienda se entera', async () => {
    const t = setup({ fire: taken() });
    await t.service.send(request);
    expect(t.fire.fireOrderItems).toHaveBeenCalledTimes(3);
    expect(t.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
  });

  it('le dice a quien guardó cómo terminó, sin lanzar', async () => {
    const counter = { ...request, source: 'counter' as const };
    const pos = { channel: 'pos', state: 'draft' };
    const ask = (t: ReturnType<typeof setup>) =>
      awaitKitchenAutoFire(
        { emitAsync: async (_event, payload) => [await t.listener.handleAutoFire(payload as any)] }, counter,
      );
    const sent = setup({ order: pos });
    sent.fire.fireOrderItems.mockResolvedValue({ kitchen_ticket_id: 5, fired_item_ids: [1, 2] });
    expect(await ask(sent)).toMatchObject({ status: 'sent', result: { kitchen_ticket_id: 5 } });
    expect(await ask(setup({ order: pos, dishes: [] }))).toEqual({ status: 'nothing' });
    expect(await ask(setup({ order: pos, fire: new Error('sin receta') }))).toEqual({ status: 'failed' });
    // No es asunto del servidor: la pantalla envía como siempre.
    expect(await ask(setup({ order: pos, on: { enabled: true, sources: { counter: false } } }))).toBeNull();
    expect(await ask(setup({ order: pos, on: { enabled: false } }))).toBeNull();
    expect(await awaitKitchenAutoFire({ emitAsync: () => Promise.reject(new Error('x')) }, counter)).toBeNull();
  });

  it('al guardar solo va lo de caja que no es domicilio ni de una estación', () => {
    expect(goesToKitchenOnSave({ created_by_user_id: 5, channel: 'pos', delivery_type: 'direct_delivery' })).toBe(true);
    expect(goesToKitchenOnSave({ created_by_user_id: 5, channel: 'pos' })).toBe(true);
    expect(goesToKitchenOnSave({ created_by_user_id: 5, channel: 'pos', delivery_type: 'home_delivery' })).toBe(false);
    expect(goesToKitchenOnSave({ created_by_user_id: 5, channel: 'pos', service_session_id: 3 })).toBe(false);
    expect(goesToKitchenOnSave({ created_by_user_id: 5, channel: 'ecommerce' })).toBe(false);
    // QUI-1533: el pedido de WhatsApp que registró la tienda va como uno de caja.
    expect(goesToKitchenOnSave({ created_by_user_id: 5, channel: 'whatsapp' })).toBe(true);
    expect(goesToKitchenOnSave({ created_by_user_id: null, channel: 'whatsapp' })).toBe(false);
  });

  it('un programado se envía hasta que termina su franja, y como mínimo 2 horas', () => {
    const now = new Date('2026-12-29T14:30:00Z');
    const at = (start: string, end: string) => ({
      scheduled_start: new Date(`2026-12-29T${start}:00Z`), scheduled_end: new Date(`2026-12-29T${end}:00Z`),
    });
    expect(scheduleSendExpired(at('12:00', '16:00'), now)).toBe(false);
    expect(scheduleSendExpired(at('13:00', '14:00'), now)).toBe(false);
    expect(scheduleSendExpired(at('10:00', '12:00'), now)).toBe(true);
    expect(dueSchedulesWhere(now)).toEqual({
      status: 'scheduled',
      scheduled_start: { lte: now },
      OR: [
        { scheduled_start: { gt: new Date('2026-12-29T12:30:00Z') } },
        { scheduled_end: { gt: now } },
      ],
    });
  });

  it('un programado pagado con su franja ya terminada avisa una sola vez', async () => {
    const late = setup({ order: { fulfillment_schedule: slot(-5, -1) } });
    await late.service.send(request);
    await late.service.send(request);
    expect(late.scheduled.sendToKitchen).not.toHaveBeenCalled();
    expect(late.fire.fireOrderItems).not.toHaveBeenCalled();
    expect(late.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
    expect(late.notifications.createAndBroadcast.mock.calls[0][3]).toContain('su hora ya había pasado');
  });

  it.each([
    ['sigue dentro de su franja', { fulfillment_schedule: slot(-3, 1) }, {}],
    ['ya se envió', { fulfillment_schedule: slot(-5, -1, 'in_production') }, {}],
    ['sigue sin pagar', { state: 'pending_payment', fulfillment_schedule: slot(-5, -1) }, {}],
    ['no tiene platos', { fulfillment_schedule: slot(-5, -1) }, { dishes: [] }],
    ['tiene «Programados» apagado', { fulfillment_schedule: slot(-5, -1) }, { on: { enabled: true, sources: { scheduled: false } } }],
  ])('un programado que %s no avisa', async (_name, order, opts) => {
    const t = setup({ order, ...opts });
    await t.service.send(request);
    expect(t.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('QUI-1507: un programado de solo bebidas, ya cobrado y cerrado, saca su hoja a la hora', async () => {
    const t = setup({ order: { channel: 'pos', state: 'finished' } });
    await t.service.sendDueScheduled(7);
    expect(t.scheduled.sendToKitchen).not.toHaveBeenCalled();
    expect(t.fire.sendPendingDeliveryLines).toHaveBeenCalledWith(9, { allowScheduled: true, fromServer: true });
  });

  it('un programado va a su hora y su falla se avisa una sola vez', async () => {
    const ok = setup({ order: { channel: 'pos' } });
    await ok.service.sendDueScheduled(7);
    expect(ok.scheduled.sendToKitchen).toHaveBeenCalledWith(4);
    const failed = setup({ fire: new Error('sin receta') });
    await failed.service.sendDueScheduled(7);
    await failed.service.sendDueScheduled(7);
    expect(failed.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
  });
});
