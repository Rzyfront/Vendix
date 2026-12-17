import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { GeocodingService } from '../../../../ecommerce/services/geocoding.service';
import { SubscriptionFacade } from '../../../../../../core/store/subscription/subscription.facade';
import { PlanIntentService } from '../../../../../../core/services/plan-intent.service';
import { WompiCheckoutService } from '../../../../../../core/services/wompi-checkout.service';
import { AddressFormFieldsComponent } from '../../../../../../shared/components/address-form-fields/address-form-fields.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DianMunicipalityLookupService } from '../../../../../../shared/services/dian-municipality-lookup.service';
import { StoreSubscriptionService } from '../../services/store-subscription.service';
import { CheckoutComponent } from './checkout.component';

/**
 * QUI-1204 — con datos de facturación incompletos, pagar señala qué falta y
 * nunca cobra. Se monta la plantilla real con el formulario de dirección real.
 */
describe('CheckoutComponent: datos de facturación obligatorios', () => {
  const RIOHACHA = {
    code: '44001',
    name: 'Riohacha',
    department_code: '44',
    department_name: 'La Guajira',
    postal_code: '440001',
  };
  const PROFILE = {
    legal_name: 'Empresa de Prueba SAS',
    tax_id: '900123456',
    document_type: '31',
    person_type: '1',
    email: null,
    verification_digit: '8',
    address_source: 'fiscal',
    address: {
      address_line1: 'Calle 1 # 2-3',
      address_line2: null,
      city: 'Riohacha',
      state_province: 'La Guajira',
      municipality_code: '44001',
      country_code: 'CO',
      postal_code: null,
    },
  };

  let service: jasmine.SpyObj<StoreSubscriptionService>;
  let openWidget: jasmine.Spy;
  let fixture: ComponentFixture<CheckoutComponent>;

  async function setup(profile: unknown, complete = false) {
    service = jasmine.createSpyObj<StoreSubscriptionService>('StoreSubscriptionService', [
      'getPlans',
      'checkoutPreview',
      'checkoutCommit',
      'getBillingProfile',
      'cancelPendingChange',
    ]);
    service.getPlans.and.returnValue(of({ success: true, data: [] } as any));
    service.checkoutPreview.and.returnValue(
      of({
        success: true,
        data: {
          proration: {
            kind: 'upgrade',
            new_effective_price: '100000',
            invoice_to_issue: { total: '100000', line_items: [], split_breakdown: {} },
          },
          invoice: null,
          free_plan: null,
          coupon: null,
        },
      } as any),
    );
    service.checkoutCommit.and.returnValue(
      of({ success: true, data: { widget: { reference: 'ref' }, invoiceId: 1 } } as any),
    );
    service.getBillingProfile.and.returnValue(
      of({ profile, enabled: true, complete, locked: false } as any),
    );
    openWidget = jasmine.createSpy('openWidget').and.resolveTo();

    TestBed.configureTestingModule({
      imports: [CheckoutComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: StoreSubscriptionService, useValue: service },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['error', 'info', 'success', 'warning']),
        },
        { provide: PlanIntentService, useValue: { clearEverywhere: () => {} } },
        { provide: WompiCheckoutService, useValue: { openWidget } },
        {
          provide: SubscriptionFacade,
          useValue: {
            appliedCoupon: signal(null),
            couponValidating: signal(false),
            couponError: signal(null),
            status: signal('active'),
            current: signal(null),
            loadCurrent: jasmine.createSpy('loadCurrent'),
          },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ planId: '40' }),
              queryParamMap: convertToParamMap({}),
            },
          },
        },
        {
          provide: DianMunicipalityLookupService,
          useValue: {
            setBaseUrl: () => {},
            listDepartments: () => of([{ code: '44', name: 'La Guajira' }]),
            listByDepartment: () => of([RIOHACHA]),
            resolveByCode: () => of(RIOHACHA),
            resolveByName: () => of(RIOHACHA),
          },
        },
        { provide: GeocodingService, useValue: { forward: () => of(null) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0,
            loadCurrency: () => {},
            format: (v: number) => `$${v}`,
          },
        },
      ],
    });
    fixture = TestBed.createComponent(CheckoutComponent);
    // `focus()` solo mueve `document.activeElement` si el nodo está en el DOM.
    document.body.appendChild(fixture.nativeElement);
    await fixture.whenStable();
    fixture.componentInstance.noRefundAcknowledged.set(true);
    await fixture.whenStable();
  }

  afterEach(() => fixture?.nativeElement.remove());

  const el = <T extends HTMLElement>(selector: string) =>
    fixture.nativeElement.querySelector(selector) as T | null;

  const payButton = () =>
    Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('app-button button'),
    ).find((b) => b.textContent?.includes('Confirmar y pagar'))!;

  async function pay() {
    payButton().click();
    await fixture.whenStable();
  }

  async function type(input: HTMLInputElement, value: string) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await fixture.whenStable();
  }

  function expectLinkedError(control: HTMLElement, text: string) {
    expect(control.getAttribute('aria-invalid')).toBe('true');
    const message = document.getElementById(control.getAttribute('aria-describedby')!);
    expect(message?.textContent).toContain(text);
  }

  it('marca los campos obligatorios y explica por qué, sin errores antes de pagar', async () => {
    await setup(null);

    const labels = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('label'),
    ).map((l) => l.textContent!.replace(/\s+/g, ' ').trim());
    for (const name of ['Razón social', 'Número de documento', 'Dirección', 'Departamento', 'Ciudad']) {
      expect(labels.some((l) => l.startsWith(name) && l.endsWith('*')))
        .withContext(name)
        .toBeTrue();
    }
    expect(fixture.nativeElement.textContent).toContain('ante la DIAN');
    expect(el('[aria-invalid="true"]')).toBeNull();
    expect(el('.field-error')).toBeNull();
  });

  it('sin NIT: el botón responde, marca el NIT, le da el foco y no cobra', async () => {
    await setup({ ...PROFILE, tax_id: null });
    expect(payButton().disabled).toBeFalse();

    await pay();

    const active = document.activeElement as HTMLElement;
    expect(active.getAttribute('inputmode')).toBe('numeric');
    expectLinkedError(active, 'El NIT es obligatorio para emitir tu factura');
    expect(fixture.nativeElement.querySelectorAll('[aria-invalid="true"]').length).toBe(1);
    expect(service.checkoutCommit).not.toHaveBeenCalled();
    expect(openWidget).not.toHaveBeenCalled();
  });

  it('todo vacío: marca cada campo, con el foco en la razón social, y no cobra', async () => {
    await setup(null);

    await pay();

    expectLinkedError(
      document.activeElement as HTMLElement,
      'La razón social es obligatoria para emitir tu factura',
    );
    expect(el('#billing-tax-id-error')).not.toBeNull();
    const address = el('app-address-form-fields')!;
    expectLinkedError(address.querySelector<HTMLElement>('input')!, 'requerido');
    const [department, city] = Array.from(
      address.querySelectorAll<HTMLElement>('.field-block app-selector button'),
    );
    expectLinkedError(department, 'El departamento es obligatorio');
    expectLinkedError(city, 'La ciudad del catálogo es obligatoria');
    expect(service.checkoutCommit).not.toHaveBeenCalled();
  });

  it('solo falta el municipio: el foco va al departamento y, si ya está, a la ciudad', async () => {
    await setup({ ...PROFILE, address: null });
    await type(el<HTMLInputElement>('app-address-form-fields input')!, 'Calle 1 # 2-3');
    const [department, city] = Array.from(
      fixture.nativeElement.querySelectorAll('.field-block app-selector button'),
    ) as HTMLElement[];

    await pay();
    expect(document.activeElement).toBe(department);

    const form = fixture.debugElement.query(
      (d) => d.componentInstance instanceof AddressFormFieldsComponent,
    ).componentInstance as AddressFormFieldsComponent;
    form.onDepartmentChange('44');
    await fixture.whenStable();
    expect(department.hasAttribute('aria-invalid')).toBeFalse();

    await pay();
    expect(document.activeElement).toBe(city);
    expect(service.checkoutCommit).not.toHaveBeenCalled();

    form.onCityChange('44001');
    await fixture.whenStable();
    expect(el('[aria-invalid="true"]')).toBeNull();
    await pay();
    expect(service.checkoutCommit).toHaveBeenCalledTimes(1);
  });

  it('al completar el dato el error se apaga y el pago sale con el perfil', async () => {
    await setup({ ...PROFILE, tax_id: null });
    await pay();

    await type(el<HTMLInputElement>('input[inputmode="numeric"]')!, '900123456');
    expect(el('#billing-tax-id-error')).toBeNull();
    await pay();

    expect(service.checkoutCommit).toHaveBeenCalledTimes(1);
    expect(service.checkoutCommit.calls.mostRecent().args[6]).toEqual(
      jasmine.objectContaining({
        legal_name: 'Empresa de Prueba SAS',
        tax_id: '900123456',
        address: jasmine.objectContaining({ municipality_code: '44001' }),
      }),
    );
    expect(openWidget).toHaveBeenCalledTimes(1);
  });

  it('perfil ya guardado: sin formulario, paga como hoy y no reenvía los datos', async () => {
    await setup(PROFILE, true);
    expect(el('app-address-form-fields')).toBeNull();

    await pay();

    expect(service.checkoutCommit).toHaveBeenCalledTimes(1);
    expect(service.checkoutCommit.calls.mostRecent().args[6]).toBeUndefined();
  });

  it('cancelar la edición descarta también los errores', async () => {
    await setup(PROFILE, true);
    const cmp = fixture.componentInstance;
    cmp.startBillingEdit();
    cmp.billingTaxId.set('');
    await fixture.whenStable();
    await pay();
    expect(el('#billing-tax-id-error')).not.toBeNull();

    cmp.cancelBillingEdit();
    cmp.startBillingEdit();
    await fixture.whenStable();

    expect(el('[aria-invalid="true"]')).toBeNull();
    expect(service.checkoutCommit).not.toHaveBeenCalled();
  });

  it('los demás bloqueos del botón se conservan: sin aceptar la política sigue apagado', async () => {
    await setup(null);
    fixture.componentInstance.noRefundAcknowledged.set(false);
    await fixture.whenStable();
    expect(payButton().disabled).toBeTrue();

    fixture.componentInstance.noRefundAcknowledged.set(true);
    fixture.componentInstance.committing.set(true);
    await fixture.whenStable();
    expect(el('app-button button[disabled]')).not.toBeNull();
  });
});
