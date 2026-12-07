import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { environment } from '../../../../../../../../environments/environment';
import {
  AUTOMATIC_EMAILS,
  AutomaticEmailTemplatesSettingsComponent,
} from './automatic-email-templates-settings.component';

describe('AutomaticEmailTemplatesSettingsComponent (QUI-1131)', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [AutomaticEmailTemplatesSettingsComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
      ],
    });
  });

  it('covers exactly the automatic emails the backend accepts (AUTOMATIC_EMAIL_KEYS)', () => {
    expect(AUTOMATIC_EMAILS.map((row) => row.key)).toEqual([
      'customer_updated',
      'scheduled_order_reminder',
      'credit_installment_reminder',
      'service_reminder',
      'lodging_booking_confirmation',
      'lodging_receipt_rejected',
      'lodging_guest_confirmation',
      'lodging_guest_pre_arrival',
      'lodging_guest_post_stay',
    ]);
  });

  it('renders one switch row per automatic email and reads its automatic_email assignment', () => {
    const fixture = TestBed.createComponent(AutomaticEmailTemplatesSettingsComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('app-template-assignment').length).toBe(AUTOMATIC_EMAILS.length);
    expect(el.textContent).toContain('Recordatorio de pedido programado');
    expect(el.textContent).toContain('Enviar este correo');

    const http = TestBed.inject(HttpTestingController);
    const reads = http.match(
      (req) =>
        req.url === `${environment.apiUrl}/store/template-assignments` &&
        req.params.get('scope') === 'automatic_email',
    );
    expect(reads.map((req) => req.request.params.get('scope_ref'))).toContain('service_reminder');
  });
});
