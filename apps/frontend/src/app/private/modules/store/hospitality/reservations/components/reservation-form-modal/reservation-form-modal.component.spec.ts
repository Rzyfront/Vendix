import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Component, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { Observable, of, Subject } from 'rxjs';

import { ReservationFormModalComponent } from './reservation-form-modal.component';
import { LodgingReservationsService } from '../../services/lodging-reservations.service';
import { ReservationQuote } from '../../interfaces/reservation.interface';
import { UnitType } from '../../../rooms/interfaces/unit-type.interface';
import { PosCustomerSelectorComponent } from '../../../../pos/components/pos-customer-selector/pos-customer-selector.component';
import { PosCustomer } from '../../../../pos/models/customer.model';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';

/** Selector simulado: el modal solo usa su contrato público (QUI-723). */
@Component({ selector: 'app-pos-customer-selector', standalone: true, template: '' })
class CustomerSelectorStub {
  readonly customerSelected = output<PosCustomer>();
  hasFormIdentifiers(): boolean {
    return false;
  }
  resolveIfNeeded(): Observable<boolean> {
    return of(false);
  }
  reset(): void {}
}

/**
 * QUI-1066 — «Crear nuevo» huésped en Nueva reserva: el modal resuelve el
 * huésped con el selector antes de crear la reserva.
 */
describe('ReservationFormModalComponent — huésped nuevo al crear la reserva', () => {
  let fixture: ComponentFixture<ReservationFormModalComponent>;
  let component: ReservationFormModalComponent;
  let reservations: jasmine.SpyObj<LodgingReservationsService>;

  const guest = { id: 77, first_name: 'Ana', last_name: 'Gómez', email: 'ana@x.co' } as unknown as PosCustomer;
  const unitTypes = [{ id: 1, name: 'Doble', is_active: true }] as unknown as UnitType[];
  const quote = {
    unit_type: { id: 1, name: 'Doble' },
    available: 3,
    units: 3,
    sold: 0,
    held: 0,
    overbooking_allowance: 0,
    nights: 1,
    rate_plan: null,
    night_rates: [],
    total_amount: '100000',
    cancellation_policy: null,
    deposit_percent: '0',
    restrictions: [],
  } as ReservationQuote;

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** Cambio de detección + la cotización (debounce de 300 ms). */
  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    await wait(350);
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const selector = () =>
    fixture.debugElement.query(By.directive(CustomerSelectorStub))?.componentInstance as
      | CustomerSelectorStub
      | undefined;
  const customerError = () =>
    document.querySelector('[data-testid="reservation-customer-error"]') ??
    (fixture.nativeElement as HTMLElement).querySelector('[data-testid="reservation-customer-error"]');

  beforeEach(async () => {
    reservations = jasmine.createSpyObj<LodgingReservationsService>('LodgingReservationsService', [
      'quote',
      'sellableRatePlans',
      'create',
    ]);
    reservations.quote.and.returnValue(of(quote));
    reservations.sellableRatePlans.and.returnValue(of([]));
    reservations.create.and.returnValue(
      of({ id: 5, reservation_number: 'R-0005', rooms: [] } as any),
    );

    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: LodgingReservationsService, useValue: reservations },
        { provide: AuthFacade, useValue: { ownerFlag: signal(false), userPermissions: signal<string[]>([]) } },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}` } },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']),
        },
      ],
    });
    TestBed.overrideComponent(ReservationFormModalComponent, {
      remove: { imports: [PosCustomerSelectorComponent] },
      add: { imports: [CustomerSelectorStub] },
    });
    fixture = TestBed.createComponent(ReservationFormModalComponent);
    component = fixture.componentInstance;
    // viewChild busca la clase real: se apunta al selector simulado que esté en pantalla.
    Object.defineProperty(component, 'customerSelector', { value: () => selector(), configurable: true });
    fixture.componentRef.setInput('unitTypes', unitTypes);
    fixture.componentRef.setInput('isOpen', true);
    await settle();
    component.reset();
    await settle();
  });

  afterEach(() => fixture.destroy());

  it('con datos tipeados resuelve el huésped y crea la reserva con su customer_id', async () => {
    const stub = selector()!;
    spyOn(stub, 'hasFormIdentifiers').and.returnValue(true);
    const resolve = spyOn(stub, 'resolveIfNeeded').and.callFake(() => {
      stub.customerSelected.emit(guest);
      return of(true);
    });

    component.onSubmit();
    await settle();

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(component.customer()).toEqual(guest);
    expect(reservations.quote).toHaveBeenCalledWith(jasmine.objectContaining({ customer_id: 77 }));
    expect(reservations.create).toHaveBeenCalledTimes(1);
    expect(reservations.create).toHaveBeenCalledWith(jasmine.objectContaining({ customer_id: 77 }));
  });

  it('si el selector no logra resolver, no crea la reserva y deja el error visible', async () => {
    const stub = selector()!;
    spyOn(stub, 'hasFormIdentifiers').and.returnValue(true);
    const resolve = spyOn(stub, 'resolveIfNeeded').and.returnValue(of(false));

    component.onSubmit();
    await settle();

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(reservations.create).not.toHaveBeenCalled();
    expect(component.saving()).toBeFalse();
    expect(customerError()?.textContent).toContain('Busca o crea el huésped');
  });

  it('sin datos tipeados ni huésped no resuelve y muestra «Busca o crea el huésped»', async () => {
    const resolve = spyOn(selector()!, 'resolveIfNeeded').and.callThrough();

    component.onSubmit();
    await settle();

    expect(resolve).not.toHaveBeenCalled();
    expect(reservations.create).not.toHaveBeenCalled();
    expect(customerError()?.textContent).toContain('Busca o crea el huésped');
  });

  it('con huésped ya elegido no vuelve a resolver y crea la reserva', async () => {
    const resolve = spyOn(selector()!, 'resolveIfNeeded').and.callThrough();
    component.customer.set(guest);
    await settle();

    component.onSubmit();
    await settle();

    expect(resolve).not.toHaveBeenCalled();
    expect(reservations.create).toHaveBeenCalledOnceWith(jasmine.objectContaining({ customer_id: 77 }));
  });

  it('un segundo clic mientras se resuelve no dispara otra creación', async () => {
    const stub = selector()!;
    const pending = new Subject<boolean>();
    spyOn(stub, 'hasFormIdentifiers').and.returnValue(true);
    const resolve = spyOn(stub, 'resolveIfNeeded').and.returnValue(pending);

    component.onSubmit();
    component.onSubmit();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(component.saving()).toBeTrue();

    stub.customerSelected.emit(guest);
    pending.next(true);
    pending.complete();
    component.onSubmit();
    await settle();

    expect(reservations.create).toHaveBeenCalledTimes(1);
  });
});
