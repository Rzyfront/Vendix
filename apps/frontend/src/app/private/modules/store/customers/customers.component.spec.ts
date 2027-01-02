import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { VexiUiHostRegistry } from '../../../../core/services/vexi-ui-host.registry';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { CustomersComponent } from './customers.component';
import {
  CustomersService,
  type PendingCustomerAddressEdit,
} from './services/customers.service';
import type { AddCustomerLocationResult, CreateCustomerRequest, Customer } from './models/customer.model';

describe('CustomersComponent — edición coordinada (QUI-1267)', () => {
  let fixture: ComponentFixture<CustomersComponent>;
  let component: CustomersComponent;
  let customersService: jasmine.SpyObj<CustomersService>;
  let toastService: jasmine.SpyObj<ToastService>;

  const existingCustomer: Customer = {
    id: 12,
    email: 'juan@ejemplo.com',
    first_name: 'Juan',
    last_name: 'Pérez',
    document_type: 'CC',
    document_number: '10101010',
  };

  const payload = {
    email: 'juan@ejemplo.com',
    first_name: 'Juan',
    last_name: 'Pérez',
    document_type: 'CC',
    document_number: '99887766',
  } as CreateCustomerRequest;

  const addressEdit: PendingCustomerAddressEdit = {
    existingAddressId: 55,
    dto: {
      address_line_1: 'Calle 50 # 10-20',
      city: 'Medellín',
      state: 'Antioquia',
      country: 'CO',
      municipality_code: '05001',
    },
  };

  beforeEach(async () => {
    customersService = jasmine.createSpyObj<CustomersService>('CustomersService', [
      'getCustomers',
      'getStats',
      'getFilterOptions',
      'updateCustomer',
      'createCustomer',
      'updateCustomerAddress',
      'createCustomerAddress',
      'addToStoreByEmail',
      'addCustomerLocation',
      'invalidateCache',
    ]);
    customersService.getCustomers.and.returnValue(
      of({ data: [], meta: { total: 0, page: 1, limit: 10, totalPages: 1 } }) as never,
    );
    customersService.getStats.and.returnValue(of(null) as never);
    customersService.getFilterOptions.and.returnValue(of({ tags: [], segments: [] }));
    customersService.updateCustomer.and.returnValue(of({ ...existingCustomer, document_number: '99887766' }));
    customersService.updateCustomerAddress.and.returnValue(of({ id: 55 }));
    customersService.createCustomerAddress.and.returnValue(of({ id: 56 }));

    toastService = jasmine.createSpyObj<ToastService>('ToastService', [
      'success',
      'error',
      'warning',
      'info',
    ]);

    await TestBed.configureTestingModule({
      imports: [CustomersComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CustomersService, useValue: customersService },
        { provide: ToastService, useValue: toastService },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(false) } },
        { provide: AuthFacade, useValue: { userStore$: of({ id: 1 }) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            format: (v: number) => `$${v}`,
          },
        },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
        {
          provide: VexiUiHostRegistry,
          useValue: {
            register: () => undefined,
            unregister: () => undefined,
          },
        },
      ],
    })
      .overrideComponent(CustomersComponent, {
        set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();

    fixture = TestBed.createComponent(CustomersComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('QUI-1336: el formulario de Clientes solo exige el nombre', () => {
    const modal = fixture.debugElement.query(By.css('app-customer-modal'));
    expect(modal.nativeElement.nameOnlyRequired).toBeTrue();
  });

  it('cambiar solo el documento sin tocar dirección: un único aviso de éxito y no guarda dirección', () => {
    component.openEditModal(existingCustomer);
    component.onAddressEdit(null);
    component.onSave(payload);

    expect(customersService.updateCustomer).toHaveBeenCalledOnceWith(12, payload);
    expect(customersService.updateCustomerAddress).not.toHaveBeenCalled();
    expect(customersService.createCustomerAddress).not.toHaveBeenCalled();
    expect(toastService.success).toHaveBeenCalledOnceWith('Cliente actualizado correctamente');
    expect(toastService.warning).not.toHaveBeenCalled();
    expect(toastService.error).not.toHaveBeenCalled();
    expect(component.isModalOpen()).toBeFalse();
  });

  it('si falla guardar el cliente: no hay aviso de éxito, no se guarda dirección y el modal sigue abierto', () => {
    customersService.updateCustomer.and.returnValue(
      throwError(() => ({
        status: 409,
        error: {
          error_code: 'SYS_CONFLICT_001',
          message: 'Ya existe un cliente con este documento en esta tienda: Sofía Gómez',
          details: { kind: 'document', existing_customer_id: 99 },
        },
      })),
    );

    component.openEditModal(existingCustomer);
    component.onAddressEdit(addressEdit);
    component.onSave(payload);

    expect(customersService.updateCustomerAddress).not.toHaveBeenCalled();
    expect(customersService.createCustomerAddress).not.toHaveBeenCalled();
    expect(toastService.success).not.toHaveBeenCalled();
    expect(toastService.warning).not.toHaveBeenCalled();
    expect(toastService.error).toHaveBeenCalledWith(
      'Ya existe un cliente con este documento en esta tienda: Sofía Gómez',
      'Error al actualizar cliente',
    );
    expect(component.isModalOpen()).toBeTrue();
  });

  it('si cambian documento y dirección: guarda primero el cliente y luego la dirección con un único aviso', () => {
    const order: string[] = [];
    customersService.updateCustomer.and.callFake(() => {
      order.push('customer');
      return of({ ...existingCustomer, document_number: '99887766' });
    });
    customersService.updateCustomerAddress.and.callFake(() => {
      order.push('address');
      return of({ id: 55 });
    });

    component.openEditModal(existingCustomer);
    component.onAddressEdit(addressEdit);
    component.onSave(payload);

    expect(order).toEqual(['customer', 'address']);
    expect(customersService.updateCustomerAddress).toHaveBeenCalledOnceWith(55, addressEdit.dto);
    expect(toastService.success).toHaveBeenCalledOnceWith('Cliente actualizado correctamente');
    expect(component.isModalOpen()).toBeFalse();
  });

  it('la plantilla conecta el modal: difiere la dirección y entrega addressEdit antes de save', () => {
    component.openEditModal(existingCustomer);
    fixture.detectChanges();
    const modal = fixture.debugElement.query(By.css('app-customer-modal'));
    expect(modal.nativeElement.deferAddressSave).toBeTrue();

    modal.triggerEventHandler('addressEdit', addressEdit);
    modal.triggerEventHandler('save', payload);

    expect(customersService.updateCustomer).toHaveBeenCalledOnceWith(12, payload);
    expect(customersService.updateCustomerAddress).toHaveBeenCalledOnceWith(55, addressEdit.dto);
  });

  it('si solo falla completar el código DANE, no avisa de la dirección', () => {
    customersService.updateCustomerAddress.and.returnValue(throwError(() => ({ status: 500 })));

    component.openEditModal(existingCustomer);
    component.onAddressEdit({
      existingAddressId: 55,
      dto: { municipality_code: '05001' },
      municipalityCodeOnly: true,
    });
    component.onSave(payload);

    expect(customersService.updateCustomerAddress).toHaveBeenCalledTimes(1);
    expect(toastService.warning).not.toHaveBeenCalled();
    expect(toastService.success).toHaveBeenCalledOnceWith('Cliente actualizado correctamente');
    expect(component.isModalOpen()).toBeFalse();
  });

  it('si el cliente guarda pero la dirección falla: avisa qué se guardó y qué no', () => {
    customersService.updateCustomerAddress.and.returnValue(
      throwError(() => ({ status: 500 })),
    );

    component.openEditModal(existingCustomer);
    component.onAddressEdit(addressEdit);
    component.onSave(payload);

    expect(toastService.success).not.toHaveBeenCalled();
    expect(toastService.warning).toHaveBeenCalledOnceWith(
      'Se actualizaron los datos del cliente, pero no se pudo guardar la dirección.',
    );
    expect(component.isModalOpen()).toBeFalse();
  });

  it('«Agregar como nueva ubicación»: enlaza primero y el aviso usa el nombre de la respuesta', () => {
    const order: string[] = [];
    customersService.addToStoreByEmail.and.callFake(() => {
      order.push('link');
      return of({ ...existingCustomer, first_name: 'Ana', last_name: 'Gil' });
    });
    customersService.addCustomerLocation.and.callFake(() => {
      order.push('location');
      return of({ created: true } as AddCustomerLocationResult);
    });
    component.duplicateExisting.set({ id: 12, in_store: false, email: 'ana@test.co' } as never);
    component.onAddressData({ address_line1: 'Calle 1', city: 'Cali' } as never);

    component.onDuplicateAddLocation('Sede Norte');

    expect(order).toEqual(['link', 'location']);
    expect(customersService.addToStoreByEmail).toHaveBeenCalledOnceWith('ana@test.co');
    expect(toastService.success).toHaveBeenCalledOnceWith('Ubicación agregada a Ana Gil');
  });

  it('QUI-1336: la dirección de un alta que chocó por documento no pasa al siguiente cliente', () => {
    const conflict = {
      status: 409,
      error: {
        error_code: 'SYS_CONFLICT_001',
        details: { kind: 'document', existing_customer: { id: 12 } },
      },
    };
    spyOn(console, 'error');
    customersService.createCustomer.and.returnValues(
      throwError(() => conflict),
      of({ ...existingCustomer, id: 13 }),
    );
    component.openCreateModal();
    component.onAddressData({ address_line1: 'Calle 1', city: 'Cali' } as never);
    component.onSave(payload);
    expect(component.duplicateExisting()?.id).toBe(12);
    component.onDuplicateCancel();
    component.closeModal();

    component.openCreateModal();
    component.onSave({ first_name: 'Ana' } as CreateCustomerRequest);

    expect(customersService.createCustomer).toHaveBeenCalledTimes(2);
    expect(customersService.createCustomerAddress).not.toHaveBeenCalled();
  });
});

/** Como dueño, desde «Listo», quiero ver en Clientes solo los que trajo esa importación. */
describe('CustomersComponent · «Ver lo importado» (e2-11)', () => {
  const RUN = '0b9f3c1e-6f0a-4d5e-9a3b-2c1d4e5f6a7b';

  async function open(queryParams: Record<string, string>) {
    const getCustomers = jasmine
      .createSpy('getCustomers')
      .and.returnValue(of({ data: [], meta: { total: 40, page: 1, limit: 10, totalPages: 4 } }));
    const navigate = jasmine.createSpy('navigate');
    TestBed.configureTestingModule({
      imports: [CustomersComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CustomersService,
          useValue: {
            getCustomers,
            getStats: () => of(null),
            getFilterOptions: () => of({ tags: [], segments: [] }),
            invalidateCache: () => undefined,
          },
        },
        { provide: ToastService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore$: of({ id: 1 }) } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: String } },
        { provide: Router, useValue: { navigate, routerState: { snapshot: { root: { queryParams } } } } },
        { provide: VexiUiHostRegistry, useValue: { register: () => undefined, unregister: () => undefined } },
      ],
    }).overrideComponent(CustomersComponent, { set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] } });
    const fixture = TestBed.createComponent(CustomersComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const list = () => fixture.debugElement.query(By.css('app-customer-list')).nativeElement;
    const asked = () => getCustomers.calls.mostRecent().args[2];
    return { fixture, navigate, list, asked, getCustomers };
  }

  it('la URL filtra desde la primera carga; quitar el chip vuelve a todos y limpia la URL', async () => {
    const { fixture, navigate, list, asked } = await open({ import_run: RUN, page: '3' });
    expect(asked().import_run).toBe(RUN);
    expect(list().importRun).toBe(RUN);

    list().dispatchEvent(new CustomEvent('importRunRemoved'));
    fixture.detectChanges();
    expect(asked().import_run).toBeUndefined();
    expect(list().importRun).toBe('');
    expect(navigate.calls.mostRecent().args[1].queryParams).toEqual(
      jasmine.objectContaining({ import_run: null, page: null }),
    );
  });

  it('la respuesta tardía de una consulta anterior no pisa la lista sin el filtro', async () => {
    const { fixture, list, getCustomers } = await open({ import_run: RUN });
    const answers: Subject<unknown>[] = [];
    getCustomers.and.callFake(() => {
      answers.push(new Subject());
      return answers[answers.length - 1];
    });
    const page = (id: number) => ({ data: [{ id }], meta: { total: 1, page: 1, limit: 10, totalPages: 1 } });

    list().dispatchEvent(new CustomEvent('crmFilter', { detail: {} }));
    list().dispatchEvent(new CustomEvent('importRunRemoved'));
    answers[1].next(page(2));
    answers[0].next(page(1));

    expect(fixture.componentInstance.customers().map((c) => c.id)).toEqual([2]);
  });

  it('un valor inventado en la URL se ignora', async () => {
    const { asked } = await open({ import_run: '12' });
    expect(asked().import_run).toBeUndefined();
  });
});
