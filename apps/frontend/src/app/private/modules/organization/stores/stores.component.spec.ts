import { TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { OrganizationStoresService } from './services/organization-stores.service';
import { EnvironmentSwitchService } from '../../../../core/services/environment-switch.service';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../shared/components/index';
import { StoresComponent } from './stores.component';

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
