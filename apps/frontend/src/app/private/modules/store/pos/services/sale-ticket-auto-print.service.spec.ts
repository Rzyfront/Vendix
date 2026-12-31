import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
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
  let canAutoPrint: jasmine.Spy;
  let resolveAndPrint: jasmine.Spy;
  let getFiscalStatus: jasmine.Spy;
  let printFromPos: jasmine.Spy;
  let saleReady: jasmine.Spy;
  let afterPayment: jasmine.Spy;
  let toast: { show: jasmine.Spy; dismiss: jasmine.Spy; success: jasmine.Spy; warning: jasmine.Spy };
  const areas = signal<string[]>([]);
  const loyaltyOpen = signal(false);
  const afterPosSale = signal(false);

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
    getOrderById = jasmine.createSpy('getOrderById').and.returnValue(of(paidOrder()));
    canAutoPrint = jasmine.createSpy('canAutoPrint').and.resolveTo(true);
    resolveAndPrint = jasmine.createSpy('resolveAndPrint').and.resolveTo({ documents: 1, copies: 1 });
    getFiscalStatus = jasmine.createSpy('getFiscalStatus').and.returnValue(of({ state: 'pending' }));
    printFromPos = jasmine.createSpy('printFromPos').and.resolveTo(null);
    saleReady = jasmine.createSpy('saleReady').and.resolveTo();
    afterPayment = jasmine.createSpy('afterPayment').and.resolveTo();
    toast = jasmine.createSpyObj('toast', ['show', 'dismiss', 'success', 'warning']);
    toast.show.and.returnValue('t1');

    TestBed.configureTestingModule({
      providers: [
        { provide: StoreOrdersService, useValue: { getOrderById } },
        { provide: DocumentPrintService, useValue: { canAutoPrint, resolveAndPrint } },
        {
          provide: PrintGatewayClientService,
          useValue: {
            getFormatDetail: () =>
              of({ is_active: true, definition: { paper: { auto_print_after_pos_sale: afterPosSale() } } }),
          },
        },
        { provide: DispatchTicketPrintService, useValue: { printFromPos } },
        { provide: PosFiscalService, useValue: { getFiscalStatus } },
        { provide: LoyaltyCounterService, useValue: { open: loyaltyOpen, saleReady } },
        { provide: AuthFacade, useValue: { activeFiscalAreas: areas } },
        {
          provide: StoreSettingsFacade,
          useValue: {
            settings: signal({ invoicing: { pos: { auto_emit: true } } }),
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
    expect(resolveAndPrint).toHaveBeenCalledOnceWith({
      documentType: 'pos_order',
      documentId: 7,
      trigger: 'automatic',
    });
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

    it('no espera ni avisa si la tienda no imprime sola', async () => {
      canAutoPrint.and.resolveTo(false);
      await charge();
      expect(getFiscalStatus).not.toHaveBeenCalled();
      expect(resolveAndPrint).not.toHaveBeenCalled();
      expect(toast.warning).not.toHaveBeenCalled();
    });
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
