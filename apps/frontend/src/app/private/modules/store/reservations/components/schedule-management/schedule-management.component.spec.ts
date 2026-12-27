import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ReservationsService } from '../../services/reservations.service';
import { ServiceStationsService } from '../service-stations/service-stations.service';
import { ScheduleManagementComponent } from './schedule-management.component';
import type { ServiceProvider } from '../../interfaces/reservation.interface';

/** Provider modal → Horario: "Horario propio" never leaves a provider without availability. */
describe('ScheduleManagementComponent — horario de la tienda / horario propio', () => {
  function setup(provider: Partial<ServiceProvider>) {
    const service = {
      getProviders: jasmine.createSpy('getProviders').and.returnValue(of([])),
      getBookableServices: jasmine.createSpy('getBookableServices').and.returnValue(of([])),
      updateProvider: jasmine
        .createSpy('updateProvider')
        .and.callFake((_id: number, dto: Partial<ServiceProvider>) => of({ ...provider, ...dto })),
    };
    TestBed.configureTestingModule({
      imports: [ScheduleManagementComponent],
      providers: [
        { provide: ReservationsService, useValue: service },
        { provide: ServiceStationsService, useValue: {} },
        { provide: ToastService, useValue: { success: jasmine.createSpy(), error: jasmine.createSpy() } },
        { provide: Router, useValue: { navigateByUrl: jasmine.createSpy() } },
        { provide: AuthFacade, useValue: { isServiceIndustry: signal(false) } },
      ],
    });
    TestBed.overrideComponent(ScheduleManagementComponent, { set: { template: '', imports: [] } });
    const component = TestBed.createComponent(ScheduleManagementComponent).componentInstance;
    component.selectedProvider.set({ id: 7, uses_store_hours: true, ...provider } as ServiceProvider);
    return { component, service };
  }

  it('sin horario propio guardado, elegir "Horario propio" es un borrador y no cambia nada en el servidor', () => {
    const { component, service } = setup({ has_own_schedule: false });
    component.setUsesStoreHours(false);
    expect(service.updateProvider).not.toHaveBeenCalled();
    expect(component.ownScheduleDraft()).toBeTrue();
    expect(component.showsOwnSchedule()).toBeTrue();
    expect(component.usesStoreHours()).toBeTrue();
  });

  it('volver a "Horario de la tienda" desde el borrador lo descarta sin llamar al servidor', () => {
    const { component, service } = setup({ has_own_schedule: false });
    component.setUsesStoreHours(false);
    component.setUsesStoreHours(true);
    expect(service.updateProvider).not.toHaveBeenCalled();
    expect(component.showsOwnSchedule()).toBeFalse();
  });

  it('el primer guardado del borrador pasa al prestador a su horario propio', () => {
    const { component } = setup({ has_own_schedule: false });
    component.setUsesStoreHours(false);
    component.onOwnScheduleSaved();
    expect(component.ownScheduleDraft()).toBeFalse();
    expect(component.usesStoreHours()).toBeFalse();
    expect(component.selectedProvider()?.has_own_schedule).toBeTrue();
  });

  it('con horario propio ya guardado, el cambio se aplica al instante como antes', () => {
    const { component, service } = setup({ has_own_schedule: true });
    component.setUsesStoreHours(false);
    expect(service.updateProvider).toHaveBeenCalledWith(7, { uses_store_hours: false });
    expect(component.ownScheduleDraft()).toBeFalse();
    expect(component.usesStoreHours()).toBeFalse();
  });

  it('QUI-1168: el interruptor «Puede atender servicios simultáneos» arranca apagado y se guarda en el proveedor', () => {
    const { component, service } = setup({ has_own_schedule: true });
    expect(component.selectedProvider()?.allows_concurrent_services).toBeFalsy();
    component.setAllowsConcurrentServices(true);
    expect(service.updateProvider).toHaveBeenCalledWith(7, { allows_concurrent_services: true });
    expect(component.selectedProvider()?.allows_concurrent_services).toBeTrue();
    // Apagarlo de nuevo también se guarda; repetir el mismo valor no llama al servidor.
    component.setAllowsConcurrentServices(true);
    expect(service.updateProvider).toHaveBeenCalledTimes(1);
    component.setAllowsConcurrentServices(false);
    expect(service.updateProvider).toHaveBeenCalledWith(7, { allows_concurrent_services: false });
    expect(component.selectedProvider()?.allows_concurrent_services).toBeFalse();
    expect(component.selectedProvider()?.has_own_schedule).toBeTrue();
  });

  it('editar nombre, bio o estado activo conserva has_own_schedule en memoria', () => {
    const { component, service } = setup({
      id: 7,
      display_name: 'Ana',
      bio: 'Bio inicial',
      is_active: true,
      has_own_schedule: true,
    });
    // Simula la respuesta real de PATCH /store/providers/:id sin has_own_schedule.
    service.updateProvider.and.callFake((_id: number, dto: Partial<ServiceProvider>) =>
      of({ id: 7, uses_store_hours: true, is_active: true, display_name: 'Ana', bio: 'Bio inicial', ...dto }),
    );
    component.providers.set([component.selectedProvider()!]);

    component.nameValue.set('Ana María');
    component.saveName();
    expect(component.selectedProvider()?.has_own_schedule).toBeTrue();

    component.bioValue.set('Bio nueva');
    component.saveBio();
    expect(component.selectedProvider()?.has_own_schedule).toBeTrue();

    component.toggleActive(component.selectedProvider()!);
    expect(component.selectedProvider()?.has_own_schedule).toBeTrue();

    // Acto seguido cambiar a Horario propio no entra en borrador: aplica al instante.
    component.setUsesStoreHours(false);
    expect(service.updateProvider).toHaveBeenCalledWith(7, { uses_store_hours: false });
    expect(component.ownScheduleDraft()).toBeFalse();
  });
});

/** QUI-1425: "Seleccionar todos" en la pestaña Servicios del proveedor. */
describe('ScheduleManagementComponent — seleccionar todos los servicios', () => {
  const services = [
    { id: 1, name: 'Corte' },
    { id: 2, name: 'Corte y barba' },
    { id: 3, name: 'Manicure' },
  ];
  const assigned = (ids: number[]) => ids.map((id) => ({ id: id * 10, provider_id: 7, product_id: id }));

  function setup(assignedIds: number[]) {
    const toast = {
      success: jasmine.createSpy('success'),
      warning: jasmine.createSpy('warning'),
      error: jasmine.createSpy('error'),
    };
    const service = {
      getProviders: () => of([]),
      getBookableServices: () => of(services),
      bulkUpdateProviderServices: jasmine.createSpy('bulkUpdateProviderServices'),
    };
    TestBed.configureTestingModule({
      imports: [ScheduleManagementComponent],
      providers: [
        { provide: ReservationsService, useValue: service },
        { provide: ServiceStationsService, useValue: {} },
        { provide: ToastService, useValue: toast },
        { provide: Router, useValue: { navigateByUrl: jasmine.createSpy() } },
        { provide: AuthFacade, useValue: { isServiceIndustry: signal(false) } },
      ],
    });
    TestBed.overrideComponent(ScheduleManagementComponent, { set: { template: '', imports: [] } });
    const component = TestBed.createComponent(ScheduleManagementComponent).componentInstance;
    const provider = { id: 7, services: assigned(assignedIds) } as ServiceProvider;
    component.providers.set([provider]);
    component.selectedProvider.set(provider);
    const click = () => component.toggleAllVisibleServices(new Event('click', { cancelable: true }));
    return { component, service, toast, click };
  }

  const answer = (resultingIds: number[], okIds: number[], failedIds: number[] = []) =>
    of({
      total: okIds.length + failedIds.length,
      successful: okIds.length,
      failed: failedIds.length,
      results: [
        ...okIds.map((product_id) => ({ product_id, status: 'ok' as const })),
        ...failedIds.map((product_id) => ({ product_id, status: 'error' as const })),
      ],
      services: assigned(resultingIds),
    });

  it('con algunos asignados se ve indeterminado y asigna solo los que faltan, con un aviso', () => {
    const { component, service, toast, click } = setup([1]);
    service.bulkUpdateProviderServices.and.returnValue(answer([1, 2, 3], [2, 3]));
    expect(component.someVisibleServicesAssigned()).toBeTrue();

    click();

    expect(service.bulkUpdateProviderServices).toHaveBeenCalledOnceWith(7, 'assign', [2, 3]);
    expect(component.allVisibleServicesAssigned()).toBeTrue();
    expect(component.someVisibleServicesAssigned()).toBeFalse();
    expect(component.getServiceCount(component.selectedProvider()!)).toBe(3);
    expect(component.getServiceCount(component.providers()[0])).toBe(3);
    expect(toast.success).toHaveBeenCalledOnceWith('2 servicios asignados');
  });

  it('con todos asignados los quita', () => {
    const { component, service, click } = setup([1, 2, 3]);
    service.bulkUpdateProviderServices.and.returnValue(answer([], [1, 2, 3]));
    click();
    expect(service.bulkUpdateProviderServices).toHaveBeenCalledOnceWith(7, 'remove', [1, 2, 3]);
    expect(component.getServiceCount(component.selectedProvider()!)).toBe(0);
  });

  it('con búsqueda activa solo afecta a los servicios filtrados', () => {
    const { component, service, click } = setup([3]);
    service.bulkUpdateProviderServices.and.returnValue(answer([1, 2, 3], [1, 2]));
    component.serviceSearchQuery.set('corte');
    expect(component.someVisibleServicesAssigned()).toBeFalse();
    click();
    expect(service.bulkUpdateProviderServices).toHaveBeenCalledOnceWith(7, 'assign', [1, 2]);
    component.closeDetailModal();
    expect(component.serviceSearchQuery()).toBe('');
  });

  it('si uno falla dice cuál y el resto queda aplicado', () => {
    const { component, service, toast, click } = setup([]);
    service.bulkUpdateProviderServices.and.returnValue(answer([1, 2], [1, 2], [3]));
    click();
    expect(component.someVisibleServicesAssigned()).toBeTrue();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledOnceWith('2 servicios asignados. No se pudo asignar: Manicure');
  });

  it('si la solicitud falla no cambia nada y permite reintentar', () => {
    const { component, service, toast, click } = setup([1]);
    service.bulkUpdateProviderServices.and.returnValue(throwError(() => new Error('x')));
    click();
    expect(component.getServiceCount(component.selectedProvider()!)).toBe(1);
    expect(component.savingServices()).toBeFalse();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });
});
