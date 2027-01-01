import { CASH_INCOME_PAYMENT_STATES } from '../../analytics/analytics-metrics.contract';
import { PaymentEncryptionService } from './payment-encryption.service';
import { AddiPaymentsService } from './addi-payments.service';
import { getPaidTowardSale, isOrderFullyPaid } from './payment-validator.service';
import { AddiProcessor } from '../processors/addi/addi.processor';
import {
  ADDI_REQUEST_LIFE_MS,
  ONLINE_MONEY_ATTENTION_EVENT,
  addiPaymentState,
  newAddiLateReturn,
} from '../utils/addi-attempt.util';
import { LATE_APPROVAL_REASON } from '../utils/credit-payment-legs.util';
import { paymentFullyReturned, usedAddiRefund } from '../utils/gateway-refund-claim.util';
import { readRecognizedSale, unbookedPaymentAmount } from '../utils/payment-sale-share.util';

const STORE = 3;
const KEYS = {
  client_id: 'client-a',
  client_secret: 'secret-a',
  ally_slug: 'tienda-a',
  callback_user: 'vendix',
  callback_password: 'clave-a',
  environment: 'SANDBOX',
};
const CUSTOMER = {
  document_number: '1010101010',
  first_name: 'Ana',
  last_name: 'Ruiz',
  email: 'ana@example.com',
  phone: '3001112233',
  address: 'Calle 1 # 2-3',
  city: 'Bogotá',
};
const basic = (user: string, password: string) =>
  `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const OURS = basic('vendix', 'clave-a');

/** Our own Addi, as its public guide describes it (there are no test keys). */
class AddiSimulator {
  min = 50_000;
  max = 2_000_000;
  applications: Array<Record<string, any>> = [];
  cancellations: Array<{ orderId: string; amount: string }> = [];
  /** Next answer of `online-applications`: a status, or no answer at all. */
  next: number | 'down' | null = null;
  /** The page of limits does not answer. */
  limitsDown = false;
  nextCancellation: number | 'down' | null = null;

  fetch = async (url: string, init: { body?: string }): Promise<Response> => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.endsWith('/oauth/token')) return this.json(200, { access_token: 'token' });
    if (url.includes('/config?')) {
      if (this.limitsDown) throw new Error('timeout');
      return this.json(200, { minAmount: this.min, maxAmount: this.max, isActiveAlly: true });
    }
    if (url.endsWith('/cancellations')) {
      if (this.nextCancellation === 'down') throw new Error('timeout');
      if (this.nextCancellation) return this.json(this.nextCancellation, { code: 'x' });
      this.cancellations.push(body);
      return this.json(200, {});
    }
    if (this.next === 'down') {
      // Received, but the answer was lost.
      this.applications.push(body);
      this.next = null;
      throw new Error('timeout');
    }
    if (this.next) return this.json(this.next, { code: 'x' });
    this.applications.push(body);
    return new Response(null, {
      status: 301,
      headers: { location: `https://addi.test/${body.orderId}` },
    });
  };

  private json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status });
  }
}

describe('AddiPaymentsService (QUI-1406)', () => {
  const encryption = new PaymentEncryptionService({ get: () => 'a-test-key' } as any);
  let addi: AddiSimulator;
  let payment: any;
  let order: any;
  let links: any[];
  let request: any;
  let cart: any;
  let method: any;
  let prisma: any;
  let handler: { applyAddiPayment: jest.Mock; cancelUnpaidAddiOrder: jest.Mock; bookKeptAddiPayment: jest.Mock; recordLateAddiRefund: jest.Mock };
  let refund: any;
  let otherPayments: any[];
  let events: { emit: jest.Mock; emitAsync: jest.Mock };
  let history: { record: jest.Mock };
  let service: AddiPaymentsService;

  beforeEach(() => {
    addi = new AddiSimulator();
    jest.spyOn(global, 'fetch').mockImplementation(addi.fetch as any);
    method = { custom_config: encryption.encryptConfig(KEYS, 'addi') };
    order = {
      id: 40,
      store_id: STORE,
      customer_id: 9,
      state: 'pending_payment',
      order_events: [],
      currency: 'COP',
      grand_total: 200_000,
      tip_amount: 0,
      payment_form: '1',
      refunds: [],
      subtotal_amount: 190_000,
      discount_amount: 0,
      shipping_cost: 10_000,
      shipping_tax_amount: 0,
      tax_amount: 0,
      created_at: new Date(),
      order_items: [
        {
          id: 1, product_name: 'Silla', variant_sku: null, quantity: 1, unit_price: 190_000, tax_amount_item: 0,
          total_price: 190_000, discount_amount: 0, weight: null, price_unit_quantity: null, order_item_taxes: [],
        },
      ],
    };
    payment = {
      id: 70,
      order_id: 40,
      state: 'pending',
      amount: 200_000,
      transaction_id: null,
      gateway_reference: null,
      gateway_response: null,
      created_at: new Date(),
      store_payment_method: method,
    };
    links = [];
    request = { id: 5, status: 'pending', payment_link_id: null };
    cart = { id: 8, items: 1 };
    refund = null;
    otherPayments = [];

    const pendingOnly = ({ where, data }: any) => {
      if (where.state && !(where.state.in ?? [where.state]).includes(payment.state)) return { count: 0 };
      if (where.gateway_reference && payment.gateway_reference !== where.gateway_reference) return { count: 0 };
      Object.assign(payment, data);
      return { count: 1 };
    };
    // Prisma's `path` / `equals` filters over a JSON column, alone or inside AND / OR.
    const saysJson = (saved: any, where: any, column: string) => {
      const says = (rule: any) =>
        !rule?.[column] || rule[column].path.reduce((value: any, key: string) => value?.[key], saved) === rule[column].equals;
      return says(where) && (where.AND ?? []).every(says) && (!where.OR || where.OR.some(says));
    };
    const linkMatches = (link: any, where: any) =>
      (where.id === undefined || (where.id.notIn ? !where.id.notIn.includes(link.id) : link.id === where.id)) &&
      (typeof where.wompi_link_id !== 'string' || link.wompi_link_id === where.wompi_link_id) &&
      (typeof where.status !== 'string' || link.status === where.status) &&
      (!where.status?.not || link.status !== where.status.not) &&
      (!where.expires_at || link.expires_at < where.expires_at.lt) &&
      (typeof where.wompi_link_id !== 'object' || link.wompi_link_id.startsWith(where.wompi_link_id.startsWith)) &&
      saysJson(link.wompi_response, where, 'wompi_response');
    // One at a time, as the row lock leaves them.
    let turn: Promise<unknown> = Promise.resolve();
    prisma = {
      withoutScope: () => prisma,
      $transaction: jest.fn((work: any) => {
        const done = turn.then(() => (typeof work === 'function' ? work(prisma) : Promise.all(work)));
        turn = done.catch(() => undefined);
        return done;
      }),
      $queryRaw: jest.fn(async () => []),
      store_payment_methods: { findFirst: jest.fn(async () => method) },
      orders: {
        findFirst: jest.fn(async () => order),
        findUnique: jest.fn(async () => order),
        update: jest.fn(async ({ data }: any) => Object.assign(order, data)),
      },
      refunds: { findFirst: jest.fn(async () => refund) },
      payments: {
        findFirst: jest.fn(async ({ where }: any) => {
          if (where.gateway_reference) {
            const mine = payment.gateway_reference === where.gateway_reference && where.orders.store_id === STORE;
            return mine ? payment : null;
          }
          if (where.orders?.store_id && where.orders.store_id !== STORE) return null;
          if (where.transaction_id) return payment.transaction_id === where.transaction_id ? payment : null;
          return payment;
        }),
        findUnique: jest.fn(async () => payment),
        findMany: jest.fn(async ({ where }: any) => {
          if (where.order_id) {
            return [payment, ...otherPayments].filter(
              (row) => (!where.state || where.state.in.includes(row.state)) && row.id !== where.id?.not,
            );
          }
          if (where.OR) return saysJson(payment.gateway_response, where, 'gateway_response') ? [payment] : [];
          const states = where.state.in ?? [where.state];
          if (!states.includes(payment.state)) return [];
          if (where.created_at && !(payment.created_at < where.created_at.lt)) return [];
          const none = where.orders?.payments?.none;
          if (none && [payment, ...otherPayments].some((row) => !none.state.notIn.includes(row.state))) return [];
          const events = where.orders?.order_events?.none.OR;
          if (events && order.order_events.some((event: any) => events.some((rule: any) =>
            Object.keys(rule).every((key) => rule[key] === event[key])))) return [];
          return [payment];
        }),
        update: jest.fn(async ({ data }: any) => Object.assign(payment, data)),
        updateMany: jest.fn(async (args: any) => pendingOnly(args)),
      },
      payment_links: {
        findFirst: jest.fn(async ({ where }: any) =>
          [...links].reverse().find(
            (link) => (!where.store_id || link.store_id === where.store_id) && linkMatches(link, where),
          ) ?? null,
        ),
        findMany: jest.fn(async ({ where }: any) => links.filter((link) => linkMatches(link, where))),
        create: jest.fn(async ({ data }: any) => {
          links.push({ id: links.length + 1, ...data });
          return links[links.length - 1];
        }),
        update: jest.fn(async ({ where, data }: any) => Object.assign(links.find((l) => l.id === where.id), data)),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const found = links.filter((link) => linkMatches(link, where));
          found.forEach((link) => Object.assign(link, data));
          return { count: found.length };
        }),
      },
      payment_requests: {
        findFirst: jest.fn(async () => request),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const open = where.OR[0].status.in.includes(request.status);
          const mine =
            request.payment_link_id === where.OR[1].payment_link_id && request.status !== where.OR[1].status?.not;
          if (!open && !mine) return { count: 0 };
          Object.assign(request, data);
          return { count: 1 };
        }),
      },
      carts: {
        findFirst: jest.fn(async () => cart),
        update: jest.fn(async () => (cart.items = 0)),
      },
      cart_items: { deleteMany: jest.fn(async () => ({ count: 1 })) },
    };
    // As `WebhookHandlerService`: a payment that already ended does not change again,
    // except an approval of a cancelled one, which waits to know whether Addi pays it.
    handler = {
      cancelUnpaidAddiOrder: jest.fn(async () => undefined),
      bookKeptAddiPayment: jest.fn(async () => undefined),
      recordLateAddiRefund: jest.fn(async () => undefined),
      applyAddiPayment: jest.fn(async (_id: number, state: string, gateway_response: unknown, transaction_id?: string) => {
        if (state === 'succeeded' && payment.state === 'cancelled') {
          Object.assign(payment, {
            state: 'cancelled',
            transaction_id,
            paid_at: new Date(),
            gateway_response: {
              ...payment.gateway_response,
              gateway_event: gateway_response,
              late_return: newAddiLateReturn(),
            },
          });
          return;
        }
        if (payment.state !== 'pending') return;
        Object.assign(payment, { state, gateway_response, ...(transaction_id ? { transaction_id } : {}) });
      }),
    };
    // As `PaymentRequestsService.onPaymentLinkPaid`.
    events = {
      emit: jest.fn(),
      emitAsync: jest.fn(async () => {
        if (request.status !== 'cancelled') request.status = 'paid';
        return [];
      }),
    };
    history = { record: jest.fn(async () => null) };
    service = new AddiPaymentsService(
      prisma, encryption, handler as any, { get: () => 'https://api.vendix.test' } as any, events as any, history as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  const start = () =>
    service.startOrder({ storeId: STORE, orderId: 40, customer: CUSTOMER, redirectUrl: 'https://tienda.test/pedido/x' });
  const notice = (status: string, extra: object = {}, authorization: string | undefined = OURS) =>
    service.applyNotice(
      {
        orderId: payment.gateway_reference,
        applicationId: 'app-1',
        status,
        approvedAmount: '200000.0',
        currency: 'COP',
        ...extra,
      },
      authorization,
    );

  const told = () =>
    events.emit.mock.calls.filter(([name]) => name === ONLINE_MONEY_ATTENTION_EVENT).map(([, event]) => event);

  it('dice el mínimo y el máximo de Addi en vez de esconderlo', async () => {
    await expect(service.availability(STORE, 200_000)).resolves.toMatchObject({ available: true, message: null });
    await expect(service.availability(STORE, 10_000)).resolves.toMatchObject({
      available: false, message: expect.stringContaining('desde $50.000'),
    });
    await expect(service.availability(STORE, 3_000_000)).resolves.toMatchObject({
      available: false, message: expect.stringContaining('hasta $2.000.000'),
    });
    method = null;
    await expect(service.availability(STORE, 200_000)).resolves.toMatchObject({ available: false });
  });

  it('un doble clic vuelve a la misma página: una sola solicitud', async () => {
    const first = await start();
    await expect(start()).resolves.toEqual(first);
    expect(addi.applications).toHaveLength(1);
    expect(addi.applications[0]).toMatchObject({ totalAmount: '200000.0', currency: 'COP' });
    expect(payment.state).toBe('pending');
  });

  it('dos clics a la vez: el segundo espera', async () => {
    const results = await Promise.allSettled([start(), start()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(addi.applications).toHaveLength(1);
  });

  it('si la respuesta se pierde, el reintento va con la misma referencia', async () => {
    addi.next = 'down';
    await expect(start()).rejects.toMatchObject({ errorCode: 'PAY_ADDI_UNREACHABLE_001' });
    expect(payment.state).toBe('pending');
    await start();
    expect(new Set(addi.applications.map((a) => a.orderId)).size).toBe(1);
  });

  it('si Addi no contesta sus límites, el pedido se conserva para reintentar', async () => {
    addi.limitsDown = true;
    await expect(service.availability(STORE, 200_000)).resolves.toMatchObject({ available: false });
    await expect(start()).rejects.toMatchObject({ errorCode: 'PAY_ADDI_UNREACHABLE_001' });
    expect(payment.state).toBe('pending');
    addi.limitsDown = false;
    await start();
    expect(addi.applications).toHaveLength(1);
  });

  it('fuera de rango, el pedido se cierra y dice por qué', async () => {
    addi.max = 100_000;
    await expect(start()).rejects.toMatchObject({ errorCode: 'PAY_ADDI_REFUSED_001' });
    expect(payment.state).toBe('failed');
  });

  it('si Addi no la recibe, el pedido se cierra y dice por qué', async () => {
    addi.next = 409;
    await expect(start()).rejects.toMatchObject({ errorCode: 'PAY_ADDI_REFUSED_001' });
    expect(payment.state).toBe('failed');
    await expect(service.orderStatus(40)).resolves.toMatchObject({
      status: 'closed', message: expect.stringContaining('crédito activo'),
    });
  });

  it('aprobada: queda pagada y se vacía el carrito; el aviso repetido no cambia nada', async () => {
    await start();
    await expect(notice('APPROVED')).resolves.toBe('applied');
    expect(payment).toMatchObject({ state: 'succeeded', transaction_id: 'app-1' });
    expect(cart.items).toBe(0);
    const saved = JSON.stringify(payment);
    await notice('APPROVED');
    await notice('REJECTED');
    expect(JSON.stringify(payment)).toBe(saved);
  });

  it.each([
    ['REJECTED', 'failed'],
    ['DECLINED', 'failed'],
    ['ABANDONED', 'cancelled'],
  ])('%s: el pedido se cierra y el carrito se conserva', async (status, state) => {
    await start();
    await notice(status);
    expect(payment.state).toBe(state);
    expect(cart.items).toBe(1);
    await expect(service.orderStatus(40)).resolves.toMatchObject({ status: 'closed' });
  });

  describe('pagado y después cancelado por la tienda', () => {
    beforeEach(async () => {
      await start();
      await notice('APPROVED');
      Object.assign(payment, { state: 'cancelled', paid_at: new Date() });
      order.state = 'cancelled';
    });

    it.each([
      [null, 'en trámite'],
      ['processing', 'en trámite'],
      ['failed', 'en trámite'],
      ['completed', 'ya registró la devolución'],
    ])('con el reembolso %s nunca dice que no se pagó', async (state, message) => {
      refund = state && { state };
      await expect(service.orderStatus(40)).resolves.toMatchObject({
        status: 'closed', late: true, message: expect.stringContaining(message!),
      });
    });

    it('si la tienda lo reactiva, no dice que está cancelado', async () => {
      order.state = 'pending_payment';
      await expect(service.orderStatus(40)).resolves.toBeNull();
    });
  });

  describe('la tienda reactiva un pedido que se cerró sin pagarse con Addi', () => {
    const reopen = (state: string) => Object.assign(order, { state, order_events: [{ id: 1 }] });

    it.each([
      ['REJECTED', 'pending_payment'],
      ['ABANDONED', 'processing'],
    ])('%s y ahora %s: no dice que no se pagó', async (status, state) => {
      await start();
      await notice(status);
      reopen(state);
      await expect(service.orderStatus(40)).resolves.toBeNull();
    });

    it('si Addi ya canceló la aprobación tardía, no dice que está cancelado', async () => {
      await start();
      await service.abandonOrder(40);
      order.state = 'cancelled';
      await notice('APPROVED');
      await service.returnLateApprovals();
      reopen('processing');
      await expect(service.orderStatus(40)).resolves.toBeNull();
    });

    it('si Addi aún tiene una compra por revisar, lo sigue diciendo sin darlo por cancelado', async () => {
      await start();
      await service.abandonOrder(40);
      reopen('processing');
      await notice('APPROVED');
      await expect(service.orderStatus(40)).resolves.toMatchObject({
        status: 'closed', reopened: true, message: expect.stringContaining('revisando tu dinero'),
      });
    });

    it('si Addi aprobó otro valor, lo sigue diciendo sin darlo por cancelado', async () => {
      await start();
      await service.abandonOrder(40);
      reopen('processing');
      await notice('APPROVED', { approvedAmount: '1000.0' });
      await expect(service.orderStatus(40)).resolves.toMatchObject({
        status: 'closed', reopened: true, message: expect.stringContaining('valor distinto'),
      });
    });
  });

  it('otro valor sobre un pago ya confirmado no cambia nada ni alarma a la tienda', async () => {
    await start();
    await notice('APPROVED');
    const saved = JSON.stringify(payment);
    await expect(notice('APPROVED', { approvedAmount: '1000.0' })).resolves.toBe('applied');
    expect(JSON.stringify(payment)).toBe(saved);
    expect(told()).toEqual([]);
  });

  it('al cliente se le habla de tú, no de «el cliente»', async () => {
    await start();
    await notice('ABANDONED');
    await expect(service.orderStatus(40)).resolves.toMatchObject({ message: 'No terminaste la solicitud en Addi.' });
    Object.assign(payment, { state: 'pending', gateway_response: null });
    await service.abandonOrder(40);
    await expect(service.orderStatus(40)).resolves.toMatchObject({ message: 'Elegiste pagar de otra forma.' });
  });

  it('un estado que no es final no cambia nada', async () => {
    await start();
    await expect(notice('PENDING')).resolves.toBe('ignored');
    expect(payment.state).toBe('pending');
  });

  it('un aviso falso o de otra tienda no cambia nada', async () => {
    await start();
    const before = JSON.stringify(payment);
    await expect(notice('APPROVED', {}, '')).resolves.toBe('unauthorized');
    await expect(notice('APPROVED', {}, basic('vendix', 'otra'))).resolves.toBe('unauthorized');
    const otherStore = payment.gateway_reference.replace(`addi_${STORE}_`, 'addi_4_');
    await expect(notice('APPROVED', { orderId: otherStore })).resolves.toBe('unauthorized');
    await expect(notice('APPROVED', { orderId: 'vendix_3_40_1' })).resolves.toBe('unauthorized');
    expect(JSON.stringify(payment)).toBe(before);
  });

  it('un valor distinto al del pedido no se da por pagado ni vence solo', async () => {
    await start();
    await notice('APPROVED', { approvedAmount: '1000.0' });
    expect(payment.state).toBe('pending');
    payment.created_at = new Date(0);
    await expect(service.expireUnfinished(Date.now() + 10 * ADDI_REQUEST_LIFE_MS)).resolves.toBe(0);
    await expect(service.abandonOrder(40)).rejects.toMatchObject({ errorCode: 'PAY_ADDI_REVIEW_001' });
    // The store is told, and only once.
    await notice('APPROVED', { approvedAmount: '1000.0' });
    expect(told()).toEqual([expect.objectContaining({ reason: 'addi_amount_mismatch', order_id: 40 })]);
  });

  it.each(['antes', 'después'])(
    'si aprobó otro valor y el pedido se cierra (%s del aviso), no dice que no se cobró nada',
    async (when) => {
      await start();
      if (when === 'después') payment.state = 'cancelled';
      await notice('APPROVED', { approvedAmount: '1000.0' });
      payment.state = 'cancelled';
      await expect(service.orderStatus(40)).resolves.toMatchObject({
        status: 'closed', late: true, message: expect.stringContaining('valor distinto'),
      });
      await notice('APPROVED', { approvedAmount: '1000.0' });
      expect(told()).toHaveLength(1);
    },
  );

  it('vence a las dos horas y media largas, no antes', async () => {
    await start();
    await expect(service.expireUnfinished(Date.now() + ADDI_REQUEST_LIFE_MS)).resolves.toBe(0);
    await expect(service.expireUnfinished(Date.now() + ADDI_REQUEST_LIFE_MS + 40 * 60_000)).resolves.toBe(1);
    expect(payment.state).toBe('cancelled');
  });

  it('«Pagar de otra forma» cierra el pedido', async () => {
    await start();
    await service.abandonOrder(40);
    expect(payment.state).toBe('cancelled');
    await expect(start()).rejects.toMatchObject({ errorCode: 'PAY_ADDI_CLOSED_001' });
  });

  it('si se cancela mientras Addi responde, no se envía al cliente a pagarlo', async () => {
    const answer = addi.fetch;
    jest.spyOn(global, 'fetch').mockImplementation((async (url: string, init: any) => {
      if (url.endsWith('/online-applications')) payment.state = 'cancelled';
      return answer(url, init);
    }) as any);
    await expect(start()).rejects.toMatchObject({ errorCode: 'PAY_ADDI_CLOSED_001' });
  });

  it('otro pedido del mismo cliente cierra el que esperaba a Addi, salvo el que está en revisión', async () => {
    await start();
    await service.closeWaitingOrders(STORE, 9);
    expect(payment.state).toBe('cancelled');
    Object.assign(payment, { state: 'pending', gateway_response: { addi: { reference: 'r', review: true } } });
    await service.closeWaitingOrders(STORE, 9);
    expect(payment.state).toBe('pending');
  });

  it('si Addi aprueba justo antes de cerrarlo, la compra nueva se detiene', async () => {
    await start();
    handler.applyAddiPayment.mockImplementationOnce(async () => {
      payment.state = 'succeeded';
    });
    await expect(service.closeWaitingOrders(STORE, 9)).rejects.toMatchObject({ errorCode: 'PAY_ADDI_APPROVED_001' });
  });

  it('la cancelación que falló se intenta otra vez', async () => {
    await start();
    await service.abandonOrder(40);
    await service.cancelUnreleasedOrders();
    expect(handler.cancelUnpaidAddiOrder).toHaveBeenCalledWith(40, 'cancelled', payment.gateway_response);
  });

  it.each([
    ['la tienda anuló su pago', () => order.order_events.push({ event_type: 'payment_cancelled', to_state: null })],
    ['tiene un abono', () => otherPayments.push({ id: 71, state: 'succeeded', amount: 50_000 })],
    ['espera otro cobro', () => otherPayments.push({ id: 71, state: 'pending', amount: 200_000 })],
    ['ya se había cancelado', () => order.order_events.push({ event_type: 'state_changed', to_state: 'cancelled' })],
  ])('no se cancela solo un pedido si %s', async (_case, change) => {
    await start();
    await service.abandonOrder(40);
    change();
    await service.cancelUnreleasedOrders();
    expect(handler.cancelUnpaidAddiOrder).not.toHaveBeenCalled();
  });

  describe('aprobación tardía de un pedido', () => {
    beforeEach(async () => {
      await start();
      await service.abandonOrder(40);
      order.state = 'cancelled';
      await notice('APPROVED');
    });

    it('le pide a Addi cancelarla una sola vez, avisa a la tienda y se lo dice al cliente', async () => {
      await expect(service.orderStatus(40)).resolves.toMatchObject({ status: 'closed', late: true });
      await Promise.all([service.returnLateApprovals(), service.returnLateApprovals()]);
      await service.returnLateApprovals();
      expect(addi.cancellations).toEqual([{ orderId: payment.gateway_reference, amount: '200000.0' }]);
      expect(payment).toMatchObject({
        state: 'cancelled',
        gateway_response: { late_return: { status: 'returned' } },
      });
      expect(told()).toEqual([expect.objectContaining({ reason: 'addi_late_returned', amount: 200_000 })]);
      await expect(service.orderStatus(40)).resolves.toMatchObject({
        status: 'closed', message: expect.stringContaining('ya canceló'),
      });
    });

    it('lo que Addi canceló no paga el pedido si se reactiva, ni cuenta como dinero recibido', async () => {
      await service.returnLateApprovals();
      const sale = {
        grand_total: 200_000,
        tip_amount: 0,
        payments: [{ ...payment, withheld_amount: 0 }],
        refunds: [],
      };
      expect(getPaidTowardSale(sale).toNumber()).toBe(0);
      expect(isOrderFullyPaid(sale)).toBe(false);
      expect(CASH_INCOME_PAYMENT_STATES).not.toContain(payment.state);
    });

    describe('si el pedido se abre mientras Addi responde', () => {
      const whileAsking = (change: () => void) => {
        const answer = addi.fetch;
        jest.spyOn(global, 'fetch').mockImplementation((async (url: string, init: any) => {
          if (url.endsWith('/cancellations')) {
            expect(payment.gateway_response.late_return.status).toBe('asking');
            change();
          }
          return answer(url, init);
        }) as any);
      };

      it('y Addi la cancela, el saldo vuelve a deberse y la tienda se entera de que quedó sin pago', async () => {
        whileAsking(() => Object.assign(order, { state: 'processing', total_paid: 200_000, remaining_balance: 0 }));
        await service.returnLateApprovals();
        expect(payment.state).toBe('cancelled');
        expect(order).toMatchObject({ state: 'processing', total_paid: 0, remaining_balance: 200_000 });
        expect(told()).toEqual([
          expect.objectContaining({ reason: 'addi_late_unpaid', body: expect.stringContaining('quedó sin pago') }),
        ]);
      });

      it('y otro pago ya lo cubre, no dice que quedó sin pago', async () => {
        whileAsking(() => {
          order.state = 'processing';
          otherPayments.push({ id: 71, state: 'succeeded', amount: 200_000, withheld_amount: 0, paid_at: new Date() });
        });
        await service.returnLateApprovals();
        expect(order).toMatchObject({ total_paid: 200_000, remaining_balance: 0 });
        expect(told()).toEqual([expect.objectContaining({ reason: 'addi_late_returned' })]);
      });

      it('y el servidor se reinició a la mitad, se le vuelve a pedir: nunca se conserva como pago', async () => {
        payment.gateway_response.late_return = {
          status: 'asking', at: new Date(Date.now() - 11 * 60_000).toISOString(), message: '',
        };
        order.state = 'processing';
        await service.returnLateApprovals();
        expect(addi.cancellations).toHaveLength(1);
        expect(payment.state).toBe('cancelled');
        expect(handler.bookKeptAddiPayment).not.toHaveBeenCalled();
      });
    });

    it('un aviso repetido, también de otro valor, no cambia lo que Addi ya canceló', async () => {
      await service.returnLateApprovals();
      const saved = JSON.stringify(payment);
      await notice('APPROVED');
      await notice('APPROVED', { approvedAmount: '1000.0' });
      expect(JSON.stringify(payment)).toBe(saved);
      expect(told()).toHaveLength(1);
    });

    it('conserva el carrito: no compró nada', () => {
      expect(cart.items).toBe(1);
    });

    it.each([
      ['down' as const, 'unconfirmed'],
      [409, 'unconfirmed'],
      [400, 'rejected'],
    ])('si Addi responde %s no la da por devuelta y la tienda se entera', async (answer, status) => {
      addi.nextCancellation = answer;
      await service.returnLateApprovals();
      await service.returnLateApprovals();
      expect(payment).toMatchObject({ state: 'cancelled', gateway_response: { late_return: { status } } });
      expect(told()).toEqual([expect.objectContaining({ reason: `addi_late_${status}` })]);
    });

    it('si la tienda volvió a abrir el pedido, no la cancela: lo paga, entra una vez a contabilidad y le avisa', async () => {
      order.state = 'pending_payment';
      await service.returnLateApprovals();
      await service.returnLateApprovals();
      expect(addi.cancellations).toEqual([]);
      expect(payment).toMatchObject({ state: 'succeeded', gateway_response: { reconciliation_required: false } });
      expect(order).toMatchObject({ state: 'pending_payment', total_paid: 200_000, remaining_balance: 0 });
      expect(handler.bookKeptAddiPayment.mock.calls).toEqual([[70]]);
      expect(told()).toEqual([
        expect.objectContaining({ reason: 'addi_late_kept', body: expect.stringContaining('cuenta como pago') }),
      ]);
      // A repeated notice does not confirm the order by itself: the store decides.
      handler.applyAddiPayment.mockClear();
      await notice('APPROVED');
      expect(handler.applyAddiPayment).not.toHaveBeenCalled();
    });

    it('si la tienda había anulado el pago, el pedido queda donde sí se puede confirmar', async () => {
      order.state = 'created';
      await service.returnLateApprovals();
      expect(order).toMatchObject({ state: 'pending_payment', total_paid: 200_000, remaining_balance: 0 });
      expect(history.record.mock.calls.map(([, event]) => event)).toEqual([
        expect.objectContaining({ type: 'state_changed', fromState: 'created', toState: 'pending_payment' }),
      ]);
      expect(told()).toEqual([expect.objectContaining({ body: expect.stringContaining('Confírmalo') })]);
    });

    const paidTowardSale = () =>
      getPaidTowardSale({ ...order, payments: [payment, ...otherPayments] } as any).toNumber();
    const cash = (amount: number, state = 'succeeded') =>
      otherPayments.push({ id: 71, state, amount, withheld_amount: 0, paid_at: new Date(), gateway_response: null });

    it('una sola regla dice si es dinero recibido: Addi la pagó y el pedido está abierto', () => {
      for (const status of ['pending', 'asking', 'held', 'rejected', 'unconfirmed', 'returned'] as const) {
        expect([addiPaymentState({ status }, true), addiPaymentState({ status }, false)]).toEqual(['cancelled', 'cancelled']);
      }
      expect(addiPaymentState({ status: 'kept' }, true)).toBe('succeeded');
      expect(addiPaymentState({ status: 'kept' }, false)).toBe('cancelled');
    });

    it('sin respuesta todavía: no cubre el pedido ni suma como recaudado', () => {
      expect(paidTowardSale()).toBe(0);
      expect(CASH_INCOME_PAYMENT_STATES).not.toContain(payment.state);
    });

    it('si el pedido reabierto ya se pagó de otra forma, no se pierde ninguno: este queda como sobrante', async () => {
      order.state = 'processing';
      cash(200_000);
      await service.returnLateApprovals();
      expect(addi.cancellations).toEqual([]);
      expect(handler.bookKeptAddiPayment).not.toHaveBeenCalled();
      expect([payment.state, otherPayments[0].state]).toEqual(['succeeded', 'succeeded']);
      expect(unbookedPaymentAmount(payment)).toBe(200_000);
      expect(told()).toEqual([
        expect.objectContaining({ reason: 'addi_late_kept', body: expect.stringContaining('no se sumó a la contabilidad') }),
      ]);
    });

    it('si el pedido reabierto debía menos, paga lo que faltaba y el resto queda por devolver', async () => {
      order.state = 'pending_payment';
      cash(50_000);
      await service.returnLateApprovals();
      expect(payment).toMatchObject({ state: 'succeeded', gateway_response: { reconciliation_required: true } });
      expect(unbookedPaymentAmount(payment)).toBe(50_000);
      expect(readRecognizedSale(payment.gateway_response, 200_000)).not.toBeNull();
      expect(handler.bookKeptAddiPayment).toHaveBeenCalledTimes(1);
      expect(order.remaining_balance).toBe(0);
    });

    it('si el pedido reabierto subió de valor, cuenta y queda debiendo la diferencia', async () => {
      Object.assign(order, { state: 'created', grand_total: 250_000, subtotal_amount: 240_000 });
      await service.returnLateApprovals();
      expect(payment).toMatchObject({ state: 'succeeded', gateway_response: { reconciliation_required: false } });
      expect(readRecognizedSale(payment.gateway_response, 200_000)).not.toBeNull();
      expect(handler.bookKeptAddiPayment).toHaveBeenCalledTimes(1);
      expect(order).toMatchObject({ state: 'created', total_paid: 200_000, remaining_balance: 50_000 });
    });

    describe('si el pedido reabierto tiene otro cobro en curso', () => {
      beforeEach(async () => {
        order.state = 'pending_payment';
        cash(200_000, 'pending');
        await service.returnLateApprovals();
        await service.returnLateApprovals();
      });

      it('espera sin contar como dinero y avisa una sola vez', async () => {
        expect(payment).toMatchObject({ state: 'cancelled', gateway_response: { late_return: { status: 'held' } } });
        expect(paidTowardSale()).toBe(0);
        expect(told()).toHaveLength(1);
        await expect(service.answerLatePayment(STORE, 70, 'paid', 1)).rejects.toMatchObject({
          errorCode: 'PAY_ADDI_LATE_CHARGE_001',
        });
      });

      it('si ese cobro se anula, el pago de Addi cubre el pedido', async () => {
        otherPayments[0].state = 'cancelled';
        await service.returnLateApprovals();
        expect(payment.state).toBe('succeeded');
        expect(handler.bookKeptAddiPayment).toHaveBeenCalledTimes(1);
      });

      it('si ese cobro se confirma, el de Addi queda como sobrante', async () => {
        otherPayments[0].state = 'succeeded';
        await service.returnLateApprovals();
        expect(unbookedPaymentAmount(payment)).toBe(200_000);
        expect(handler.bookKeptAddiPayment).not.toHaveBeenCalled();
      });

      it('si el pedido se cancela, se le pide a Addi cancelar la compra', async () => {
        order.state = 'cancelled';
        await service.returnLateApprovals();
        expect(addi.cancellations).toHaveLength(1);
        expect(payment.gateway_response.late_return.status).toBe('returned');
      });
    });

    it('si el pedido se vendió a crédito, queda como saldo a favor del cliente', async () => {
      Object.assign(order, { state: 'processing', payment_form: '2' });
      await service.returnLateApprovals();
      expect(payment).toMatchObject({
        state: 'succeeded',
        gateway_response: { applied_amount: 0, reconciliation_required: true, reconciliation_reason: LATE_APPROVAL_REASON },
      });
      expect(handler.bookKeptAddiPayment).not.toHaveBeenCalled();
      expect(events.emit).toHaveBeenCalledWith(
        'credit.online_payment_unapplied',
        expect.objectContaining({ payment_id: 70, unapplied_amount: 200_000 }),
      );
    });

    it('mientras Addi responde, la tienda todavía no puede contestar', async () => {
      await expect(service.answerLatePayment(STORE, 70, 'paid', 1)).rejects.toMatchObject({
        errorCode: 'PAY_ADDI_RETURNING_001',
      });
    });

    describe.each([
      [400, 'rejected'],
      ['down' as const, 'unconfirmed'],
    ])('si Addi responde %s y la tienda contesta', (answer, status) => {
      beforeEach(async () => {
        addi.nextCancellation = answer;
        await service.returnLateApprovals();
        expect(payment.gateway_response.late_return.status).toBe(status);
      });

      it('antes de contestar, el pedido reactivado sigue debiendo todo y se puede cobrar por otro medio', () => {
        order.state = 'pending_payment';
        expect(paidTowardSale()).toBe(0);
        cash(200_000);
        expect(paidTowardSale()).toBe(200_000);
      });

      it('«Addi ya la canceló»: no es dinero, y repetirlo no cambia nada', async () => {
        order.state = 'pending_payment';
        await expect(service.answerLatePayment(STORE, 70, 'returned', 1)).resolves.toMatchObject({ status: 'returned' });
        const saved = JSON.stringify(payment);
        await expect(service.answerLatePayment(STORE, 70, 'returned', 1)).resolves.toMatchObject({ status: 'returned' });
        expect(JSON.stringify(payment)).toBe(saved);
        expect(payment).toMatchObject({ state: 'cancelled', gateway_response: { late_return: { answered_by_user_id: 1 } } });
        expect(paidTowardSale()).toBe(0);
        expect(handler.bookKeptAddiPayment).not.toHaveBeenCalled();
        await expect(service.answerLatePayment(STORE, 70, 'paid', 1)).rejects.toMatchObject({
          errorCode: 'PAY_ADDI_LATE_RESOLVED_001',
        });
      });

      it('«Addi me la pagó» con el pedido abierto: lo paga y entra una sola vez a contabilidad', async () => {
        order.state = 'pending_payment';
        const answers = await Promise.all([
          service.answerLatePayment(STORE, 70, 'paid', 1),
          service.answerLatePayment(STORE, 70, 'paid', 1),
        ]);
        // Las dos dicen la orden; solo la que la pagó pide el ticket.
        expect(answers).toEqual([
          expect.objectContaining({ order_id: 40, payment_id: 70 }),
          expect.objectContaining({ order_id: 40, payment_id: 70 }),
        ]);
        expect(answers.filter((answer) => answer.payment_applied)).toHaveLength(1);
        expect(payment.state).toBe('succeeded');
        expect(order).toMatchObject({ total_paid: 200_000, remaining_balance: 0 });
        expect(handler.bookKeptAddiPayment.mock.calls).toEqual([[70]]);
        await expect(service.answerLatePayment(STORE, 70, 'returned', 1)).rejects.toMatchObject({
          errorCode: 'PAY_ADDI_LATE_RESOLVED_001',
        });
      });

      it('«Addi me la pagó» con el pedido ya cobrado por otro medio: queda como sobrante para devolver', async () => {
        order.state = 'processing';
        cash(200_000);
        const answer = await service.answerLatePayment(STORE, 70, 'paid', 1);
        expect(answer).toMatchObject({ order_id: 40, payment_applied: false });
        expect([payment.state, otherPayments[0].state]).toEqual(['succeeded', 'succeeded']);
        expect(unbookedPaymentAmount(payment)).toBe(200_000);
        expect(handler.bookKeptAddiPayment).not.toHaveBeenCalled();
      });

      it('«Addi me la pagó» paga lo que faltaba aunque la contabilidad no cuadre: su ticket se pide', async () => {
        order.state = 'processing';
        order.subtotal_amount = 1;
        cash(50_000);
        const answer = await service.answerLatePayment(STORE, 70, 'paid', 1);
        expect(handler.bookKeptAddiPayment).not.toHaveBeenCalled();
        expect(answer).toMatchObject({ order_id: 40, payment_applied: true });
      });

      it('«Addi me la pagó» con otro cobro en curso: pide resolver ese cobro y no guarda nada', async () => {
        order.state = 'pending_payment';
        cash(200_000, 'pending');
        await expect(service.answerLatePayment(STORE, 70, 'paid', 1)).rejects.toMatchObject({
          errorCode: 'PAY_ADDI_LATE_CHARGE_001',
        });
        expect(payment).toMatchObject({ state: 'cancelled', gateway_response: { late_return: { status } } });
      });

      it('«Addi me la pagó» con el pedido cancelado: deja una sola devolución pendiente', async () => {
        await service.answerLatePayment(STORE, 70, 'paid', 1);
        await service.answerLatePayment(STORE, 70, 'paid', 1);
        expect(payment).toMatchObject({ state: 'cancelled', gateway_response: { late_return: { status: 'kept' } } });
        expect(handler.recordLateAddiRefund.mock.calls).toEqual([
          [prisma, { order_id: 40, payment_id: 70, amount: 200_000 }],
        ]);
        expect(handler.bookKeptAddiPayment).not.toHaveBeenCalled();
      });

      it('otra tienda no la puede contestar', async () => {
        await expect(service.answerLatePayment(STORE + 1, 70, 'paid', 1)).rejects.toMatchObject({
          errorCode: 'PAY_FIND_001',
        });
      });
    });
  });

  describe('en la página de pago', () => {
    const open = () =>
      service.startPaymentRequest({
        storeId: STORE,
        request: { id: 5, amount: 200_000, currency: 'COP', description: 'Anticipo' },
        customer: CUSTOMER,
        redirectUrl: 'https://tienda.test/pagar/x',
      });
    const approve = () => notice('APPROVED', { orderId: addi.applications[0].orderId });

    it('un doble clic deja una sola solicitud y, aprobada, paga el enlace una vez', async () => {
      const first = await open();
      await expect(open()).resolves.toEqual(first);
      expect(links).toHaveLength(1);
      expect(links[0].wompi_link_id.length).toBeLessThanOrEqual(20);
      await expect(service.paymentRequestAttempt(STORE, 5)).resolves.toMatchObject({ waiting: true });
      await approve();
      expect(links[0].status).toBe('paid');
      expect(request.payment_link_id).toBe(links[0].id);
      expect(request.status).toBe('paid');
      expect(events.emitAsync).toHaveBeenCalledWith('payment_link.paid', { payment_link_id: links[0].id, store_id: STORE });
    });

    it.each(['paid', 'cancelled', 'awaiting_confirmation'])(
      'si ya estaba %s, la aprobación tardía no lo paga otra vez: Addi la cancela y la tienda se entera',
      async (status) => {
        await open();
        await service.abandonPaymentRequest(STORE, 5);
        request.status = status;
        await approve();
        await approve();
        expect(events.emit).not.toHaveBeenCalled();
        expect(events.emitAsync).not.toHaveBeenCalled();
        await service.returnLateApprovals();
        await approve();
        await service.returnLateApprovals();
        expect(addi.cancellations).toEqual([{ orderId: addi.applications[0].orderId, amount: '200000.0' }]);
        expect(links[0]).toMatchObject({ status: 'cancelled', wompi_response: { payment_request_id: 5 } });
        expect(events.emit.mock.calls.map(([name]) => name)).toEqual([ONLINE_MONEY_ATTENTION_EVENT]);
        expect(told()).toEqual([
          expect.objectContaining({ reason: 'addi_late_returned', payment_request_id: 5 }),
        ]);
      },
    );

    describe('si Addi no canceló una compra tardía, la tienda contesta', () => {
      beforeEach(async () => {
        await open();
        await service.abandonPaymentRequest(STORE, 5);
        request.status = 'paid';
        await approve();
        addi.nextCancellation = 400;
        await service.returnLateApprovals();
      });

      it('mientras tanto no figura como pagada', () => {
        expect(links[0]).toMatchObject({
          status: 'cancelled', wompi_response: { unapplied: true, late_return: { status: 'rejected' } },
        });
        expect(told()).toEqual([expect.objectContaining({ body: expect.stringContaining('Solicitudes de pago') })]);
      });

      it.each<['returned' | 'paid', string, string, 'returned' | 'paid']>([
        ['returned', 'cancelled', 'returned', 'paid'],
        ['paid', 'paid', 'kept', 'returned'],
      ])('«%s» la deja %s una sola vez y nunca paga otra vez la solicitud', async (answer, status, late, opposite) => {
        await service.answerLateRequest(STORE, 5, answer, 1);
        await expect(service.answerLateRequest(STORE, 5, answer, 1)).resolves.toMatchObject({ status: late });
        expect(links[0]).toMatchObject({ status, wompi_response: { late_return: { status: late } } });
        expect(events.emitAsync).not.toHaveBeenCalled();
        expect(request.payment_link_id).toBeNull();
        await expect(service.answerLateRequest(STORE, 5, opposite, 1)).rejects.toMatchObject({
          errorCode: 'PAY_ADDI_LATE_RESOLVED_001',
        });
      });
    });

    it('aprobada por otro valor en un enlace ya cerrado: tampoco se ofrece pagar otra vez', async () => {
      await open();
      await service.abandonPaymentRequest(STORE, 5);
      await notice('APPROVED', { orderId: addi.applications[0].orderId, approvedAmount: '1000.0' });
      expect(links[0].status).toBe('cancelled');
      await expect(service.paymentRequestAttempt(STORE, 5)).resolves.toMatchObject({ waiting: true, review: true });
      await expect(open()).rejects.toMatchObject({ errorCode: 'PAY_ADDI_REVIEW_001' });
      expect(addi.applications).toHaveLength(1);
    });

    describe('si no se alcanza a marcar pagada la solicitud', () => {
      beforeEach(async () => {
        await open();
        events.emitAsync.mockImplementationOnce(async () => []);
        await expect(approve()).rejects.toThrow('was not settled');
      });

      it('el aviso falla, no se ofrece otro cobro y el aviso repetido la paga una sola vez', async () => {
        expect(links[0].status).toBe('paid');
        await expect(service.paymentRequestAttempt(STORE, 5)).resolves.toEqual({
          waiting: true, approved: true, message: null, checkout_url: null,
        });
        await expect(open()).rejects.toMatchObject({ errorCode: 'PAY_ADDI_APPROVED_001' });
        expect(addi.applications).toHaveLength(1);

        await expect(approve()).resolves.toBe('applied');
        expect(request).toMatchObject({ status: 'paid', payment_link_id: links[0].id });
        // Sin `updated_at`: el aviso repetido puede llegar un milisegundo después.
        const state = () =>
          JSON.stringify([{ ...request, updated_at: null }, links[0].status, links[0].transaction_id]);
        const saved = state();
        await expect(approve()).resolves.toBe('applied');
        expect(state()).toBe(saved);
        await service.returnLateApprovals();
        expect(addi.cancellations).toEqual([]);
        expect(told()).toEqual([]);
      });

      it('si la tienda la cancela antes del aviso repetido, Addi cancela la compra', async () => {
        request.status = 'cancelled';
        await expect(approve()).resolves.toBe('applied');
        await service.returnLateApprovals();
        expect(addi.cancellations).toHaveLength(1);
        expect(told()).toEqual([expect.objectContaining({ reason: 'addi_late_returned' })]);
      });
    });

    const wompi = (status: string) => {
      links.push({ id: 90, store_id: STORE, wompi_link_id: 'wompi-b', status, wompi_response: {} });
      request.payment_link_id = 90;
    };

    it('si paga la solicitud, recuerda y desactiva el enlace de Wompi abierto después', async () => {
      await open();
      await service.abandonPaymentRequest(STORE, 5);
      wompi('active');
      await approve();
      await approve();
      expect(request.payment_link_id).toBe(links[0].id);
      expect(links[0]).toMatchObject({ status: 'paid', wompi_response: { displaced_link_id: 90 } });
      expect(links[1].status).toBe('cancelled');
    });

    it('si Wompi ya cobró pero la solicitud aún no lo dice, Addi la cancela', async () => {
      await open();
      await service.abandonPaymentRequest(STORE, 5);
      wompi('paid');
      await approve();
      expect(request.payment_link_id).toBe(90);
      expect(events.emitAsync).not.toHaveBeenCalled();
      await service.returnLateApprovals();
      expect(addi.cancellations).toHaveLength(1);
    });

    it('aprobada por otro valor: no vence ni abre otra solicitud; las demás sí vencen', async () => {
      await open();
      await notice('APPROVED', { orderId: addi.applications[0].orderId, approvedAmount: '1000.0' });
      links.push({
        ...links[0], id: 2, wompi_link_id: 'addi_otro', wompi_response: { payment_request_id: 6, addi: { reference: 'r' } },
      });
      await service.expireUnfinished(Date.now() + 2 * ADDI_REQUEST_LIFE_MS);
      expect(links.map(({ status }) => status)).toEqual(['active', 'expired']);
      links.pop();
      await expect(open()).rejects.toMatchObject({ errorCode: 'PAY_ADDI_REVIEW_001' });
    });

    it('rechazada: deja de esperar y permite otra solicitud', async () => {
      await open();
      await notice('REJECTED', { orderId: addi.applications[0].orderId });
      await expect(service.paymentRequestAttempt(STORE, 5)).resolves.toMatchObject({
        waiting: false, message: 'Addi no aprobó la compra.',
      });
      await open();
      expect(addi.applications).toHaveLength(2);
    });
  });

  describe('devoluciones', () => {
    let processor: AddiProcessor;
    beforeEach(async () => {
      processor = new AddiProcessor(prisma, encryption);
      await start();
      await notice('APPROVED');
    });

    it.each([200_000, 50_000])('devuelve %d', async (amount) => {
      await expect(processor.refundPayment('app-1', amount)).resolves.toMatchObject({ success: true, amount });
      expect(addi.cancellations).toEqual([
        { orderId: payment.gateway_reference, amount: `${amount}.0` },
      ]);
    });

    it('si Addi no contesta queda pendiente, nunca se da por devuelto', async () => {
      addi.nextCancellation = 'down';
      await expect(processor.refundPayment('app-1', 200_000)).resolves.toMatchObject({ success: false, status: 'pending' });
      addi.nextCancellation = 409;
      await expect(processor.refundPayment('app-1', 200_000)).resolves.toMatchObject({ status: 'pending' });
      addi.nextCancellation = 400;
      await expect(processor.refundPayment('app-1', 200_000)).resolves.toMatchObject({ status: 'failed' });
    });

    it('una devolución parcial no cuenta como el pago entero', () => {
      const refund = (amount: number) =>
        [{ payment_id: 70, amount, state: 'completed', refund_method: 'original_payment', refund_items: [] }] as any;
      expect(paymentFullyReturned(payment, refund(50_000))).toBe(false);
      expect(paymentFullyReturned(payment, refund(200_000))).toBe(true);
    });

    it('lo devuelto en efectivo no gasta la única devolución de Addi', () => {
      const refund = (refund_method: string, state = 'completed') => [{ payment_id: 70, state, refund_method }];
      expect(usedAddiRefund(70, refund('cash'))).toBe(false);
      expect(usedAddiRefund(70, refund('original_payment', 'failed'))).toBe(false);
      expect(usedAddiRefund(70, refund('original_payment'))).toBe(true);
    });

    it('en el mostrador no se puede cobrar', async () => {
      await expect(processor.processPayment({} as any)).rejects.toMatchObject({ errorCode: 'PAY_ADDI_ONLINE_ONLY_001' });
    });
  });
});
