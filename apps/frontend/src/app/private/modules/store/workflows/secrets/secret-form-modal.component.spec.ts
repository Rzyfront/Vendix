import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { SecretFormModalComponent } from './secret-form-modal.component';
import { WorkflowSecretsApiService } from './workflow-secrets-api.service';
import { WorkflowSecretRow } from './workflow-secrets.interfaces';

/** QUI-1225 · review r1 H7: API key settings of the secret form (mirror of the backend rules). */
describe('SecretFormModalComponent (QUI-1225)', () => {
  let fixture: ComponentFixture<SecretFormModalComponent>;
  let api: jasmine.SpyObj<WorkflowSecretsApiService>;

  const savedKey: WorkflowSecretRow = {
    id: 7,
    name: 'ALEGRA_KEY',
    description: 'Alegra',
    kind: 'api_key',
    meta: { placement: 'bearer', allowed_host: 'api.alegra.com' },
    last_used_at: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  };

  const open = (secret: WorkflowSecretRow | null) => {
    fixture = TestBed.createComponent(SecretFormModalComponent);
    fixture.componentRef.setInput('secret', secret);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    return fixture.componentInstance;
  };

  beforeEach(() => {
    api = jasmine.createSpyObj<WorkflowSecretsApiService>('WorkflowSecretsApiService', ['create', 'replace']);
    api.create.and.returnValue(of(savedKey));
    api.replace.and.returnValue(of(savedKey));
    TestBed.configureTestingModule({
      imports: [SecretFormModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: WorkflowSecretsApiService, useValue: api },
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
      ],
    });
  });

  it('creates a Bearer API key without a header name, with its allowed domain', () => {
    const c = open(null);
    c.kind.set('api_key');
    c.setPlacement('bearer');
    c.name.set('ALEGRA_KEY');
    c.allowedHost.set(' API.Alegra.com ');
    expect(c.canSubmit()).toBeFalse();
    c.value.set('sk_live_1');
    expect(c.canSubmit()).toBeTrue();
    c.submit();
    expect(api.create).toHaveBeenCalledOnceWith({
      name: 'ALEGRA_KEY',
      value: 'sk_live_1',
      kind: 'api_key',
      meta: { placement: 'bearer', allowed_host: 'api.alegra.com' },
    });
  });

  it('a header API key needs a valid header name and a bare domain', () => {
    const c = open(null);
    c.kind.set('api_key');
    c.name.set('CRM_KEY');
    c.value.set('v');
    c.allowedHost.set('https://x.com');
    expect(c.hostError()).toBeTruthy();
    expect(c.canSubmit()).toBeFalse();
    c.allowedHost.set('x.com');
    expect(c.canSubmit()).toBeFalse();
    c.paramName.set('X-API-Key');
    expect(c.canSubmit()).toBeTrue();
  });

  it('changing the domain of a saved API key keeps Guardar disabled until the value is typed again', () => {
    const c = open(savedKey);
    expect(c.allowedHost()).toBe('api.alegra.com');
    c.allowedHost.set('api.otro.com');
    expect(c.canSubmit()).toBeFalse();
    c.value.set('sk_live_2');
    expect(c.canSubmit()).toBeTrue();
    c.submit();
    expect(api.replace).toHaveBeenCalledOnceWith(7, {
      value: 'sk_live_2',
      description: 'Alegra',
      meta: { placement: 'bearer', allowed_host: 'api.otro.com' },
    });
  });

  it('editing only the description of an API key sends no meta and no value', () => {
    const c = open(savedKey);
    c.description.set('Alegra producción');
    expect(c.canSubmit()).toBeTrue();
    c.submit();
    expect(api.replace).toHaveBeenCalledOnceWith(7, { description: 'Alegra producción' });
  });
});
