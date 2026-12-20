import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { WorkflowSecretsApiService } from '../../secrets/workflow-secrets-api.service';
import { ConnectorKey, ConnectorView } from '../interfaces/connectors.interfaces';
import { ConnectorsApiService } from '../services/connectors-api.service';
import { ConnectorTestModalComponent } from './connector-test-modal.component';

/** QUI-1225 (F6): «Probar» of the external connectors checks a stored API key. */
describe('ConnectorTestModalComponent (external connectors)', () => {
  let fixture: ComponentFixture<ConnectorTestModalComponent>;
  let api: { test: jasmine.Spy };

  const connector = (key: ConnectorKey): ConnectorView => ({
    key,
    label: key,
    description: '',
    actions: [],
    triggers: [],
    testable: true,
    status: { state: 'connected', summary: '', missing: null, details: {} },
  });

  const open = (key: ConnectorKey) => {
    fixture = TestBed.createComponent(ConnectorTestModalComponent);
    fixture.componentRef.setInput('connector', connector(key));
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();
    return fixture.componentInstance;
  };

  beforeEach(() => {
    api = { test: jasmine.createSpy('test').and.returnValue(of({ ok: true, simulated: false, message: 'Bien' })) };
    TestBed.configureTestingModule({
      imports: [ConnectorTestModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ConnectorsApiService, useValue: api },
        // `app-input` formats money: a stub keeps the real service (HttpClient, tenant) out.
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: signal('dot_comma'),
            currencyDecimals: signal(0),
            loadCurrency: () => undefined,
            format: (v: number) => String(v),
          },
        },
        {
          provide: WorkflowSecretsApiService,
          useValue: { list: () => of([{ name: 'TELEGRAM_BOT', kind: 'api_key' }, { name: 'FIRMA', kind: 'secret' }]) },
        },
      ],
    });
  });

  it('Telegram: tests the chosen API key, or the automatic one when none is chosen', () => {
    const c = open('telegram');
    expect(c.runLabel()).toBe('Probar conexión');
    c.run();
    expect(api.test).toHaveBeenCalledWith('telegram', {});
    c.credential.set('TELEGRAM_BOT');
    c.run();
    expect(api.test).toHaveBeenCalledWith('telegram', { credential: 'TELEGRAM_BOT' });
  });

  it('Google Sheets shows the Apps Script to paste', () => {
    open('google_sheets');
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="apps-script"]')?.textContent).toContain('function doPost(e)');
  });

  it('Resend/SendGrid sends the provider', () => {
    const c = open('email_api');
    c.provider.set('sendgrid');
    c.run();
    expect(api.test).toHaveBeenCalledWith('email_api', { provider: 'sendgrid' });
  });

  it('SMTP needs the credential and the user before testing', () => {
    const c = open('smtp');
    expect(c.canRun()).toBeFalse();
    c.credential.set('SMTP_PASS');
    c.smtpUser.set(' ventas@tienda.co ');
    c.smtpPort.set(465);
    expect(c.canRun()).toBeTrue();
    c.run();
    expect(api.test).toHaveBeenCalledWith('smtp', {
      credential: 'SMTP_PASS',
      smtp_user: 'ventas@tienda.co',
      smtp_port: 465,
    });
  });

  it('Wompi sends no body', () => {
    const c = open('wompi');
    c.run();
    expect(api.test).toHaveBeenCalledWith('wompi', undefined);
  });

  it('QUI-1225 F6 batch 2: Alegra and Mercado Pago test the API key; Envía also sends its environment', () => {
    const alegra = open('alegra');
    expect(alegra.runLabel()).toBe('Probar conexión');
    expect(alegra.setupHint()).toContain('api.alegra.com');
    alegra.run();
    expect(api.test).toHaveBeenCalledWith('alegra', {});
    const mp = open('mercadopago');
    mp.credential.set('MP');
    mp.run();
    expect(api.test).toHaveBeenCalledWith('mercadopago', { credential: 'MP' });
    const envia = open('envia');
    envia.run();
    expect(api.test).toHaveBeenCalledWith('envia', { environment: 'production' });
    envia.enviaEnvironment.set('sandbox');
    envia.run();
    expect(api.test).toHaveBeenCalledWith('envia', { environment: 'sandbox' });
  });
});
