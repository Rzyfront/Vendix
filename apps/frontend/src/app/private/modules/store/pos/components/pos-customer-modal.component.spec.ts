import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { Subject, of, throwError } from 'rxjs';

import { PosCustomerModalComponent } from './pos-customer-modal.component';
import { PosCustomerLookup, PosCustomerService } from '../services/pos-customer.service';
import { PosQueueService } from '../services/pos-queue.service';
import { CustomersService } from '../../customers/services/customers.service';
import { DialogService, ToastService } from '../../../../../shared/components';
import { DocumentPrintService } from '../../../../../shared/services/print';
import { StoreContextService } from '../../../../../core/services/store-context.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { PosCustomer, PosCustomerAddress } from '../models/customer.model';
import { CreateCustomerRequest } from '../../customers/models/customer.model';

describe('PosCustomerModalComponent — búsqueda con una línea por establecimiento', () => {
  let fixture: ComponentFixture<PosCustomerModalComponent>;
  let component: PosCustomerModalComponent;
  let service: jasmine.SpyObj<PosCustomerService>;

  const sede = (id: number, label: string, is_primary = false): PosCustomerAddress => ({
    id, label, address_line1: `Calle ${id}`, city: 'Cali', country_code: 'CO', type: 'shipping', is_primary,
  });
  const customer = (id: number, name: string, addresses: PosCustomerAddress[]): PosCustomer => ({
    id, email: `c${id}@test.co`, first_name: name, addresses,
    created_at: new Date(), updated_at: new Date(),
  });
  const acme = customer(1, 'ACME', [sede(10, 'Sede Norte', true), sede(11, 'Sede Sur')]);
  const ana = customer(2, 'Ana', []);

  beforeEach(() => {
    service = jasmine.createSpyObj<PosCustomerService>('PosCustomerService', ['searchCustomers']);
    service.searchCustomers.and.returnValue(
      of({ data: [acme, ana], total: 2, page: 1, limit: 10, totalPages: 1 }),
    );
    TestBed.configureTestingModule({
      imports: [PosCustomerModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: {} } }),
        { provide: PosCustomerService, useValue: service },
        { provide: CustomersService, useValue: {} },
        { provide: PosQueueService, useValue: {} },
        { provide: DocumentPrintService, useValue: {} },
        { provide: StoreContextService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']),
        },
      ],
    });
    fixture = TestBed.createComponent(PosCustomerModalComponent);
    component = fixture.componentInstance;
    // La búsqueda va con debounceTime(300): reloj simulado (sin zone.js).
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 10, 23));
  });

  afterEach(() => jasmine.clock().uninstall());
  const tick = (ms: number) => jasmine.clock().tick(ms);

  it('lista una línea por sede y al elegirla emite el cliente con esa sede', () => {
    component.onSearch('ac');
    tick(300);

    expect(component.searchRows().map((r) => r.key)).toEqual(['1-10', '1-11', '2']);

    // Elegir cierra el modal y limpia el listado: se guardan las filas antes.
    const rows = component.searchRows();
    const emitted: PosCustomer[] = [];
    component.customerSelected.subscribe((c) => emitted.push(c));
    component.selectRow(rows[1]);
    expect(emitted[0].preferred_address_id).toBe(11);

    component.selectRow(rows[2]);
    expect(emitted[1]).toBe(ana);
  });

  it('renderiza la sede en la fila del resultado', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    component.onSearch('ac');
    tick(300);
    fixture.detectChanges();

    const text = (document.body.textContent ?? '') + (fixture.nativeElement.textContent ?? '');
    expect(text).toContain('Sede Sur · Calle 11, Cali');
    expect(text).toContain('Principal');
  });
});

describe('PosCustomerModalComponent — error al crear cliente (QUI-461)', () => {
  let fixture: ComponentFixture<PosCustomerModalComponent>;
  let component: PosCustomerModalComponent;
  let service: jasmine.SpyObj<PosCustomerService>;
  let toast: jasmine.SpyObj<ToastService>;

  const conflict = (kind: 'email' | 'document', message: string) =>
    new HttpErrorResponse({
      status: 409,
      error: {
        statusCode: 409,
        error_code: 'SYS_CONFLICT_001',
        message,
        details: {
          kind,
          matched_by: [kind],
          other_matches: [],
          existing_customer: { id: 7, first_name: 'Ana', last_name: 'Pérez' },
        },
      },
    });

  beforeEach(() => {
    service = jasmine.createSpyObj<PosCustomerService>('PosCustomerService', [
      'searchCustomers',
      'createCustomer',
      'updateCustomer',
      'lookupCustomerById',
      'resolveCustomer',
    ]);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']);
    TestBed.configureTestingModule({
      imports: [PosCustomerModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: {} } }),
        { provide: PosCustomerService, useValue: service },
        { provide: CustomersService, useValue: {} },
        { provide: PosQueueService, useValue: {} },
        { provide: DocumentPrintService, useValue: {} },
        { provide: StoreContextService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
        { provide: ToastService, useValue: toast },
      ],
    });
    fixture = TestBed.createComponent(PosCustomerModalComponent);
    component = fixture.componentInstance;
    component.customerForm.patchValue({
      email: 'ana@test.co',
      firstName: 'Ana',
      lastName: 'Pérez',
      phone: '3001234567',
      documentType: 'CC',
      documentNumber: '1234567890',
      taxRegime: 'NO_RESPONSABLE_IVA',
      personType: 'NATURAL',
    });
  });

  const expectStaysOpen = (created: PosCustomer[], closed: number) => {
    expect(component.loading()).toBeFalse();
    expect(created).toEqual([]);
    expect(closed).toBe(0);
  };

  const save = () => {
    const created: PosCustomer[] = [];
    let closed = 0;
    component.customerCreated.subscribe((c) => created.push(c));
    component.closed.subscribe(() => closed++);
    expect(component.customerForm.valid).toBeTrue();
    component.onSave();
    return { created, closed: () => closed };
  };

  it('alta sin tocar los permisos: no los envía (queda «sin dato», decisión 7C)', () => {
    service.createCustomer.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));

    save();

    const payload = service.createCustomer.calls.mostRecent().args[0];
    expect('contact_consent' in payload).toBeFalse();
    expect('smart_ads_consent' in payload).toBeFalse();
    expect('consent_source' in payload).toBeFalse();
  });

  it('alta con el permiso de comunicación apagado: envía solo ese y consent_source pos', () => {
    service.createCustomer.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
    const contact = component.customerForm.controls['contact_consent'];
    contact.setValue(false);
    contact.markAsDirty();

    save();

    const payload = service.createCustomer.calls.mostRecent().args[0];
    expect(payload.contact_consent).toBeFalse();
    expect('smart_ads_consent' in payload).toBeFalse();
    expect(payload.consent_source).toBe('pos');
  });

  it('409 por correo: toast con el mensaje del backend y error duplicate en el correo', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflict('email', 'Ya existe un cliente con ese correo; selecciónalo.')),
    );

    const { created, closed } = save();

    expect(toast.error).toHaveBeenCalledWith('Ya existe un cliente con ese correo; selecciónalo.');
    const email = component.customerForm.controls['email'];
    expect(email.hasError('duplicate')).toBeTrue();
    expect(email.touched).toBeTrue();
    expect(component.getFieldError('email')).toBe(
      'Este correo ya pertenece a otro cliente (Ana Pérez)',
    );
    expect(component.customerForm.controls['documentNumber'].hasError('duplicate')).toBeFalse();
    expectStaysOpen(created, closed());

    // Editar el campo limpia el error.
    email.setValue('otra@test.co');
    expect(email.hasError('duplicate')).toBeFalse();
  });

  it('409 por documento: toast con el mensaje del backend y error duplicate en el documento', () => {
    service.createCustomer.and.returnValue(
      throwError(() =>
        conflict('document', 'Ya existe un cliente con este documento en la organización'),
      ),
    );

    const { created, closed } = save();

    expect(toast.error).toHaveBeenCalledWith(
      'Ya existe un cliente con este documento en la organización',
    );
    const doc = component.customerForm.controls['documentNumber'];
    expect(doc.hasError('duplicate')).toBeTrue();
    expect(component.getFieldError('documentNumber')).toBe(
      'Este documento ya pertenece a otro cliente (Ana Pérez)',
    );
    expect(component.customerForm.controls['email'].hasError('duplicate')).toBeFalse();
    expectStaysOpen(created, closed());
  });

  it('error 500: toast con el texto traducido', () => {
    service.createCustomer.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 500, error: { message: 'boom' } })),
    );

    const { created, closed } = save();

    expect(toast.error).toHaveBeenCalledWith(
      'Error del servidor. Inténtalo de nuevo en un momento.',
    );
    expect(component.customerForm.controls['email'].hasError('duplicate')).toBeFalse();
    expectStaysOpen(created, closed());
  });

  it('error sin body: toast con el mensaje genérico, nunca silencio', () => {
    service.createCustomer.and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));

    const { created, closed } = save();

    expect(toast.error).toHaveBeenCalledWith(
      'No se pudo crear el cliente. Revisa los datos e intenta de nuevo.',
    );
    expectStaysOpen(created, closed());
  });

  it('creación completa: 409 muestra el mensaje real del backend', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflict('email', 'Ya existe un cliente con ese correo; selecciónalo.')),
    );

    component.onFullCreateSave({ email: 'ana@test.co', first_name: 'Ana' } as CreateCustomerRequest);

    expect(toast.error).toHaveBeenCalledWith('Ya existe un cliente con ese correo; selecciónalo.');
    expect(component.fullCreateLoading()).toBeFalse();
  });
  // QUI-461b — botón «Usar este cliente» en el aviso de duplicado.
  const existingAna: PosCustomer = {
    id: 7,
    email: 'ana@test.co',
    first_name: 'Ana',
    last_name: 'Pérez',
    name: 'Ana Pérez',
    created_at: new Date(),
    updated_at: new Date(),
  };
  const OTHER_STORE = 'Este cliente está registrado en otra tienda de la organización.';

  const openCreateStep = () => {
    fixture.componentRef.setInput('isOpen', true);
    component.currentStep.set('create');
    fixture.detectChanges();
  };
  const notice = (): HTMLElement | null =>
    document.body.querySelector('[data-testid="use-existing-customer"]');
  const useExistingButton = (): HTMLElement | null =>
    document.body.querySelector('[data-testid="use-existing-customer"] button');
  const conflictWith = (details: Record<string, unknown>) =>
    new HttpErrorResponse({
      status: 409,
      error: {
        statusCode: 409,
        error_code: 'SYS_CONFLICT_001',
        message: 'Ya existe un cliente con ese correo; selecciónalo.',
        details,
      },
    });
  const watch = () => {
    const created: PosCustomer[] = [];
    const selected: PosCustomer[] = [];
    let closed = 0;
    component.customerCreated.subscribe((c) => created.push(c));
    component.customerSelected.subscribe((c) => selected.push(c));
    component.closed.subscribe(() => closed++);
    return { created, selected, closed: () => closed };
  };
  /** 409 por correo y lookup pendiente hasta que el test emita. */
  const pendingLookup = () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflict('email', 'Ya existe un cliente con ese correo; selecciónalo.')),
    );
    const response = new Subject<PosCustomerLookup>();
    service.lookupCustomerById.and.returnValue(response);
    return response;
  };

  it('409 por correo con cliente de la tienda: «Usar este cliente» lo selecciona y cierra', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflict('email', 'Ya existe un cliente con ese correo; selecciónalo.')),
    );
    service.lookupCustomerById.and.returnValue(of({ status: 'found', customer: existingAna }));
    openCreateStep();
    const events = watch();

    component.onSave();
    fixture.detectChanges();

    const box = notice();
    expect(box?.getAttribute('role')).toBe('status');
    expect(box?.getAttribute('aria-live')).toBe('polite');
    // El nombre ya sale en el error del campo: el aviso no lo repite.
    expect(box?.textContent).toContain('¿Es este cliente?');
    expect(box?.textContent).not.toContain('Ana Pérez');
    const button = useExistingButton();
    expect(button?.textContent).toContain('Usar este cliente');
    button!.click();
    fixture.detectChanges();

    expect(service.lookupCustomerById).toHaveBeenCalledOnceWith(7);
    expect(events.selected).toEqual([existingAna]);
    expect(events.closed()).toBe(1);
    expect(events.created).toEqual([]);
    expect(component.existingCustomerMatch()).toBeNull();
  });

  it('doble clic mientras carga: una sola petición', () => {
    const response = pendingLookup();
    const events = watch();

    component.onSave();
    component.useExistingCustomer();
    component.useExistingCustomer();

    expect(service.lookupCustomerById).toHaveBeenCalledTimes(1);
    expect(component.useExistingLoading()).toBeTrue();

    response.next({ status: 'found', customer: existingAna });
    expect(events.selected).toEqual([existingAna]);
    expect(component.useExistingLoading()).toBeFalse();
  });

  it('cerrar el modal antes de la respuesta: no selecciona', () => {
    const response = pendingLookup();
    const events = watch();

    component.onSave();
    component.useExistingCustomer();
    component.onCancel();
    response.next({ status: 'found', customer: existingAna });

    expect(events.selected).toEqual([]);
    expect(events.closed()).toBe(1); // solo el del cierre
    expect(component.useExistingLoading()).toBeFalse();
  });

  it('editar el campo antes de la respuesta: no selecciona ni cierra', () => {
    const response = pendingLookup();
    const events = watch();

    component.onSave();
    component.useExistingCustomer();
    component.customerForm.controls['email'].setValue('otra@test.co');
    response.next({ status: 'found', customer: existingAna });

    expect(events.selected).toEqual([]);
    expect(events.closed()).toBe(0);
    expect(component.useExistingLoading()).toBeFalse();
    expect(component.existingCustomerMatch()).toBeNull();
  });

  it('no encontrado en la tienda: no selecciona y el aviso dice que es de otra tienda', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflict('email', 'Ya existe un cliente con ese correo; selecciónalo.')),
    );
    service.lookupCustomerById.and.returnValue(of({ status: 'not_found' }));
    openCreateStep();
    const events = watch();

    component.onSave();
    fixture.detectChanges();
    useExistingButton()!.click();
    fixture.detectChanges();

    expect(events.selected).toEqual([]);
    expect(events.closed()).toBe(0);
    expect(component.useExistingLoading()).toBeFalse();
    expect(notice()?.textContent).toContain(OTHER_STORE);
    // QUI-1265: en vez de dejarlo sin salida, ofrece agregarlo.
    expect(useExistingButton()?.textContent).toContain('Agregar a esta tienda');
  });

  it('error de red: toast de error, no selecciona y el botón sigue disponible', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflict('email', 'Ya existe un cliente con ese correo; selecciónalo.')),
    );
    service.lookupCustomerById.and.returnValue(of({ status: 'error' }));
    openCreateStep();
    const events = watch();

    component.onSave();
    fixture.detectChanges();
    useExistingButton()!.click();
    fixture.detectChanges();

    expect(toast.error).toHaveBeenCalledWith('No se pudo cargar el cliente. Intenta de nuevo.');
    expect(events.selected).toEqual([]);
    expect(events.closed()).toBe(0);
    expect(component.useExistingLoading()).toBeFalse();
    expect(useExistingButton()).not.toBeNull();
  });

  it('409 por documento con in_store false: aviso de otra tienda sin botón', () => {
    service.createCustomer.and.returnValue(
      throwError(() =>
        conflictWith({
          kind: 'document',
          existing_customer_id: 7,
          existing_customer: { id: 7, first_name: 'Ana', last_name: 'Pérez', in_store: false },
        }),
      ),
    );
    openCreateStep();

    component.onSave();
    fixture.detectChanges();

    expect(notice()?.textContent).toContain(OTHER_STORE);
    expect(useExistingButton()).toBeNull();
    component.useExistingCustomer();
    expect(service.lookupCustomerById).not.toHaveBeenCalled();
  });

  const emailOfOtherStore = () =>
    service.createCustomer.and.returnValue(
      throwError(() =>
        conflictWith({
          kind: 'email',
          existing_customer_id: 7,
          existing_customer: { id: 7, in_store: false },
        }),
      ),
    );

  it('QUI-1265: correo de otra tienda ofrece «Agregar a esta tienda», lo enlaza y lo selecciona', () => {
    emailOfOtherStore();
    service.resolveCustomer.and.returnValue(
      of({
        customer: existingAna,
        was_created: false,
        was_updated: false,
        matched_by: 'email' as const,
        document_conflict: false,
      }),
    );
    openCreateStep();
    const events = watch();

    component.onSave();
    fixture.detectChanges();

    expect(notice()?.textContent).toContain(OTHER_STORE);
    expect(useExistingButton()?.textContent).toContain('Agregar a esta tienda');
    useExistingButton()!.click();

    expect(service.resolveCustomer).toHaveBeenCalledOnceWith({ email: 'ana@test.co' } as never);
    expect(events.selected).toEqual([existingAna]);
    expect(events.created).toEqual([]);
    expect(events.closed()).toBe(1);
  });

  it('QUI-1265: si no se puede agregar, muestra el motivo y deja el formulario abierto', () => {
    emailOfOtherStore();
    const reason = 'Ya existe un cliente con este documento en esta tienda: Luis Gómez';
    service.resolveCustomer.and.returnValue(throwError(() => conflict('document', reason)));
    openCreateStep();
    const events = watch();

    component.onSave();
    component.addExistingToStore();

    expect(toast.error).toHaveBeenCalledWith(reason);
    expect(events.selected).toEqual([]);
    expect(component.useExistingLoading()).toBeFalse();
  });

  it('409 sin existing_customer_id ni snapshot: no hay aviso', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflictWith({ kind: 'email', matched_by: ['email'] })),
    );
    openCreateStep();

    component.onSave();
    fixture.detectChanges();

    expect(component.customerForm.controls['email'].hasError('duplicate')).toBeTrue();
    expect(component.existingCustomerMatch()).toBeNull();
    expect(notice()).toBeNull();
  });

  it('al editar el campo duplicado el aviso desaparece', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflict('document', 'Ya existe un cliente con este documento en la organización')),
    );
    openCreateStep();

    component.onSave();
    fixture.detectChanges();
    expect(useExistingButton()).not.toBeNull();

    component.customerForm.controls['documentNumber'].setValue('9876543210');
    fixture.detectChanges();

    expect(component.existingCustomerMatch()).toBeNull();
    expect(notice()).toBeNull();
  });

  it('al cerrar el modal el aviso desaparece', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflict('email', 'Ya existe un cliente con ese correo; selecciónalo.')),
    );
    component.onSave();
    expect(component.existingCustomerMatch()).not.toBeNull();

    component.onModalClosed();

    expect(component.existingCustomerMatch()).toBeNull();
  });

  it('en edición un 409 no muestra el aviso', () => {
    service.updateCustomer.and.returnValue(
      throwError(() => conflict('email', 'Ya existe un cliente con ese correo; selecciónalo.')),
    );
    fixture.componentRef.setInput('customer', existingAna);
    openCreateStep();
    component.customerForm.patchValue({
      email: 'ana@test.co',
      firstName: 'Ana',
      lastName: 'Pérez',
      phone: '3001234567',
      documentType: 'CC',
      documentNumber: '1234567890',
      taxRegime: 'NO_RESPONSABLE_IVA',
      personType: 'NATURAL',
    });

    component.onSave();
    fixture.detectChanges();

    expect(service.updateCustomer).toHaveBeenCalled();
    expect(component.existingCustomerMatch()).toBeNull();
    expect(notice()).toBeNull();
  });
  // QUI-1085 — edición real desde el POS.
  it('en edición no ofrece «Volver a buscar»: no se puede pasar a crear y pisar la ficha', () => {
    fixture.componentRef.setInput('customer', existingAna);
    openCreateStep();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).not.toContain('Volver a buscar');
    expect(text).not.toContain('Crear cliente nuevo');
    expect(component.currentStep()).toBe('create');
  });

  it('en edición guarda con PATCH al mismo cliente y le pasa la ficha de origen', () => {
    const updated = { ...existingAna, phone: '3009999999' };
    service.updateCustomer.and.returnValue(of(updated));
    const emitted: PosCustomer[] = [];
    component.customerUpdated.subscribe((c) => emitted.push(c));
    fixture.componentRef.setInput('customer', existingAna);
    openCreateStep();
    component.customerForm.patchValue({ phone: '3009999999' });

    component.onSave();

    expect(service.updateCustomer).toHaveBeenCalledWith(
      7,
      jasmine.objectContaining({ phone: '3009999999' }),
      existingAna,
    );
    expect(service.createCustomer).not.toHaveBeenCalled();
    expect(emitted).toEqual([updated]);
  });

  it('QUI-1262: en edición, vaciar el apellido lo envía vacío para que se borre', () => {
    service.updateCustomer.and.returnValue(of(existingAna));
    fixture.componentRef.setInput('customer', existingAna);
    openCreateStep();
    component.customerForm.patchValue({ lastName: '' });

    component.onSave();

    expect(service.updateCustomer.calls.mostRecent().args[1].last_name).toBe('');
  });

  it('en edición un cliente sin correo, teléfono ni apellido se puede guardar', () => {
    service.updateCustomer.and.returnValue(of(existingAna));
    fixture.componentRef.setInput('customer', {
      ...existingAna,
      email: '',
      last_name: '',
      phone: undefined,
    });
    openCreateStep();

    const invalid = Object.entries(component.customerForm.controls)
      .filter(([, c]) => c.invalid)
      .map(([name, c]) => `${name}:${JSON.stringify(c.errors)}:${JSON.stringify(c.value)}`);
    expect(invalid).toEqual([]);
    component.onSave();
    expect(service.updateCustomer).toHaveBeenCalled();
  });

  it('QUI-1320: al crear, correo, teléfono y apellido son opcionales pero se validan si se escriben', () => {
    openCreateStep();
    component.customerForm.patchValue({ email: '', phone: '', lastName: '' });

    expect(component.customerForm.controls['email'].valid).toBeTrue();
    expect(component.customerForm.controls['phone'].valid).toBeTrue();
    expect(component.customerForm.controls['lastName'].valid).toBeTrue();

    component.customerForm.patchValue({ email: 'no-es-correo', phone: '123', lastName: 'P' });
    expect(component.customerForm.controls['email'].hasError('email')).toBeTrue();
    expect(component.customerForm.controls['phone'].hasError('pattern')).toBeTrue();
    expect(component.customerForm.controls['lastName'].hasError('minlength')).toBeTrue();
  });

  // QUI-1255 (adenda Rafael 18:30) — el pie distingue crear de editar: editar
  // diciendo «Crear Cliente» hacía dudar al cajero de si duplicaba la ficha.
  const modalText = () =>
    ((fixture.nativeElement as HTMLElement).textContent ?? '').replace(/\s+/g, ' ');
  const submitLabel = () =>
    (
      (fixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="pos-customer-modal-submit"]',
      )?.textContent ?? ''
    )
      .replace(/\s+/g, ' ')
      .trim();

  it('al crear, el botón dice «Crear cliente» y el título y el subtítulo son de alta', () => {
    openCreateStep();

    expect(submitLabel()).toBe('Crear cliente');
    expect(modalText()).toContain('Crear Cliente Rápido');
    expect(modalText()).toContain('Agrega un nuevo cliente para la venta actual');
    expect(modalText()).not.toContain('Guardar cambios');
  });

  it('al editar, el botón dice «Guardar cambios» y el título y el subtítulo hablan de editar', () => {
    fixture.componentRef.setInput('customer', existingAna);
    openCreateStep();

    expect(submitLabel()).toBe('Guardar cambios');
    expect(modalText()).toContain('Editar Cliente');
    expect(modalText()).toContain('Edita la información del cliente seleccionado');
    expect(modalText()).not.toContain('Crear Cliente Rápido');
  });
});

/**
 * Hotfix pos-direccion-cliente (H5).
 *
 * Como cajero en el POS, quiero que al crear un cliente con «Creación
 * completa» y escribirle la dirección, esa dirección llegue al pedido, para
 * no tener que volver a escribirla (ni duplicarla en su libreta).
 */
describe('PosCustomerModalComponent — creación completa con dirección (hotfix H5)', () => {
  let component: PosCustomerModalComponent;
  let service: jasmine.SpyObj<PosCustomerService>;
  let customers: { createCustomerAddress: jasmine.Spy };
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  const created: PosCustomer = {
    id: 4703, email: 'mariana@test.co', first_name: 'Mariana', last_name: 'Ospina',
    created_at: new Date(), updated_at: new Date(),
  };
  const typedAddress = {
    address_line1: 'Calle 14 # 2-3', address_line2: null, city: 'Riohacha',
    state_province: 'La Guajira', country_code: 'CO', postal_code: null,
    phone_number: '3000000000', latitude: 11.5, longitude: -72.9, municipality_code: '44001',
  };

  beforeEach(() => {
    service = jasmine.createSpyObj<PosCustomerService>('PosCustomerService', [
      'createCustomer',
      'resolveCustomer',
    ]);
    service.createCustomer.and.returnValue(of(created));
    customers = { createCustomerAddress: jasmine.createSpy('createCustomerAddress') };
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      imports: [PosCustomerModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: {} } }),
        { provide: PosCustomerService, useValue: service },
        { provide: CustomersService, useValue: customers },
        { provide: PosQueueService, useValue: {} },
        { provide: DocumentPrintService, useValue: {} },
        { provide: StoreContextService, useValue: {} },
        { provide: DialogService, useValue: dialog },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
        { provide: ToastService, useValue: toast },
      ],
    });
    component = TestBed.createComponent(PosCustomerModalComponent).componentInstance;
  });

  const watch = () => {
    const emitted: PosCustomer[] = [];
    component.customerCreated.subscribe((c) => emitted.push(c));
    return emitted;
  };

  it('emite el cliente cuando la dirección ya quedó guardada, con su id y como principal', () => {
    const response = new Subject<{ id: number }>();
    customers.createCustomerAddress.and.returnValue(response.asObservable());
    const emitted = watch();
    component.pendingFullCreateAddress.set(typedAddress);

    component.onFullCreateSave({ email: created.email, first_name: 'Mariana' } as CreateCustomerRequest);
    // Mientras se guarda la dirección, el cliente todavía no llega al carrito.
    expect(emitted).toEqual([]);
    expect(customers.createCustomerAddress).toHaveBeenCalledWith(jasmine.objectContaining({
      address_line_1: 'Calle 14 # 2-3', city: 'Riohacha', customer_id: 4703,
      is_primary: true, phone_number: '3000000000',
    }));

    response.next({ id: 9001 });
    expect(emitted.length).toBe(1);
    expect(emitted[0].id).toBe(4703);
    expect(emitted[0].addresses).toEqual([jasmine.objectContaining({
      id: 9001, address_line1: 'Calle 14 # 2-3', city: 'Riohacha',
      state_province: 'La Guajira', phone_number: '3000000000', is_primary: true,
    }) as unknown as PosCustomerAddress]);
    expect(component.fullCreateLoading()).toBeFalse();
  });

  it('si guardar la dirección falla: avisa y emite el cliente sin dirección (nunca se queda colgado)', () => {
    customers.createCustomerAddress.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
    const emitted = watch();
    component.pendingFullCreateAddress.set(typedAddress);

    component.onFullCreateSave({ email: created.email, first_name: 'Mariana' } as CreateCustomerRequest);

    expect(toast.warning).toHaveBeenCalledWith('Cliente creado, pero no se pudo guardar la dirección.');
    expect(emitted).toEqual([created]);
  });

  it('sin dirección escrita: emite el cliente de inmediato, sin POST de dirección', () => {
    const emitted = watch();

    component.onFullCreateSave({ email: created.email, first_name: 'Mariana' } as CreateCustomerRequest);

    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(emitted).toEqual([created]);
  });

  // QUI-1265 — como cajero de la tienda B, quiero agregar desde «Creación
  // completa» a un cliente que ya es de otra tienda, sin volver a empezar.
  describe('correo de un cliente de otra tienda (QUI-1265)', () => {
    const save = async (inStore = false) => {
      service.createCustomer.and.returnValue(
        throwError(
          () =>
            new HttpErrorResponse({
              status: 409,
              error: {
                error_code: 'SYS_CONFLICT_001',
                message: 'Mensaje del servidor',
                details: {
                  kind: 'email',
                  existing_customer_id: created.id,
                  existing_customer: { id: created.id, in_store: inStore },
                },
              },
            }),
        ),
      );
      component.showFullCreate.set(true);
      component.onFullCreateSave({ email: created.email, first_name: 'M' } as CreateCustomerRequest);
      await Promise.resolve();
    };
    const watchSelected = () => {
      const selected: PosCustomer[] = [];
      component.customerSelected.subscribe((c) => selected.push(c));
      return selected;
    };

    it('ofrece «Agregar a esta tienda», lo enlaza y lo selecciona con la dirección escrita', async () => {
      dialog.confirm.and.resolveTo(true);
      service.resolveCustomer.and.returnValue(
        of({
          customer: created,
          was_created: false,
          was_updated: false,
          matched_by: 'email' as const,
          document_conflict: false,
        }),
      );
      customers.createCustomerAddress.and.returnValue(of({ id: 9001 }));
      component.pendingFullCreateAddress.set(typedAddress);
      const selected = watchSelected();

      await save();

      expect(dialog.confirm).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ confirmText: 'Agregar a esta tienda' }),
      );
      expect(service.resolveCustomer).toHaveBeenCalledOnceWith({ email: created.email } as never);
      expect(selected.length).toBe(1);
      expect(selected[0].id).toBe(created.id);
      expect(selected[0].addresses?.[0].id).toBe(9001);
      expect(component.showFullCreate()).toBeFalse();
      expect(component.fullCreateLoading()).toBeFalse();
    });

    it('al cancelar no enlaza nada y el formulario sigue abierto', async () => {
      dialog.confirm.and.resolveTo(false);
      const selected = watchSelected();

      await save();

      expect(service.resolveCustomer).not.toHaveBeenCalled();
      expect(selected).toEqual([]);
      expect(component.showFullCreate()).toBeTrue();
      expect(component.fullCreateLoading()).toBeFalse();
    });

    it('si no se puede agregar, muestra el motivo y deja el formulario abierto', async () => {
      dialog.confirm.and.resolveTo(true);
      const reason = 'Ya existe un cliente con este documento en esta tienda: Luis Gómez';
      service.resolveCustomer.and.returnValue(
        throwError(
          () =>
            new HttpErrorResponse({
              status: 409,
              error: { error_code: 'SYS_CONFLICT_001', message: reason, details: { kind: 'document' } },
            }),
        ),
      );

      await save();

      expect(toast.error).toHaveBeenCalledOnceWith(reason);
      expect(component.showFullCreate()).toBeTrue();
      expect(component.fullCreateLoading()).toBeFalse();
    });

    it('si el cliente ya es de esta tienda conserva el aviso de siempre', async () => {
      await save(true);

      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledOnceWith('Mensaje del servidor');
    });
  });
});

/**
 * QUI-1266 — Como cajero en el POS, quiero corregir o volver a buscar un número
 * de documento después de elegir un cliente, sin refrescar la página.
 */
describe('PosCustomerModalComponent — corregir y volver a buscar (QUI-1266)', () => {
  let fixture: ComponentFixture<PosCustomerModalComponent>;
  let component: PosCustomerModalComponent;
  let service: jasmine.SpyObj<PosCustomerService>;
  let external: jasmine.Spy;

  const ana = {
    id: 1, email: 'ana@test.co', first_name: 'Ana', document_type: 'CC', document_number: '10203040',
    created_at: new Date(), updated_at: new Date(),
  } as PosCustomer;
  const page = (data: PosCustomer[]) => ({ data, total: data.length, page: 1, limit: 10, totalPages: 1 });

  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const lookupInput = () =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      'input[placeholder="Ingrese cédula o NIT..."]',
    )!;
  const type = async (value: string) => {
    const el = lookupInput();
    el.value = value;
    el.dispatchEvent(new Event('input'));
    await settle();
  };
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(async () => {
    service = jasmine.createSpyObj<PosCustomerService>('PosCustomerService', [
      'searchCustomers',
      'lookupByDocument',
    ]);
    service.searchCustomers.and.returnValue(of(page([ana])));
    service.lookupByDocument.and.returnValue(of(ana));
    external = jasmine.createSpy('lookupExternalByDocument').and.returnValue(of({ found: false }));
    TestBed.configureTestingModule({
      imports: [PosCustomerModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: {} } }),
        { provide: PosCustomerService, useValue: service },
        { provide: CustomersService, useValue: { lookupExternalByDocument: external } },
        { provide: PosQueueService, useValue: {} },
        { provide: DocumentPrintService, useValue: {} },
        { provide: StoreContextService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']),
        },
      ],
    });
    fixture = TestBed.createComponent(PosCustomerModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('isOpen', true);
    await settle();
  });

  it('con un resultado a la vista el número se puede cambiar y el resultado anterior desaparece', async () => {
    await type('10203040');
    component.onDocumentLookup();
    await settle();
    expect(text()).toContain('ana@test.co');

    expect(lookupInput().disabled).toBeFalse();
    expect(lookupInput().readOnly).toBeFalse();
    await type('1020304');

    expect(text()).not.toContain('ana@test.co');
    expect(component.lookupPerformed()).toBeFalse();
    component.onDocumentLookup();
    expect(service.lookupByDocument.calls.allArgs()).toEqual([['10203040'], ['1020304']]);
  });

  it('una respuesta tardía del número anterior no aparece y se puede buscar el nuevo de inmediato', async () => {
    const slow = new Subject<PosCustomer | null>();
    service.lookupByDocument.and.returnValues(slow, of(null));
    await type('10203040');
    component.onDocumentLookup();
    await type('99999999');
    expect(component.lookupLoading()).toBeFalse();

    component.onDocumentLookup();
    slow.next(ana);
    await settle();

    expect(service.lookupByDocument).toHaveBeenCalledTimes(2);
    expect(component.lookupResult()).toBeNull();
    expect(external).toHaveBeenCalledOnceWith('99999999');
  });

  it('cerrar el modal descarta la consulta en vuelo', async () => {
    const slow = new Subject<PosCustomer | null>();
    service.lookupByDocument.and.returnValue(slow);
    await type('10203040');
    component.onDocumentLookup();
    component.onModalClosed();
    slow.next(ana);

    expect(component.lookupResult()).toBeNull();
    expect(component.lookupLoading()).toBeFalse();
  });

  it('un número con el mismo prefijo de un cliente no lo elige: solo el clic en «Seleccionar»', async () => {
    const emitted: PosCustomer[] = [];
    component.customerSelected.subscribe((c) => emitted.push(c));

    await type('102030');
    component.onSearch('102030');
    component.onDocumentLookup();
    await settle();
    expect(emitted).toEqual([]);
    expect(lookupInput().disabled).toBeFalse();

    component.selectCustomer(ana);
    expect(emitted).toEqual([ana]);
  });

  it('tras elegir, volver a buscar el mismo número consulta otra vez sin refrescar', () => {
    component.onSearch('10203040');
    component.selectRow(component.searchRows()[0]);
    expect(component.searchRows()).toEqual([]);

    component.onSearch('10203040');
    expect(service.searchCustomers).toHaveBeenCalledTimes(2);
    expect(component.searchRows().length).toBe(1);
  });

  it('en la búsqueda general gana la última: la respuesta vieja se descarta', () => {
    const slow = new Subject<ReturnType<typeof page>>();
    service.searchCustomers.and.returnValues(slow, of(page([])));
    component.onSearch('1020');
    component.onSearch('9999');
    slow.next(page([ana]));

    expect(component.searchResults()).toEqual([]);
  });

  it('persona jurídica: explica por qué el tipo queda en NIT y al pasar a natural lo libera', async () => {
    component.switchToCreateMode();
    component.customerForm.patchValue({ personType: 'JURIDICA' });
    await settle();
    expect(component.customerForm.controls['documentType'].disabled).toBeTrue();
    expect(text()).toContain('Una persona jurídica solo puede usar NIT');
    expect(text()).toContain('cambia «Tipo de persona» a Persona natural');

    component.customerForm.patchValue({ personType: 'NATURAL' });
    await settle();
    expect(component.customerForm.controls['documentType'].enabled).toBeTrue();
    expect(text()).not.toContain('Una persona jurídica solo puede usar NIT');
  });

  describe('buscador general escribiendo en el campo real', () => {
    const searchInput = () =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>('app-inputsearch input')!;
    const write = (value: string) => {
      searchInput().value = value;
      searchInput().dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    const wait = (ms: number) => {
      jasmine.clock().tick(ms);
      fixture.detectChanges();
    };
    const setOpen = (isOpen: boolean) => {
      fixture.componentRef.setInput('isOpen', isOpen);
      fixture.detectChanges();
    };
    const clickButton = (selector: string) => {
      (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(selector)!.click();
      fixture.detectChanges();
    };
    const chooseResult = () => clickButton('button[aria-label^="Seleccionar"]');

    beforeEach(() => {
      // Igual que las pantallas que lo usan: elegir o cerrar baja `isOpen`.
      component.customerSelected.subscribe(() => fixture.componentRef.setInput('isOpen', false));
      component.closed.subscribe(() => fixture.componentRef.setInput('isOpen', false));
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date(2026, 11, 17));
    });
    afterEach(() => jasmine.clock().uninstall());

    it('tras elegir y reabrir, el campo está vacío y repetir el mismo número consulta otra vez', () => {
      write('10203040');
      wait(300);
      chooseResult();
      expect(searchInput()).toBeNull();

      setOpen(true);
      expect(searchInput().value).toBe('');
      expect(text()).not.toContain('ana@test.co');

      write('10203040');
      wait(300);
      expect(service.searchCustomers).toHaveBeenCalledTimes(2);
      expect(text()).toContain('ana@test.co');
    });

    for (const [how, leave] of [
      ['elegir', chooseResult],
      ['cerrar', () => clickButton('button[aria-label="Cerrar modal"]')],
    ] as const) {
      it(`${how} con una búsqueda pendiente la cancela: al reabrir no reaparecen resultados`, () => {
        write('10203040');
        wait(300);
        write('102030401');
        wait(100);
        leave();
        wait(300);
        expect(service.searchCustomers).toHaveBeenCalledTimes(1);

        setOpen(true);
        wait(300);
        expect(service.searchCustomers).toHaveBeenCalledTimes(1);
        expect(text()).not.toContain('ana@test.co');
      });
    }

    it('cada apertura empieza en «Buscar» con el foco en la ventana, no en el campo', async () => {
      setOpen(false);
      for (let i = 0; i < 2; i++) {
        setOpen(true);
        await Promise.resolve();
        expect(component.currentStep()).toBe('search');
        expect(document.activeElement?.getAttribute('role')).toBe('dialog');
        setOpen(false);
      }
    });

    it('mientras consulta muestra «Buscando clientes…»', () => {
      const slow = new Subject<ReturnType<typeof page>>();
      service.searchCustomers.and.returnValue(slow);
      write('10203040');
      wait(300);
      expect(text()).toContain('Buscando clientes…');

      slow.next(page([ana]));
      fixture.detectChanges();
      expect(text()).not.toContain('Buscando clientes…');
      expect(text()).toContain('ana@test.co');
    });
  });
});

/**
 * QUI-1320 — Como cajero en el POS, quiero crear un cliente escribiendo solo su
 * nombre (lo demás recomendado), con los botones en el pie del modal, para no
 * frenar la venta pidiendo datos que el cliente no quiere dar. Si el cliente es
 * para factura electrónica y faltan datos, veo un aviso de que sale a
 * Consumidor final (CF).
 */
describe('PosCustomerModalComponent — cliente solo con el nombre (QUI-1320)', () => {
  let fixture: ComponentFixture<PosCustomerModalComponent>;
  let component: PosCustomerModalComponent;
  let service: jasmine.SpyObj<PosCustomerService>;
  const settings = signal<{ invoicing?: { pos?: { auto_emit?: boolean } } } | null>(null);
  const created: PosCustomer = {
    id: 51, email: '', first_name: 'Ana', last_name: '',
    created_at: new Date(), updated_at: new Date(),
  };

  beforeEach(() => {
    settings.set(null);
    service = jasmine.createSpyObj<PosCustomerService>('PosCustomerService', [
      'searchCustomers',
      'createCustomer',
    ]);
    service.createCustomer.and.returnValue(of(created));
    TestBed.configureTestingModule({
      imports: [PosCustomerModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: { tenant: {} } }),
        { provide: PosCustomerService, useValue: service },
        { provide: CustomersService, useValue: {} },
        { provide: PosQueueService, useValue: {} },
        { provide: DocumentPrintService, useValue: {} },
        { provide: StoreContextService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings } },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']),
        },
      ],
    });
    fixture = TestBed.createComponent(PosCustomerModalComponent);
    component = fixture.componentInstance;
  });

  const openCreateStep = () => {
    fixture.componentRef.setInput('isOpen', true);
    component.currentStep.set('create');
    fixture.detectChanges();
  };
  const host = () => fixture.nativeElement as HTMLElement;
  const warning = () =>
    host().querySelector('[data-testid="pos-customer-invoice-warning"]')?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  const type = (values: Record<string, unknown>) => {
    component.customerForm.patchValue(values);
    fixture.detectChanges();
  };

  it('crea el cliente solo con el nombre: el resto no viaja y el cliente queda elegido', () => {
    const emitted: PosCustomer[] = [];
    component.customerCreated.subscribe((c) => emitted.push(c));
    openCreateStep();
    type({ firstName: 'Ana' });

    expect(component.customerForm.valid).toBeTrue();
    component.onSave();

    const payload = service.createCustomer.calls.mostRecent().args[0];
    expect(payload.first_name).toBe('Ana');
    expect(payload.email).toBeUndefined();
    expect(payload.last_name).toBeUndefined();
    expect(payload.phone).toBeUndefined();
    expect(payload.document_type).toBeUndefined();
    expect(payload.document_number).toBeUndefined();
    expect(emitted).toEqual([created]);
  });

  it('sin nombre no guarda: el nombre sigue siendo obligatorio', () => {
    openCreateStep();
    type({ firstName: '' });

    component.onSave();

    expect(component.customerForm.controls['firstName'].hasError('required')).toBeTrue();
    expect(service.createCustomer).not.toHaveBeenCalled();
  });

  it('persona jurídica: basta la razón social; el NIT que pone solo no exige número ni viaja', () => {
    openCreateStep();
    type({ personType: 'JURIDICA' });
    type({ legalName: 'Acme SAS' });

    expect(component.customerForm.controls['documentNumber'].valid).toBeTrue();
    expect(component.customerForm.valid).toBeTrue();
    component.onSave();

    const payload = service.createCustomer.calls.mostRecent().args[0];
    expect(payload.legal_name).toBe('Acme SAS');
    expect(payload.document_type).toBeUndefined();
    expect(payload.document_number).toBeUndefined();
  });

  it('elegir el tipo de documento sin número no bloquea y el tipo no viaja', () => {
    openCreateStep();
    type({ firstName: 'Ana', documentType: 'CC' });

    expect(component.customerForm.valid).toBeTrue();
    component.onSave();

    const payload = service.createCustomer.calls.mostRecent().args[0];
    expect(payload.document_type).toBeUndefined();
    expect(payload.document_number).toBeUndefined();
  });

  it('un documento escrito se sigue validando con el formato de su tipo', () => {
    openCreateStep();
    type({ firstName: 'Ana', documentType: 'CC', documentNumber: '12' });

    expect(component.customerForm.controls['documentNumber'].hasError('pattern')).toBeTrue();
  });

  it('los botones Cancelar y Crear viven en el pie del modal', () => {
    openCreateStep();

    const footer = host().querySelector('[slot="footer"]');
    expect(footer).not.toBeNull();
    const submit = host().querySelector('[data-testid="pos-customer-modal-submit"]');
    expect(submit).not.toBeNull();
    expect(footer!.contains(submit)).toBeTrue();
    expect(footer!.textContent).toContain('Cancelar');
  });

  it('sin facturación automática ni datos fiscales no hay aviso', () => {
    openCreateStep();
    type({ firstName: 'Ana' });

    expect(warning()).toBeNull();
  });

  it('con facturación automática y solo el nombre avisa que sale a Consumidor final (CF)', () => {
    settings.set({ invoicing: { pos: { auto_emit: true } } });
    openCreateStep();
    type({ firstName: 'Ana' });

    expect(warning()).toContain('faltan el número de documento y el apellido');
    expect(warning()).toContain('Consumidor final (CF)');
  });

  it('al empezar a llenar el documento avisa lo que falta y desaparece con los datos completos', () => {
    openCreateStep();
    type({ firstName: 'Ana', documentType: 'CC', documentNumber: '1020304050' });
    expect(warning()).toContain('falta el apellido');

    type({ lastName: 'Pérez' });
    expect(warning()).toBeNull();
  });

  it('el aviso no bloquea: con datos incompletos igual crea el cliente', () => {
    settings.set({ invoicing: { pos: { auto_emit: true } } });
    openCreateStep();
    type({ firstName: 'Ana' });

    component.onSave();

    expect(service.createCustomer).toHaveBeenCalled();
  });

  describe('«Cambiar a consumidor final» (detalle de la orden)', () => {
    const finalConsumerButton = () =>
      host().querySelector('[data-testid="pos-customer-modal-final-consumer"] button') as HTMLButtonElement | null;

    it('el POS no lo muestra', () => {
      fixture.componentRef.setInput('isOpen', true);
      fixture.detectChanges();

      expect(finalConsumerButton()).toBeNull();
    });

    it('con canUseFinalConsumer lo muestra en la búsqueda, lo emite y cierra', () => {
      let used = 0;
      let closed = 0;
      component.useFinalConsumer.subscribe(() => used++);
      component.closed.subscribe(() => closed++);
      fixture.componentRef.setInput('canUseFinalConsumer', true);
      fixture.componentRef.setInput('isOpen', true);
      fixture.detectChanges();

      finalConsumerButton()!.click();

      expect(used).toBe(1);
      expect(closed).toBe(1);
    });
  });
});
