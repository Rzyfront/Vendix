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
    component = TestBed.createComponent(PosCustomerModalComponent).componentInstance;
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
});
