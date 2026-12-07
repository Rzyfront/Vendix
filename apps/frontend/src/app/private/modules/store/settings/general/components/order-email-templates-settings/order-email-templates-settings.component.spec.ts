import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { OrderEmailTemplatesSettingsComponent } from './order-email-templates-settings.component';

describe('OrderEmailTemplatesSettingsComponent', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [OrderEmailTemplatesSettingsComponent],
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
  });

  it('renders one assignment row per order event with its Spanish label', () => {
    const fixture = TestBed.createComponent(OrderEmailTemplatesSettingsComponent);
    fixture.detectChanges();
    const rows = fixture.nativeElement.querySelectorAll('app-template-assignment');
    expect(rows.length).toBe(6);
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    for (const label of [
      'Orden creada',
      'Pago recibido',
      'Orden enviada',
      'Orden entregada',
      'Orden cancelada',
      'Orden reembolsada',
    ]) {
      expect(text).toContain(label);
    }
    TestBed.inject(HttpTestingController);
  });

  it('QUI-1132 · each order event offers the email and the WhatsApp template in the same row', () => {
    const fixture = TestBed.createComponent(OrderEmailTemplatesSettingsComponent);
    expect(fixture.componentInstance.channels).toEqual(['email', 'whatsapp']);
  });
});
