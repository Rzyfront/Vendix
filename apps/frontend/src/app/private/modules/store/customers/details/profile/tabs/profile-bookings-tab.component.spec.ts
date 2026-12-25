import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ReservationsService } from '../../../../reservations/services/reservations.service';
import { CustomerHistoryService } from '../../../services/customer-history.service';
import { ProfileBookingsTabComponent } from './profile-bookings-tab.component';

describe('ProfileBookingsTabComponent', () => {
  let fixture: ComponentFixture<ProfileBookingsTabComponent>;
  let getReservations: jasmine.Spy;
  let getTimeline: jasmine.Spy;
  const industries = signal<string[]>([]);

  async function create(opts: { allowed: boolean; industries?: string[] }) {
    industries.set(opts.industries ?? []);
    getReservations = jasmine.createSpy('getReservations').and.returnValue(
      of({
        data: [
          { id: 1, booking_number: 'RES-1', status: 'no_show', date: '2026-02-03', start_time: '10:00', product: { id: 1, name: 'Corte' }, provider: { id: 2, display_name: 'Ana' } },
        ],
        meta: { total: 1, page: 1, limit: 10, totalPages: 1 },
      }),
    );
    getTimeline = jasmine.createSpy('getTimeline').and.returnValue(
      of({
        data: [
          { id: 9, booking_number: 'RES-9', date: '2026-01-01', start_time: '09:00', end_time: '10:00', status: 'completed', product: { id: 1, name: 'Consulta general' }, has_intake_data: true, has_prediagnosis: false, notes_count: 0, has_snapshot: false },
        ],
      }),
    );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ReservationsService, useValue: { getReservations } },
        { provide: CustomerHistoryService, useValue: { getTimeline } },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => false,
            hasPermission: (p: string) => opts.allowed && p === 'store:reservations:read',
            storeIndustries: industries,
            isHospitality: signal(false),
          },
        },
      ],
    });
    fixture = TestBed.createComponent(ProfileBookingsTabComponent);
    fixture.componentRef.setInput('customerId', 7);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('sends the customer filter and renders the rows', async () => {
    await create({ allowed: true });
    expect(getReservations).toHaveBeenCalledWith(
      jasmine.objectContaining({ customer_id: 7, page: 1, limit: 10 }),
    );
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('RES-1');
    expect(text).toContain('No asistió');
    expect(text).toContain('Ana');
    expect(text).not.toContain('Historia de consultas');
  });

  it('shows the consultation history for service stores', async () => {
    await create({ allowed: true, industries: ['service'] });
    expect(fixture.nativeElement.textContent).toContain('Historia de consultas');
    expect(fixture.nativeElement.textContent).toContain('Consulta general');
  });

  it('does not query without the reservations permission', async () => {
    await create({ allowed: false });
    expect(getReservations).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('No tienes acceso a reservas.');
  });

  it('ignores a stale page response that arrives after a newer one (H15)', async () => {
    await create({ allowed: true });
    const component = fixture.componentInstance;
    const older = new Subject<unknown>();
    const newer = new Subject<unknown>();
    getReservations.and.returnValues(older, newer);
    component.onPageChange(2);
    component.onPageChange(3);
    newer.next({ data: [{ id: 2 }], meta: { total: 2, page: 3, limit: 10, totalPages: 3 } });
    older.next({ data: [{ id: 1 }], meta: { total: 1, page: 2, limit: 10, totalPages: 3 } });
    expect(component.bookings().map((row: { id: number }) => row.id)).toEqual([2]);
    expect(component.total()).toBe(2);
  });

  it('does not query the consultation history when the section is hidden (H10)', async () => {
    await create({ allowed: true });
    expect(getTimeline).not.toHaveBeenCalled();
  });

  it('ignores a consultation history response from the previous customer (H10)', async () => {
    await create({ allowed: true, industries: ['service'] });
    const component = fixture.componentInstance;
    const previous = new Subject<{ data: { id: number }[] }>();
    const current = new Subject<{ data: { id: number }[] }>();
    getTimeline.and.returnValues(previous, current);

    fixture.componentRef.setInput('customerId', 8);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(component.bookingHistory()).toEqual([]);

    fixture.componentRef.setInput('customerId', 9);
    fixture.detectChanges();
    await fixture.whenStable();

    current.next({ data: [{ id: 90 }] });
    previous.next({ data: [{ id: 80 }] });
    expect(getTimeline.calls.mostRecent().args[0]).toBe(9);
    expect(component.bookingHistory().map((entry) => entry.id)).toEqual([90]);
  });
});
