import { TestBed, ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideMockStore, MockStore } from '@ngrx/store/testing';

import { StoreUsersSettingsComponent } from './store-users-settings.component';
import * as StoreUsersActions from './state/actions/store-users.actions';
import { initialStoreUsersState } from './state/store-users.state';
import { StoreUserState } from './interfaces/store-user.interface';
import { OptionsDropdownComponent } from '../../../../../shared/components/options-dropdown/options-dropdown.component';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';

/**
 * QUI-1028 — El botón «Limpiar» de Filtros no hacía nada.
 *
 * `app-options-dropdown` solo emite `clearAllFilters` al pulsar «Limpiar»
 * (a propósito no emite `filterChange`): el padre debe volver a sus valores
 * por defecto. La vista de usuarios no enlazaba esa salida.
 */
describe('StoreUsersSettingsComponent (QUI-1028)', () => {
  let fixture: ComponentFixture<StoreUsersSettingsComponent>;
  let store: MockStore;
  let dispatchSpy: jasmine.Spy;

  const getDropdown = (): OptionsDropdownComponent =>
    fixture.debugElement.query(By.directive(OptionsDropdownComponent))
      .componentInstance as OptionsDropdownComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [StoreUsersSettingsComponent],
      providers: [
        provideMockStore({
          initialState: { storeUsers: initialStoreUsersState },
        }),
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(false) } },
      ],
    }).compileComponents();

    store = TestBed.inject(MockStore);
    dispatchSpy = spyOn(store, 'dispatch').and.callThrough();
    fixture = TestBed.createComponent(StoreUsersSettingsComponent);
    await fixture.whenStable();
  });

  it('el cambio de filtro despacha el estado elegido', async () => {
    getDropdown().filterChange.emit({ state: StoreUserState.INACTIVE });
    await fixture.whenStable();

    expect(dispatchSpy).toHaveBeenCalledWith(
      StoreUsersActions.setStateFilter({ state_filter: StoreUserState.INACTIVE }),
    );
    expect(getDropdown().filterValues()['state']).toBe(StoreUserState.INACTIVE);
  });

  it('«Limpiar» despacha setStateFilter con "" y deja el estado en null', async () => {
    getDropdown().filterChange.emit({ state: StoreUserState.INACTIVE });
    await fixture.whenStable();
    dispatchSpy.calls.reset();

    getDropdown().clearAllFilters.emit();
    await fixture.whenStable();

    expect(dispatchSpy).toHaveBeenCalledWith(
      StoreUsersActions.setStateFilter({ state_filter: '' }),
    );
    const dropdown = getDropdown();
    expect(dropdown.filterValues()['state']).toBeNull();
    expect(dropdown.localFilterValues()['state']).toBeNull();
    expect(dropdown.activeFiltersCount()).toBe(0);
  });
});
