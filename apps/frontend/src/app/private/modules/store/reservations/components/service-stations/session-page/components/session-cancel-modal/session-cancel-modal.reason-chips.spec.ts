import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../../../../shared/pipes/currency/currency.pipe';
import { PaymentMethodsService } from '../../../../../../settings/payments/services/payment-methods.service';
import { ServiceStationsService } from '../../../service-stations.service';
import { SessionCancelModalComponent } from './session-cancel-modal.component';

/**
 * QUI-1308 — «Cancelar atención» (estaciones de servicio) ofrece motivos de
 * servicio, no los de restaurante, y tocar uno llena el campo, que sigue
 * siendo editable.
 */
describe('SessionCancelModalComponent — QUI-1308 motivos de servicio', () => {
  let fixture: ComponentFixture<SessionCancelModalComponent>;
  const cancelSession = jasmine.createSpy('cancelSession').and.returnValue(of({}));

  beforeEach(async () => {
    cancelSession.calls.reset();
    await TestBed.configureTestingModule({
      imports: [SessionCancelModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ServiceStationsService, useValue: { cancelSession } },
        { provide: PaymentMethodsService, useValue: { getStorePaymentMethods: () => of({ data: [] }) } },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (n: number) => `$ ${n}`,
            loadCurrency: () => Promise.resolve(null),
            currencyDecimals: () => 0,
            currencyFormatStyle: () => 'standard',
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(SessionCancelModalComponent);
    fixture.componentRef.setInput('sessionId', 7);
    fixture.componentRef.setInput('isOpen', true);
  });

  afterEach(() => fixture?.destroy());

  const chips = (): HTMLButtonElement[] =>
    Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
        'app-reason-chips button',
      ),
    );

  it('muestra los 5 motivos de servicio y ninguno de restaurante', async () => {
    await fixture.whenStable();
    const labels = chips().map((b) => b.textContent?.trim());
    expect(labels).toEqual([
      'Cliente no llegó',
      'Cliente canceló',
      'Reprogramada',
      'Estación no disponible',
      'Otro',
    ]);
    expect(labels).not.toContain('Error de mesero');
    expect(labels).not.toContain('Demora en la preparación');
  });

  it('tocar un motivo lo usa como motivo de la cancelación, editable', async () => {
    await fixture.whenStable();
    chips()
      .find((b) => b.textContent?.trim() === 'Cliente no llegó')!
      .click();
    await fixture.whenStable();
    expect(fixture.componentInstance.reason()).toBe('Cliente no llegó');

    fixture.componentInstance.reason.set('Cliente no llegó: avisó tarde');
    fixture.componentInstance.submit();
    expect(cancelSession).toHaveBeenCalledWith(
      7,
      jasmine.objectContaining({ public_text: 'Cliente no llegó: avisó tarde' }),
    );
  });
});
