import { WritableSignal, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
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

  const addressForm = () =>
    fixture.debugElement.query((d) => d.componentInstance instanceof AddressFormFieldsComponent)
      .componentInstance as AddressFormFieldsComponent;

  /** Aplica un cupón con respuesta diferida: el formulario se desmonta de verdad. */
  async function reloadPreviewWithCoupon(code = 'PRUEBA') {
    const response = new Subject<any>();
    const loaded = fixture.componentInstance.preview();
    service.checkoutPreview.and.returnValue(response);
    (TestBed.inject(SubscriptionFacade).appliedCoupon as unknown as WritableSignal<unknown>).set({
      code,
      plan: { name: 'Plan de prueba' },
    });
    await fixture.whenStable();
    expect(el('app-address-form-fields')).toBeNull();

    response.next({ success: true, data: loaded });
    await fixture.whenStable();
    expect(el('app-address-form-fields')).not.toBeNull();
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
    for (const name of ['Razón social', 'NIT', 'Dirección', 'Departamento', 'Ciudad']) {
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

  it('recargar la vista previa conserva la dirección escrita, sin errores, y es la que se envía', async () => {
    await setup(null);
    await pay();
    await type(el<HTMLInputElement>('input[type="text"]')!, 'Empresa de Prueba SAS');
    await type(el<HTMLInputElement>('input[inputmode="numeric"]')!, '900123456');
    await type(el<HTMLInputElement>('app-address-form-fields input')!, 'Calle 1 # 2-3');
    addressForm().onDepartmentChange('44');
    addressForm().onCityChange('44001');
    await fixture.whenStable();
    expect(el('.field-error')).toBeNull();

    await reloadPreviewWithCoupon();

    expect(el<HTMLInputElement>('app-address-form-fields input')!.value).toBe('Calle 1 # 2-3');
    const [department, city] = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('.field-block app-selector button'),
    );
    expect(department.textContent).toContain('La Guajira');
    expect(city.textContent).toContain('Riohacha');
    expect(el('.field-error')).toBeNull();
    expect(el('[aria-invalid="true"]')).toBeNull();

    await pay();
    expect(service.checkoutCommit).toHaveBeenCalledTimes(1);
    expect(service.checkoutCommit.calls.mostRecent().args[6]?.address).toEqual(
      jasmine.objectContaining({
        address_line1: 'Calle 1 # 2-3',
        city: 'Riohacha',
        state_province: 'La Guajira',
        municipality_code: '44001',
      }),
    );
  });

  it('recargar antes de resolver el municipio precargado no lo pierde', async () => {
    await setup({ ...PROFILE, tax_id: null });
    const lookup = TestBed.inject(DianMunicipalityLookupService);
    const resolve = spyOn(lookup, 'resolveByCode').and.returnValue(new Subject<any>());
    await reloadPreviewWithCoupon();
    expect(fixture.componentInstance.billingMunicipalityCode()).toBe('');

    resolve.and.returnValue(of(RIOHACHA as any));
    await reloadPreviewWithCoupon('OTRO');

    expect(fixture.componentInstance.billingMunicipalityCode()).toBe('44001');
  });

  it('una dirección de solo espacios muestra el error bajo el campo y no cobra', async () => {
    await setup(PROFILE, false);
    await type(el<HTMLInputElement>('app-address-form-fields input')!, '      ');

    await pay();

    const input = el<HTMLInputElement>('app-address-form-fields input')!;
    expect(document.activeElement).toBe(input);
    expect(input.closest('.field-block')!.querySelector('.field-error')?.textContent).toContain(
      'Ingresa una dirección válida',
    );
    expect(service.checkoutCommit).not.toHaveBeenCalled();
  });

  const field = (label: string) =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('label'))
      .find((l) => l.textContent!.trim().startsWith(label))
      ?.querySelector<HTMLInputElement | HTMLSelectElement>('input, select') ?? null;

  async function choose(label: string, value: string) {
    const select = field(label) as HTMLSelectElement;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await fixture.whenStable();
  }

  const sentProfile = () => service.checkoutCommit.calls.mostRecent().args[6];

  it('QUI-1483: persona jurídica pide razón social y NIT con su dígito, sin elegir documento', async () => {
    await setup(PROFILE);

    expect(field('Tipo de persona')!.value).toBe('1');
    expect(field('Razón social')).not.toBeNull();
    expect(field('NIT')!.value).toBe('900123456');
    expect(field('Dígito de verificación')!.value).toBe('8');
    expect(field('Tipo de documento')).toBeNull();
    expect(field('Nombre completo')).toBeNull();
  });

  it('QUI-1483: persona natural pide nombre y documento al instante, y no exige lo de la empresa', async () => {
    await setup({ ...PROFILE, legal_name: null, tax_id: null });
    await pay();
    expect(el('#billing-tax-id-error')).not.toBeNull();

    await choose('Tipo de persona', '2');

    expect(field('Razón social')).toBeNull();
    expect(field('Dígito de verificación')).toBeNull();
    expect(field('Tipo de documento')!.value).toBe('13');
    expect(el('[aria-invalid="true"]')).toBeNull();

    await pay();
    expect(el('#billing-legal-name-error')?.textContent).toContain(
      'El nombre completo es obligatorio para emitir tu factura',
    );
    expect(el('#billing-tax-id-error')?.textContent).toContain(
      'El número de documento es obligatorio para emitir tu factura',
    );
    expect(service.checkoutCommit).not.toHaveBeenCalled();

    await type(field('Nombre completo') as HTMLInputElement, 'Persona');
    await type(field('Número de documento') as HTMLInputElement, '1000000001');
    await pay();
    expect(el('#billing-legal-name-error')?.textContent).toContain('el nombre y el apellido');
    expect(service.checkoutCommit).not.toHaveBeenCalled();

    await type(field('Nombre completo') as HTMLInputElement, 'Persona De Prueba');
    await pay();
    expect(sentProfile()).toEqual(
      jasmine.objectContaining({
        legal_name: 'Persona De Prueba',
        tax_id: '1000000001',
        document_type: '13',
        person_type: '2',
      }),
    );
  });

  it('QUI-1483: ir y volver entre tipos de persona no pierde lo escrito ni mezcla documentos', async () => {
    await setup(PROFILE);
    await type(field('Correo de facturación') as HTMLInputElement, 'pagos@example.com');

    await choose('Tipo de persona', '2');
    expect(field('Nombre completo')!.value).toBe('Empresa de Prueba SAS');
    expect(field('Tipo de documento')!.value).toBe('31');
    expect(field('NIT')!.value).toBe('900123456');

    await choose('Tipo de documento', '13');
    await type(field('Número de documento') as HTMLInputElement, '1000000001');
    await choose('Tipo de persona', '1');
    expect(field('NIT')!.value).toBe('900123456');

    await choose('Tipo de persona', '2');
    expect(field('Tipo de documento')!.value).toBe('13');
    expect(field('Número de documento')!.value).toBe('1000000001');

    await choose('Tipo de persona', '1');
    await pay();
    expect(sentProfile()).toEqual(
      jasmine.objectContaining({
        tax_id: '900123456',
        document_type: '31',
        person_type: '1',
        email: 'pagos@example.com',
        address: jasmine.objectContaining({ address_line1: 'Calle 1 # 2-3' }),
      }),
    );
  });

  it('QUI-1483: una cédula no se arrastra como NIT de la empresa', async () => {
    await setup({ ...PROFILE, document_type: '13', person_type: '2', tax_id: '1000000001' });

    await choose('Tipo de persona', '1');
    expect(field('NIT')!.value).toBe('');
    expect(field('Dígito de verificación')!.value).toBe('—');
    await pay();

    expect(el('#billing-tax-id-error')?.textContent).toContain('El NIT es obligatorio');
    expect(service.checkoutCommit).not.toHaveBeenCalled();
  });

  it('QUI-1483: persona natural con NIT se factura como natural, con dígito', async () => {
    await setup({ ...PROFILE, legal_name: 'Persona De Prueba', person_type: '2' });

    expect(field('Nombre completo')).not.toBeNull();
    expect(field('Dígito de verificación')!.value).toBe('8');
    await pay();

    expect(sentProfile()).toEqual(
      jasmine.objectContaining({ document_type: '31', person_type: '2' }),
    );
  });

  for (const [value, message] of [
    ['9001234568', 'entre 8 y 9 dígitos'],
    ['900123456-1', 'El dígito de verificación no corresponde'],
    ['90012345A', 'solo lleva números'],
    ['123456789', 'no parece real'],
    ['999999999', 'no parece real'],
  ]) {
    it(`QUI-1483: el NIT «${value}» no deja pagar y dice por qué`, async () => {
      await setup({ ...PROFILE, tax_id: value });

      await pay();

      expect(el('#billing-tax-id-error')?.textContent).toContain(message);
      expect(service.checkoutCommit).not.toHaveBeenCalled();
    });
  }

  for (const [documentType, value, message] of [
    ['41', 'AV123456', 'un pasaporte que lleva letras'],
    ['41', 'AB1234', 'un pasaporte que lleva letras'],
    ['13', '1000000-001', 'no lleva guion'],
  ]) {
    it(`QUI-1483: el documento «${value}» no se recorta: no deja pagar y dice por qué`, async () => {
      await setup({ ...PROFILE, legal_name: 'Persona De Prueba', person_type: '2', tax_id: null });
      await choose('Tipo de documento', documentType);
      await type(field('Número de documento') as HTMLInputElement, value);

      await pay();

      expectLinkedError(field('Número de documento')!, message);
      expect(service.checkoutCommit).not.toHaveBeenCalled();
    });
  }

  it('QUI-1483: el pasaporte avisa antes de pagar, deja escribir letras y se envía completo', async () => {
    await setup({ ...PROFILE, legal_name: 'Persona De Prueba', person_type: '2', tax_id: null });
    await choose('Tipo de documento', '41');

    const input = field('Número de documento') as HTMLInputElement;
    expect(input.getAttribute('inputmode')).toBe('text');
    expect(el('#billing-tax-id-hint')?.textContent).toContain('Si tu pasaporte lleva letras');

    await type(input, '10203040506');
    await pay();
    expect(sentProfile()).toEqual(
      jasmine.objectContaining({ tax_id: '10203040506', document_type: '41', person_type: '2' }),
    );
  });

  for (const [first, second] of [
    ['1', '2'],
    ['2', '1'],
  ]) {
    it(`QUI-1483: un NIT corregido en persona ${first} no vuelve al anterior al cambiar a ${second}`, async () => {
      await setup({ ...PROFILE, legal_name: 'Persona De Prueba', person_type: first });
      await choose('Tipo de persona', second);
      await choose('Tipo de persona', first);

      await type(field('NIT') as HTMLInputElement, '800987654');
      await choose('Tipo de persona', second);
      expect(field('NIT')!.value).toBe('800987654');

      await pay();
      expect(sentProfile()).toEqual(
        jasmine.objectContaining({ tax_id: '800987654', document_type: '31', person_type: second }),
      );
    });
  }

  it('QUI-1483: un NIT con su dígito correcto tras el guion se acepta', async () => {
    await setup({ ...PROFILE, tax_id: '900.123.456-8' });

    await pay();

    expect(sentProfile()?.tax_id).toBe('900123456');
  });

  it('QUI-1483: un correo mal escrito se marca, recibe el foco y no cobra; vacío sí se acepta', async () => {
    await setup({ ...PROFILE, email: 'facturacion-arroba-empresa' });

    await pay();

    const input = field('Correo de facturación')!;
    expect(document.activeElement).toBe(input);
    expectLinkedError(input, 'Revisa el correo');
    expect(service.checkoutCommit).not.toHaveBeenCalled();

    await type(input as HTMLInputElement, '');
    expect(el('#billing-email-error')).toBeNull();
    await pay();
    expect(service.checkoutCommit).toHaveBeenCalledTimes(1);
  });

  it('QUI-1483: el NIT de la empresa no queda como número de cédula, y vuelve al elegir NIT', async () => {
    await setup(PROFILE);
    await choose('Tipo de persona', '2');
    await choose('Tipo de documento', '13');
    expect(field('Número de documento')!.value).toBe('');

    await pay();
    expectLinkedError(field('Número de documento')!, 'es obligatorio');
    expect(service.checkoutCommit).not.toHaveBeenCalled();

    await type(field('Número de documento') as HTMLInputElement, '1000000001');
    await choose('Tipo de documento', '22');
    expect(field('Número de documento')!.value).toBe('1000000001');

    await choose('Tipo de documento', '31');
    expect(field('NIT')!.value).toBe('900123456');

    // El último tipo elegido y el último NIT escrito son los que mandan.
    await type(field('NIT') as HTMLInputElement, '800987654');
    await choose('Tipo de documento', '13');
    expect(field('Número de documento')!.value).toBe('1000000001');
    await choose('Tipo de persona', '1');
    expect(field('NIT')!.value).toBe('800987654');
    await choose('Tipo de persona', '2');
    expect(field('Tipo de documento')!.value).toBe('13');
    expect(field('Número de documento')!.value).toBe('1000000001');
  });

  it('QUI-1483: con un NIT de 10 dígitos sugiere Persona Natural, que lo acepta completo', async () => {
    await setup({ ...PROFILE, legal_name: 'Persona De Prueba', person_type: null, tax_id: '1000000001' });
    await pay();
    expect(el('#billing-tax-id-error')?.textContent).toContain('Si eres persona natural');

    await choose('Tipo de persona', '2');
    await pay();
    expect(sentProfile()).toEqual(
      jasmine.objectContaining({ tax_id: '1000000001', document_type: '31', person_type: '2' }),
    );
  });

  for (const person_type of ['1', null]) {
    it(`QUI-1483: una empresa guardada (tipo de persona ${person_type}) con el dígito pegado al NIT abre el formulario y no paga así`, async () => {
      await setup({ ...PROFILE, person_type, tax_id: '9001234568' }, true);
      expect(field('NIT')!.value).toBe('9001234568');

      await pay();
      expect(service.checkoutCommit).not.toHaveBeenCalled();

      await type(field('NIT') as HTMLInputElement, '900123456');
      await pay();
      expect(sentProfile()).toEqual(
        jasmine.objectContaining({ tax_id: '900123456', document_type: '31', person_type: '1' }),
      );
    });
  }

  it('QUI-1483: sin tipo de persona guardado, un NIT válido sigue pagando desde la tarjeta', async () => {
    await setup({ ...PROFILE, person_type: null }, true);
    expect(el('app-address-form-fields')).toBeNull();
    await pay();
    expect(service.checkoutCommit).toHaveBeenCalledTimes(1);
  });

  it('QUI-1483: un NIT guardado de 10 dígitos sin ser empresa sigue pagando desde la tarjeta', async () => {
    await setup({ ...PROFILE, person_type: '2', tax_id: '1000000001' }, true);
    expect(el('app-address-form-fields')).toBeNull();
    await pay();
    expect(service.checkoutCommit).toHaveBeenCalledTimes(1);
  });

  for (const failed of [false, true]) {
    it(`QUI-1483: tras ${failed ? 'un pago que falla' : 'cerrar la pasarela'}, cancelar la edición muestra lo que quedó guardado`, async () => {
      await setup(PROFILE, true);
      const cmp = fixture.componentInstance;
      cmp.startBillingEdit();
      await fixture.whenStable();
      await type(field('NIT') as HTMLInputElement, '800987654');
      service.getBillingProfile.and.returnValue(
        of({
          profile: { ...PROFILE, tax_id: '800987654' },
          enabled: true,
          complete: true,
          locked: false,
        } as any),
      );
      if (failed) service.checkoutCommit.and.returnValue(throwError(() => new Error('sin red')));
      await pay();
      expect(field('NIT')!.value).toBe('800987654');

      cmp.committing.set(false);
      cmp.cancelBillingEdit();
      await fixture.whenStable();
      expect(el('app-address-form-fields')).toBeNull();
      expect(el('dl')?.textContent).toContain('800987654');
    });
  }

  it('los datos demasiado cortos dicen el mínimo que falta y no cobran', async () => {
    await setup({ ...PROFILE, legal_name: 'AB', tax_id: '1234' });

    await pay();

    expect(el('#billing-legal-name-error')?.textContent).toContain(
      'La razón social debe tener al menos 3 caracteres',
    );
    expect(el('#billing-tax-id-error')?.textContent).toContain(
      'El NIT debe tener entre 8 y 9 dígitos, sin el dígito de verificación',
    );
    expect(service.checkoutCommit).not.toHaveBeenCalled();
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
