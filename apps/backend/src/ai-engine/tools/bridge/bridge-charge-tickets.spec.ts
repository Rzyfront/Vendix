import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { RequestContextService } from '../../../common/context/request-context.service';
import { normalizeToolResult } from '../tool-result.normalizer';
import { createApiBridgeTools } from './api-bridge.tools';
import { ApiCatalogService } from './api-catalog.service';
import { CHARGE_ROUTES, bridgeChargeTickets, failedChargeTickets } from './bridge-charge-tickets';

/** Lo que suena a cobro: la acción de la ruta, no el nombre de su módulo. */
const LOOKS_LIKE_CHARGE =
  /(^|\/)(pay|pay-due|payments?|[a-z-]*-payment|settle|check-?out|collect|abono|fast-track|cash-session-process|surplus|pos|with-order|process-reserved|deposits?)(\/|$)|\/invoice$|^store\/(payment-requests|payment-center|payment-checks)\/.*\/(confirm|validate|link|apply)$/i;

/** Rutas que suenan a cobro y no sacan ticket por el puente, con su motivo. */
const EXCLUDED: Record<string, string> = {
  // Plata que sale o que no es de una venta.
  'POST store/accounts-payable/:id/payment': 'pago a proveedor',
  'POST store/orders/purchase-orders/:id/payments': 'pago a proveedor',
  'POST store/orders/purchase-orders/:id/payments/scan': 'lee un soporte de pago a proveedor',
  'POST store/expenses/:id/pay': 'pago de un gasto',
  'POST store/payroll/advances/:id/pay': 'adelanto de nómina',
  'PATCH store/payroll/advances/:id/installments/:installmentId/pay': 'cuota de nómina',
  'PATCH store/payroll/runs/:id/pay': 'pago de nómina',
  'PATCH store/payroll/settlements/:id/pay': 'liquidación de nómina',
  'POST store/accounts-receivable/surplus/:paymentId/return': 'devuelve dinero',
  'POST store/payments/:paymentId/refund': 'devuelve dinero',
  // La tienda le paga a Vendix.
  'POST store/subscriptions/checkout/pay-due': 'suscripción de la tienda',
  'POST store/subscriptions/checkout/retry-payment': 'suscripción de la tienda',
  'POST store/subscriptions/retry-payment': 'suscripción de la tienda',
  // No cobran.
  'POST store/invoicing/pos/orders/:orderId/emit': 'emite la factura',
  'POST store/payment-center/payments/:ref/ai/reanalyze': 'relee el comprobante',
  'POST store/subscriptions/checkout/validate-coupon': 'suscripción de la tienda',
  'POST store/subscriptions/checkout/preview': 'suscripción de la tienda',
  'POST store/subscriptions/checkout/commit': 'suscripción de la tienda',
  'POST store/subscriptions/checkout/invoices/:invoiceId/sync-from-gateway': 'suscripción de la tienda',
  'POST store/attendance/me/check-out': 'salida del empleado',
  'POST store/contracts/:id/invoice': 'factura un contrato, sin recibir dinero',
  'POST store/orders/bulk/invoice': 'factura, sin recibir dinero',
  'PATCH store/accounting/bank-reconciliation/payments/:payment_id/assign-account': 'conciliación',
  'PATCH store/payments/bank-accounts/:id': 'configuración',
  'POST store/payments/bank-accounts': 'configuración',
  'POST store/payments/stores/:storeId/payment-methods': 'configuración',
  'POST store/payments/wompi/admin/reconcile': 'conciliación de la pasarela',
  'POST store/payments/wompi/prepare': 'solo prepara el pago en línea',
  'POST store/payments/credit/discard-wompi-payment/:paymentId': 'descarta un pago',
  'POST store/orders/:orderId/flow/cancel-payment': 'anula un pago',
  'POST store/orders/:orderId/payments/:paymentId/receipt': 'adjunta el comprobante',
  'POST store/payment-center/payments/:ref/receipt': 'adjunta el comprobante',
  'POST store/payment-center/payments/:ref/reject': 'rechaza un pago',
  'POST store/payment-center/payments/:ref/revert': 'revierte una verificación',
  'POST store/payments/addi/late-request/:requestId': 'solicitud de pago, sin orden',
  // Venta nueva o anticipo: no es el cobro de una orden guardada.
  'POST store/payments/with-order': 'venta directa nueva',
  'POST store/layaway/:id/payment': 'abono a un plan separe, sin orden',
  'POST store/reservations/:id/deposit-payment': 'anticipo consumible',
  'POST store/service-sessions/:id/deposits': 'anticipo de la atención',
  'POST store/hospitality/reservations/:id/deposits': 'anticipo del huésped',
  'POST store/hospitality/reservations/:id/deposits/link': 'enlaza un anticipo',
  'POST store/hospitality/reservations/:id/folio/deposit': 'anticipo del huésped',
  'POST store/hospitality/reservations/:id/folio/payments': 'abono al folio: imprime la salida',
  // Tienen su propio circuito.
  'POST store/payment-checks/:id/apply': 'herramienta propia (ticket_cobro)',
  'POST store/carrier/route/stops/:stopId/settle': 'app del repartidor, no imprime',
  // Pago del cliente en línea que el personal verifica.
  'POST store/payments/pos/process-reserved/:paymentId': 'pago en línea por confirmar',
};

/** `VERBO ruta` de cada escritura declarada en los controllers de la tienda. */
function storeRoutes(dir = join(__dirname, '../../../domains/store')): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) return storeRoutes(file);
    if (!file.endsWith('.controller.ts')) return [];
    const classes = readFileSync(file, 'utf8').split(/^@Controller\(/m).slice(1);
    return classes.flatMap((body) => {
      const base = /^\s*['"]([^'"]*)['"]/.exec(body)?.[1];
      if (base === undefined) return [];
      const handlers = body.matchAll(/^\s*@(Post|Patch|Put)\(\s*(?:['"]([^'"]*)['"])?/gm);
      return [...handlers].map(([, verb, sub = '']) => {
        const path = [base, sub].map((s) => s.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');
        return `${verb.toUpperCase()} ${path}`;
      });
    });
  });
}

describe('cobros del puente: ninguna ruta sin clasificar', () => {
  const routes = storeRoutes();

  it('toda ruta que parece un cobro está en CHARGE_ROUTES o excluida', () => {
    const unclassified = routes.filter(
      (route) =>
        LOOKS_LIKE_CHARGE.test(route.split(' ')[1]) && !CHARGE_ROUTES[route] && !EXCLUDED[route],
    );
    expect(unclassified).toEqual([]);
  });

  it('las tablas solo nombran rutas que existen, sin repetirse', () => {
    const known = new Set(routes);
    const listed = [...Object.keys(CHARGE_ROUTES), ...Object.keys(EXCLUDED)];
    expect(listed.filter((route) => !known.has(route))).toEqual([]);
    expect(Object.keys(EXCLUDED).filter((route) => CHARGE_ROUTES[route])).toEqual([]);
  });
});

describe('cobros del puente: qué ticket sale de cada respuesta', () => {
  const tickets = (route: string, data: unknown, body: unknown = {}, path?: string) =>
    bridgeChargeTickets(route, path ?? route.split(' ')[1], JSON.stringify({ success: true, data }), body);

  const FAST = 'POST store/orders/:orderId/flow/fast-track';
  const CASH = 'POST store/orders/bulk/cash-session-process';
  const PAY = 'POST store/payments';
  const POS = 'POST store/payments/pos';
  const TABLE = 'POST store/table-sessions/:id/payments/:paymentId/confirm';
  const SPLIT = 'POST store/orders/:orderId/split/accounts/:accountId/pay';
  const SPLIT_CONFIRM = 'POST store/orders/:orderId/split/accounts/:accountId/payments/:paymentId/confirm';
  const FOLIO = 'POST store/hospitality/reservations/:id/folio/split/accounts/:accountId/pay';
  const CHECK_OUT = 'POST store/hospitality/reservations/:id/check-out';
  const WOMPI = 'POST store/payments/pos/confirm-wompi-payment/:paymentId';
  const WOMPI_CREDIT = 'POST store/payments/credit/confirm-wompi-payment/:paymentId';
  const ADDI = 'POST store/payments/addi/late-payment/:paymentId';
  const NOTE = 'POST store/dispatch-notes/:id/invoice';

  const account = (state: string) => ({
    payment: { id: 90, amount: '5000', state, nextAction: null },
    split: { source_order_id: 7, accounts: [] },
  });
  const posSale = { success: true, order: { id: 7, payment_status: 'succeeded' } };
  const folio = (balance: number, collected_online = false) => ({
    reservation: { id: 3 },
    folio: { order_id: 7, balance, payments: [{ collected_online }] },
    invoice: null,
  });
  const fastPath = 'store/orders/7/flow/fast-track';
  const CREDIT = 'POST store/orders/:orderId/flow/credit-payment';
  const creditPath = 'store/orders/7/flow/credit-payment';
  const FLOW_PAY = 'POST store/orders/:orderId/flow/pay';
  const flowPath = 'store/orders/7/flow/pay';
  const waiting = (paymentMethodType: string) => ({
    success: true,
    data: { status: 'pending', paymentId: 90, paymentMethodType, nextAction: { type: 'await' } },
  });

  it.each<[string, string, unknown, unknown, object[], string?]>([
    ['cierre rápido con pago', FAST, { id: 7 }, { payment: { store_payment_method_id: 1 } }, [{ order_id: 7 }], fastPath],
    ['cierre rápido sin pago', FAST, { id: 7 }, {}, [], fastPath],
    ['orden de caja con pago', CASH, { id: 7 }, { order_id: 7, flow: { payment: {} } }, [{ order_id: 7 }]],
    ['orden de caja sin pago', CASH, { id: 7 }, { order_id: 7, flow: {} }, []],
    ['pago recibido', PAY, { success: true, data: { status: 'succeeded' } }, { orderId: 7 }, [{ order_id: 7 }]],
    ['pago por confirmar', PAY, { success: true, data: { status: 'pending', paymentId: 90 } }, { orderId: 7 }, []],
    // Todos los medios responden con el mismo `nextAction`: decide el tipo de medio.
    ['pago con Wompi por confirmar', PAY, waiting('wompi'), { orderId: 7 }, [{ order_id: 7, payment_id: 90, pending: true }]],
    ['pago con monedero por confirmar', PAY, waiting('wallet'), { orderId: 7 }, [{ order_id: 7, payment_id: 90, pending: true }]],
    ['transferencia que espera al banco', PAY, waiting('bank_transfer'), { orderId: 7 }, [{ order_id: 7, payment_id: 90, awaiting_transfer: true }]],
    ['contra entrega por cobrar', PAY, waiting('cash_on_delivery'), { orderId: 7 }, []],
    ['POS sobre orden guardada', POS, posSale, { order_id: 7 }, [{ order_id: 7, invoices_now: true }]],
    ['POS que cobra una mesa', POS, posSale, { table_session_id: 4 }, [{ order_id: 7, invoices_now: true }]],
    ['POS venta nueva', POS, posSale, { items: [] }, []],
    ['POS solo guarda', POS, posSale, { order_id: 7, is_draft: true, requires_payment: false }, []],
    ['POS a crédito', POS, posSale, { order_id: 7, requires_payment: false }, []],
    ['pago de mesa', TABLE, { state: 'succeeded', order_id: 7, payment_id: 90 }, {}, [{ order_id: 7, payment_id: 90, invoice: false }]],
    ['pago de mesa ya aplicado', TABLE, { state: 'succeeded', order_id: 7, payment_id: 90, payment_confirmation_applied: false }, {}, []],
    ['pago de mesa que espera al banco', TABLE, { state: 'pending', awaiting_transfer: true, order_id: 7, payment_id: 90 }, {}, [{ order_id: 7, payment_id: 90, invoice: false, awaiting_transfer: true }]],
    ['orden cobrada por transferencia que espera al banco', FLOW_PAY, { payment: { id: 90 }, awaiting_transfer: true }, {}, [{ order_id: 7, payment_id: 90, awaiting_transfer: true }], flowPath],
    ['POS con efectivo y transferencia que espera al banco', POS, { order: { id: 7, awaiting_transfer: true }, payment: { id: 89, status: 'succeeded' }, payments: [{ id: 89, status: 'succeeded' }, { id: 90, status: 'pending' }] }, { order_id: 7 }, [{ order_id: 7, payment_id: 90, invoices_now: true, awaiting_transfer: true }]],
    ['orden de caja que queda esperando al banco', CASH, { id: 7, state: 'pending_payment' }, { order_id: 7, flow: { payment: {} } }, [{ order_id: 7, awaiting_transfer: true }]],
    ['cuenta dividida', SPLIT, account('succeeded'), {}, [{ order_id: 7, payment_id: 90 }]],
    ['cuenta por confirmar', SPLIT, account('pending'), {}, []],
    ['cuenta confirmada', SPLIT_CONFIRM, account('succeeded'), {}, [{ order_id: 7, payment_id: 90 }]],
    ['cuenta que ya estaba confirmada', SPLIT_CONFIRM, { ...account('succeeded'), payment_confirmation_applied: false }, {}, []],
    ['cuenta de folio', FOLIO, { source_order_id: 7, accounts: [], payment_id: 90 }, {}, [{ order_id: 7, payment_id: 90 }]],
    ['salida del hotel', CHECK_OUT, folio(0), {}, [{ order_id: 7 }]],
    ['salida a crédito', CHECK_OUT, folio(5000), {}, []],
    ['salida pagada en línea', CHECK_OUT, folio(0, true), {}, []],
    ['salida de folio dividido', CHECK_OUT, { ...folio(0), invoices: [] }, {}, []],
    ['salida del hotel repetida', CHECK_OUT, { ...folio(0), already_checked_out: true }, {}, []],
    ['pago en línea verificado', WOMPI, { order_id: 7, state: 'succeeded', alreadyConfirmed: false }, {}, [{ order_id: 7 }]],
    ['pago en línea ya aplicado', WOMPI, { order_id: 7, state: 'succeeded', alreadyConfirmed: true }, {}, []],
    ['pago en línea rechazado', WOMPI, { order_id: 7, state: 'failed', alreadyConfirmed: false }, {}, []],
    ['abono en línea verificado', WOMPI_CREDIT, { order_id: 7, state: 'succeeded', alreadyConfirmed: false }, {}, [{ order_id: 7 }]],
    ['abono en línea pendiente', WOMPI_CREDIT, { order_id: 7, state: 'pending', alreadyConfirmed: false }, {}, []],
    ['Addi pagó la orden', ADDI, { status: 'kept', order_id: 7, payment_id: 90, payment_applied: true }, {}, [{ order_id: 7, payment_id: 90 }]],
    ['Addi pagó y no se aplicó', ADDI, { status: 'kept', order_id: 7, payment_id: 90, payment_applied: false }, {}, []],
    ['contra entrega', NOTE, { id: 2, order_id: 7, sales_order_id: null, collects_balance: true }, {}, [{ order_id: 7, await_payment: true, dispatch: false }]],
    ['remisión de pedido de venta', NOTE, { id: 2, order_id: 7, sales_order_id: 5, collects_balance: false }, {}, []],
    ['remisión ya pagada', NOTE, { id: 2, order_id: 7, sales_order_id: null, collects_balance: false }, {}, []],
    ['saldo a favor', 'POST store/accounts-receivable/surplus/:paymentId/apply', { payment_id: 90, resolution: { kind: 'applied', order_id: 7 }, pending_amount: 0 }, {}, [{ order_id: 7, invoice: false }]],
    ['abono a cartera de una venta', 'POST store/accounts-receivable/:id/payment', { ar: { source_type: 'credit_sale', source_id: 7 } }, {}, [{ order_id: 7, invoice: false }]],
    ['cartera que no es de una venta', 'POST store/accounts-receivable/:id/payment', { ar: { source_type: 'manual', source_id: 7 } }, {}, []],
    ['abono a crédito', CREDIT, { order: { id: 7 } }, {}, [{ order_id: 7, invoice: false }], creditPath],
    ['abono a crédito en línea por confirmar', CREDIT, { online_payment: { payment_id: 90, state: 'pending' } }, {}, [{ order_id: 7, invoice: false }, { order_id: 7, payment_id: 90, pending: true, invoice: false }], creditPath],
    ['POS en línea por confirmar', POS, { ...posSale, payment: { id: 90, status: 'pending', nextAction: { type: 'await' } } }, { order_id: 7 }, [{ order_id: 7, payment_id: 90, pending: true }]],
    ['POS pendiente sin pasarela', POS, { ...posSale, payment: { id: 90, status: 'pending' } }, { order_id: 7 }, [{ order_id: 7, invoices_now: true }]],
    ['POS que cobra un domicilio guardado', POS, { ...posSale, order: { id: 7, delivery_type: 'home_delivery' } }, { order_id: 7, delivery_type: 'home_delivery' }, [{ order_id: 7, invoices_now: true }]],
    ['cobro en línea desde el detalle', FLOW_PAY, { payment: { id: 90, transaction_id: 't' } }, { payment_type: 'online' }, [{ order_id: 7, payment_id: 90, pending: true }], flowPath],
    ['cobro directo desde el detalle', FLOW_PAY, { payment: { id: 90 } }, { payment_type: 'direct' }, [{ order_id: 7 }], flowPath],
    ['aviso enlazado', 'POST store/payment-center/notices/:id/link', { status: 'validated', order_id: 7, payment_id: 90 }, {}, [{ order_id: 7, payment_id: 90 }]],
    ['pago ya cobrado, solo verificado', 'POST store/payment-center/payments/:ref/validate', { status: 'validated' }, {}, []],
    ['anticipo liquidado', 'POST store/service-sessions/:id/settle', { order_id: 7, applied: 5000 }, {}, [{ order_id: 7 }]],
    ['liquidación ya hecha', 'POST store/service-sessions/:id/settle', { order_id: 7, already_settled: true }, {}, []],
    ['reserva cobrada', 'POST store/reservations/:id/prepay-payment', { paid_amount: 5000, fully_paid: true, order_id: 7 }, {}, [{ order_id: 7 }]],
    ['reserva cobrada antes de la visita', 'POST store/reservations/:id/prepay-payment', { order_id: 7, invoice: false }, {}, [{ order_id: 7, invoice: false }]],
    ['reserva completada con anticipo', 'PATCH store/reservations/:id/complete', { id: 3, order_id: 7, deposit_order_id: 7 }, {}, [{ order_id: 7 }]],
    ['reserva completada sin anticipo', 'PATCH store/reservations/:id/complete', { id: 3, order_id: 7 }, {}, []],
    ['consulta completada con anticipo', 'PATCH store/consultations/:bookingId/complete', { deposit_order_id: 7 }, {}, [{ order_id: 7 }]],
  ])('%s', (_name, route, data, body, expected, path = route.split(' ')[1]) => {
    expect(tickets(route, data, body, path)).toEqual(expected);
  });

  it('el cierre rápido de una ruta espera la entrega de sus órdenes', () => {
    expect(tickets('POST store/dispatch-routes/:id/quick-close', { collected_order_ids: [7] })).toEqual([
      { order_id: 7, await_payment: true, route: 'close', dispatch: false },
    ]);
  });

  it('procesar una orden que ya estaba cobrada, o cerrar con un anticipo en línea, no saca ticket', () => {
    const body = { payment: {} };
    const path = 'store/orders/7/flow/fast-track';
    expect(tickets(FAST, { id: 7, payment_applied: true }, body, path)).toEqual([{ order_id: 7 }]);
    expect(tickets(FAST, { id: 7, payment_applied: true, shipped_now: true }, body, path)).toEqual([
      { order_id: 7, shipped_now: true },
    ]);
    expect(tickets(FAST, { id: 7, payment_applied: false }, body, path)).toEqual([]);
    expect(tickets(CASH, { id: 7, payment_applied: false }, { order_id: 7, flow: body })).toEqual([]);
    const settle = 'POST store/service-sessions/:id/settle';
    expect(tickets(settle, { order_id: 7, applied: 5000 })).toEqual([{ order_id: 7 }]);
    expect(tickets(settle, { order_id: 7, applied: 5000, no_ticket: true })).toEqual([]);
  });

  it('confirmar un pago que no aplicó nada no saca ticket', () => {
    const route = 'POST store/orders/:orderId/flow/confirm-payment';
    const path = 'store/orders/7/flow/confirm-payment';
    expect(tickets(route, { id: 7, payment_confirmation_applied: false }, {}, path)).toEqual([]);
    expect(tickets(route, { id: 7, payment_confirmation_applied: true }, {}, path)).toEqual([{ order_id: 7 }]);
    // «Addi me la pagó» ya sacó el ticket: confirmar después solo hace avanzar la orden.
    const no_money = { id: 7, payment_confirmation_applied: true, payment_collected: false };
    expect(tickets(route, no_money, {}, path)).toEqual([]);
  });
});

describe('cobros del puente: el servidor falló después de cobrar', () => {
  afterEach(() => jest.restoreAllMocks());

  const write = async (error_body: unknown) => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      access_token: 'synthetic-test-only',
      store_id: 7,
    } as never);
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify(error_body), { status: 409 }));
    const catalog = new ApiCatalogService({} as never, {} as never, {} as never);
    Object.assign(catalog, {
      entries: [
        { path: 'store/orders/:orderId/flow/pay', method: 'POST', bodySchema: [], area: 'store', domain: 'orders', requiredPermissions: [] },
      ],
    });
    const tool = createApiBridgeTools({ catalog, attachments: {} } as never).find(
      (entry) => entry.name === 'write_endpoint',
    )!;
    const args = { path: 'store/orders/7/flow/pay', method: 'POST', body: { store_payment_method_id: 4 } };
    return tool.handler!(args, {} as never);
  };

  it('avisa que el cobro quedó, sin ofrecer reintento, y manda el ticket', async () => {
    const raw = await write({ success: false, details: { payment_applied: true } });
    expect(JSON.parse(raw)).toMatchObject({
      applied: true,
      tickets_cobro: [{ order_id: 7 }],
      summary: expect.stringContaining('No lo cobres otra vez'),
    });
    expect(raw).not.toContain('NO se aplicó');
    expect(normalizeToolResult(raw, { write: true }).effect_status).toBe('applied');
  });

  it('sin la marca sigue siendo un fallo', async () => {
    const out = JSON.parse(await write({ success: false }));
    expect(out).toMatchObject({ applied: false });
    expect(out.tickets_cobro).toBeUndefined();
  });

  it('mesa o atención: la orden la dice el error', () => {
    const error = { details: { payment_applied: true, order_id: 7 } };
    const table = 'POST store/table-sessions/:id/payments/:paymentId/confirm';
    expect(failedChargeTickets(table, 'store/table-sessions/4/payments/9/confirm', {}, error)).toEqual([
      { order_id: 7, invoice: false },
    ]);
    const settle = 'POST store/service-sessions/:id/settle';
    expect(failedChargeTickets(settle, 'store/service-sessions/4/settle', {}, error)).toEqual([{ order_id: 7 }]);
  });

  it('un abono a crédito no espera factura; una venta del POS sí', () => {
    const credit = 'POST store/orders/:orderId/flow/credit-payment';
    expect(failedChargeTickets(credit, 'store/orders/7/flow/credit-payment')).toEqual([{ order_id: 7, invoice: false }]);
    expect(failedChargeTickets('POST store/payments/pos', 'store/payments/pos', { order_id: 7 })).toEqual([
      { order_id: 7, invoices_now: true },
    ]);
  });

  it('si alcanzó a despachar antes de fallar, también sale su tiquete de despacho', () => {
    const fast = 'POST store/orders/:orderId/flow/fast-track';
    const error = { details: { payment_applied: true, shipped_now: true } };
    expect(failedChargeTickets(fast, 'store/orders/7/flow/fast-track', {}, error)).toEqual([
      { order_id: 7, shipped_now: true },
    ]);
  });

  it('una mesa sin orden conocida no saca ticket', () => {
    const route = 'POST store/table-sessions/:id/payments/:paymentId/confirm';
    expect(failedChargeTickets(route, 'store/table-sessions/4/payments/9/confirm')).toEqual([]);
  });
});
