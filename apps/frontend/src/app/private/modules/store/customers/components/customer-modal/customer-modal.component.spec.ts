import { of, throwError } from 'rxjs';
import { PriceTierCacheService } from '../../../price-tiers/services';
import { PriceTier } from '../../../price-tiers/interfaces';
import { Component, input, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import {
  CustomerModalComponent,
  type PendingCustomerAddressEdit,
} from './customer-modal.component';
import { CustomersService } from '../../services/customers.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  AddressFormFieldsComponent,
  type AddressPayload,
} from '../../../../../../shared/components';
import { DianMunicipalityLookupService } from '../../../../../../shared/services/dian-municipality-lookup.service';
import { GeocodingService } from '../../../../ecommerce/services/geocoding.service';
import type { Customer, CreateCustomerRequest } from '../../models/customer.model';

/**
 * Sustituto del formulario de dirección: el real pide catálogos DANE y
 * geocoding por HTTP. El modal sólo consume sus outputs, que aquí se simulan
 * escribiendo addressValid/addressPayload directamente.
 */
@Component({
  selector: 'app-address-form-fields',
  standalone: true,
  template: '',
})
class AddressFormFieldsStubComponent {
  readonly initialAddress = input<AddressPayload | null>(null);
  readonly compact = input<boolean>(false);
  readonly showPhone = input<boolean>(true);
  readonly showErrors = input<boolean>(false);
  readonly optional = input<boolean>(false);
  readonly addressChange = output<AddressPayload>();
  readonly validChange = output<boolean>();
  readonly locatingChange = output<boolean>();
}

const ADDRESS: AddressPayload = {
  address_line1: 'Calle 10 # 5-20',
  address_line2: null,
  city: 'Bogotá, D.C.',
  state_province: 'Bogotá, D.C.',
  country_code: 'CO',
  postal_code: null,
  phone_number: null,
  latitude: null,
  longitude: null,
  municipality_code: '11001',
};

const TIERS = [
  { id: 1, name: 'Mayorista', kind: 'customer_tier', is_active: true, discount_percentage: 10 },
  { id: 2, name: 'Bulto', kind: 'sale_unit', is_active: true, discount_percentage: 0 },
] as PriceTier[];

describe('CustomerModalComponent', () => {
  let fixture: ComponentFixture<CustomerModalComponent>;
  let component: CustomerModalComponent;
  let toast: jasmine.SpyObj<ToastService>;

  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  const open = async (
    opts: {
      customer?: Customer | null;
      initialValues?: Partial<CreateCustomerRequest> | null;
      nameOnlyRequired?: boolean;
    } = {},
  ) => {
    fixture = TestBed.createComponent(CustomerModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('customer', opts.customer ?? null);
    if (opts.nameOnlyRequired) fixture.componentRef.setInput('nameOnlyRequired', true);
    fixture.componentRef.setInput('initialValues', opts.initialValues ?? null);
    fixture.componentRef.setInput('isOpen', true);
    await settle();
  };

  const fillNaturalBasics = () => {
    component.form.patchValue({
      person_type: 'NATURAL',
      first_name: 'María',
      last_name: 'Rodríguez',
    });
  };
  const fillValidAdvanced = async () => {
    component.switchToAdvanced();
    fillNaturalBasics();
    component.form.patchValue({ email: 'maria@ejemplo.com', phone: '' });
    component.form.patchValue({ document_type: 'CC' });
    await settle();
    component.form.patchValue({ document_number: '1020304050' });
    await settle();
    expect(component.form.valid).toBeTrue();
  };


  beforeEach(async () => {
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'info']);
    await TestBed.configureTestingModule({
      imports: [CustomerModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CustomersService,
          useValue: jasmine.createSpyObj('CustomersService', [
            'createCustomerAddress',
            'updateCustomerAddress',
          ]),
        },
        { provide: ToastService, useValue: toast },
        {
          provide: PriceTierCacheService,
          useValue: { getActiveTiers: () => of(TIERS) },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
            format: (v: number) => `$${Math.round(v)}`,
          },
        },
      ],
    })
      .overrideComponent(CustomerModalComponent, {
        remove: { imports: [AddressFormFieldsComponent] },
        add: { imports: [AddressFormFieldsStubComponent] },
      })
      .compileComponents();
  });

  afterEach(() => fixture?.destroy());

  describe('modo rápido', () => {
    it('el correo vacío no invalida (nombre, apellido y teléfono válidos)', async () => {
      await open();
      expect(component.mode()).toBe('quick');
      fillNaturalBasics();
      component.form.patchValue({ email: '', phone: '3001234567' });
      await settle();
      expect(component.form.controls['email'].valid).toBeTrue();
      expect(component.quickFormInvalid()).toBeFalse();
    });
  });

  describe('validadores por modo', () => {
    it('switchToAdvanced: correo requerido, teléfono opcional', async () => {
      await open();
      component.switchToAdvanced();
      component.form.patchValue({ email: '', phone: '' });
      const email = component.form.controls['email'];
      const phone = component.form.controls['phone'];
      expect(email.invalid).toBeTrue();
      expect(email.hasError('required')).toBeTrue();
      expect(phone.valid).toBeTrue();
    });

    it('advanced: tipo y número de documento obligatorios; quick: opcionales', async () => {
      await open();
      component.switchToAdvanced();
      fillNaturalBasics();
      component.form.patchValue({ document_type: 'CC' });
      await settle();
      expect(component.form.controls['document_number'].hasError('required')).toBeTrue();
      component.form.patchValue({ document_type: null });
      await settle();
      expect(component.form.controls['document_type'].hasError('required')).toBeTrue();

      component.switchToQuick();
      await settle();
      expect(component.form.controls['document_type'].valid).toBeTrue();
    });

    it('switchToQuick tras advanced: correo vuelve a opcional y teléfono a requerido', async () => {
      await open();
      component.switchToAdvanced();
      component.switchToQuick();
      component.form.patchValue({ email: '', phone: '' });
      expect(component.form.controls['email'].valid).toBeTrue();
      expect(component.form.controls['phone'].hasError('required')).toBeTrue();
    });
  });

  /**
   * QUI-1320 — Como cajero en el POS o en el detalle de una orden, quiero que
   * la creación completa (Tipo de persona…) pida solo el nombre, con el
   * documento opcional, para crear el cliente aunque no quiera dar más datos.
   * QUI-1336: el módulo Clientes usa la misma regla, al crear y al editar.
   */
  describe('QUI-1320 · solo el nombre es obligatorio (POS, Órdenes y Clientes)', () => {
    const warning = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="customer-modal-invoice-warning"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim() ?? null;
    const watchSave = () => {
      const saved: CreateCustomerRequest[] = [];
      component.save.subscribe((data) => saved.push(data));
      return saved;
    };

    it('modo rápido: crea solo con el nombre (sin apellido ni teléfono)', async () => {
      await open({ nameOnlyRequired: true });
      const saved = watchSave();
      component.form.patchValue({ first_name: 'Ana' });
      await settle();

      expect(component.quickFormInvalid()).toBeFalse();
      component.onSubmit();

      expect(saved.length).toBe(1);
      expect(saved[0].first_name).toBe('Ana');
      expect(saved[0].document_type).toBeNull();
    });

    it('configuración completa: documento, correo, apellido y dirección opcionales', async () => {
      await open({ nameOnlyRequired: true });
      const saved = watchSave();
      component.switchToAdvanced();
      component.form.patchValue({ person_type: 'NATURAL', first_name: 'Ana' });
      await settle();

      const invalid = Object.entries(component.form.controls)
        .filter(([, c]) => c.invalid)
        .map(([name]) => name);
      expect(invalid).toEqual([]);
      component.onSubmit();

      expect(saved.length).toBe(1);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('elegir el tipo sin número no bloquea y el tipo no viaja', async () => {
      await open({ nameOnlyRequired: true });
      const saved = watchSave();
      component.switchToAdvanced();
      component.form.patchValue({ person_type: 'NATURAL', first_name: 'Ana', document_type: 'CC' });
      await settle();

      expect(component.form.controls['document_number'].valid).toBeTrue();
      component.onSubmit();

      expect(saved[0].document_type).toBeNull();
    });

    it('lo que se escribe se sigue validando (correo y formato del documento)', async () => {
      await open({ nameOnlyRequired: true });
      component.switchToAdvanced();
      component.form.patchValue({ person_type: 'NATURAL', first_name: 'Ana', email: 'no-es-correo', document_type: 'CC' });
      await settle();
      component.form.patchValue({ document_number: '12' });
      await settle();

      expect(component.form.controls['email'].hasError('email')).toBeTrue();
      expect(component.form.controls['document_number'].hasError('pattern')).toBeTrue();
    });

    it('sin nombre no guarda', async () => {
      await open({ nameOnlyRequired: true });
      const saved = watchSave();
      component.switchToAdvanced();
      component.form.patchValue({ person_type: 'NATURAL', first_name: '' });
      await settle();

      component.onSubmit();

      expect(saved).toEqual([]);
      expect(component.form.controls['first_name'].hasError('required')).toBeTrue();
    });

    it('un nombre o una razón social de solo espacios no guarda', async () => {
      await open({ nameOnlyRequired: true });
      const saved = watchSave();
      component.form.patchValue({ first_name: '   ' });
      await settle();
      expect(component.quickFormInvalid()).toBeTrue();
      component.onSubmit();
      expect(component.getFieldError('first_name')).toBe('El nombre es obligatorio');

      component.switchToAdvanced();
      component.form.patchValue({ person_type: 'JURIDICA' });
      await settle();
      component.form.patchValue({ legal_name: '   ' });
      component.onSubmit();
      expect(component.getFieldError('legal_name')).toBe('La razón social es obligatoria');
      expect(saved).toEqual([]);
    });

    it('avisa que sin documento y apellido la factura sale a Consumidor final (CF)', async () => {
      await open({ nameOnlyRequired: true });
      component.switchToAdvanced();
      component.form.patchValue({ person_type: 'NATURAL', first_name: 'Ana' });
      await settle();

      expect(warning()).toContain('faltan el número de documento y el apellido');
      expect(warning()).toContain('Consumidor final (CF)');

      component.form.patchValue({ last_name: 'Pérez', document_type: 'CC' });
      await settle();
      component.form.patchValue({ document_number: '1020304050' });
      await settle();
      expect(warning()).toBeNull();
    });

    it('sin `nameOnlyRequired` (membresías, mesas, facturas) no hay aviso y el documento sigue obligatorio', async () => {
      await open();
      component.switchToAdvanced();
      component.form.patchValue({ person_type: 'NATURAL', first_name: 'Ana', document_type: 'CC' });
      await settle();

      expect(warning()).toBeNull();
      expect(component.form.controls['document_number'].hasError('required')).toBeTrue();
      expect(component.form.controls['last_name'].hasError('required')).toBeTrue();
    });
  });

  /**
   * QUI-1336 — Como asesor en Clientes, quiero editar después al cliente que
   * creé solo con el nombre, sin que me exija lo que sigue faltando.
   */
  describe('QUI-1336 · editar un cliente con datos incompletos', () => {
    const edit = async (customer: Record<string, unknown>) => {
      await open({
        nameOnlyRequired: true,
        customer: { id: 9, ...customer } as unknown as Customer,
      });
      const saved: CreateCustomerRequest[] = [];
      component.save.subscribe((data) => saved.push(data));
      return saved;
    };

    it('creado solo con el nombre: abre sin errores en rojo y guarda lo que se agregue', async () => {
      const saved = await edit({ first_name: 'Ana', last_name: '', email: null, phone: null });
      for (const field of ['last_name', 'email', 'document_type', 'document_number']) {
        expect(component.getFieldError(field)).withContext(field).toBe('');
      }

      component.form.patchValue({ phone: '3001234567' });
      await settle();
      component.onSubmit();

      expect(saved.length).toBe(1);
      expect(saved[0].phone).toBe('3001234567');
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('empresa creada solo con la razón social: sin aviso de NIT y se guarda sin documento', async () => {
      const saved = await edit({
        person_type: 'JURIDICA',
        legal_name: 'Acme S.A.S',
        first_name: '',
        last_name: '',
        document_type: null,
        document_number: null,
      });
      expect(component.legalPersonDocumentTypeWarning()).toBeFalse();

      component.onSubmit();

      expect(saved.length).toBe(1);
      expect(saved[0].legal_name).toBe('Acme S.A.S');
      expect(saved[0].document_type).toBeNull();
    });

    it('un correo ya guardado se puede cambiar, pero no dejar vacío', async () => {
      const saved = await edit({ first_name: 'Ana', last_name: 'Pérez', email: 'ana@ejemplo.com' });
      component.form.patchValue({ email: '' });
      await settle();
      component.onSubmit();

      expect(saved).toEqual([]);
      expect(component.getFieldError('email')).toBe(
        'El correo no se puede dejar vacío; escribe el nuevo.',
      );

      component.form.patchValue({ email: 'nueva@ejemplo.com' });
      component.onSubmit();
      expect(saved[0].email).toBe('nueva@ejemplo.com');
    });

    it('tras editar a alguien con correo, crear vuelve a pedir solo el nombre', async () => {
      await edit({ first_name: 'Ana', email: 'ana@ejemplo.com' });
      fixture.componentRef.setInput('isOpen', false);
      fixture.componentRef.setInput('customer', null);
      await settle();
      fixture.componentRef.setInput('isOpen', true);
      await settle();
      component.form.patchValue({ first_name: 'Luis' });
      await settle();

      expect(component.quickFormInvalid()).toBeFalse();
    });

    it('un CIIU escrito y luego borrado viaja vacío, no como formato inválido', async () => {
      const saved = await edit({ first_name: 'Ana', ciiu_code: '4711' });
      component.form.patchValue({ ciiu_code: '' });
      component.onSubmit();
      expect(saved[0].ciiu_code).toBeNull();
    });
  });

  /** QUI-1336 — con el formulario de dirección real, no el sustituto. */
  describe('QUI-1336 · dirección opcional (formulario real)', () => {
    const BOGOTA = {
      code: '11001',
      name: 'Bogotá, D.C.',
      department_code: '11',
      department_name: 'Bogotá, D.C.',
      postal_code: null,
    };
    const REQUIRED_TEXTS = [
      'Ingresa una dirección válida',
      'El departamento es obligatorio',
      'La ciudad del catálogo es obligatoria',
      'Este campo es requerido',
    ];
    const INCOMPLETE = 'Completa la dirección fiscal y el municipio DIAN, o déjala vacía.';

    const address = () =>
      fixture.debugElement.query(By.directive(AddressFormFieldsComponent))
        .componentInstance as AddressFormFieldsComponent;
    const visibleErrors = () => {
      const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
      return REQUIRED_TEXTS.filter((message) => text.includes(message));
    };
    const typeStreet = async (value: string) => {
      const input = fixture.debugElement
        .query(By.directive(AddressFormFieldsComponent))
        .nativeElement.querySelector('input') as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event('input'));
      input.dispatchEvent(new Event('blur'));
      await settle();
    };
    const clearButton = () =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        '[data-testid="customer-modal-clear-address"]',
      );
    const openWith = async (
      customer: Record<string, unknown>,
      nameOnlyRequired = true,
    ) => {
      await open({
        nameOnlyRequired,
        customer: { id: 9, first_name: 'Ana', ...customer } as unknown as Customer,
      });
      await settle();
      const saved: CreateCustomerRequest[] = [];
      component.save.subscribe((data) => saved.push(data));
      return saved;
    };

    beforeEach(async () => {
      TestBed.overrideComponent(CustomerModalComponent, {
        remove: { imports: [AddressFormFieldsStubComponent] },
        add: { imports: [AddressFormFieldsComponent] },
      });
      TestBed.overrideProvider(DianMunicipalityLookupService, {
        useValue: {
          setBaseUrl: () => undefined,
          listDepartments: () => of([{ code: '11', name: 'Bogotá, D.C.' }]),
          listByDepartment: () => of([BOGOTA]),
          resolveByCode: () => of(BOGOTA),
          resolveByName: () => of(BOGOTA),
        },
      });
      TestBed.overrideProvider(GeocodingService, {
        useValue: {
          forward: () => of(null),
          reverse: () => of(null),
          municipalityCenter: () => of(null),
        },
      });
      await TestBed.compileComponents();
    });

    it('editar un cliente sin dirección no la pinta en rojo, ni al pasar por el campo, y guarda', async () => {
      const saved = await openWith({});
      expect(visibleErrors()).toEqual([]);

      await typeStreet('');
      expect(visibleErrors()).toEqual([]);

      component.onSubmit();
      expect(saved.length).toBe(1);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('una dirección a medias frena el guardado y dice qué falta; borrarla permite guardar', async () => {
      const saved = await openWith({});
      await typeStreet('Calle 10 # 5-20');
      expect(visibleErrors()).toEqual([]);

      component.onSubmit();
      await settle();
      expect(saved).toEqual([]);
      expect(toast.error).toHaveBeenCalledOnceWith(INCOMPLETE);
      expect(visibleErrors()).toEqual([
        'El departamento es obligatorio',
        'La ciudad del catálogo es obligatoria',
      ]);

      await typeStreet('');
      expect(visibleErrors()).toEqual([]);
      component.onSubmit();
      expect(saved.length).toBe(1);
    });

    it('«Vaciar dirección» quita también el departamento elegido', async () => {
      const saved = await openWith({});
      expect(clearButton()).toBeNull();
      address().onDepartmentChange('11');
      await settle();
      component.onSubmit();
      expect(saved).toEqual([]);

      clearButton()!.click();
      await settle();
      expect(address().selectedDepartmentCode()).toBeNull();
      expect(clearButton()).toBeNull();
      expect(visibleErrors()).toEqual([]);
      component.onSubmit();
      expect(saved.length).toBe(1);
    });

    it('una dirección ya guardada no se da por quitada al borrar el texto', async () => {
      const saved = await openWith({ addresses: [{ id: 5, type: 'shipping', is_primary: true, ...ADDRESS }] });
      expect(clearButton()).toBeNull();
      await typeStreet('');
      component.onSubmit();

      expect(saved).toEqual([]);
      expect(toast.error).toHaveBeenCalledOnceWith(
        'Completa la dirección fiscal y el municipio DIAN.',
      );
    });

    it('sin `nameOnlyRequired` la dirección sigue obligatoria y en rojo al editar', async () => {
      await openWith({}, false);
      expect(visibleErrors()).toContain('El departamento es obligatorio');
    });
  });

  describe('Más datos', () => {
    it('está plegado por defecto', async () => {
      await open();
      component.switchToAdvanced();
      await settle();
      expect(component.showMoreData()).toBeFalse();
    });

    it('se despliega solo si un campo propio queda inválido y tocado (CIIU)', async () => {
      await open();
      component.switchToAdvanced();
      const ciiu = component.form.controls['ciiu_code'];
      ciiu.setValue('abc');
      expect(component.showMoreData()).toBeFalse();
      ciiu.markAsTouched();
      expect(component.showMoreData()).toBeTrue();
    });

    it('se despliega solo si el teléfono queda inválido y tocado', async () => {
      await open();
      component.switchToAdvanced();
      const phone = component.form.controls['phone'];
      phone.setValue('123');
      phone.markAsTouched();
      expect(component.showMoreData()).toBeTrue();
    });
  });

  describe('prefill', () => {
    it('edición de un cliente sin correo arranca en advanced con el correo en rojo', async () => {
      await open({
        customer: {
          id: 9,
          email: '',
          first_name: 'Ana',
          last_name: 'Pérez',
          phone: '3001234567',
          person_type: 'NATURAL',
          document_type: 'CC',
          document_number: '1020304050',
        } as unknown as Customer,
      });
      expect(component.mode()).toBe('advanced');
      const email = component.form.controls['email'];
      expect(email.touched).toBeTrue();
      expect(email.invalid).toBeTrue();
      expect(component.getFieldError('email')).toBe(
        'El correo es obligatorio para facturar electrónicamente',
      );
    });

    it('initialValues en crear siguen en el formulario', async () => {
      await open({
        initialValues: {
          person_type: 'JURIDICA',
          document_type: 'NIT',
          document_number: '900123456',
          legal_name: 'Acme S.A.S',
        },
      });
      await settle();
      const raw = component.form.getRawValue();
      expect(raw.document_number).toBe('900123456');
      expect(raw.legal_name).toBe('Acme S.A.S');
    });

    it('QUI-1266: persona jurídica explica por qué el tipo queda en NIT y cómo cambiarlo', async () => {
      await open({
        initialValues: { person_type: 'JURIDICA', document_type: 'NIT', document_number: '900123456' },
      });
      component.switchToAdvanced();
      await settle();
      const hint = () =>
        (fixture.nativeElement as HTMLElement).querySelector('[data-testid="legal-person-nit-hint"]');
      expect(component.form.controls['document_type'].disabled).toBeTrue();
      expect(hint()?.textContent).toContain('cambia «Tipo de persona» a Persona natural');

      component.form.patchValue({ person_type: 'NATURAL' });
      await settle();
      expect(component.form.controls['document_type'].enabled).toBeTrue();
      expect(hint()).toBeNull();
    });
  });

  describe('onSubmit en modo completo', () => {

    it('sin dirección válida no emite save', async () => {
      await open();
      await fillValidAdvanced();
      const saveSpy = jasmine.createSpy('save');
      const addressSpy = jasmine.createSpy('addressData');
      component.save.subscribe(saveSpy);
      component.addressData.subscribe(addressSpy);
      component.addressValid.set(false);

      component.onSubmit();

      expect(saveSpy).not.toHaveBeenCalled();
      expect(addressSpy).not.toHaveBeenCalled();
      expect(component.submitAttempted()).toBeTrue();
      expect(toast.error).toHaveBeenCalledWith(
        'Completa la dirección fiscal y el municipio DIAN.',
      );
    });

    it('con dirección válida emite addressData y save con las mismas claves de siempre', async () => {
      await open();
      await fillValidAdvanced();
      const order: string[] = [];
      const saves: CreateCustomerRequest[] = [];
      const addresses: AddressPayload[] = [];
      component.save.subscribe((data) => {
        order.push('save');
        saves.push(data);
      });
      component.addressData.subscribe((data) => {
        order.push('address');
        addresses.push(data);
      });
      component.addressValid.set(true);
      component.addressPayload.set(ADDRESS);

      component.onSubmit();

      expect(order).toEqual(['address', 'save']);
      expect(addresses[0]).toEqual(ADDRESS);
      const saved = saves[0];
      // La tarifa preferencial solo viaja si la ficha de clientes la muestra.
      expect(Object.keys(saved).sort()).toEqual(
        Object.keys(component.form.getRawValue())
          .filter(
            (key) =>
              ![
                'price_tier_id',
                'contact_consent',
                'smart_ads_consent',
                'whatsapp_username',
              ].includes(key),
          )
          .sort(),
      );
      expect(Object.keys(saved).sort()).toEqual(
        [
          'email',
          'first_name',
          'last_name',
          'legal_name',
          'phone',
          'document_type',
          'document_number',
          'verification_digit',
          'ciiu_code',
          'tax_regime',
          'person_type',
          'is_withholding_agent',
          'fiscal_responsibilities',
        ].sort(),
      );
      expect(saved.email).toBe('maria@ejemplo.com');
    });
  });

  describe('QUI-1257 · usuario de WhatsApp', () => {
    const submit = (): CreateCustomerRequest[] => {
      const saves: CreateCustomerRequest[] = [];
      component.save.subscribe((data) => saves.push(data));
      component.onSubmit();
      return saves;
    };
    const LAURA = {
      id: 9,
      email: 'laura@correo.co',
      first_name: 'Laura',
      last_name: 'Gómez',
      phone: '3001234567',
      person_type: 'NATURAL',
      document_type: 'CC',
      document_number: '1020304050',
      whatsapp_username: 'laura.g',
    } as unknown as Customer;

    it('crea el cliente solo con el usuario, sin teléfono', async () => {
      await open();
      fillNaturalBasics();
      component.form.patchValue({ whatsapp_username: '@Laura.G' });
      await settle();
      expect(component.quickFormInvalid()).toBeFalse();
      expect(submit()[0].whatsapp_username).toBe('laura.g');
    });

    it('sin usuario el teléfono sigue siendo obligatorio y se dice qué falta', async () => {
      await open();
      fillNaturalBasics();
      component.form.patchValue({ whatsapp_username: 'laura.g' });
      component.form.patchValue({ whatsapp_username: ' @ ' });
      await settle();
      expect(component.quickFormInvalid()).toBeTrue();
      expect(submit()).toEqual([]);
      expect(component.getFieldError('phone')).toBe('Escribe el teléfono o el usuario de WhatsApp');
    });

    it('un teléfono a medias no pasa aunque haya usuario', async () => {
      await open();
      fillNaturalBasics();
      component.form.patchValue({ whatsapp_username: 'laura.g', phone: '300' });
      expect(component.quickFormInvalid()).toBeTrue();
    });

    it('un usuario inválido se explica y no se guarda', async () => {
      await open();
      fillNaturalBasics();
      component.form.patchValue({ phone: '3001234567', whatsapp_username: 'ab' });
      expect(submit()).toEqual([]);
      expect(component.getFieldError('whatsapp_username')).toContain('entre 3 y 35 caracteres');
    });

    it('al reabrir el alta el teléfono vuelve a ser obligatorio', async () => {
      await open({ initialValues: { whatsapp_username: 'laura.g' } });
      await settle();
      expect(component.form.controls['phone'].hasError('required')).toBeFalse();
      fixture.componentRef.setInput('isOpen', false);
      fixture.componentRef.setInput('initialValues', null);
      await settle();
      fixture.componentRef.setInput('isOpen', true);
      await settle();
      expect(component.form.controls['phone'].hasError('required')).toBeTrue();
    });

    it('al editar sin tocarlo no viaja; vaciarlo lo quita', async () => {
      await open({ customer: LAURA });
      component.addressValid.set(true);
      expect(component.form.controls['whatsapp_username'].value).toBe('laura.g');
      expect('whatsapp_username' in submit()[0]).toBeFalse();
      component.form.patchValue({ whatsapp_username: '' });
      expect(submit()[0].whatsapp_username).toBeNull();
    });

    it('QUI-1263: al editar, «Más datos» dice que ahí está el usuario de WhatsApp', async () => {
      await open({ customer: LAURA });
      const toggle = (fixture.nativeElement as HTMLElement).querySelector(
        '[aria-controls="customer-modal-more-data"]',
      );
      expect(toggle?.textContent).toContain('usuario de WhatsApp');
    });

    it('QUI-1263: cambiar el usuario viaja y se ve al reabrir la ficha', async () => {
      await open({ customer: LAURA });
      component.addressValid.set(true);
      component.form.patchValue({ whatsapp_username: '@Laura.Nueva' });
      const saved = submit()[0];
      expect(saved.whatsapp_username).toBe('laura.nueva');
      fixture.componentRef.setInput('isOpen', false);
      fixture.componentRef.setInput('customer', null);
      await settle();
      fixture.componentRef.setInput('customer', { ...LAURA, whatsapp_username: saved.whatsapp_username });
      fixture.componentRef.setInput('isOpen', true);
      await settle();
      expect(component.form.controls['whatsapp_username'].value).toBe('laura.nueva');
    });

    it('una ficha que no trae el dato no lo borra al guardar', async () => {
      const { whatsapp_username: _omit, ...partial } = LAURA;
      await open({ customer: partial as Customer });
      component.addressValid.set(true);
      expect('whatsapp_username' in submit()[0]).toBeFalse();
    });
  });

  describe('permisos de comunicación', () => {
    it('el personal ve el texto para el personal, no el dirigido al cliente', async () => {
      await open();
      const text = (fixture.nativeElement as HTMLElement).ownerDocument.body.textContent ?? '';
      expect(text).toContain('Permiso para comunicarnos contigo');
      expect(text).toContain('El cliente acepta recibir ofertas y novedades');
      expect(text).not.toContain('respondiendo BAJA');
    });

    it('crear sin tocar los permisos los muestra encendidos pero no los envía (queda «sin dato», decisión 7C)', async () => {
      await open();
      fillNaturalBasics();
      component.form.patchValue({ phone: '3001234567' });
      const saves: CreateCustomerRequest[] = [];
      component.save.subscribe((d) => saves.push(d));

      expect(component.form.controls['contact_consent'].value).toBeTrue();
      component.onSubmit();

      expect('contact_consent' in saves[0]).toBeFalse();
      expect('smart_ads_consent' in saves[0]).toBeFalse();
      expect('consent_source' in saves[0]).toBeFalse();
    });

    it('crear con un permiso apagado envía solo ese permiso y el origen', async () => {
      await open();
      fillNaturalBasics();
      component.form.patchValue({ phone: '3001234567' });
      const contact = component.form.controls['contact_consent'];
      contact.setValue(false);
      contact.markAsDirty();
      const saves: CreateCustomerRequest[] = [];
      component.save.subscribe((d) => saves.push(d));

      component.onSubmit();

      expect(saves[0].contact_consent).toBeFalse();
      expect('smart_ads_consent' in saves[0]).toBeFalse();
      expect(saves[0].consent_source).toBe('customer_form');
    });

    const existing = {
      id: 7,
      email: 'maria@ejemplo.com',
      first_name: 'María',
      last_name: 'Rodríguez',
      phone: '3001234567',
      person_type: 'NATURAL',
      document_type: 'CC',
      document_number: '1020304050',
      contact_consent: false,
      smart_ads_consent: true,
    } as Customer;

    const stubAddressSave = () => {
      const service = TestBed.inject(CustomersService) as jasmine.SpyObj<CustomersService>;
      service.createCustomerAddress.and.returnValue(of({ id: 1 }));
      service.updateCustomerAddress.and.returnValue(of({ id: 1 }));
    };

    it('editar sin tocar los toggles no envía campos de permiso', async () => {
      stubAddressSave();
      await open({ customer: existing });
      const saves: CreateCustomerRequest[] = [];
      component.save.subscribe((d) => saves.push(d));

      expect(component.form.controls['contact_consent'].value).toBeFalse();
      expect(component.form.controls['smart_ads_consent'].value).toBeTrue();
      await fillValidAdvanced();
      component.addressValid.set(true);
      component.addressPayload.set(ADDRESS);
      component.onSubmit();

      expect(saves.length).toBe(1);
      expect('contact_consent' in saves[0]).toBeFalse();
      expect('smart_ads_consent' in saves[0]).toBeFalse();
      expect('consent_source' in saves[0]).toBeFalse();
    });

    it('editar y cambiar un permiso envía solo ese permiso con su origen', async () => {
      stubAddressSave();
      await open({ customer: existing });
      const saves: CreateCustomerRequest[] = [];
      component.save.subscribe((d) => saves.push(d));
      const contact = component.form.controls['contact_consent'];
      contact.setValue(true);
      contact.markAsDirty();
      await fillValidAdvanced();
      component.addressValid.set(true);
      component.addressPayload.set(ADDRESS);

      component.onSubmit();

      expect(saves.length).toBe(1);
      expect(saves[0].contact_consent).toBeTrue();
      expect('smart_ads_consent' in saves[0]).toBeFalse();
      expect(saves[0].consent_source).toBe('customer_form');
    });
  });

  describe('tarifa preferencial', () => {
    const quickSave = () => {
      const saves: CreateCustomerRequest[] = [];
      component.save.subscribe((data) => saves.push(data));
      fillNaturalBasics();
      component.form.patchValue({ phone: '3001234567' });
      component.onSubmit();
      return saves;
    };

    it('fuera de la ficha de clientes no se muestra ni viaja', async () => {
      await open();
      expect(fixture.nativeElement.textContent).not.toContain('Tarifa preferencial');
      expect(quickSave()[0]).not.toEqual(
        jasmine.objectContaining({ price_tier_id: jasmine.anything() }),
      );
    });

    it('en la ficha de clientes se elige una tarifa de cliente y se guarda', async () => {
      fixture = TestBed.createComponent(CustomerModalComponent);
      component = fixture.componentInstance;
      fixture.componentRef.setInput('showPriceTier', true);
      fixture.componentRef.setInput('isOpen', true);
      await settle();

      expect(fixture.nativeElement.textContent).toContain('Tarifa preferencial');
      expect(component.priceTierOptions().map((o) => o.label)).toEqual([
        'Sin tarifa',
        'Mayorista',
      ]);
      component.form.patchValue({ price_tier_id: 1 });
      expect(quickSave()[0].price_tier_id).toBe(1);
    });

    it('editar un cliente con tarifa la precarga y "Sin tarifa" la quita (null)', async () => {
      fixture = TestBed.createComponent(CustomerModalComponent);
      component = fixture.componentInstance;
      fixture.componentRef.setInput('showPriceTier', true);
      fixture.componentRef.setInput('customer', {
        id: 5,
        first_name: 'Ana',
        last_name: 'Díaz',
        price_tier_id: 1,
      } as Customer);
      fixture.componentRef.setInput('isOpen', true);
      await settle();

      expect(component.form.get('price_tier_id')?.value).toBe(1);
      component.form.patchValue({ price_tier_id: '' });
      const raw = component.form.getRawValue();
      expect(raw.price_tier_id).toBe('');
    });
  });

  describe('vexiFillForm', () => {
    it('en modo completo no reporta válido sin dirección', async () => {
      await open();
      component.switchToAdvanced();
      const result = component.vexiFillForm({
        person_type: 'NATURAL',
        first_name: 'María',
        last_name: 'Rodríguez',
        email: 'maria@ejemplo.com',
      });
      expect(result.valid).toBeFalse();
      expect(result.validation_errors.some((e) => e.field === 'address')).toBeTrue();
    });
  });

  describe('edición coordinada de dirección (QUI-1267)', () => {
    const customerWithAddress = (
      addressOverrides: Record<string, unknown> = {},
    ): Customer =>
      ({
        id: 7,
        email: 'maria@ejemplo.com',
        first_name: 'María',
        last_name: 'Rodríguez',
        phone: '3001234567',
        person_type: 'NATURAL',
        document_type: 'CC',
        document_number: '1020304050',
        addresses: [
          {
            id: 91,
            address_line1: ADDRESS.address_line1,
            address_line2: null,
            city: ADDRESS.city,
            state_province: ADDRESS.state_province,
            country_code: ADDRESS.country_code,
            postal_code: null,
            phone_number: null,
            latitude: null,
            longitude: null,
            municipality_code: ADDRESS.municipality_code,
            type: 'shipping',
            is_primary: true,
            ...addressOverrides,
          },
        ],
      }) as Customer;

    it('sin tocar la dirección: no llama updateCustomerAddress, no muestra toast y emite addressEdit(null) antes de save', async () => {
      const service = TestBed.inject(
        CustomersService,
      ) as jasmine.SpyObj<CustomersService>;
      await open({ customer: customerWithAddress() });
      fixture.componentRef.setInput('deferAddressSave', true);
      await settle();

      const events: string[] = [];
      let emittedEdit: PendingCustomerAddressEdit | null | undefined;
      component.addressEdit.subscribe((edit) => {
        emittedEdit = edit;
        events.push('addressEdit');
      });
      component.save.subscribe(() => events.push('save'));

      // Simula hidratación de la dirección existente sin cambios.
      component.addressValid.set(true);
      component.addressPayload.set({ ...ADDRESS });
      component.form.patchValue({ document_number: '9988776655' });
      await settle();

      component.onSubmit();

      expect(events).toEqual(['addressEdit', 'save']);
      expect(emittedEdit).toBeNull();
      expect(service.updateCustomerAddress).not.toHaveBeenCalled();
      expect(service.createCustomerAddress).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('al cambiar una dirección billing no principal: emite addressEdit sin pisar type ni is_primary', async () => {
      const service = TestBed.inject(
        CustomersService,
      ) as jasmine.SpyObj<CustomersService>;
      await open({
        customer: customerWithAddress({ type: 'billing', is_primary: false }),
      });
      fixture.componentRef.setInput('deferAddressSave', true);
      await settle();

      const events: string[] = [];
      let emittedEdit: PendingCustomerAddressEdit | null | undefined;
      component.addressEdit.subscribe((edit) => {
        emittedEdit = edit;
        events.push('addressEdit');
      });
      component.save.subscribe(() => events.push('save'));

      component.addressValid.set(true);
      component.addressPayload.set({
        ...ADDRESS,
        address_line1: 'Carrera 43A # 1-50',
      });
      component.onSubmit();

      expect(events).toEqual(['addressEdit', 'save']);
      expect(emittedEdit).toBeTruthy();
      expect(emittedEdit!.existingAddressId).toBe(91);
      expect(emittedEdit!.dto.address_line_1).toBe('Carrera 43A # 1-50');
      expect('type' in emittedEdit!.dto).toBeFalse();
      expect('is_primary' in emittedEdit!.dto).toBeFalse();
      expect(service.updateCustomerAddress).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('cliente sin dirección previa: emite addressEdit con existingAddressId=null y type=shipping', async () => {
      const withoutAddress = {
        ...customerWithAddress(),
        addresses: [],
      } as Customer;
      await open({ customer: withoutAddress });
      fixture.componentRef.setInput('deferAddressSave', true);
      await settle();

      let emittedEdit: PendingCustomerAddressEdit | null | undefined;
      component.addressEdit.subscribe((edit) => {
        emittedEdit = edit;
      });
      component.addressValid.set(true);
      component.addressPayload.set({ ...ADDRESS });

      component.onSubmit();

      expect(emittedEdit).toBeTruthy();
      expect(emittedEdit!.existingAddressId).toBeNull();
      expect(emittedEdit!.dto.type).toBe('shipping');
      expect(emittedEdit!.dto.is_primary).toBeTrue();
      expect(emittedEdit!.dto.customer_id).toBe(7);
    });

    it('consumidor legacy (deferAddressSave=false) sin cambios en dirección no llama PATCH ni muestra toast', async () => {
      const service = TestBed.inject(
        CustomersService,
      ) as jasmine.SpyObj<CustomersService>;
      await open({ customer: customerWithAddress() });

      const saves: CreateCustomerRequest[] = [];
      component.save.subscribe((d) => saves.push(d));
      component.addressValid.set(true);
      component.addressPayload.set({ ...ADDRESS });

      component.onSubmit();

      expect(saves.length).toBe(1);
      expect(service.updateCustomerAddress).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
    });
  });
});

describe('CustomerModalComponent — dirección con el formulario real (QUI-1267)', () => {
  const BOGOTA = {
    code: '11001',
    name: 'Bogotá, D.C.',
    department_code: '11',
    department_name: 'Bogotá, D.C.',
    postal_code: '110111',
  };
  const CUSTOMER = {
    id: 7,
    email: 'maria@ejemplo.com',
    first_name: 'María',
    last_name: 'Rodríguez',
    phone: '3001234567',
    person_type: 'NATURAL',
    document_type: 'CC',
    document_number: '1020304050',
    addresses: [
      {
        ...ADDRESS,
        id: 91,
        latitude: '4.65',
        longitude: '-74.05',
        type: 'shipping',
        is_primary: true,
      },
    ],
  } as unknown as Customer;

  let fixture: ComponentFixture<CustomerModalComponent>;
  let component: CustomerModalComponent;
  let addressForm: AddressFormFieldsComponent;
  let edits: (PendingCustomerAddressEdit | null)[];

  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [CustomerModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CustomersService,
          useValue: jasmine.createSpyObj('CustomersService', [
            'createCustomerAddress',
            'updateCustomerAddress',
          ]),
        },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'info']),
        },
        { provide: PriceTierCacheService, useValue: { getActiveTiers: () => of([]) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            currencySymbol: signal('$'),
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
            format: (v: number) => `$${v}`,
          },
        },
        {
          provide: DianMunicipalityLookupService,
          useValue: {
            listDepartments: () => of([{ code: '11', name: 'Bogotá, D.C.' }]),
            listByDepartment: () => of([BOGOTA]),
            resolveByName: () => of(BOGOTA),
            resolveByCode: () => of(BOGOTA),
            setBaseUrl: () => undefined,
          },
        },
        {
          // El mapa nunca logra ubicar la dirección escrita.
          provide: GeocodingService,
          useValue: {
            forward: () => of(null),
            reverse: () => of(null),
            municipalityCenter: () => of(null),
          },
        },
      ],
    });
    fixture = TestBed.createComponent(CustomerModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('customer', CUSTOMER);
    fixture.componentRef.setInput('deferAddressSave', true);
    fixture.componentRef.setInput('isOpen', true);
    await settle();
    await settle();
    addressForm = fixture.debugElement.query(
      By.directive(AddressFormFieldsComponent),
    ).componentInstance;
    edits = [];
    component.addressEdit.subscribe((edit) => edits.push(edit));
    // La dirección guardada llegó al formulario: sin esto, «null» no probaría nada.
    expect(component.addressValid()).toBeTrue();
    expect(component.addressPayload()?.latitude).toBe(4.65);
  });

  afterEach(() => fixture.destroy());

  it('sin tocar la dirección emite null', () => {
    component.form.patchValue({ document_number: '9988776655' });
    component.onSubmit();
    expect(edits).toEqual([null]);
  });

  it('mover el pin cuenta como cambio y envía las coordenadas nuevas', () => {
    addressForm.onLocated({ lat: 4.7, lng: -74.1 });
    component.onSubmit();
    expect(edits.length).toBe(1);
    expect(edits[0]?.existingAddressId).toBe(91);
    expect(edits[0]?.dto).toEqual(
      jasmine.objectContaining({ latitude: '4.7', longitude: '-74.1' }),
    );
  });

  const openWith = async (address: Record<string, unknown>) => {
    const saved = (CUSTOMER as unknown as { addresses: object[] }).addresses[0];
    fixture.componentRef.setInput('customer', {
      ...CUSTOMER,
      addresses: [{ ...saved, ...address }],
    });
    await settle();
    await settle();
    expect(component.addressValid()).toBeTrue();
    expect(component.addressPayload()?.municipality_code).toBe('11001');
  };
  const LEGACY = { city: 'Bogota', state_province: 'Bogota', municipality_code: null };
  const CODE_ONLY: PendingCustomerAddressEdit = {
    existingAddressId: 91,
    dto: { municipality_code: '11001' },
    municipalityCodeOnly: true,
  };

  it('dirección antigua sin código DANE y sin tocar: completa solo el código', async () => {
    await openWith({ ...LEGACY, type: 'billing', is_primary: false });
    component.onSubmit();
    expect(edits).toEqual([CODE_ONLY]);
  });

  it('sin código DANE y guardando desde el modo rápido: también completa solo el código', async () => {
    await openWith(LEGACY);
    component.switchToQuick();
    await settle();
    component.onSubmit();
    expect(edits).toEqual([CODE_ONLY]);
  });

  it('si la ficha no trae el dato del código, no lo da por vacío', async () => {
    await openWith({ ...LEGACY, municipality_code: undefined });
    component.onSubmit();
    expect(edits).toEqual([null]);
  });

  it('sin código DANE pero con la calle cambiada: envía la dirección completa', async () => {
    await openWith(LEGACY);
    const line = addressForm.form.get('address_line1')!;
    line.markAsDirty();
    line.setValue('Carrera 43A # 1-50');
    component.onSubmit();
    expect(edits[0]?.municipalityCodeOnly).toBeFalsy();
    expect(edits[0]?.dto).toEqual(
      jasmine.objectContaining({
        address_line_1: 'Carrera 43A # 1-50',
        municipality_code: '11001',
      }),
    );
  });

  it('sin deferAddressSave: si falla completar el código, guarda el cliente sin avisos', async () => {
    await openWith(LEGACY);
    fixture.componentRef.setInput('deferAddressSave', false);
    await settle();
    const service = TestBed.inject(CustomersService) as jasmine.SpyObj<CustomersService>;
    const toast = TestBed.inject(ToastService) as jasmine.SpyObj<ToastService>;
    service.updateCustomerAddress.and.returnValue(throwError(() => ({ status: 500 })));
    const saves: CreateCustomerRequest[] = [];
    component.save.subscribe((data) => saves.push(data));

    component.onSubmit();

    expect(service.updateCustomerAddress).toHaveBeenCalledOnceWith(91, {
      municipality_code: '11001',
    });
    expect(saves.length).toBe(1);
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('guardar antes de que el mapa responda: no conserva el punto anterior', () => {
    const line = addressForm.form.get('address_line1')!;
    line.markAsDirty();
    line.setValue('Carrera 43A # 1-50');
    // Sin esperar el debounce: el formulario aún tiene las coordenadas viejas.
    expect(component.addressPayload()?.latitude).toBe(4.65);
    component.onSubmit();
    expect(edits[0]?.dto.address_line_1).toBe('Carrera 43A # 1-50');
    expect(edits[0]?.dto.latitude).toBeNull();
    expect(edits[0]?.dto.longitude).toBeNull();
  });

  it('calle nueva que el mapa no ubica: envía las coordenadas en null', async () => {
    const line = addressForm.form.get('address_line1')!;
    line.markAsDirty();
    line.setValue('Carrera 43A # 1-50');
    // Espera el debounce de 500 ms de la búsqueda en el mapa.
    await new Promise((resolve) => setTimeout(resolve, 600));
    component.onSubmit();
    expect(edits.length).toBe(1);
    expect(edits[0]?.dto.address_line_1).toBe('Carrera 43A # 1-50');
    expect(edits[0]?.dto.latitude).toBeNull();
    expect(edits[0]?.dto.longitude).toBeNull();
  });
});
