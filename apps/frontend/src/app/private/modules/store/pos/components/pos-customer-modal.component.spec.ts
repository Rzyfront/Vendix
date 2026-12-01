import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';

import { PosCustomerModalComponent } from './pos-customer-modal.component';
import { PosCustomerService } from '../services/pos-customer.service';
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
      'fetchCustomerById',
      'toPosCustomer',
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

  const openCreateStep = () => {
    fixture.componentRef.setInput('isOpen', true);
    component.currentStep.set('create');
    fixture.detectChanges();
  };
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

  it('409 por correo con cliente existente: «Usar este cliente» lo selecciona y cierra', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflict('email', 'Ya existe un cliente con ese correo; selecciónalo.')),
    );
    service.fetchCustomerById.and.returnValue(of(existingAna));
    openCreateStep();
    const events = watch();

    component.onSave();
    fixture.detectChanges();

    const button = useExistingButton();
    expect(button).not.toBeNull();
    expect(document.body.textContent).toContain('Usar este cliente');
    button!.click();
    fixture.detectChanges();

    expect(service.fetchCustomerById).toHaveBeenCalledOnceWith(7);
    expect(events.selected).toEqual([existingAna]);
    expect(events.closed()).toBe(1);
    expect(events.created).toEqual([]);
    expect(component.existingCustomerMatch()).toBeNull();
  });

  it('cliente de otra tienda (fetch devuelve null): selecciona el cliente armado desde el snapshot', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflict('email', 'Ya existe un cliente con ese correo; selecciónalo.')),
    );
    service.fetchCustomerById.and.returnValue(of(null));
    // Mapeo real del servicio (sin HTTP): mismo camino que en producción.
    const real = Object.create(PosCustomerService.prototype) as PosCustomerService;
    service.toPosCustomer.and.callFake((raw) => real.toPosCustomer(raw));
    openCreateStep();
    const events = watch();

    component.onSave();
    component.useExistingCustomer();
    component.useExistingCustomer(); // doble clic: ignorado mientras carga o ya cerrado

    expect(service.fetchCustomerById).toHaveBeenCalledTimes(1);
    expect(events.selected.length).toBe(1);
    expect(events.selected[0].id).toBe(7);
    expect(events.selected[0].name).toBe('Ana Pérez');
    expect(isNaN(events.selected[0].created_at.getTime())).toBeFalse();
    expect(events.closed()).toBe(1);
    expect(events.created).toEqual([]);
  });

  it('409 sin existing_customer_id ni snapshot: no hay botón', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflictWith({ kind: 'email', matched_by: ['email'] })),
    );
    openCreateStep();

    component.onSave();
    fixture.detectChanges();

    expect(component.customerForm.controls['email'].hasError('duplicate')).toBeTrue();
    expect(component.existingCustomerMatch()).toBeNull();
    expect(document.body.querySelector('[data-testid="use-existing-customer"]')).toBeNull();
  });

  it('solo existing_customer_id y fetch null: toast informativo y el modal sigue abierto', () => {
    service.createCustomer.and.returnValue(
      throwError(() => conflictWith({ kind: 'document', existing_customer_id: 9 })),
    );
    service.fetchCustomerById.and.returnValue(of(null));
    const events = watch();

    component.onSave();
    component.useExistingCustomer();

    expect(service.fetchCustomerById).toHaveBeenCalledOnceWith(9);
    expect(service.toPosCustomer).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith('Busca el cliente existente por su correo o documento.');
    expect(events.selected).toEqual([]);
    expect(events.closed()).toBe(0);
    expect(component.useExistingLoading()).toBeFalse();
  });

  it('al editar el campo duplicado el botón desaparece', () => {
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
    expect(document.body.querySelector('[data-testid="use-existing-customer"]')).toBeNull();
  });
});
