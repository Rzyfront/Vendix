import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, input, output, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { of } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { LodgingUnitsService } from '../../../rooms/services/units.service';
import {
  CheckInResult,
  HOLDER_MISSING_MESSAGE,
  LodgingReservation,
} from '../../interfaces/reservation.interface';
import { LodgingGuest } from '../../interfaces/guest.interface';
import { LodgingReservationsService } from '../../services/lodging-reservations.service';
import { CheckOutModalComponent } from '../check-out-modal/check-out-modal.component';
import { DepositPanelComponent } from '../deposit-panel/deposit-panel.component';
import { FolioPanelComponent } from '../folio-panel/folio-panel.component';
import {
  GuestFormModalComponent,
  GuestFormTarget,
} from '../guest-form-modal/guest-form-modal.component';
import { GuestRegisterComponent } from '../guest-register/guest-register.component';
import { KeyHandoversPanelComponent } from '../key-handovers-panel/key-handovers-panel.component';
import { RoomChangeModalComponent } from '../room-change-modal/room-change-modal.component';
import { DetailStartStep, ReservationDetailModalComponent } from './reservation-detail-modal.component';

@Component({ selector: 'app-guest-form-modal', standalone: true, template: '' })
class GuestFormStub {
  readonly target = input<GuestFormTarget | null>(null);
  readonly closed = output<void>();
  readonly saved = output<unknown>();
}

@Component({ selector: 'app-deposit-panel', standalone: true, template: '' })
class DepositStub {
  readonly reservationId = input<number>();
  readonly refreshKey = input<number>();
  readonly changed = output<void>();
}

@Component({ selector: 'app-key-handovers-panel', standalone: true, template: '' })
class KeysStub {
  readonly reservation = input<unknown>();
  readonly changed = output<void>();
}

@Component({ selector: 'app-check-out-modal', standalone: true, template: '' })
class CheckOutStub {
  readonly reservation = input<unknown>();
  readonly closed = output<void>();
  readonly checkedOut = output<void>();
}

@Component({ selector: 'app-room-change-modal', standalone: true, template: '' })
class RoomChangeStub {
  readonly target = input<unknown>();
  readonly closed = output<void>();
  readonly changed = output<unknown>();
}

const RESERVATION = {
  id: 7,
  reservation_number: 'H-0007',
  status: 'confirmed',
  arrival_date: '2026-12-30',
  departure_date: '2026-12-31',
  total_amount: '200000',
  created_at: '2026-12-29T15:00:00.000Z',
  customer: { id: 3, first_name: 'Ana', last_name: 'Pérez' },
  folio: null,
  events: [],
  rooms: [
    {
      id: 11,
      adults: 1,
      children: 0,
      cancelled_at: null,
      unit_type_id: 2,
      unit_type: { id: 2, name: 'Doble' },
      unit: { id: 5, code: '101' },
      unit_id: 5,
      nights: [],
    },
  ],
} as unknown as LodgingReservation;

const HOLDER = { id: 1, is_primary: true, reservation_room_id: 11, first_name: 'Ana', last_name: 'Pérez', nationality_country_code: 'CO' };

/** QUI-1544 — sin titular, el check-in lleva a registrarlo y sigue donde iba. */
describe('ReservationDetailModalComponent — check-in sin titular', () => {
  let api: jasmine.SpyObj<LodgingReservationsService>;
  let toast: jasmine.SpyObj<ToastService>;

  async function open(step: DetailStartStep) {
    api = jasmine.createSpyObj<LodgingReservationsService>('LodgingReservationsService', [
      'get',
      'checkIn',
      'listGuests',
    ]);
    api.get.and.returnValue(of(RESERVATION));
    api.listGuests.and.returnValue(of([]));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info']);
    TestBed.configureTestingModule({
      imports: [ReservationDetailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: LodgingReservationsService, useValue: api },
        { provide: LodgingUnitsService, useValue: { list: () => of([]) } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: {} },
        { provide: CurrencyFormatService, useValue: { format: (value: number) => `$${value}` } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    });
    TestBed.overrideComponent(GuestRegisterComponent, {
      remove: { imports: [GuestFormModalComponent] },
      add: { imports: [GuestFormStub] },
    });
    TestBed.overrideComponent(ReservationDetailModalComponent, {
      remove: {
        imports: [
          DepositPanelComponent,
          FolioPanelComponent,
          KeyHandoversPanelComponent,
          CheckOutModalComponent,
          RoomChangeModalComponent,
        ],
      },
      add: { imports: [DepositStub, KeysStub, CheckOutStub, RoomChangeStub] },
    });
    const fixture = TestBed.createComponent(ReservationDetailModalComponent);
    fixture.componentRef.setInput('startWith', step);
    fixture.componentRef.setInput('reservationId', 7);
    await fixture.whenStable();
    const form = () =>
      fixture.debugElement.query(By.directive(GuestFormStub)).componentInstance as GuestFormStub;
    const notice = () =>
      fixture.debugElement.query(By.css('[data-testid="check-in-holder-missing"]'));
    return { fixture, detail: fixture.componentInstance, form, notice };
  }

  it('«Confirmar check-in» sin titular abre «Registrar titular» y, al guardarlo, el check-in termina', async () => {
    const { fixture, detail, form, notice } = await open('check_in');
    api.checkIn.and.returnValue(of<CheckInResult>({ holderMissing: true }));
    expect(form().target()).toBeNull();

    detail.confirmCheckIn();
    await fixture.whenStable();

    expect(detail.activeTab()).toBe('guests');
    expect(detail.pending()).toBe('check_in');
    expect(notice().nativeElement.textContent.trim()).toBe(HOLDER_MISSING_MESSAGE);
    expect(toast.error).not.toHaveBeenCalled();
    // El panel ya lo dice: no se repite en una notificación.
    expect(toast.info).not.toHaveBeenCalled();
    expect(form().target()).toEqual(jasmine.objectContaining({ holder: true, guest: null }));

    api.listGuests.and.returnValue(of([HOLDER] as unknown as LodgingGuest[]));
    form().saved.emit(HOLDER);
    await fixture.whenStable();

    expect(form().target()).toBeNull();
    expect(notice()).toBeNull();
    expect(detail.pending()).toBe('check_in');

    const checkedIn = { ...RESERVATION, status: 'checked_in' } as LodgingReservation;
    api.checkIn.and.returnValue(of<CheckInResult>({ reservation: checkedIn }));
    detail.confirmCheckIn();
    await fixture.whenStable();

    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(detail.reservation()?.status).toBe('checked_in');
  });

  it('cerrar el formulario sin guardar deja el aviso, y confirmar otra vez lo reabre', async () => {
    const { fixture, detail, form, notice } = await open('check_in');
    api.checkIn.and.returnValue(of<CheckInResult>({ holderMissing: true }));
    detail.confirmCheckIn();
    await fixture.whenStable();

    form().closed.emit();
    await fixture.whenStable();
    expect(form().target()).toBeNull();
    expect(notice()).not.toBeNull();

    detail.confirmCheckIn();
    await fixture.whenStable();
    expect(form().target()?.holder).toBeTrue();
  });

  it('guardar a un acompañante no quita el aviso del titular', async () => {
    const { fixture, form, notice } = await open('register_holder');

    form().saved.emit({ ...HOLDER, id: 2, is_primary: false });
    await fixture.whenStable();

    expect(form().target()).toBeNull();
    expect(notice()).not.toBeNull();
  });

  it('desde Recepción («register_holder») abre directo el formulario del titular', async () => {
    const { detail, form, notice } = await open('register_holder');

    expect(detail.pending()).toBe('check_in');
    expect(detail.activeTab()).toBe('guests');
    expect(notice()).not.toBeNull();
    expect(form().target()?.holder).toBeTrue();
  });

  it('abrir el detalle sin paso no pide el titular', async () => {
    const { detail, form } = await open(null);

    expect(detail.activeTab()).toBe('summary');
    expect(form().target()).toBeNull();
  });
});

describe('LodgingReservationsService.checkIn — qué responde cada rechazo (QUI-1544)', () => {
  function reject(error_code: string, message: string) {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    const next = jasmine.createSpy('next');
    const error = jasmine.createSpy('error');
    TestBed.inject(LodgingReservationsService).checkIn(7, {}).subscribe({ next, error });
    TestBed.inject(HttpTestingController)
      .expectOne((request) => request.url.endsWith('/7/check-in'))
      .flush({ success: false, error_code, message }, { status: 409, statusText: 'Conflict' });
    return { next, error };
  }

  it('sin titular avisa que falta registrarlo, no un error', () => {
    const { next, error } = reject('LODGING_CHECKIN_GUESTS_001', 'Registra al menos al titular');
    expect(next).toHaveBeenCalledOnceWith({ holderMissing: true });
    expect(error).not.toHaveBeenCalled();
  });

  it('otro rechazo sigue llegando como texto', () => {
    const { next, error } = reject(
      'LODGING_CHECKIN_EARLY_001',
      'No se puede hacer check-in antes de la fecha de llegada',
    );
    expect(next).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnceWith(jasmine.any(String));
  });
});
