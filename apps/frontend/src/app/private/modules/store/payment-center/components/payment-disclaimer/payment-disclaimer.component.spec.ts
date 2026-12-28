import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { PaymentDisclaimer } from '../../services/payment-disclaimer.service';
import { PaymentDisclaimerComponent } from './payment-disclaimer.component';

const DISCLAIMER: PaymentDisclaimer = {
  version: 3,
  title: 'El asistente te ayuda a decidir.',
  body: 'Texto del servidor.',
  short: 'Línea corta del servidor.',
  terms_path: '/legal/terminos',
  acceptance: null,
  pending: false,
};

describe('PaymentDisclaimerComponent (QUI-1464)', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [PaymentDisclaimerComponent],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });

  const create = (variant: 'full' | 'short') => {
    const fixture = TestBed.createComponent(PaymentDisclaimerComponent);
    fixture.componentRef.setInput('variant', variant);
    fixture.detectChanges();
    return fixture;
  };
  const url = (request: { url: string }) => request.url.endsWith('/assistant/disclaimer');

  it('shows the full text and the short line of the server, with the terms, reading it once', async () => {
    const full = create('full');
    const short = create('short');
    http.expectOne(url).flush({ data: DISCLAIMER });
    await full.whenStable();
    full.detectChanges();
    short.detectChanges();
    expect(full.nativeElement.textContent).toContain('El asistente te ayuda a decidir.');
    expect(full.nativeElement.textContent).toContain('Texto del servidor.');
    expect(short.nativeElement.textContent).toContain('Línea corta del servidor.');
    expect(short.nativeElement.textContent).not.toContain('Texto del servidor.');
    for (const fixture of [full, short]) {
      expect(fixture.nativeElement.querySelector('a').getAttribute('href')).toBe('/legal/terminos');
    }
    http.verify();
  });

  it('shows nothing when it cannot be read', async () => {
    const fixture = create('short');
    http.expectOne(url).flush(null, { status: 500, statusText: 'x' });
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent.trim()).toBe('');
  });
});
