import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { AutoValidatedChargeService } from '../../../../../core/services/auto-validated-charge.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { DocumentPrintService } from '../../../../../shared/services/print/document-print.service';
import { PrintGatewayClientService } from '../../../../../shared/services/print/print-gateway-client.service';
import { DispatchTicketPrintService } from '../../dispatch-ticket/services/dispatch-ticket-print.service';
import { LoyaltyCounterService } from '../../loyalty-counter/loyalty-counter.service';
import { StoreOrdersService } from '../../orders/services/store-orders.service';
import { SplitAccountTicketService } from '../../restaurant-ops/tables/services/split-account-ticket.service';
import { FISCAL_PRINT_TIMEOUT_MESSAGE } from '../utils/fiscal-print.util';
import { PosFiscalService } from './pos-fiscal.service';
import { SaleTicketAutoPrintService } from './sale-ticket-auto-print.service';

const paidOrder = (overrides: Record<string, unknown> = {}) => ({
  id: 7,
  order_number: 'V-7',
  state: 'finished',
  channel: 'pos',
  payment_form: '1',
  delivery_type: 'dine_in',
  grand_total: '100',
  total_paid: '100',
  remaining_balance: '0',
  payments: [{ id: 1, amount: '100', state: 'succeeded' }],
  refunds: [],
  order_items: [],
  ...overrides,
});

describe('SaleTicketAutoPrintService', () => {
  let service: SaleTicketAutoPrintService;
  let getOrderById: jasmine.Spy;
  let claimSaleTicket: jasmine.Spy;
  let readAutoPrint: jasmine.Spy;
  let resolveAndPrint: jasmine.Spy;
  let getFiscalStatus: jasmine.Spy;
  let printFromPos: jasmine.Spy;
  let reprintSaleTicket: jasmine.Spy;
  let saleTicketPrinted: jasmine.Spy;
  let saleDecision: jasmine.Spy;
  let saleReady: jasmine.Spy;
  let afterPayment: jasmine.Spy;
  let toast: { show: jasmine.Spy; dismiss: jasmine.Spy; success: jasmine.Spy; warning: jasmine.Spy };
  const areas = signal<string[]>([]);
  const loyaltyOpen = signal(false);
  const afterPosSale = signal(false);
  const autoEmit = signal({ pos: true, ecommerce: false });
  const stateMode = signal<'live' | 'on_close'>('on_close');

  const load = (overrides: Record<string, unknown> = {}) =>
    getOrderById.and.returnValue(of(paidOrder(overrides)));
  /** Las pruebas corren sin zone.js: se vacían a mano las promesas encadenadas. */
  const settle = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  const tick = async (ms: number) => {
    jasmine.clock().tick(ms);
    await settle();
  };
  const charge = async (options = {}) => {
    void service.afterCharge(7, options);
    await settle();
  };

  beforeEach(() => {
    jasmine.clock().install();
    areas.set([]);
    loyaltyOpen.set(false);
    afterPosSale.set(false);
    autoEmit.set({ pos: true, ecommerce: false });
    stateMode.set('on_close');
    getOrderById = jasmine.createSpy('getOrderById').and.returnValue(of(paidOrder()));
    claimSaleTicket = jasmine.createSpy('claimSaleTicket').and.returnValue(of(true));
    readAutoPrint = jasmine.createSpy('readAutoPrint').and.resolveTo(true);
    resolveAndPrint = jasmine.createSpy('resolveAndPrint').and.resolveTo({ documents: 1, copies: 1 });
    getFiscalStatus = jasmine.createSpy('getFiscalStatus').and.returnValue(of({ state: 'pending' }));
    printFromPos = jasmine.createSpy('printFromPos').and.resolveTo(null);
    reprintSaleTicket = jasmine.createSpy('reprintSaleTicket').and.resolveTo(null);
    saleTicketPrinted = jasmine.createSpy('saleTicketPrinted').and.returnValue(false);
    saleDecision = jasmine.createSpy('saleDecision').and.returnValue(null);
    saleReady = jasmine.createSpy('saleReady').and.resolveTo();
    afterPayment = jasmine.createSpy('afterPayment').and.resolveTo();
    toast = jasmine.createSpyObj('toast', ['show', 'dismiss', 'success', 'warning']);
    toast.show.and.returnValue('t1');

    TestBed.configureTestingModule({
      providers: [
        { provide: StoreOrdersService, useValue: { getOrderById, claimSaleTicket } },
        { provide: DocumentPrintService, useValue: { readAutoPrint, resolveAndPrint } },
        {
          provide: PrintGatewayClientService,
          useValue: {
            getFormatDetail: () =>
              of({ is_active: true, definition: { paper: { auto_print_after_pos_sale: afterPosSale() } } }),
          },
        },
        { provide: DispatchTicketPrintService, useValue: { printFromPos, reprintSaleTicket, saleTicketPrinted, saleDecision } },
        { provide: PosFiscalService, useValue: { getFiscalStatus } },
        { provide: LoyaltyCounterService, useValue: { open: loyaltyOpen, saleReady } },
        { provide: AuthFacade, useValue: { activeFiscalAreas: areas, userId: signal(11) } },
        {
          provide: StoreSettingsFacade,
          useValue: {
            settings: () => ({
              dispatch: { order_state_update_mode: stateMode() },
              invoicing: {
                pos: { auto_emit: autoEmit().pos },
                ecommerce: { auto_emit: autoEmit().ecommerce },
              },
            }),
            receipts: signal(null),
          },
        },
        { provide: ToastService, useValue: toast },
        { provide: SplitAccountTicketService, useValue: { afterPayment } },
      ],
    });
    service = TestBed.inject(SaleTicketAutoPrintService);
  });

  afterEach(() => jasmine.clock().uninstall());

  it('imprime una sola vez la orden pagada por completo', async () => {
    await charge();
    await charge();
    expect(resolveAndPrint).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ documentType: 'pos_order', documentId: 7, trigger: 'automatic' }),
    );
  });

  describe('pago en línea iniciado por el personal', () => {
    const online = (state: string, balance = '100') =>
      load({
        payment_form: '2',
        total_paid: balance === '0' ? '100' : '0',
        remaining_balance: balance,
        payments: [{ id: 8, amount: '100', state }],
      });

    it('sale el ticket cuando la pasarela lo aprueba sola, una vez', async () => {
      online('pending');
      service.trackPending('7', 8);
      await tick(10_000);
      expect(resolveAndPrint).not.toHaveBeenCalled();

      online('succeeded', '0');
      await tick(10_000);
      await tick(10_000);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('una aprobación pasados 5 minutos también imprime', async () => {
      online('pending');
      service.trackPending(7, 8);
      for (let i = 0; i < 36; i++) await tick(10_000);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      online('succeeded', '0');
      await tick(10_000);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('un aviso en vivo lo adelanta; rechazado no imprime y deja de mirar', async () => {
      online('succeeded', '0');
      await service.checkPending(7);
      expect(getOrderById).not.toHaveBeenCalled();

      online('failed');
      service.trackPending(7, 8);
      await service.checkPending(7);
      online('succeeded', '0');
      await service.checkPending(7);
      await tick(10_000);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      expect(getOrderById).toHaveBeenCalledTimes(1);
    });

    it('una lectura fallida no pierde el ticket', async () => {
      getOrderById.and.returnValue(throwError(() => new Error('red')));
      service.trackPending(7, 8);
      await tick(10_000);
      online('succeeded', '0');
      await tick(10_000);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });
  });

  describe('transferencia cobrada aquí que espera al banco', () => {
    const waiting = (over: Record<string, unknown> = {}) => {
      const at = new Date().toISOString();
      load({
        state: 'pending_payment',
        total_paid: '0',
        remaining_balance: '100',
        payments: [{
          id: 9, amount: '100', state: 'pending', created_at: at, updated_at: at, collected_by_user_id: 11,
          gateway_response: { metadata: { awaiting_bank: true } }, ...over,
        }],
      });
    };
    const signal9 = async (payment_id = 9) => {
      TestBed.inject(AutoValidatedChargeService).receive({ type: 'payment.auto_validated', ticket: { order_id: 7, payment_id } });
      await settle();
    };
    const validated = async () => {
      load({ payments: [{ id: 9, amount: '100', state: 'succeeded' }] });
      await signal9();
    };

    it('no imprime al cobrar; cuando el asistente la valida sale el ticket, una vez', async () => {
      waiting();
      await charge();
      service.trackTransfer(7, { payment: { id: 9 } });
      expect(resolveAndPrint).not.toHaveBeenCalled();
      await validated();
      await validated();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('dos equipos cobran partes de la misma mesa: solo imprime el de la transferencia', async () => {
      // Este equipo cobró la otra parte, aunque sea con el mismo usuario.
      waiting();
      await charge({ invoice: false });
      await validated();
      expect(resolveAndPrint).not.toHaveBeenCalled();

      // Y si cobró otra transferencia de esa orden, espera la suya.
      service.trackTransfer(7, { payment_id: 10 });
      await signal9();
      expect(resolveAndPrint).not.toHaveBeenCalled();
    });

    it('dos transferencias validadas seguidas: imprime el equipo de la última', async () => {
      const both = (last: number) =>
        load({
          payments: [9, 10].map((id) => ({
            id, amount: '50', state: 'succeeded', paid_at: new Date(Date.now() + (id === last ? 1000 : 0)).toISOString(),
          })),
        });
      service.trackTransfer(7, { payment_id: 9 });
      both(10);
      await signal9();
      expect(resolveAndPrint).not.toHaveBeenCalled();
      service.trackTransfer(7, { payment_id: 9 });
      both(9);
      await signal9();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('con varios medios sigue el tramo pendiente, no el efectivo', async () => {
      service.trackTransfer(7, {
        payment: { id: 8, status: 'succeeded' },
        payments: [{ id: 8, status: 'succeeded' }, { id: 9, status: 'pending' }],
      });
      await validated();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('sin el id, o con la respuesta perdida, solo sigue la que cobró esta persona', async () => {
      const lost = async () => {
        void service.afterCharge(7, { uncertain: true, since: Date.now() });
        await settle();
        for (const ms of [2000, 4000, 8000]) await tick(ms);
      };
      const unknownId = async () => {
        service.trackTransfer(7);
        await settle();
      };
      for (const track of [lost, unknownId]) {
        for (const over of [
          { collected_by_user_id: 12 },
          { collected_by_user_id: null },
          { updated_at: new Date(Date.now() - 30 * 60_000).toISOString() },
        ]) {
          waiting(over);
          await track();
          await validated();
        }
      }
      expect(resolveAndPrint).not.toHaveBeenCalled();
      waiting();
      await lost();
      await validated();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });
  });

  it('un abono en línea a crédito aprobado después no espera la factura', async () => {
    areas.set(['invoicing']);
    load({ payments: [{ id: 8, amount: '100', state: 'succeeded' }] });
    service.trackPending(7, 8, { invoice: false });
    await tick(10_000);
    expect(getFiscalStatus).not.toHaveBeenCalled();
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);
  });

  it('vuelve a imprimir si se anula el pago y se cobra de nuevo', async () => {
    await charge();
    load({ payments: [{ id: 1, amount: '100', state: 'cancelled' }, { id: 2, amount: '100', state: 'succeeded' }] });
    await charge();
    expect(resolveAndPrint).toHaveBeenCalledTimes(2);
  });

  const notPaid: Array<[string, Record<string, unknown>]> = [
    ['un abono que deja saldo', { payments: [{ id: 1, amount: '40', state: 'succeeded' }], remaining_balance: '60' }],
    ['una transferencia por verificar', { payments: [{ id: 1, amount: '100', state: 'pending' }], remaining_balance: '100' }],
    ['una venta a crédito con saldo', { payment_form: '2', remaining_balance: '30' }],
    ['un cobro que no registró dinero', { payments: [], total_paid: '0', remaining_balance: '100' }],
    ['una orden cancelada', { state: 'cancelled' }],
    ['una orden con cuentas divididas', { active_financial_split_id: 3 }],
  ];
  for (const [name, overrides] of notPaid) {
    it(`no imprime con ${name}`, async () => {
      load(overrides);
      await charge();
      expect(resolveAndPrint).not.toHaveBeenCalled();
    });
  }

  it('en una orden dividida pide el ticket de la cuenta de ese pago', async () => {
    load({ active_financial_split_id: 3 });
    await charge({ paymentId: 10 });
    expect(afterPayment).toHaveBeenCalledOnceWith(7, 10);
    expect(resolveAndPrint).not.toHaveBeenCalled();
  });

  it('un abono no imprime y el cobro que completa la orden sí', async () => {
    load({ payments: [{ id: 1, amount: '40', state: 'succeeded' }], remaining_balance: '60' });
    await charge();
    load({ payments: [{ id: 1, amount: '40', state: 'succeeded' }, { id: 2, amount: '60', state: 'succeeded' }] });
    await charge();
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);
  });

  describe('cuando el pago se registra después de responder', () => {
    const unpaid = { payments: [], total_paid: '0', remaining_balance: '100' };

    it('relee la orden hasta verla pagada', async () => {
      getOrderById.and.returnValues(of(paidOrder(unpaid)), of(paidOrder()));
      await charge({ awaitPayment: true });
      expect(resolveAndPrint).not.toHaveBeenCalled();
      await tick(1000);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('si nunca queda pagada deja de leer y no imprime', async () => {
      load(unpaid);
      await charge({ awaitPayment: true });
      for (const ms of [1000, 2000, 4000, 8000, 15_000, 30_000, 60_000]) await tick(ms);
      expect(getOrderById).toHaveBeenCalledTimes(7);
      expect(resolveAndPrint).not.toHaveBeenCalled();
    });
  });

  describe('mesa pagada cuyo cierre falló: la orden sigue en borrador', () => {
    const pauses = [1000, 2000, 4000, 8000, 15_000, 30_000];

    it('espera a que se cierre y saca el ticket', async () => {
      load({ state: 'draft' });
      await charge({ invoice: false });
      await tick(1000);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      load();
      await tick(2000);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
      expect(toast.show).not.toHaveBeenCalled();
    });

    it('si no se cierra a tiempo, avisa y deja imprimirlo', async () => {
      load({ state: 'draft' });
      await charge({ invoice: false });
      for (const ms of pauses) await tick(ms);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      const { description, action } = toast.show.calls.mostRecent().args[0];
      expect(description).toContain('la orden aún no se cierra');
      action.onClick();
      expect(resolveAndPrint).toHaveBeenCalledOnceWith(jasmine.objectContaining({ trigger: 'explicit' }));
    });

    it('un abono en una mesa abierta no espera ni avisa', async () => {
      load({ state: 'draft', payments: [{ id: 1, amount: '40', state: 'succeeded' }], remaining_balance: '60' });
      await charge({ invoice: false });
      expect(getOrderById).toHaveBeenCalledTimes(1);
      expect(toast.show).not.toHaveBeenCalled();
    });
  });

  it('Wompi con la respuesta perdida: si el cliente aprueba después, sale el ticket', async () => {
    const online = (state: string, type = 'wompi') => ({
      id: 8,
      amount: '100',
      state,
      created_at: new Date().toISOString(),
      collected_by_user_id: 11,
      store_payment_method: { id: 1, system_payment_method: { type, display_name: type } },
    });
    const waiting = { total_paid: '0', remaining_balance: '100' };
    load({ ...waiting, payments: [online('pending')] });
    await charge({ uncertain: true, since: Date.now() });
    for (const ms of [2000, 4000, 8000]) await tick(ms);
    expect(resolveAndPrint).not.toHaveBeenCalled();
    load({ payments: [online('succeeded')] });
    await tick(10_000);
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);
  });

  it('Wompi con la respuesta perdida: no sigue el pago que el cliente inició solo', async () => {
    const payment = (state: string) => ({
      id: 8, amount: '100', state, created_at: new Date().toISOString(), collected_by_user_id: null,
      store_payment_method: { id: 1, system_payment_method: { type: 'wompi', display_name: 'Wompi' } },
    });
    load({ total_paid: '0', remaining_balance: '100', payments: [payment('pending')] });
    await charge({ uncertain: true, since: Date.now() });
    for (const ms of [2000, 4000, 8000]) await tick(ms);
    load({ payments: [payment('succeeded')] });
    await tick(10_000);
    expect(resolveAndPrint).not.toHaveBeenCalled();
  });

  describe('dos equipos ven aprobado el mismo pago', () => {
    /** El servidor ya le dio el ticket a otro equipo. */
    const takenElsewhere = () => claimSaleTicket.and.returnValue(of(false));

    it('«Verificar pago» cuando el otro ya lo sacó: no imprime, y ofrece reimprimir', async () => {
      takenElsewhere();
      await charge({ invoice: false });
      expect(claimSaleTicket).toHaveBeenCalledOnceWith(7, '1|', undefined);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      const notice = toast.show.calls.mostRecent().args[0];
      expect(notice.description).toContain('Otro equipo ya sacó el ticket');
      notice.action.onClick();
      await settle();
      expect(resolveAndPrint).toHaveBeenCalledOnceWith(jasmine.objectContaining({ trigger: 'explicit' }));
    });

    it('el equipo que seguía el pago no imprime ni avisa', async () => {
      takenElsewhere();
      load({ payments: [{ id: 8, amount: '100', state: 'succeeded' }] });
      service.trackPending(7, 8);
      await tick(10_000);
      expect(claimSaleTicket).toHaveBeenCalledTimes(1);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      expect(toast.show).not.toHaveBeenCalled();
    });

    it('si el otro cobró el resto después, el ticket es suyo', async () => {
      const at = (ms: number) => new Date(Date.now() + ms).toISOString();
      load({
        payments: [
          { id: 8, amount: '50', state: 'succeeded', paid_at: at(0) },
          { id: 9, amount: '50', state: 'succeeded', paid_at: at(1000) },
        ],
      });
      service.trackPending(7, 8);
      await tick(10_000);
      expect(claimSaleTicket).not.toHaveBeenCalled();
      expect(resolveAndPrint).not.toHaveBeenCalled();
    });

    it('si el servidor falla o no responde, el ticket sale', async () => {
      claimSaleTicket.and.returnValue(throwError(() => new Error('red')));
      await charge();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);

      claimSaleTicket.and.returnValue(new Subject());
      load({ payments: [{ id: 2, amount: '100', state: 'succeeded' }] });
      await charge();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
      await tick(5_000);
      expect(resolveAndPrint).toHaveBeenCalledTimes(2);
    });

    it('con la impresión automática apagada no aparta el ticket', async () => {
      readAutoPrint.and.resolveTo(false);
      await charge();
      expect(claimSaleTicket).not.toHaveBeenCalled();
    });
  });

  it('pedir otra vez el ticket de un cobro ya atendido espera a que termine de salir', async () => {
    let finish!: () => void;
    resolveAndPrint.and.returnValue(new Promise<void>((resolve) => (finish = resolve)));
    await charge();
    let released = false;
    void service.afterCharge(7).then(() => (released = true));
    await settle();
    expect(released).toBeFalse();
    finish();
    await settle();
    expect(released).toBeTrue();
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);
  });

  it('varios cobros seguidos imprimen de a uno', async () => {
    let finishFirst!: () => void;
    getOrderById.and.callFake((id: string) => of(paidOrder({ id: Number(id) })));
    resolveAndPrint.and.returnValues(new Promise<void>((done) => (finishFirst = done)), Promise.resolve());
    void service.afterCharge(7);
    void service.afterCharge(8);
    await settle();
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    finishFirst();
    await settle();
    expect(resolveAndPrint).toHaveBeenCalledTimes(2);
  });

  it('con el ajuste apagado no consulta el formato ni avisa de una falla', async () => {
    readAutoPrint.and.resolveTo(false);
    resolveAndPrint.and.rejectWith(new Error('sin red'));
    await charge();
    expect(resolveAndPrint).not.toHaveBeenCalled();
    expect(toast.show).not.toHaveBeenCalled();
  });

  it('espera los sellos del cliente antes de imprimir', async () => {
    loyaltyOpen.set(true);
    load({ customer_id: 5 });
    await charge();
    expect(saleReady).toHaveBeenCalledBefore(resolveAndPrint);
  });

  describe('con factura electrónica automática', () => {
    beforeEach(() => areas.set(['invoicing']));

    it('imprime cuando la factura queda emitida', async () => {
      getFiscalStatus.and.returnValues(of({ state: 'pending' }), of({ state: 'issued', invoice_number: 'FE-1' }));
      await charge();
      expect(resolveAndPrint).not.toHaveBeenCalled();
      await tick(1500);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
      expect(toast.success).toHaveBeenCalledWith('Factura FE-1 aceptada por la DIAN');
      await tick(10_000);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('imprime a los 10 segundos si la DIAN no responde', async () => {
      await charge();
      await tick(9_999);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      await tick(1);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
      expect(toast.warning).toHaveBeenCalledWith(FISCAL_PRINT_TIMEOUT_MESSAGE);
    });

    it('imprime el comprobante si la factura falla', async () => {
      getFiscalStatus.and.returnValue(of({ state: 'failed', message: 'Falta el NIT' }));
      await charge();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
      expect(toast.warning.calls.mostRecent().args[0]).toContain('Falta el NIT');
    });

    describe('carril de la orden', () => {
      const waits: Array<[string, boolean, Record<string, unknown>, { pos: boolean; ecommerce: boolean }]> = [
        ['pedido en línea entregado', true, { channel: 'ecommerce', delivery_type: 'home_delivery', state: 'delivered' }, { pos: false, ecommerce: true }],
        ['pedido en línea con solo el mostrador encendido', false, { channel: 'ecommerce', delivery_type: 'home_delivery', state: 'delivered' }, { pos: true, ecommerce: false }],
        ['pedido en línea sin entregar', false, { channel: 'ecommerce', delivery_type: 'pickup', state: 'processing' }, { pos: true, ecommerce: true }],
        ['reserva de alquiler en línea', true, { channel: 'ecommerce', delivery_type: 'other', state: 'processing', bookings: [{ id: 1 }] }, { pos: false, ecommerce: true }],
        ['domicilio de la caja sin entregar', false, { delivery_type: 'home_delivery', state: 'processing' }, { pos: true, ecommerce: true }],
        ['domicilio de la caja entregado', true, { delivery_type: 'home_delivery', state: 'delivered' }, { pos: true, ecommerce: false }],
        ['mesa abierta por QR', true, { channel: 'ecommerce', delivery_type: 'dine_in' }, { pos: true, ecommerce: false }],
        ['WhatsApp registrado por la tienda', true, { channel: 'whatsapp', created_by_user_id: 3, delivery_type: 'pickup' }, { pos: true, ecommerce: false }],
      ];
      for (const [name, wait, order, flags] of waits) {
        it(`${wait ? 'espera la factura' : 'no espera factura'}: ${name}`, async () => {
          autoEmit.set(flags);
          load(order);
          await charge();
          expect(getFiscalStatus).toHaveBeenCalledTimes(wait ? 1 : 0);
          expect(resolveAndPrint).toHaveBeenCalledTimes(wait ? 0 : 1);
        });
      }

      it('sin emisión en el mostrador manda el ajuste del ticket', async () => {
        autoEmit.set({ pos: false, ecommerce: true });
        load({ channel: 'ecommerce', delivery_type: 'home_delivery', state: 'delivered' });
        getFiscalStatus.and.returnValue(of({ state: 'issued', invoice_number: 'FE-2' }));
        await charge();
        expect(resolveAndPrint.calls.mostRecent().args[0].autoPrintFormat).toBe('pos_sale_ticket');
      });
    });

    it('no espera ni avisa si la tienda no imprime sola', async () => {
      readAutoPrint.and.resolveTo(false);
      await charge();
      expect(getFiscalStatus).not.toHaveBeenCalled();
      expect(resolveAndPrint).not.toHaveBeenCalled();
      expect(toast.warning).not.toHaveBeenCalled();
    });
  });

  describe('cobro en ruta de un domicilio que factura al entregarse', () => {
    const shipped = { channel: 'ecommerce', delivery_type: 'home_delivery', state: 'shipped' };
    beforeEach(() => {
      areas.set(['invoicing']);
      autoEmit.set({ pos: false, ecommerce: true });
      load(shipped);
    });

    it('en «al instante» espera la entrega y su factura antes de imprimir', async () => {
      stateMode.set('live');
      await charge({ route: 'settle' });
      expect(resolveAndPrint).not.toHaveBeenCalled();

      load({ ...shipped, state: 'delivered' });
      getFiscalStatus.and.returnValue(of({ state: 'issued', invoice_number: 'FE-1' }));
      await tick(1000);
      expect(getFiscalStatus).toHaveBeenCalled();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('si nunca queda entregada imprime a los 15 segundos', async () => {
      await charge({ route: 'close' });
      for (const ms of [1000, 2000, 4000]) await tick(ms);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      await tick(8000);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('en «al cerrar la ruta», liquidar una parada no espera', async () => {
      await charge({ route: 'settle' });
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
      expect(getOrderById).toHaveBeenCalledTimes(1);
    });
  });

  it('un cobro que no emite factura no la espera ni avisa', async () => {
    areas.set(['invoicing']);
    await charge({ invoice: false });
    expect(getFiscalStatus).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);
  });

  it('si no se puede leer el ajuste ofrece reintentar, y el reintento imprime', async () => {
    readAutoPrint.and.rejectWith(new Error('sin red'));
    await charge();
    expect(resolveAndPrint).not.toHaveBeenCalled();
    expect(toast.show).toHaveBeenCalledTimes(1);

    readAutoPrint.and.resolveTo(true);
    toast.show.calls.mostRecent().args[0].action.onClick();
    await settle();
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);
  });

  it('un ticket que no termina no retiene el tiquete de despacho', async () => {
    afterPosSale.set(true);
    load({ delivery_type: 'home_delivery', state: 'processing' });
    resolveAndPrint.and.returnValue(new Promise(() => undefined));
    await charge();
    expect(printFromPos).not.toHaveBeenCalled();
    await tick(30_000);
    expect(printFromPos).toHaveBeenCalledTimes(1);
  });

  it('«Reimprimir» el tiquete de despacho lo cuenta como el de la venta', async () => {
    afterPosSale.set(true);
    load({ delivery_type: 'home_delivery', state: 'processing' });
    printFromPos.and.rejectWith(new Error('sin impresora'));
    await charge();
    toast.show.calls.mostRecent().args[0].action.onClick();
    await settle();
    expect(reprintSaleTicket).toHaveBeenCalledTimes(1);
  });

  it('si la impresión falla ofrece reimprimir y no lanza', async () => {
    resolveAndPrint.and.rejectWith(new Error('sin impresora'));
    await charge();
    expect(toast.show).toHaveBeenCalledTimes(1);
    resolveAndPrint.and.resolveTo({ documents: 1, copies: 1 });
    toast.show.calls.mostRecent().args[0].action.onClick();
    await settle();
    expect(resolveAndPrint.calls.mostRecent().args[0].trigger).toBe('explicit');
    expect(toast.dismiss).toHaveBeenCalledWith('t1');
  });

  it('si no puede leer la orden no imprime sola y ofrece reimprimir', async () => {
    getOrderById.and.returnValue(throwError(() => new Error('red')));
    await charge();
    expect(resolveAndPrint).not.toHaveBeenCalled();
    expect(toast.show).toHaveBeenCalledTimes(1);

    // «Reimprimir» vuelve a aplicar la regla: un abono con saldo no imprime.
    load({ payments: [{ id: 1, amount: '40', state: 'succeeded' }], remaining_balance: '60' });
    toast.show.calls.mostRecent().args[0].action.onClick();
    await settle();
    expect(getOrderById).toHaveBeenCalledTimes(2);
    expect(resolveAndPrint).not.toHaveBeenCalled();
  });

  it('un cobro que falló: imprime si la orden quedó pagada y no dice que se cobró si no se sabe', async () => {
    load({ total_paid: '0', remaining_balance: '100', payments: [] });
    await charge({ uncertain: true });
    expect(resolveAndPrint).not.toHaveBeenCalled();
    expect(toast.show).not.toHaveBeenCalled();

    getOrderById.and.returnValue(throwError(() => new Error('sin red')));
    await charge({ uncertain: true });
    expect(toast.show).not.toHaveBeenCalled();
    for (const pause of [2000, 4000, 8000]) await tick(pause);
    expect(toast.show.calls.mostRecent().args[0].description).toContain('No se pudo revisar');

    load();
    await charge({ uncertain: true });
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);
  });

  const unpaid = { total_paid: '0', remaining_balance: '100', payments: [] };

  it('un cobro sin respuesta que el servidor termina después saca el ticket una vez', async () => {
    load(unpaid);
    await charge({ uncertain: true });
    expect(resolveAndPrint).not.toHaveBeenCalled();
    load();
    await tick(2000);
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    await tick(15_000);
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);
  });

  it('la red sigue caída al releer: no se rinde y el ticket sale cuando vuelve', async () => {
    getOrderById.and.returnValue(throwError(() => new Error('sin red')));
    await charge({ uncertain: true });
    await tick(2000);
    load();
    await tick(4000);
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    expect(toast.show).not.toHaveBeenCalled();
  });

  describe('la orden ya estaba pagada antes de este cobro (la cobró otro equipo)', () => {
    const paidAt = (minutesAgo: number) =>
      load({
        payments: [{ id: 1, amount: '100', state: 'succeeded', paid_at: new Date(Date.now() - minutesAgo * 60_000).toISOString() }],
      });

    it('no repite el ticket: avisa y deja reimprimirlo', async () => {
      paidAt(10);
      await charge({ uncertain: true, since: Date.now() });
      expect(resolveAndPrint).not.toHaveBeenCalled();
      const { description, action } = toast.show.calls.mostRecent().args[0];
      expect(description).toContain('ya estaba pagada');
      action.onClick();
      await settle();
      expect(resolveAndPrint.calls.mostRecent().args[0].trigger).toBe('explicit');
    });

    it('«Addi me la pagó» cuenta desde la respuesta, no desde que Addi aprobó', async () => {
      load({
        payments: [
          {
            id: 1,
            amount: '100',
            state: 'succeeded',
            paid_at: new Date(Date.now() - 60 * 60_000).toISOString(),
            gateway_response: { late_return: { status: 'kept', at: new Date().toISOString() } },
          },
        ],
      });
      await charge({ uncertain: true, since: Date.now() });
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('con el ajuste apagado tampoco avisa', async () => {
      readAutoPrint.and.resolveTo(false);
      paidAt(10);
      await charge({ uncertain: true, since: Date.now() });
      expect(toast.show).not.toHaveBeenCalled();
    });

    it('si el pago es de este intento, imprime', async () => {
      paidAt(0);
      await charge({ uncertain: true, since: Date.now() });
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
      expect(toast.show).not.toHaveBeenCalled();
    });
  });

  describe('recoverLostCharge — cobro que imprime la confirmación del POS', () => {
    const attempt = () => {
      const charge$ = new Subject<object>();
      charge$.pipe(service.recoverLostCharge(7, { invoicesNow: true })).subscribe({ error: () => undefined });
      return charge$;
    };

    it('si se pierde la respuesta y la orden quedó pagada, saca el ticket', async () => {
      attempt().error({ cause: { status: 0 } });
      await settle();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('un cobro que respondió, un rechazo o un aviso de la pantalla no lo sacan', async () => {
      attempt().next({ success: true });
      attempt().error({ cause: { status: 409 } });
      attempt().error(Object.assign(new Error('Actualiza la orden'), { cause: new Error('Actualiza la orden') }));
      await settle();
      expect(getOrderById).not.toHaveBeenCalled();
    });

    it('si el reintento cobra, solo imprime la confirmación', async () => {
      load(unpaid);
      attempt().error({ status: 504 });
      await settle();
      const retry$ = attempt();
      load();
      retry$.next({ success: true });
      await tick(15_000);
      expect(resolveAndPrint).not.toHaveBeenCalled();
    });

    /** El primer intento se pierde y la red no vuelve: queda el aviso. */
    const lostWithNotice = async () => {
      getOrderById.and.returnValue(throwError(() => new Error('sin red')));
      attempt().error({ status: 0 });
      await settle();
      for (const pause of [2000, 4000, 8000]) await tick(pause);
      expect(toast.show).toHaveBeenCalledTimes(1);
    };

    it('el reintento quita el aviso del intento anterior: tocarlo sacaría otro ticket', async () => {
      await lostWithNotice();
      const retry$ = attempt();
      expect(toast.dismiss).toHaveBeenCalledOnceWith('t1');
      load();
      retry$.next({ success: true });
      await tick(15_000);
      expect(resolveAndPrint).not.toHaveBeenCalled();
    });

    it('con el aviso en pantalla, un reintento rechazado porque ya estaba cobrada saca el ticket', async () => {
      await lostWithNotice();
      const retry$ = attempt();
      load();
      retry$.error({ status: 409 });
      await settle();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('si el reintento se rechaza porque ya estaba cobrada, sale el ticket', async () => {
      load(unpaid);
      attempt().error({ status: 504 });
      await settle();
      const retry$ = attempt();
      load();
      retry$.error({ status: 409 });
      await settle();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });
  });

  it('respuesta perdida, ticket impreso y reintento con éxito: la confirmación sabe que ya salió', async () => {
    const lost$ = new Subject<object>();
    lost$.pipe(service.recoverLostCharge(7)).subscribe({ error: () => undefined });
    expect(service.attended(7)).toBeFalse();
    expect(await service.alreadyPrinted(7)).toBeNull();
    lost$.error({ status: 504 });
    await settle();
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);

    const retry$ = new Subject<object>();
    retry$.pipe(service.recoverLostCharge(7)).subscribe();
    retry$.next({ success: true });
    expect(service.attended('7')).toBeTrue();
    expect(await service.alreadyPrinted('7')).toEqual({ dispatched: false });
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);

    // Anulado y cobrado otra vez: ese pago nuevo sí lleva ticket.
    load({ payments: [{ id: 2, amount: '100', state: 'succeeded' }] });
    expect(await service.alreadyPrinted(7)).toBeNull();
  });

  describe('recoverCharge — cobro que falló y pudo quedar hecho', () => {
    const lost = { status: 504 };
    const recover = async (error: unknown, source: any, options = {}) => {
      void service.recoverCharge(error, source, options);
      await settle();
    };

    it('saca el ticket si la orden quedó pagada, también si el servidor avisa que cobró', async () => {
      await recover(lost, 7);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
      load({ payments: [{ id: 2, amount: '100', state: 'succeeded' }] });
      await recover({ status: 409, error: { details: { payment_applied: true } } }, 7);
      expect(resolveAndPrint).toHaveBeenCalledTimes(2);
    });

    it('un rechazo o una petición que no salió no revisan nada', async () => {
      const source = jasmine.createSpy('source').and.returnValue(of({ orderIds: [7] }));
      await recover({ status: 422 }, source);
      await recover(new Error('Elige un medio de pago'), source);
      expect(source).not.toHaveBeenCalled();
      expect(getOrderById).not.toHaveBeenCalled();
    });

    it('busca la orden hasta que aparece', async () => {
      const source = jasmine.createSpy('source').and.returnValues(of(null), of({ orderIds: [null] }), of({ orderIds: [7] }));
      await recover(lost, source);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      await tick(2000);
      await tick(4000);
      expect(source).toHaveBeenCalledTimes(3);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('manda cuándo se cerró la cuenta, no cuándo se recibió el pago', async () => {
      const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
      load({ payments: [{ id: 1, amount: '100', state: 'succeeded', paid_at: minutesAgo(600) }] });
      // Otro equipo la cerró antes, o el reloj de este está adelantado: se ofrece, no se calla.
      await recover(lost, () => of({ orderIds: [7], doneAt: minutesAgo(10) }), { since: Date.now() });
      for (const pause of [2000, 4000, 8000]) await tick(pause);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      expect(toast.show).toHaveBeenCalledTimes(1);
      await recover(lost, () => of({ orderIds: [7], doneAt: minutesAgo(0) }), { since: Date.now() });
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });

    it('si la cuenta aún trae la fecha del abono anterior, la vuelve a leer y saca el ticket', async () => {
      const at = (minutes: number) => ({ orderIds: [7], doneAt: new Date(Date.now() - minutes * 60_000).toISOString() });
      const source = jasmine.createSpy('source').and.returnValues(of(at(600)), of(at(0)));
      await recover(lost, source, { invoice: false, since: Date.now() });
      expect(toast.show).not.toHaveBeenCalled();
      await tick(2000);
      expect(source).toHaveBeenCalledTimes(2);
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
      expect(toast.show).not.toHaveBeenCalled();
    });

    it('si nunca se cobró, no imprime ni avisa', async () => {
      await recover(lost, () => of(null));
      for (const pause of [2000, 4000, 8000]) await tick(pause);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      expect(toast.show).not.toHaveBeenCalled();
    });

    it('si no se puede leer, ofrece reintentar', async () => {
      await recover(lost, () => throwError(() => new Error('sin red')));
      for (const pause of [2000, 4000, 8000]) await tick(pause);
      expect(toast.show).toHaveBeenCalledTimes(1);
      expect(resolveAndPrint).not.toHaveBeenCalled();
    });

    it('al completar o cerrar, solo imprime el anticipo que recibió el personal', async () => {
      const deposit = (service_deposit?: object) =>
        load({ payments: [{ id: 1, amount: '100', state: 'succeeded', gateway_response: service_deposit && { service_deposit } }] });
      deposit();
      await recover(lost, 7, { deskDeposit: true });
      deposit({ collected_online: true });
      await recover(lost, 7, { deskDeposit: true });
      expect(resolveAndPrint).not.toHaveBeenCalled();
      deposit({ collected_online: false });
      await recover(lost, 7, { deskDeposit: true });
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
    });
  });

  it('un domicilio cobrado como venta del POS espera la factura; al cobrarlo después no', async () => {
    areas.set(['invoicing']);
    load({ delivery_type: 'home_delivery', state: 'processing' });
    await charge({ invoicesNow: true });
    expect(resolveAndPrint).not.toHaveBeenCalled();
    getFiscalStatus.and.returnValue(of({ state: 'issued', invoice_number: 'FE-1' }));
    await tick(1500);
    expect(resolveAndPrint).toHaveBeenCalledTimes(1);

    getFiscalStatus.calls.reset();
    load({ delivery_type: 'home_delivery', state: 'processing', payments: [{ id: 9, amount: '100', state: 'succeeded' }] });
    await charge();
    expect(getFiscalStatus).not.toHaveBeenCalled();
    expect(resolveAndPrint).toHaveBeenCalledTimes(2);
  });

  it('en un lote, el tope de cada impresión cuenta desde su turno', async () => {
    const never = () => new Promise<void>(() => undefined);
    const third = jasmine.createSpy('tercera').and.resolveTo();
    void service.enqueue(never);
    void service.enqueue(never);
    void service.enqueue(third);
    await settle();
    await tick(30_000);
    expect(third).not.toHaveBeenCalled();
    await tick(30_000);
    expect(third).toHaveBeenCalledTimes(1);
  });

  describe('tiquete de despacho', () => {
    beforeEach(() => load({ delivery_type: 'home_delivery', state: 'processing' }));

    it('sale después del ticket si la tienda lo imprime al vender', async () => {
      afterPosSale.set(true);
      await charge();
      expect(printFromPos).toHaveBeenCalledTimes(1);
      expect(resolveAndPrint).toHaveBeenCalledBefore(printFromPos);
      expect(printFromPos.calls.mostRecent().args[1].origin).toBe('sale_completed');
    });

    it('si el mismo cobro despachó la orden, sale detrás del ticket; si ya estaba despachada, no', async () => {
      afterPosSale.set(true);
      const shipped = (id: number) =>
        load({ delivery_type: 'home_delivery', state: 'shipped', payments: [{ id, amount: '100', state: 'succeeded' }] });
      shipped(1);
      await charge({ shippedNow: true });
      expect(resolveAndPrint).toHaveBeenCalledBefore(printFromPos);
      expect(printFromPos).toHaveBeenCalledTimes(1);
      shipped(2);
      await charge();
      expect(printFromPos).toHaveBeenCalledTimes(1);
    });

    it('«Al vender» y cobrada y despachada de una vez: sale detrás del ticket', async () => {
      saleDecision.and.returnValue(true);
      load({ delivery_type: 'home_delivery', state: 'finished', channel: 'pos' });
      await charge({ shippedNow: true });
      expect(resolveAndPrint).toHaveBeenCalledBefore(printFromPos);
      expect(printFromPos).toHaveBeenCalledTimes(1);
    });

    it('«Al vender»: guardado en el POS o pedido web, al cobrarlo desde el detalle sale', async () => {
      saleDecision.and.returnValue(true);
      load({ delivery_type: 'home_delivery', state: 'processing', channel: 'pos' });
      await charge();
      expect(printFromPos).toHaveBeenCalledTimes(1);
      load({
        delivery_type: 'home_delivery', state: 'processing', channel: 'ecommerce',
        payments: [{ id: 9, amount: '100', state: 'succeeded' }],
      });
      await charge();
      expect(printFromPos).toHaveBeenCalledTimes(2);
    });

    it('contra entrega desde el detalle: «Al vender» saca solo el tiquete, sin ticket de venta', async () => {
      const unpaid = {
        delivery_type: 'home_delivery', state: 'pending_payment', total_paid: '0', remaining_balance: '100',
        payments: [{ id: 1, amount: '100', state: 'pending' }],
      };
      load(unpaid);
      saleDecision.and.returnValue(true);
      await charge();
      expect(printFromPos).not.toHaveBeenCalled();
      await charge({ cashOnDelivery: true });
      expect(printFromPos).toHaveBeenCalledTimes(1);
      expect(resolveAndPrint).not.toHaveBeenCalled();
      for (const decision of [false, null]) {
        saleDecision.and.returnValue(decision);
        await charge({ cashOnDelivery: true });
      }
      expect(printFromPos).toHaveBeenCalledTimes(1);
    });

    it('no se repite si ya salió al guardar el envío', async () => {
      afterPosSale.set(true);
      saleTicketPrinted.and.returnValue(true);
      await charge();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
      expect(printFromPos).not.toHaveBeenCalled();
    });

    it('si la tienda eligió no imprimirlo al vender, no sale aunque la casilla esté encendida', async () => {
      afterPosSale.set(true);
      saleDecision.and.returnValue(false);
      load({ channel: 'ecommerce', delivery_type: 'home_delivery', state: 'processing' });
      await charge();
      expect(resolveAndPrint).toHaveBeenCalledTimes(1);
      expect(printFromPos).not.toHaveBeenCalled();
    });

    it('no sale si la tienda no lo imprime al vender o si la pantalla ya lo hace', async () => {
      await charge();
      expect(printFromPos).not.toHaveBeenCalled();
      afterPosSale.set(true);
      load({ delivery_type: 'home_delivery', state: 'processing', payments: [{ id: 9, amount: '100', state: 'succeeded' }] });
      await charge({ dispatch: false });
      expect(printFromPos).not.toHaveBeenCalled();
    });
  });
});
