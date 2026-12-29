import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, Subject } from 'rxjs';

import { StoresComponent } from './stores.component';
import { OrganizationStoresService } from './services/organization-stores.service';
import { OrganizationProfitLossSummary } from './interfaces/store.interface';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../shared/components/index';
import { EnvironmentSwitchService } from '../../../../core/services/environment-switch.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';

function summary(expensesGrowth: number | null): OrganizationProfitLossSummary {
  return {
    store_count: 2,
    operating_expenses: 100,
    comparison: { operating_expenses: 90, expenses_growth: expensesGrowth },
    cash: { expenses_paid: 100 },
  } as unknown as OrganizationProfitLossSummary;
}

describe('StoresComponent · period selector (QUI-1035)', () => {
  let component: StoresComponent;
  let profitLossSpy: jasmine.Spy;

  beforeEach(() => {
    profitLossSpy = jasmine
      .createSpy('getOrganizationProfitLoss')
      .and.returnValue(of({ success: true, data: summary(10) }));

    TestBed.configureTestingModule({
      imports: [StoresComponent],
      providers: [
        {
          provide: OrganizationStoresService,
          useValue: { getOrganizationProfitLoss: profitLossSpy },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            formatCompact: (v: number) => `$${v}`,
            loadCurrency: () => Promise.resolve(null),
          },
        },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error') } },
        { provide: EnvironmentSwitchService, useValue: {} },
        // QUI-1003: el componente parcha el slug de la sesión al editar.
        { provide: AuthFacade, useValue: { updateStoreSlug: () => undefined } },
      ],
    });
    TestBed.overrideComponent(StoresComponent, {
      set: { template: '', imports: [] },
    });
    component = TestBed.createComponent(StoresComponent).componentInstance;
  });

  it('defaults to "Hoy" and compares against "ayer"', () => {
    component.loadStats();

    expect(profitLossSpy).toHaveBeenCalledOnceWith('today', undefined);
    expect(component.periodLabel()).toBe('Hoy');
    expect(component.gastosSubText()).toContain('+10.0% vs ayer');
  });

  it('reloads the cards with a preset and its previous-period label', () => {
    component.onPeriodChange({ preset: 'thisMonth' });

    expect(profitLossSpy).toHaveBeenCalledOnceWith('thisMonth', undefined);
    expect(component.periodLabel()).toBe('Este Mes');
    expect(component.gastosSubText()).toContain('vs mes ant.');
  });

  it('does not send "Personalizado" without both dates', () => {
    component.onPeriodChange({ preset: 'custom' });
    expect(profitLossSpy).not.toHaveBeenCalled();
    expect(component.periodError()).toBe('');
    expect(component.periodFilters().map((f) => f.key)).toEqual(['preset', 'range']);

    component.onPeriodChange({ preset: 'custom', start_date: '2026-12-01' });
    expect(profitLossSpy).not.toHaveBeenCalled();
    expect(component.periodError()).toBe(
      'Elige la fecha de inicio y la fecha de fin.',
    );
    expect(component.periodLabel()).toBe('Hoy');
  });

  it('does not send "Personalizado" with start after end', () => {
    component.onPeriodChange({
      preset: 'custom',
      start_date: '2026-12-05',
      end_date: '2026-12-01',
    });

    expect(profitLossSpy).not.toHaveBeenCalled();
    expect(component.periodError()).toBe(
      'La fecha de inicio no puede ser posterior a la fecha de fin.',
    );
  });

  it('sends a valid "Personalizado" range with date_from and date_to', () => {
    component.onPeriodChange({
      preset: 'custom',
      start_date: '2026-12-01',
      end_date: '2026-12-03',
    });

    expect(profitLossSpy).toHaveBeenCalledOnceWith('custom', {
      date_from: '2026-12-01',
      date_to: '2026-12-03',
    });
    expect(component.periodError()).toBe('');
    expect(component.gastosSubText()).toContain('vs período ant.');
  });

  it('"Limpiar" goes back to "Hoy"', () => {
    component.onPeriodChange({ preset: 'lastYear' });
    profitLossSpy.calls.reset();

    component.onClearPeriod();

    expect(profitLossSpy).toHaveBeenCalledOnceWith('today', undefined);
    expect(component.periodFilterValues()).toEqual({ preset: 'today' });
    expect(component.periodLabel()).toBe('Hoy');
  });

  it('ignores a slow response of a previous period', () => {
    const slow = new Subject<{ success: boolean; data: OrganizationProfitLossSummary }>();
    profitLossSpy.and.returnValues(slow, of({ success: true, data: summary(50) }));

    component.onPeriodChange({ preset: 'thisWeek' });
    component.onPeriodChange({ preset: 'thisMonth' });
    slow.next({ success: true, data: summary(-20) });

    expect(component.gastosSubText()).toContain('+50.0% vs mes ant.');
  });
});

/**
 * QUI-1074: textos visibles del listado de tiendas del panel de organización
 * (estado vacío e insignia de estado) en español.
 */
describe('StoresComponent · textos en español', () => {
  let component: StoresComponent;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        { provide: CurrencyFormatService, useValue: {} },
        { provide: OrganizationStoresService, useValue: {} },
        { provide: EnvironmentSwitchService, useValue: {} },
        // QUI-1003: el componente parcha el slug de la sesión al editar.
        { provide: AuthFacade, useValue: { updateStoreSlug: () => undefined } },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: {} },
      ],
    });
    component = TestBed.runInInjectionContext(() => new StoresComponent());
  });

  it('muestra el estado vacío sin filtros en español', () => {
    expect(component.getEmptyStateTitle()).toBe('No hay tiendas');
    expect(component.getEmptyStateDescription()).toBe(
      'Crea tu primera tienda para empezar.',
    );
  });

  it('muestra el estado vacío con búsqueda sin resultados en español', () => {
    component.searchTerm.set('zzz');

    expect(component.getEmptyStateTitle()).toBe(
      'Ninguna tienda coincide con tus filtros',
    );
    expect(component.getEmptyStateDescription()).toBe(
      'Prueba ajustando la búsqueda o los filtros',
    );
  });

  it('rotula la insignia de estado en español en tabla y tarjeta', () => {
    expect(component.formatActiveStatus(true)).toBe('Activa');
    expect(component.formatActiveStatus(false)).toBe('Inactiva');
    expect(component.cardConfig.badgeTransform?.(true)).toBe('Activa');
    expect(component.cardConfig.badgeTransform?.(false)).toBe('Inactiva');
  });
});

/**
 * QUI-1003 (P2-2): Editar Tienda toma el id de la tienda antes de guardar.
 * Si mientras el guardado sigue en curso se abre otra tienda, el slug nuevo
 * se parcha en la sesión con el id de la tienda que se guardó.
 */
describe('StoresComponent · Editar Tienda parcha el slug de la tienda guardada', () => {
  let component: StoresComponent;
  let updateStore$: Subject<{ success: boolean; data: { slug: string } }>;
  let updateStoreSpy: jasmine.Spy;
  let updateStoreSlug: jasmine.Spy;

  beforeEach(() => {
    updateStore$ = new Subject();
    updateStoreSpy = jasmine
      .createSpy('updateStore')
      .and.returnValue(updateStore$.asObservable());
    updateStoreSlug = jasmine.createSpy('updateStoreSlug');

    TestBed.configureTestingModule({
      providers: [
        { provide: CurrencyFormatService, useValue: {} },
        { provide: OrganizationStoresService, useValue: { updateStore: updateStoreSpy } },
        { provide: EnvironmentSwitchService, useValue: {} },
        { provide: AuthFacade, useValue: { updateStoreSlug } },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: { success: jasmine.createSpy('success') } },
      ],
    });
    component = TestBed.runInInjectionContext(() => new StoresComponent());
    spyOn(component, 'loadStores');
    spyOn(component, 'loadStats');
  });

  it('con otra tienda abierta durante el guardado, el slug se parcha en la tienda guardada', () => {
    component.selectedStore.set({ id: 1, slug: 'tienda-uno', logo_url: '' } as never);

    component.updateStore({ name: 'Tienda Uno', status: 'active', slug: 'tienda-nueva' } as never);
    component.selectedStore.set({ id: 2, slug: 'tienda-dos', logo_url: '' } as never);
    updateStore$.next({ success: true, data: { slug: 'tienda-nueva' } });

    expect(updateStoreSpy).toHaveBeenCalledWith(1, jasmine.objectContaining({ slug: 'tienda-nueva' }));
    expect(updateStoreSlug).toHaveBeenCalledWith('tienda-nueva', 1);
  });
});

describe('StoresComponent · «Notificaciones» de la configuración cambia al panel de la tienda', () => {
  let component: StoresComponent;
  let performEnvironmentSwitch: jasmine.Spy;
  let toast: { success: jasmine.Spy; error: jasmine.Spy };

  beforeEach(() => {
    performEnvironmentSwitch = jasmine.createSpy('performEnvironmentSwitch');
    toast = { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') };
    TestBed.configureTestingModule({
      providers: [
        { provide: CurrencyFormatService, useValue: {} },
        { provide: OrganizationStoresService, useValue: {} },
        { provide: EnvironmentSwitchService, useValue: { performEnvironmentSwitch } },
        { provide: AuthFacade, useValue: {} },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(true) } },
        { provide: ToastService, useValue: toast },
      ],
    });
    component = TestBed.runInInjectionContext(() => new StoresComponent());
    component.selectedStoreForSettings.set({ id: 1, slug: 'tienda-uno', name: 'Tienda Uno' } as never);
    component.isSettingsModalOpen.set(true);
  });

  async function openNotifications(): Promise<jasmine.Spy> {
    const onConfirmed = jasmine.createSpy('onConfirmed');
    component.openStoreNotifications(onConfirmed);
    await new Promise((resolve) => setTimeout(resolve));
    return onConfirmed;
  }

  it('si el cambio de entorno falla, el modal sigue abierto con su estado', async () => {
    performEnvironmentSwitch.and.returnValue(Promise.resolve(false));
    const onConfirmed = await openNotifications();

    expect(onConfirmed).not.toHaveBeenCalled();
    expect(component.isSettingsModalOpen()).toBeTrue();
    expect(toast.error).toHaveBeenCalledWith('No se pudo cambiar al entorno de la tienda');
  });

  it('si el cambio de entorno funciona, el modal se cierra', async () => {
    performEnvironmentSwitch.and.returnValue(Promise.resolve(true));
    const onConfirmed = await openNotifications();

    expect(onConfirmed).toHaveBeenCalled();
    expect(component.isSettingsModalOpen()).toBeFalse();
  });
});

describe('StoresComponent · tienda nueva como establecimiento (QUI-1451)', () => {
  function create(fiscalScope: 'STORE' | 'ORGANIZATION') {
    const navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [StoresComponent],
      providers: [
        {
          provide: OrganizationStoresService,
          useValue: {
            createStore: () =>
              of({ success: true, data: { id: 31, name: 'Tienda Nueva' } }),
          },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: { success: () => undefined } },
        { provide: EnvironmentSwitchService, useValue: {} },
        { provide: Router, useValue: { navigate } },
        {
          provide: AuthFacade,
          useValue: { fiscalScope: () => fiscalScope, hasPermission: () => true },
        },
      ],
    });
    TestBed.overrideComponent(StoresComponent, {
      set: { template: '', imports: [] },
    });
    const component = TestBed.createComponent(StoresComponent).componentInstance;
    spyOn(component, 'loadStores');
    spyOn(component, 'loadStats');
    component.createStore({ name: 'Tienda Nueva' });
    return { component, navigate };
  }

  it('con NIT de la organización ofrece agregarla y lleva a sus establecimientos', () => {
    const { component, navigate } = create('ORGANIZATION');
    expect(component.newEstablishmentMessage()).toContain('Tienda Nueva');
    component.goToNewEstablishment(component.newEstablishment()!.id);
    expect(navigate).toHaveBeenCalledWith(['/admin/invoicing/establishments'], {
      queryParams: { establishment_store_id: 31 },
    });
    expect(component.newEstablishment()).toBeNull();
  });

  it('con un NIT por tienda no pregunta nada', () => {
    expect(create('STORE').component.newEstablishment()).toBeNull();
  });
});
