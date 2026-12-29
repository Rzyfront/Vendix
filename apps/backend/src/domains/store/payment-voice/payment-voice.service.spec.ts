import { RequestContextService } from '../../../common/context/request-context.service';
import type { PaymentConfirmedEvent } from '../payment-validation/contracts/payment-events.contract';
import type { PaymentReceivedEvent } from '../notifications/interfaces/notification-events.interface';
import type { PaymentRequestPaidEvent } from '../payment-requests/payment-requests.service';
import { PaymentVoiceListener } from './payment-voice.listener';
import { PaymentVoiceService } from './payment-voice.service';

const STORE = 100;
const NOW = Date.parse('2026-12-27T15:00:00.000Z');

const event = (over: Partial<PaymentConfirmedEvent> = {}): PaymentConfirmedEvent => ({
  event_id: 'confirmed:order_payment:10:manual',
  store_id: STORE,
  payment_ref: 'order_payment:10',
  amount: 45_000,
  currency: 'COP',
  source: 'manual',
  notice_id: null,
  occurred_at: new Date(NOW).toISOString(),
  ...over,
});

const transfer = { display_name: 'Transferencia', system_payment_method: { display_name: 'Transferencia', type: 'bank_transfer' } };

function build(
  opts: { voice?: object; channel?: string; cashSession?: number | null; payment?: object; request?: object } = {},
) {
  const store = new Map<string, string>();
  const redis = {
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string, ...flags: unknown[]) => {
      if (flags.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
  };
  /** Cajas abiertas de la tienda. */
  const open: Array<{ id: number; opened_by: number }> = [];
  const prisma = {
    store_settings: {
      findFirst: jest.fn(async () => ({
        settings: { payment_voice: { enabled: true, detail: 'customer', ...opts.voice } },
      })),
    },
    bank_payment_notices: { findFirst: jest.fn(async () => ({ bank: 'nequi' })) },
    bank_payment_notice_uses: { findFirst: jest.fn(async (): Promise<{ notice_id: number } | null> => null) },
    payment_validation_records: { findFirst: jest.fn(async (): Promise<{ status: string } | null> => null) },
    payment_requests: {
      findFirst: jest.fn(async () => ({
        created_by_user_id: 3,
        status: 'paid',
        amount: 80_000,
        currency: 'COP',
        paid_at: new Date(NOW),
        payment_link: null,
        ...opts.request,
      })),
    },
    payments: {
      findFirst: jest.fn(async (): Promise<any> => ({
        state: 'succeeded',
        amount: 45_000,
        currency: 'COP',
        paid_at: new Date(NOW),
        collected_by_user_id: 8,
        gateway_response: null,
        bank_account: null,
        store_payment_method: transfer,
        orders: {
          id: 900,
          channel: opts.channel ?? 'pos',
          origin_cash_session_id: opts.cashSession === undefined ? 5 : opts.cashSession,
          created_by_user_id: 3,
          customer_alias: 'Andrea',
          users: null,
          table_sessions: [{ table: { name: 'Mesa 12' } }],
        },
        ...opts.payment,
      })),
    },
    cash_register_sessions: {
      findFirst: jest.fn(async ({ where }: any) => open.find((s) => s.opened_by === where.opened_by) ?? null),
      findMany: jest.fn(async ({ where }: any) =>
        open.filter((s) => where.OR.some((o: any) => o.opened_by === s.opened_by || o.id === s.id)),
      ),
    },
  };
  const sse = { push: jest.fn() };
  const silent = new Map<number, Date>();
  const silence = { silentPeople: jest.fn(async () => silent) };
  const service = new PaymentVoiceService(prisma as any, sse as any, silence as any, redis as any);
  const pause = jest.spyOn(service as any, 'pause').mockResolvedValue(undefined);
  const claim = (
    as: 'origin' | 'open_register' | 'announce_all',
    who: { user?: number; device?: string; store?: number; at?: number; event_id?: string } = {},
  ) =>
    RequestContextService.runIsolated(
      { store_id: who.store ?? STORE, user_id: who.user ?? 7, is_super_admin: false, is_owner: false },
      () =>
        service.claim(
          { event_id: who.event_id ?? event().event_id, device_id: who.device ?? 'equipo-caja-1', as },
          who.at ?? NOW + 1000,
        ),
    );
  return { service, prisma, sse, silent, redis, store, open, claim, pause };
}

const SILENT = { play: false, text: null, tone: null };

describe('PaymentVoiceService (QUI-1465)', () => {
  it('el aviso en vivo no lleva valor, banco, mesa ni cliente', async () => {
    const t = build();
    await t.service.publishConfirmed(event());
    expect(t.sse.push).toHaveBeenCalledWith(STORE, {
      type: 'order.payment_voice',
      event_id: 'confirmed:order_payment:10:manual',
      payment_ref: 'order_payment:10',
      order_id: 900,
      cash_session_id: 5,
      created_by_user_id: 3,
    });
  });

  it('con la voz apagada no guarda ni avisa nada', async () => {
    const off = build({ voice: { enabled: false } });
    await off.service.publishConfirmed(event());
    const muted = build({ voice: { announce_confirmed: false } });
    await muted.service.publishConfirmed(event());
    for (const t of [off, muted]) {
      expect(t.sse.push).not.toHaveBeenCalled();
      expect(t.store.size).toBe(0);
    }
  });

  it('dos pestañas del equipo que cobró: suena una sola vez', async () => {
    const t = build();
    await t.service.publishConfirmed(event({ notice_id: 4 }));
    const results = await Promise.all([t.claim('origin'), t.claim('origin')]);
    expect(results.filter((r) => r.play)).toEqual([
      { play: true, tone: 'confirmed', text: 'Pago confirmado: cuarenta y cinco mil pesos, por Nequi. Mesa 12. De Andrea' },
    ]);
  });

  it('el nombre del cliente no sale ni queda guardado si la tienda no lo eligió', async () => {
    const t = build({ voice: { detail: 'table' } });
    await t.service.publishConfirmed(event());
    expect([...t.store.values()].join()).not.toContain('Andrea');
    expect((await t.claim('origin')).text).toBe(
      'Pago confirmado: cuarenta y cinco mil pesos, por Transferencia. Mesa 12',
    );
  });

  it('cada equipo que anuncia todo lo dice una vez, además del que cobró', async () => {
    const t = build();
    await t.service.publishConfirmed(event());
    expect((await t.claim('origin')).play).toBe(true);
    expect((await t.claim('announce_all', { device: 'televisor-1' })).play).toBe(true);
    expect((await t.claim('announce_all', { device: 'televisor-1' })).play).toBe(false);
    expect((await t.claim('announce_all', { device: 'televisor-2' })).play).toBe(true);
    // El equipo que cobró ya lo dijo: otra de sus pestañas no lo repite.
    expect((await t.claim('announce_all')).play).toBe(false);
  });

  it('con la caja que cobró abierta, otra caja no suena', async () => {
    const t = build();
    t.open.push({ id: 5, opened_by: 3 }, { id: 6, opened_by: 8 });
    await t.service.publishConfirmed(event());
    expect(await t.claim('open_register', { user: 8 })).toEqual(SILENT);
    expect((await t.claim('open_register', { user: 3 })).play).toBe(true);
  });

  it('si la caja que cobró ya se cerró, suena en una caja abierta y una sola vez', async () => {
    const t = build();
    t.open.push({ id: 6, opened_by: 8 }, { id: 9, opened_by: 9 });
    await t.service.publishConfirmed(event());
    expect(await t.claim('open_register', { user: 7 })).toEqual(SILENT);
    expect((await t.claim('open_register', { user: 8 })).play).toBe(true);
    expect(await t.claim('open_register', { user: 9, device: 'equipo-caja-9' })).toEqual(SILENT);
  });

  it('un pago de la tienda en línea solo suena en el equipo que anuncia todo', async () => {
    const t = build({ channel: 'ecommerce', cashSession: null });
    const online = await t.prisma.payments.findFirst();
    t.prisma.payments.findFirst.mockResolvedValue({ ...online, orders: { ...online.orders, table_sessions: [] } });
    t.open.push({ id: 6, opened_by: 8 });
    await t.service.publishConfirmed(event());
    expect(await t.claim('open_register', { user: 8 })).toEqual(SILENT);
    expect((await t.claim('announce_all', { user: 8 })).play).toBe(true);
  });

  it('quien está en silencio no suena ni le quita el anuncio a otro', async () => {
    const t = build();
    await t.service.publishConfirmed(event());
    t.silent.set(7, new Date(NOW + 60_000));
    expect(await t.claim('origin')).toEqual(SILENT);
    expect((await t.claim('origin', { user: 8, device: 'equipo-caja-2' })).play).toBe(true);
  });

  it('desde otra tienda el anuncio no existe', async () => {
    const t = build();
    await t.service.publishConfirmed(event());
    await expect(t.claim('announce_all', { store: 200 })).rejects.toMatchObject({
      errorCode: 'PAYVOICE_EVENT_NOT_FOUND',
    });
  });

  it('un pago de hace más de dos minutos ya no suena', async () => {
    const t = build();
    await t.service.publishConfirmed(event());
    expect(await t.claim('origin', { at: NOW + 121_000 })).toEqual(SILENT);
  });

  it('un pago revertido y vuelto a validar se anuncia otra vez', async () => {
    const t = build();
    await t.service.publishConfirmed(event());
    expect((await t.claim('origin')).play).toBe(true);
    const again = await t.prisma.payments.findFirst();
    t.prisma.payments.findFirst.mockResolvedValue({ ...again, paid_at: new Date(NOW + 30_000) });
    await t.service.publishConfirmed(event({ occurred_at: new Date(NOW + 30_000).toISOString() }));
    expect((await t.claim('origin', { at: NOW + 31_000 })).play).toBe(true);
  });

  it('sin Redis no suena, y no falla', async () => {
    const t = build();
    await t.service.publishConfirmed(event());
    t.redis.set.mockRejectedValueOnce(new Error('down'));
    expect(await t.claim('origin')).toEqual(SILENT);
    t.redis.get.mockRejectedValueOnce(new Error('down'));
    expect(await t.claim('origin')).toEqual(SILENT);
  });

  it('repetido o por revisar: otro tono, mensaje discreto y su propio interruptor', async () => {
    const blocked = { event_id: 'blocked:1', attempt_id: 1, store_id: STORE, payment_ref: 'order_payment:10', occurred_at: event().occurred_at };
    const t = build({ voice: { announce_review: false } });
    await t.service.publishBlocked({ ...blocked, reason: 'amount_mismatch' });
    expect(t.sse.push).not.toHaveBeenCalled();
    await t.service.publishBlocked({ ...blocked, reason: 'already_used' });
    expect(await t.claim('origin', { event_id: 'blocked:1' })).toEqual({
      play: true,
      tone: 'review',
      text: 'Revisa el último pago',
    });
  });

  it('la misma consulta frenada por dos motivos suena una sola vez', async () => {
    const blocked = { store_id: STORE, payment_ref: 'order_payment:10', occurred_at: event().occurred_at };
    const t = build();
    await t.service.publishBlocked({ ...blocked, event_id: 'blocked:1', attempt_id: 1, check_id: 4, reason: 'already_used' });
    await t.service.publishBlocked({ ...blocked, event_id: 'blocked:2', attempt_id: 2, check_id: 4, reason: 'edit_signals' });
    expect(t.sse.push).toHaveBeenCalledTimes(1);
    await t.service.publishBlocked({ ...blocked, event_id: 'blocked:3', attempt_id: 3, check_id: 5, reason: 'edit_signals' });
    expect(t.sse.push).toHaveBeenCalledTimes(2);
  });

  it('otro motivo, después, sí suena; el mismo no se repite', async () => {
    const blocked = { store_id: STORE, payment_ref: 'order_payment:10', occurred_at: event().occurred_at, check_id: 4 };
    const t = build();
    await t.service.publishBlocked({ ...blocked, event_id: 'blocked:1', attempt_id: 1, reason: 'edit_signals' });
    const answerKey = `payvoice:blocked:${STORE}:4`;
    expect(t.redis.set).toHaveBeenCalledWith(answerKey, '1', 'EX', 5, 'NX');
    // Pasaron los segundos de esa respuesta.
    t.store.delete(answerKey);
    await t.service.publishBlocked({ ...blocked, event_id: 'blocked:2', attempt_id: 2, reason: 'edit_signals' });
    expect(t.sse.push).toHaveBeenCalledTimes(1);
    await t.service.publishBlocked({ ...blocked, event_id: 'blocked:3', attempt_id: 3, reason: 'already_used' });
    expect(t.sse.push).toHaveBeenCalledTimes(2);
  });
});

describe('PaymentVoiceService: cobros que no pasan por Pagos (QUI-1465)', () => {
  const REF = 'order_payment:10';
  const EVENT = `confirmed:${REF}:received`;
  /** La transferencia que nadie ha comparado con el banco (QUI-1488). */
  const REGISTERED = `registered:${REF}:received`;
  const pos = { gateway_response: { metadata: { is_pos_payment: true } } };

  it('una transferencia cobrada en la caja se anuncia', async () => {
    const t = build({ payment: pos });
    await t.service.publishReceived(STORE, REF);
    expect(t.sse.push).toHaveBeenCalledTimes(1);
    expect(await t.claim('origin', { event_id: REGISTERED })).toMatchObject({
      play: true,
      text: 'Transferencia por verificar: cuarenta y cinco mil pesos, por Transferencia. Mesa 12. De Andrea',
    });
  });

  it('QUI-1488: primero «por verificar» y, al llegar al banco, «confirmado» una sola vez', async () => {
    const t = build({ payment: pos });
    await t.service.publishReceived(STORE, REF);
    await t.service.publishReceived(STORE, REF);
    expect(t.sse.push).toHaveBeenCalledTimes(1);
    t.prisma.payment_validation_records.findFirst.mockResolvedValue({ status: 'validated' });
    await t.service.publishConfirmed(event());
    await t.service.publishConfirmed(event());
    await t.service.publishReceived(STORE, REF);
    expect(t.sse.push).toHaveBeenCalledTimes(2);
    expect((await t.claim('origin')).text).toContain('Pago confirmado');
  });

  it('QUI-1488: la tienda calla «por verificar» y sigue oyendo «confirmado»', async () => {
    const t = build({ payment: pos, voice: { announce_unverified: false } });
    await t.service.publishReceived(STORE, REF);
    expect(t.sse.push).not.toHaveBeenCalled();
    await t.service.publishConfirmed(event());
    expect(t.sse.push).toHaveBeenCalledTimes(1);
  });

  it('QUI-1488: la venta que espera al banco suena «por verificar» aunque siga pendiente', async () => {
    const t = build({ payment: { state: 'pending', paid_at: null, gateway_response: { metadata: { is_pos_payment: true, awaiting_bank: true } } } });
    await t.service.publishReceived(STORE, REF);
    expect((await t.claim('origin', { event_id: REGISTERED, at: Date.now() })).text).toContain('Transferencia por verificar');
  });

  it('la que se cobró en la caja y ya tiene su aviso del banco sí se da por confirmada', async () => {
    const t = build({ payment: pos });
    t.prisma.bank_payment_notice_uses.findFirst.mockResolvedValue({ notice_id: 4 });
    await t.service.publishReceived(STORE, REF);
    expect((await t.claim('origin', { event_id: EVENT })).text).toContain('Pago confirmado');
  });

  it('el comensal abre la mesa con el QR y paga con Wompi: suena una vez en una caja abierta', async () => {
    const wompi = {
      display_name: 'Wompi (Nequi, PSE, Tarjetas, Bancolombia)',
      system_payment_method: { display_name: 'Wompi (Nequi, PSE, Tarjetas, Bancolombia)', type: 'wompi' },
    };
    const t = build({
      channel: 'ecommerce',
      cashSession: null,
      payment: { collected_by_user_id: null, gateway_response: { table_session_id: 4 }, store_payment_method: wompi },
    });
    t.open.push({ id: 6, opened_by: 8 }, { id: 9, opened_by: 9 });
    await t.service.publishReceived(STORE, REF);
    // Sin caja abierta no le toca.
    expect(await t.claim('open_register', { user: 7, event_id: EVENT })).toEqual(SILENT);
    expect(await t.claim('open_register', { user: 8, event_id: EVENT })).toMatchObject({
      play: true,
      text: 'Pago confirmado: cuarenta y cinco mil pesos, por Wompi. Mesa 12. De Andrea',
    });
    expect(await t.claim('open_register', { user: 9, device: 'equipo-caja-9', event_id: EVENT })).toEqual(SILENT);
  });

  it.each(['cash', 'card', 'voucher', 'wallet', 'cash_on_delivery'])('con %s no suena', async (type) => {
    const t = build({ payment: { store_payment_method: { display_name: 'x', system_payment_method: { type } } } });
    await t.service.publishReceived(STORE, REF);
    expect(t.sse.push).not.toHaveBeenCalled();
    expect(t.pause).not.toHaveBeenCalled();
  });

  it.each([
    ['lo retenido de un pedido programado', { scheduled_order_retention: { source_order_id: 1, source_payment_id: 2 } }, transfer],
    ['el anticipo de quien no llegó a su reserva', { service_deposit: { booking_id: 4, source: 'advance' } }, transfer],
    [
      'un anticipo que se pagó en línea',
      { service_deposit: { booking_id: 4, source: 'advance', collected_online: true } },
      { display_name: 'Wompi', system_payment_method: { display_name: 'Wompi', type: 'wompi' } },
    ],
  ])('%s no suena: ese dinero ya había entrado', async (_name, gateway_response, store_payment_method) => {
    const t = build({ payment: { gateway_response, store_payment_method } });
    await t.service.publishReceived(STORE, REF);
    await t.service.publishConfirmed(event());
    expect(t.sse.push).not.toHaveBeenCalled();
    expect(t.pause).not.toHaveBeenCalled();
  });

  it.each([
    ['una reserva cobrada en persona', { service_rental: { booking_id: 4, in_person: true } }],
    ['lo recaudado en una ruta', { payment_type: 'dispatch_route', stop_id: 2 }],
    ['lo recaudado con una remisión', { payment_type: 'dispatch_note', stop_id: null }],
  ])('%s dice «por verificar» y suena en la caja de quien cobró', async (_name, gateway_response) => {
    const t = build({ channel: 'ecommerce', cashSession: null, payment: { gateway_response } });
    t.open.push({ id: 6, opened_by: 8 }, { id: 9, opened_by: 9 });
    await t.service.publishReceived(STORE, REF);
    expect(await t.claim('open_register', { user: 9, event_id: REGISTERED })).toEqual(SILENT);
    const said = await t.claim('open_register', { user: 8, event_id: REGISTERED });
    expect(said.play).toBe(true);
    expect(said.text).toContain('Transferencia por verificar');
  });

  it('la reserva que el cliente pagó en línea sigue diciendo «confirmado»', async () => {
    const t = build({ payment: { gateway_response: { service_rental: { booking_id: 4 } }, store_payment_method: { display_name: 'Wompi', system_payment_method: { display_name: 'Wompi', type: 'wompi' } } } });
    await t.service.publishReceived(STORE, REF);
    expect((await t.claim('origin', { event_id: EVENT })).text).toContain('Pago confirmado');
  });

  it('validar en Pagos avisa por los dos lados y suena una vez, con el banco del aviso', async () => {
    const t = build();
    t.prisma.bank_payment_notice_uses.findFirst.mockResolvedValue({ notice_id: 4 });
    await t.service.publishReceived(STORE, REF);
    await t.service.publishConfirmed(event({ notice_id: 4 }));
    expect(t.sse.push).toHaveBeenCalledTimes(1);
    expect((await t.claim('origin', { event_id: EVENT })).text).toContain('por Nequi');
  });

  it('si avisa antes de guardarse, espera; si nunca queda recibido, no lo anuncia', async () => {
    const t = build();
    const saved = await t.prisma.payments.findFirst();
    t.prisma.payments.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...saved, state: 'pending' });
    await t.service.publishReceived(STORE, REF);
    expect(t.pause).toHaveBeenCalledTimes(2);
    expect(t.sse.push).toHaveBeenCalledTimes(1);

    const undone = build({ payment: { state: 'pending' } });
    await undone.service.publishReceived(STORE, REF);
    expect(undone.sse.push).not.toHaveBeenCalled();
  });

  it('suena en la caja de quien cobró aunque la orden naciera en otra', async () => {
    const t = build({ payment: pos });
    t.open.push({ id: 5, opened_by: 3 }, { id: 6, opened_by: 8 });
    await t.service.publishReceived(STORE, REF);
    expect(await t.claim('open_register', { user: 3, event_id: REGISTERED })).toEqual(SILENT);
    expect((await t.claim('open_register', { user: 8, event_id: REGISTERED })).play).toBe(true);
  });

  it('lo que pidió un comensal suena en la caja de quien lo confirmó en la mesa', async () => {
    const t = build({ channel: 'ecommerce', cashSession: null });
    t.open.push({ id: 6, opened_by: 8 }, { id: 9, opened_by: 9 });
    await t.service.publishReceived(STORE, REF);
    expect(await t.claim('open_register', { user: 9, event_id: REGISTERED })).toEqual(SILENT);
    expect((await t.claim('open_register', { user: 8, event_id: REGISTERED })).play).toBe(true);
  });

  it.each([
    ['Wompi', { status: 'paid', wompi_link_id: 'abc123' }, 'confirmed', 'Pago confirmado: ochenta mil pesos, por Wompi'],
    ['Addi', { status: 'paid', wompi_link_id: 'addi_abc123' }, 'confirmed', 'Pago confirmado: ochenta mil pesos, por Addi'],
    [
      'transferencia, con el enlace sin pagar', { status: 'active', wompi_link_id: 'abc123' },
      'registered', 'Transferencia por verificar: ochenta mil pesos',
    ],
  ])('una solicitud pagada por %s dice por dónde entró', async (_name, payment_link, kind, said) => {
    const t = build({ request: { payment_link } });
    await t.service.publishReceived(STORE, 'payment_request:7');
    expect((await t.claim('origin', { event_id: `${kind}:payment_request:7:received` })).text).toBe(said);
  });

  it('una solicitud pagada se anuncia una vez, sin repetir el cobro que crea en la orden', async () => {
    const t = build({ payment: { gateway_response: { service_rental: { payment_request_id: 7 } } } });
    await t.service.publishReceived(STORE, 'payment_request:7');
    await t.service.publishReceived(STORE, REF);
    expect(t.sse.push).toHaveBeenCalledTimes(1);
    expect(t.sse.push).toHaveBeenCalledWith(
      STORE,
      expect.objectContaining({ payment_ref: 'payment_request:7', order_id: null, created_by_user_id: 3 }),
    );
  });
});

describe('PaymentVoiceListener (QUI-1465)', () => {
  it('quien cobra no espera a la voz, y un aviso reenviado no suena', async () => {
    const publishReceived = jest.fn(() => new Promise<void>(() => undefined));
    const listener = new PaymentVoiceListener({ publishReceived } as unknown as PaymentVoiceService);
    const paid = { store_id: STORE, payment_id: 10 } as PaymentReceivedEvent;
    expect(listener.onReceived(paid)).toBeUndefined();
    listener.onReceived({ ...paid, replayed: true });
    listener.onReceived({ ...paid, payment_id: null });
    listener.onRequestPaid({ store_id: STORE, payment_request_id: 7 } as PaymentRequestPaidEvent);
    await new Promise((resolve) => setImmediate(resolve));
    expect(publishReceived.mock.calls).toEqual([
      [STORE, 'order_payment:10'],
      [STORE, 'payment_request:7'],
    ]);
  });

  it('el efectivo y el datáfono se descartan sin ir a la base', () => {
    const publishReceived = jest.fn(async () => undefined);
    const listener = new PaymentVoiceListener({ publishReceived } as unknown as PaymentVoiceService);
    const paid = { store_id: STORE, payment_id: 10 } as PaymentReceivedEvent;
    for (const payment_method of ['Efectivo', 'cash', 'Datáfono', 'voucher']) {
      listener.onReceived({ ...paid, payment_method });
    }
    expect(publishReceived).not.toHaveBeenCalled();
    listener.onReceived({ ...paid, payment_method: 'Transferencia Bancaria' });
    expect(publishReceived).toHaveBeenCalledTimes(1);
  });

  it('un fallo de la voz nunca sale del oyente', async () => {
    const t = build();
    t.redis.set.mockRejectedValue(new Error('down'));
    await expect(new PaymentVoiceListener(t.service).onConfirmed(event())).resolves.toBeUndefined();
    expect(t.sse.push).not.toHaveBeenCalled();
  });
});
