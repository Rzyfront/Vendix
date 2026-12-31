import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { CheckOutModalComponent } from './check-out-modal.component';
import { LodgingReservationsService } from '../../services/lodging-reservations.service';
import { SaleTicketAutoPrintService } from '../../../../pos/services/sale-ticket-auto-print.service';
import { SplitAccountTicketService } from '../../../../restaurant-ops/tables/services/split-account-ticket.service';
import { PaymentMethodsCatalogService } from '../../../../../../../shared/services/payment-methods-catalog.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { LodgingHousekeepingService } from '../../../housekeeping/services/housekeeping.service';
import { LodgingReservation } from '../../interfaces/reservation.interface';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { signal } from '@angular/core';

/**
 * Agenda unificada (F3) — closing the check-out offers the room's clean in
 * the same flow, and only after the reservation left.
 */
describe('CheckOutModalComponent — limpieza sugerida al cerrar', () => {
  let fixture: ComponentFixture<CheckOutModalComponent>;
  let component: CheckOutModalComponent;
  let reservations: jasmine.SpyObj<LodgingReservationsService>;
  let housekeeping: jasmine.SpyObj<LodgingHousekeepingService>;

  const folio = {
    total: 100,
    paid: 100,
    balance: 0,
    pending_nights: 0,
    verified_current: true,
    verified_at: null,
  };
  const reservation = {
    id: 9,
    reservation_number: 'R-0009',
    status: 'checked_in',
    customer: { first_name: 'Eva', last_name: 'Ruiz' },
  } as unknown as LodgingReservation;

  const render = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const suggestionHost = () =>
    document.querySelector('app-checkout-clean-suggestion') ??
    (fixture.nativeElement as HTMLElement).querySelector('app-checkout-clean-suggestion');

  const owner = signal(false);
  const permissions = signal<string[]>(['store:lodging:front_desk:operate']);
  const authFacade = {
    ownerFlag: owner,
    hasPermission: (p: string) => permissions().includes(p),
  };

  beforeEach(async () => {
    owner.set(false);
    permissions.set(['store:lodging:front_desk:operate']);
    reservations = jasmine.createSpyObj<LodgingReservationsService>('LodgingReservationsService', [
      'listKeys',
      'getFolio',
      'getFolioSplit',
      'checkOut',
      'getFolioInvoicePdf',
      'returnKey',
    ]);
    reservations.listKeys.and.returnValue(of([]));
    reservations.getFolio.and.returnValue(of(folio as any));
    reservations.getFolioSplit.and.returnValue(of(null as any));
    reservations.checkOut.and.returnValue(of({ folio, invoice: null } as any));

    housekeeping = jasmine.createSpyObj<LodgingHousekeepingService>('LodgingHousekeepingService', [
      'checkoutCleanSuggestion',
      'assignCheckoutClean',
    ]);
    housekeeping.checkoutCleanSuggestion.and.returnValue(
      of({ reservation_id: 9, business_date: '2026-11-23', staff: [], rooms: [] }),
    );

    TestBed.configureTestingModule({
      imports: [CheckOutModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: LodgingReservationsService, useValue: reservations },
        { provide: LodgingHousekeepingService, useValue: housekeeping },
        { provide: AuthFacade, useValue: authFacade },
        { provide: PaymentMethodsCatalogService, useValue: { getEnabledMethods: () => of([]) } },
        { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}` } },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']),
        },
      ],
    });
    fixture = TestBed.createComponent(CheckOutModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('reservation', reservation);
    await render();
  });

  afterEach(() => fixture.destroy());

  it('no ofrece la limpieza antes de confirmar el check-out', () => {
    expect(component.cleanReservationId()).toBeNull();
    expect(housekeeping.checkoutCleanSuggestion).not.toHaveBeenCalled();
  });

  it('al cerrar el check-out ofrece la tarea de limpieza de la habitación', async () => {
    component.confirm();
    await render();

    expect(reservations.checkOut).toHaveBeenCalled();
    expect(component.cleanReservationId()).toBe(9);
    expect(housekeeping.checkoutCleanSuggestion).toHaveBeenCalledWith(9);
    expect(suggestionHost()).not.toBeNull();
  });

  it('no muestra el paso a quien cierra la cuenta sin permiso para asignar limpieza', async () => {
    permissions.set(['store:lodging:folio:close']);
    component.confirm();
    await render();

    expect(reservations.checkOut).toHaveBeenCalled();
    expect(component.cleanReservationId()).toBeNull();
    expect(housekeeping.checkoutCleanSuggestion).not.toHaveBeenCalled();
  });

  it('el owner o quien tiene housekeeping:assign sí lo ve', async () => {
    permissions.set([]);
    owner.set(true);
    expect(component.canAssignClean()).toBeTrue();
    owner.set(false);
    permissions.set(['store:lodging:housekeeping:assign']);
    expect(component.canAssignClean()).toBeTrue();
  });
});

describe('LodgingReservationsService — ticket al cobrar en el hotel', () => {
  let ticket: jasmine.Spy;
  let splitTicket: jasmine.Spy;
  let response: unknown;
  let offline = false;
  let failure: unknown;
  let service: LodgingReservationsService;

  const desk = { collected_online: false };
  const online = { collected_online: true };
  const out = (payments: object[], extra: object = {}, balance = 0) => {
    response = { data: { folio: { order_id: 61, balance, payments }, ...extra } };
    service.checkOut(9, { request_id: 'r' }).subscribe();
  };

  beforeEach(() => {
    offline = false;
    failure = new Error('sin red');
    ticket = jasmine.createSpy('afterCharge');
    splitTicket = jasmine.createSpy('splitAfterCharge');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: HttpClient, useValue: { get: () => of(response), post: () => (offline ? throwError(() => failure) : of(response)) } },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: ticket, recoverCharge: () => Promise.resolve() } },
        { provide: SplitAccountTicketService, useValue: { afterCharge: splitTicket, recoverCharge: () => Promise.resolve() } },
      ],
    });
    service = TestBed.inject(LodgingReservationsService);
  });

  it('pagado antes en recepción: la salida sin medio de pago pide el ticket', () => {
    out([desk]);
    expect(ticket).toHaveBeenCalledOnceWith(61);
  });

  it('pago en línea más saldo cobrado por el personal: pide el ticket', () => {
    out([online, desk]);
    expect(ticket).toHaveBeenCalledOnceWith(61);
  });

  it('todo en línea, a crédito, sin pagos o leyendo el folio: no lo pide', () => {
    out([online]);
    out([], {}, 100);
    out([desk], {}, 100);
    out([]);
    service.getFolio(9).subscribe();
    expect(ticket).not.toHaveBeenCalled();
  });

  it('la salida que otro equipo ya hizo no repite el ticket; el reintento propio sí lo saca', () => {
    out([desk], { already_checked_out: true });
    expect(ticket).not.toHaveBeenCalled();

    offline = true;
    service.checkOut(9, { request_id: 'r' }).subscribe({ error: () => undefined });
    offline = false;
    out([desk], { already_checked_out: true });
    out([desk], { already_checked_out: true });
    // La hora del cierre dice si la hizo este equipo.
    expect(ticket).toHaveBeenCalledTimes(1);
    expect(ticket.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({ uncertain: true, since: jasmine.any(Number) }),
    );
  });

  it('un rechazo no cobró nada: si otro equipo hace la salida, el reintento no repite el ticket', () => {
    offline = true;
    failure = { status: 409 };
    service.checkOut(9, { request_id: 'r' }).subscribe({ error: () => undefined });
    offline = false;
    out([desk], { already_checked_out: true });
    expect(ticket).not.toHaveBeenCalled();
  });

  it('folio dividido: la salida no saca otro ticket', () => {
    out([desk], { invoices: [] });
    expect(ticket).not.toHaveBeenCalled();
    expect(splitTicket).not.toHaveBeenCalled();
  });

  it('cobrar una cuenta del folio dividido pide el ticket de esa cuenta', () => {
    response = { data: { source_order_id: 61, accounts: [{ id: 1 }, { id: 2 }] } };
    service
      .payFolioSplitAccount(9, 2, { store_payment_method_id: 4, amount: 10, request_id: 'r' })
      .subscribe();
    expect(splitTicket).toHaveBeenCalledOnceWith(61, { id: 2 } as never);
    expect(ticket).not.toHaveBeenCalled();
  });
});
