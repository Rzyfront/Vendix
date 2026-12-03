import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { PartnerKeysPageComponent } from './keys-page.component';
import { CreateKeyModalComponent } from './create-key-modal.component';
import { PartnerKeysService } from '../services/partner-keys.service';
import { PartnerMerchantsService } from '../services/partner-merchants.service';
import { DialogService, ToastService } from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import type { PartnerApiKey } from '../interfaces/partner.interface';

const currencyStub = {
  format: (n: number) => String(n),
  loadCurrency: () => Promise.resolve(null),
  resolution: () => 'resolved',
} as unknown as CurrencyFormatService;

const KEYS: PartnerApiKey[] = [
  {
    id: 1,
    name: 'ERP',
    prefix: 'vdx_live_ab12',
    environment: 'live',
    scopes: ['fiscal:documents:read', 'fiscal:documents:write'],
    last_used_at: '2027-12-02T15:00:00.000Z',
    expires_at: null,
    revoked_at: null,
    created_at: '2027-12-01T15:00:00.000Z',
  },
  {
    id: 2,
    name: 'Pruebas ERP',
    prefix: 'vdx_test_cd34',
    environment: 'test',
    scopes: ['fiscal:documents:read', 'fiscal:documents:write'],
    last_used_at: null,
    expires_at: null,
    revoked_at: null,
    created_at: '2027-12-01T16:00:00.000Z',
  },
];

/** S5 — «Llaves» of a comercio: create (secret once), view, revoke; test apart (P26 = A). */
describe('PartnerKeysPageComponent', () => {
  let keys: jasmine.SpyObj<PartnerKeysService>;
  let dialog: jasmine.SpyObj<DialogService>;

  function render(store: string | null = '11') {
    keys = jasmine.createSpyObj('PartnerKeysService', ['list', 'create', 'revoke']);
    keys.list.and.returnValue(of({ success: true, data: KEYS }));
    keys.revoke.and.returnValue(of({ success: true, data: KEYS[0] }));
    dialog = jasmine.createSpyObj('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);
    const merchants = jasmine.createSpyObj('PartnerMerchantsService', ['list']);
    merchants.list.and.returnValue(
      of({ success: true, data: [{ id: 11, name: 'Panadería Sol', nit: '900123456', dv: '7' }], meta: { total: 1 } }),
    );
    TestBed.configureTestingModule({
      imports: [PartnerKeysPageComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useValue: currencyStub },
        { provide: PartnerKeysService, useValue: keys },
        { provide: PartnerMerchantsService, useValue: merchants },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'info']) },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { queryParamMap: convertToParamMap(store ? { store } : {}) },
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(PartnerKeysPageComponent);
    fixture.detectChanges();
    return fixture;
  }

  it('lists production keys apart from test keys, with prefix, creation and last use', () => {
    const fixture = render();
    const page = fixture.componentInstance;
    expect(keys.list).toHaveBeenCalledWith(11);
    expect(page.visibleRows().map((r) => r.prefix)).toEqual(['vdx_live_ab12']);
    expect(page.visibleRows()[0].environment_text).toBe('Producción');
    expect(page.visibleRows()[0].last_used_text).toBe('02/12/2027 10:00');

    page.environment.set('test');
    fixture.detectChanges();
    expect(page.visibleRows().map((r) => r.prefix)).toEqual(['vdx_test_cd34']);
    expect(page.visibleRows()[0].environment_text).toBe('Prueba · sin validez fiscal');
    expect(page.visibleRows()[0].last_used_text).toBe('Nunca');
    const notice = fixture.nativeElement.querySelector('[data-testid="keys-test-notice"]');
    expect(notice?.textContent).toContain('sin validez fiscal');
  });

  it('shows the secret once after creating a key', () => {
    const fixture = render();
    const page = fixture.componentInstance;
    page.onCreated({ ...KEYS[1], id: 3, secret: 'vdx_test_secret' });
    expect(page.secret()).toBe('vdx_test_secret');
    expect(page.secretOpen()).toBeTrue();
    expect(page.secretName()).toContain('Prueba · sin validez fiscal');
    expect(page.environment()).toBe('test');
  });

  it('revokes a key after confirming', async () => {
    const fixture = render();
    await fixture.componentInstance.revoke(fixture.componentInstance.visibleRows()[0]);
    expect(dialog.confirm).toHaveBeenCalled();
    expect(keys.revoke).toHaveBeenCalledWith(11, 1);
  });

  it('without a comercio it asks to choose one and loads no keys; no AI', () => {
    const fixture = render(null);
    expect(keys.list).not.toHaveBeenCalled();
    const text: string = fixture.nativeElement.textContent.toLowerCase();
    expect(text).toContain('elige un comercio');
    expect(text).not.toMatch(/\bvex|\bia\b|inteligencia artificial/);
  });
});

describe('CreateKeyModalComponent', () => {
  it('creates a fiscal key with the chosen environment', () => {
    const keys = jasmine.createSpyObj('PartnerKeysService', ['create']);
    keys.create.and.returnValue(of({ success: true, data: { ...KEYS[1], secret: 's' } }));
    TestBed.configureTestingModule({
      imports: [CreateKeyModalComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useValue: currencyStub },
        { provide: PartnerKeysService, useValue: keys },
      ],
    });
    const fixture = TestBed.createComponent(CreateKeyModalComponent);
    fixture.componentRef.setInput('storeId', 11);
    const modal = fixture.componentInstance;
    const created = jasmine.createSpy('created');
    modal.created.subscribe(created);
    modal.form.setValue({ name: ' Pruebas ERP ', environment: 'test' });
    modal.submit();
    expect(keys.create).toHaveBeenCalledWith(11, {
      name: 'Pruebas ERP',
      environment: 'test',
      scopes: ['fiscal:documents:read', 'fiscal:documents:write'],
    });
    expect(created).toHaveBeenCalled();
  });
});
