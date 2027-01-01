import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { ConsultationsComponent } from './consultations.component';
import { ConsultationsService } from './services/consultations.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';

/** Hotfix agenda por industria: la llegada en Consultas sigue la industria de la tienda. */
describe('ConsultationsComponent — llegada según la industria', () => {
  let checkIn: jasmine.Spy;
  let start: jasmine.Spy;

  const consultation = (extra: Record<string, unknown> = {}) => ({
    id: 7,
    booking_number: 'C-7',
    status: 'confirmed',
    checked_in_at: null,
    date: '2026-12-09',
    start_time: '10:00',
    end_time: '10:30',
    customer: { first_name: 'Ana', last_name: 'Ruiz' },
    product: { name: 'Consulta general' },
    ...extra,
  });

  const render = (industries: string[], list = [consultation()]) => {
    checkIn = jasmine.createSpy('checkIn').and.returnValue(of({}));
    start = jasmine.createSpy('start').and.returnValue(of({}));
    TestBed.configureTestingModule({
      imports: [ConsultationsComponent],
      providers: [
        { provide: ConsultationsService, useValue: { getToday: () => of(list), checkIn, start } },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        { provide: AuthFacade, useValue: { storeIndustries: signal(industries) } },
      ],
    });
    TestBed.overrideComponent(ConsultationsComponent, { add: { schemas: [NO_ERRORS_SCHEMA] } });
    const fixture = TestBed.createComponent(ConsultationsComponent);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    // En la tabla la acción vive en el menú «⋯» de la fila.
    host.querySelector<HTMLButtonElement>('table [data-testid="row-actions-trigger"]')!.click();
    fixture.detectChanges();
    const menu = document.querySelector('[data-testid="row-actions-menu"]')?.textContent ?? '';
    return { c: fixture.componentInstance, text: host.textContent ?? '', menu };
  };

  it('tienda 106 (retail, restaurant, service): «Registrar llegada», nunca «Check-in»', () => {
    const { c, text, menu } = render(['retail', 'restaurant', 'service']);
    expect(c.arrivalAllowed()).toBeTrue();
    expect(menu).toContain('Registrar llegada');
    expect(menu).not.toContain('Iniciar');
    expect(text).toContain('Registrar llegada');
    expect(text).not.toContain('Check-in');
    expect(text).not.toContain('check-in');
  });

  it('con hotelería conserva «Check-in»', () => {
    const { text, menu } = render(['hospitality']);
    expect(text).toContain('Check-in');
    expect(menu).toContain('Check-in');
  });

  it('sin servicios ni hotelería no hay acción de llegada y la consulta confirmada se inicia directo', () => {
    const { c, text, menu } = render(['retail', 'restaurant']);
    expect(c.arrivalAllowed()).toBeFalse();
    expect(menu).toContain('Iniciar');
    expect(menu).not.toContain('Registrar llegada');
    expect(text).not.toContain('Check-in');
    expect(text).not.toContain('Registrar llegada');
    expect(text).toContain('Iniciar');
  });

  it('con llegada permitida, la consulta ya registrada muestra «Iniciar»', () => {
    const { text } = render(['service'], [consultation({ checked_in_at: '2026-12-09T15:00:00Z' })]);
    expect(text).toContain('Iniciar');
    expect(text).not.toContain('Registrar llegada');
  });
});
