import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter, Router } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { PartnerMerchantsPageComponent } from './merchants-page.component';
import { AddMerchantModalComponent, OTHER_PARTNER_MESSAGE } from './add-merchant-modal.component';
import { PartnerMerchantsService } from '../services/partner-merchants.service';
import { ToastService } from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';

/** Shared tables and inputs format money; no tenant store in these specs. */
const currencyStub = {
  format: (n: number) => String(n),
  loadCurrency: () => Promise.resolve(null),
  resolution: () => 'resolved',
} as unknown as CurrencyFormatService;
const currencyProvider = { provide: CurrencyFormatService, useValue: currencyStub };

/** S4 — «Comercios»: list with search and status, «Agregar comercio». */
describe('PartnerMerchantsPageComponent', () => {
  const PAGE = {
    success: true,
    data: [
      {
        id: 11,
        name: 'Panadería Sol',
        legal_name: 'Panadería Sol SAS',
        nit: '900123456',
        dv: '7',
        status_label: 'active',
        plan_name: 'Vendix Factura API',
        current_period_end: '2027-12-03T15:30:00.000Z',
        requires_payment: false,
      },
      {
        id: 12,
        name: 'Ferretería Luna',
        legal_name: null,
        nit: '800999111',
        dv: null,
        status_label: 'sin plan',
        plan_name: null,
        current_period_end: null,
        requires_payment: true,
      },
    ],
    meta: { total: 2, page: 1, limit: 10 },
  };
  let service: jasmine.SpyObj<PartnerMerchantsService>;
  let toast: jasmine.SpyObj<ToastService>;

  beforeEach(() => {
    service = jasmine.createSpyObj('PartnerMerchantsService', ['list', 'get', 'create']);
    service.list.and.returnValue(of(PAGE as any));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info']);
    TestBed.configureTestingModule({
      imports: [PartnerMerchantsPageComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        currencyProvider,
        { provide: PartnerMerchantsService, useValue: service },
        { provide: ToastService, useValue: toast },
      ],
    });
  });

  function render() {
    const fixture = TestBed.createComponent(PartnerMerchantsPageComponent);
    fixture.detectChanges();
    return fixture;
  }

  it('lists the comercios with NIT, status and cut-off date and time', () => {
    const fixture = render();
    const page = fixture.componentInstance;
    expect(service.list).toHaveBeenCalledWith({ q: '', page: 1, limit: 10 });
    const rows = page.rows();
    expect(rows.map((r) => r.nit_label)).toEqual(['900123456-7', '800999111']);
    expect(rows.map((r) => r.status_text)).toEqual(['Pagado', 'Sin pagar']);
    // 15:30Z = 10:30 in Colombia.
    expect(rows[0].cutoff_label).toBe('03/12/2027 10:30');
    expect(rows[1].cutoff_label).toBe('—');
    expect(page.totalItems()).toBe(2);
  });

  it('searches by NIT or name from page 1', () => {
    const fixture = render();
    fixture.componentInstance.onPageChange(2);
    fixture.componentInstance.onSearch('900123');
    expect(service.list).toHaveBeenCalledWith({ q: '900123', page: 1, limit: 10 });
  });

  it('a newer search cancels the previous request (a late answer is ignored)', () => {
    const fixture = render();
    const older = new Subject<any>();
    const newer = new Subject<any>();
    service.list.and.returnValues(older, newer);
    const page = fixture.componentInstance;
    page.onSearch('pan');
    page.onSearch('panaderia');
    newer.next({ success: true, data: [PAGE.data[0]], meta: { total: 1, page: 1, limit: 10 } });
    older.next(PAGE);
    expect(older.observed).toBeFalse();
    expect(page.items().map((m) => m.id)).toEqual([11]);
    expect(page.totalItems()).toBe(1);
  });

  it('after adding a comercio it opens its ficha and tells to pay it (K9)', () => {
    const fixture = render();
    const router = TestBed.inject(Router);
    spyOn(router, 'navigate').and.resolveTo(true);
    fixture.componentInstance.onCreated({
      id: 30,
      name: 'Nuevo',
      slug: 'nuevo',
      nit: '901',
      requires_payment: true,
    });
    expect(router.navigate).toHaveBeenCalledWith(['/admin/merchants', 30]);
    expect(toast.success).toHaveBeenCalledWith(
      'Comercio agregado. Paga este comercio para empezar a emitir.',
    );
  });

  it('shows no AI', () => {
    const fixture = render();
    const text: string = fixture.nativeElement.textContent.toLowerCase();
    expect(text).toContain('comercios');
    expect(text).not.toMatch(/\bvex|\bia\b|inteligencia artificial/);
  });
});

describe('AddMerchantModalComponent', () => {
  let service: jasmine.SpyObj<PartnerMerchantsService>;

  beforeEach(() => {
    service = jasmine.createSpyObj('PartnerMerchantsService', ['create']);
    TestBed.configureTestingModule({
      imports: [AddMerchantModalComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        currencyProvider,
        { provide: PartnerMerchantsService, useValue: service },
      ],
    });
  });

  function fill(modal: AddMerchantModalComponent) {
    modal.form.setValue({
      nit: ' 900123456-7 ',
      legal_name: 'Panadería Sol SAS',
      tax_regime: 'COMUN',
      email: 'sol@panaderia.co',
      phone: '3001234567',
    });
  }

  it('sends NIT, razón social, régimen, correo y celular', () => {
    service.create.and.returnValue(
      of({ success: true, data: { id: 5, name: 'Panadería Sol SAS', slug: 's', nit: '900123456', requires_payment: true } }),
    );
    const modal = TestBed.createComponent(AddMerchantModalComponent).componentInstance;
    const created = jasmine.createSpy('created');
    modal.created.subscribe(created);
    fill(modal);
    modal.submit();
    expect(service.create).toHaveBeenCalledWith({
      nit: '900123456-7',
      legal_name: 'Panadería Sol SAS',
      tax_regime: 'COMUN',
      email: 'sol@panaderia.co',
      phone: '3001234567',
    });
    expect(created).toHaveBeenCalled();
  });

  it('a NIT already with another partner shows the support message (I1, I2)', () => {
    service.create.and.returnValue(
      throwError(() => ({
        status: 409,
        error: { error_code: 'API_PARTNER_MERCHANT_OTHER_PARTNER', message: 'x' },
      })),
    );
    const fixture = TestBed.createComponent(AddMerchantModalComponent);
    const modal = fixture.componentInstance;
    modal.isOpen.set(true);
    fill(modal);
    modal.submit();
    expect(modal.error()).toBe(OTHER_PARTNER_MESSAGE);
    expect(OTHER_PARTNER_MESSAGE).toBe(
      'Este comercio ya está con otro aliado. El cambio lo hace soporte de Vendix.',
    );
  });

  it('a NIT already registered in this organization shows the backend message (409)', () => {
    service.create.and.returnValue(
      throwError(() => ({
        status: 409,
        error: {
          error_code: 'API_PARTNER_MERCHANT_DUPLICATE',
          message: 'Ya tienes un comercio con este NIT.',
        },
      })),
    );
    const fixture = TestBed.createComponent(AddMerchantModalComponent);
    const modal = fixture.componentInstance;
    modal.isOpen.set(true);
    fill(modal);
    modal.submit();
    expect(modal.error()).toBe('Ya tienes un comercio con este NIT.');
  });

  it('does not send an incomplete form', () => {
    const modal = TestBed.createComponent(AddMerchantModalComponent).componentInstance;
    modal.submit();
    expect(service.create).not.toHaveBeenCalled();
  });
});
