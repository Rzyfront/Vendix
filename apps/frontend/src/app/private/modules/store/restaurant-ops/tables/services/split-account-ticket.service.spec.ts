import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DocumentPrintService } from '../../../../../../shared/services/print';
import { PrintGatewayClientService } from '../../../../../../shared/services/print/print-gateway-client.service';
import { PosTicketService } from '../../../pos/services/pos-ticket.service';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';
import type { SplitFinancialAccount } from '../interfaces';
import { SplitAccountTicketService } from './split-account-ticket.service';
import { TablesService } from './tables.service';

const account = (patch: Partial<SplitFinancialAccount> = {}): SplitFinancialAccount => ({
  id: 902,
  ordinal: 1,
  role: 'payable',
  label: 'Cuenta 1',
  customer_id: null,
  customer_alias: null,
  payer: { customer_id: null, customer_alias: null },
  subtotal_amount: '4000.00',
  discount_amount: '0.00',
  tax_amount: '0.00',
  shipping_cost: '0.00',
  tip_amount: '0.00',
  grand_total: '4000.00',
  paid_snapshot: '0.00',
  total_paid: '4000.00',
  reserved_amount: '0.00',
  remaining_balance: '0.00',
  available_to_pay: '0.00',
  payment_state: 'paid',
  invoice_id: null,
  invoice: null,
  lines: [],
  payments: [
    {
      id: 11,
      amount: '4000.00',
      state: 'succeeded',
      payment_method_name: 'Efectivo',
      created_at: null,
      can_confirm: false,
      next_action: null,
    },
  ],
  ...patch,
});

describe('SplitAccountTicketService', () => {
  let service: SplitAccountTicketService;
  let printer: jasmine.SpyObj<DocumentPrintService>;
  let saleTicket: jasmine.SpyObj<SaleTicketAutoPrintService>;
  let tables: jasmine.SpyObj<TablesService>;

  beforeEach(() => {
    printer = jasmine.createSpyObj('DocumentPrintService', ['print', 'readAutoPrint']);
    printer.readAutoPrint.and.resolveTo(true);
    printer.print.and.resolveTo(undefined as never);
    saleTicket = jasmine.createSpyObj('SaleTicketAutoPrintService', ['offer', 'enqueue', 'offerUncertain', 'claim']);
    saleTicket.claim.and.resolveTo(true);
    saleTicket.enqueue.and.callFake((job) => job());
    tables = jasmine.createSpyObj('TablesService', ['getFinancialSplit']);
    const tickets = jasmine.createSpyObj('PosTicketService', ['generateTicketHTML']);
    tickets.generateTicketHTML.and.resolveTo('<p>ticket</p>');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: DocumentPrintService, useValue: printer },
        { provide: SaleTicketAutoPrintService, useValue: saleTicket },
        { provide: TablesService, useValue: tables },
        { provide: PosTicketService, useValue: tickets },
        { provide: PrintGatewayClientService, useValue: { getFormatDetail: () => of({ printed_rnt: null }) } },
        { provide: AuthFacade, useValue: { getCurrentUser: () => null } },
      ],
    });
    service = TestBed.inject(SplitAccountTicketService);
  });

  it('cuenta pagada imprime una vez; repetida no imprime de nuevo', async () => {
    await service.afterCharge(41, account());
    await service.afterCharge(41, account());
    expect(printer.readAutoPrint).toHaveBeenCalledWith('pos_sale_ticket');
    expect(printer.print).toHaveBeenCalledTimes(1);
  });

  it('si otro equipo ya sacó el ticket de la cuenta, no lo repite y ofrece reimprimir', async () => {
    saleTicket.claim.and.resolveTo(false);
    await service.afterCharge(41, account());
    expect(saleTicket.claim).toHaveBeenCalledOnceWith(41, '11', 902);
    expect(printer.print).not.toHaveBeenCalled();
    await saleTicket.offer.calls.mostRecent().args[2]();
    expect(printer.print).toHaveBeenCalledTimes(1);
  });

  it('el ticket automático entra a la fila común de impresión', async () => {
    saleTicket.enqueue.and.returnValue(new Promise(() => undefined));
    void service.afterCharge(41, account());
    await new Promise((resolve) => setTimeout(resolve));
    expect(saleTicket.enqueue).toHaveBeenCalledTimes(1);
    expect(printer.print).not.toHaveBeenCalled();
  });

  it('con saldo pendiente, o con los pagos previos a la división, no imprime', async () => {
    await service.afterCharge(41, account({ payment_state: 'partial', remaining_balance: '1000.00' }));
    await service.afterCharge(41, account({ role: 'paid_original' }));
    expect(printer.print).not.toHaveBeenCalled();
  });

  it('con la impresión automática apagada no imprime', async () => {
    printer.readAutoPrint.and.resolveTo(false);
    await service.afterCharge(41, account());
    expect(printer.print).not.toHaveBeenCalled();
  });

  it('si la impresión falla no lanza y ofrece reimprimir', async () => {
    printer.print.and.rejectWith(new Error('sin impresora'));
    await expectAsync(service.afterCharge(41, account())).toBeResolved();
    expect(saleTicket.offer).toHaveBeenCalledTimes(1);

    printer.print.and.resolveTo(undefined as never);
    await saleTicket.offer.calls.mostRecent().args[2]();
    expect(printer.print).toHaveBeenCalledTimes(2);
  });

  it('si no se puede leer el ajuste o la división, ofrece reintentar', async () => {
    printer.readAutoPrint.and.rejectWith(new Error('sin red'));
    await service.afterCharge(41, account());
    expect(printer.print).not.toHaveBeenCalled();
    printer.readAutoPrint.and.resolveTo(true);
    await saleTicket.offer.calls.mostRecent().args[2]();
    expect(printer.print).toHaveBeenCalledTimes(1);

    tables.getFinancialSplit.and.returnValue(throwError(() => new Error('sin red')));
    await service.afterPayment(42, 11);
    expect(saleTicket.offer).toHaveBeenCalledTimes(2);
  });

  it('un pago confirmado fuera del panel imprime la cuenta que lo contiene', async () => {
    tables.getFinancialSplit.and.returnValue(of({ accounts: [account()] } as never));
    await service.afterPayment(41);
    expect(tables.getFinancialSplit).not.toHaveBeenCalled();
    await service.afterPayment(41, 11);
    expect(printer.print).toHaveBeenCalledTimes(1);
  });

  it('el ticket automático viaja como automático; el del botón no', async () => {
    await service.afterCharge(41, account());
    expect(printer.print.calls.mostRecent().args[0].trigger).toBe('automatic');
    await service.print(41, account());
    expect(printer.print.calls.mostRecent().args[0].trigger).toBe('explicit');
  });

  const wompi = (state: string): SplitFinancialAccount => {
    const base = account();
    return state === 'succeeded'
      ? base
      : account({ payment_state: 'pending', payments: [{ ...base.payments[0], state }] });
  };
  const settled = () => new Promise((resolve) => setTimeout(resolve));

  it('un pago propio por confirmar imprime al quedar recibido, una vez', async () => {
    service.trackPending(41, 11);
    service.settlePending(41, [wompi('pending')]);
    service.settlePending(99, [wompi('succeeded')]);
    await settled();
    expect(printer.print).not.toHaveBeenCalled();
    service.settlePending(41, [wompi('succeeded')]);
    service.settlePending(41, [wompi('succeeded')]);
    await settled();
    expect(printer.print).toHaveBeenCalledTimes(1);
  });

  it('no imprime pagos ajenos o ya pagados, y olvida el rechazado', async () => {
    service.settlePending(41, [account()]);
    service.trackPending(41, 11);
    service.settlePending(41, [wompi('failed')]);
    service.settlePending(41, [wompi('succeeded')]);
    await settled();
    expect(printer.print).not.toHaveBeenCalled();
  });

  it('con el panel cerrado, el sondeo imprime al aprobarse y se detiene', async () => {
    tables.getFinancialSplit.and.returnValue(of({ accounts: [account()] } as never));
    jasmine.clock().install();
    try {
      service.trackPending(41, 11);
      jasmine.clock().tick(10_000);
      jasmine.clock().tick(10_000);
    } finally {
      jasmine.clock().uninstall();
    }
    await settled();
    expect(tables.getFinancialSplit).toHaveBeenCalledTimes(1);
    expect(printer.print).toHaveBeenCalledTimes(1);
  });

  it('si se pierde la respuesta del cobro, relee la cuenta y saca su ticket una vez', async () => {
    const read = jasmine.createSpy('read').and.returnValue(of({ source_order_id: 41, accounts: [account()] }));
    const id = Number(account().id);
    await service.recoverCharge({ status: 409 }, id, read);
    expect(read).not.toHaveBeenCalled();
    await service.recoverCharge({ status: 504 }, id, read);
    await service.recoverCharge({ status: 504 }, id, read);
    expect(printer.print).toHaveBeenCalledTimes(1);
  });

  it('respuesta perdida de una cuenta que otro equipo ya cobró: ofrece reimprimir, no repite', async () => {
    const paidAt = (paid_at: string) => account({ payments: [{ ...account().payments[0], paid_at }] });
    const recover = (fresh: SplitFinancialAccount, since: number) =>
      service.recoverCharge({ status: 504 }, 902, () => of({ source_order_id: 41, accounts: [fresh] }), since);
    const old = paidAt('2020-01-01T00:00:00Z');

    printer.readAutoPrint.and.resolveTo(false);
    await recover(old, Date.now());
    expect(saleTicket.offer).not.toHaveBeenCalled();
    service['handled'].clear();
    printer.readAutoPrint.and.resolveTo(true);
    await recover(old, Date.now());
    expect(printer.print).not.toHaveBeenCalled();
    expect(saleTicket.offer).toHaveBeenCalledTimes(1);

    service['handled'].clear();
    await recover(paidAt(new Date().toISOString()), Date.now());
    expect(printer.print).toHaveBeenCalledTimes(1);
  });

  it('respuesta perdida con un pago en línea por aprobar: lo sigue; uno manual o viejo, no', async () => {
    const tracked = spyOn(service, 'trackPending');
    const follow = async (payment: object) => {
      tracked.calls.reset();
      const id = 990;
      const pending = { id: 55, amount: '4000.00', state: 'pending', can_confirm: false, created_at: new Date().toISOString(), ...payment };
      const unpaid = account({ id, payment_state: 'pending', total_paid: '0.00', payments: [pending] as never });
      jasmine.clock().install();
      try {
        void service.recoverCharge({ status: 504 }, id, () => of({ source_order_id: 7, accounts: [unpaid] }));
        for (const pause of [0, 2000, 4000, 8000]) {
          jasmine.clock().tick(pause);
          for (let i = 0; i < 20; i++) await Promise.resolve();
        }
      } finally {
        jasmine.clock().uninstall();
      }
      return tracked.calls.allArgs();
    };
    expect(await follow({})).toEqual([[7, 55]]);
    expect(await follow({ can_confirm: true })).toEqual([]);
    expect(await follow({ created_at: '2020-01-01T00:00:00Z' })).toEqual([]);
  });

  it('si no se puede releer la cuenta, avisa', async () => {
    const drain = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    jasmine.clock().install();
    try {
      void service.recoverCharge({ status: 0 }, 1, () => throwError(() => new Error('sin red')));
      for (const pause of [0, 2000, 4000, 8000]) {
        jasmine.clock().tick(pause);
        await drain();
      }
    } finally {
      jasmine.clock().uninstall();
    }
    expect(saleTicket.offerUncertain).toHaveBeenCalledTimes(1);
    expect(printer.print).not.toHaveBeenCalled();
  });
});
