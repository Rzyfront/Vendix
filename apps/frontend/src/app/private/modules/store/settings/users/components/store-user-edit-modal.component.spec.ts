import { SimpleChange, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { Action } from '@ngrx/store';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { Observable, Subject, of } from 'rxjs';

import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/index';
import { StoreUser, StoreUserDetail } from '../interfaces/store-user.interface';
import { StoreUsersManagementService } from '../services/store-users-management.service';
import * as StoreUsersActions from '../state/actions/store-users.actions';
import { storeUsersReducer } from '../state/reducers/store-users.reducer';
import { initialStoreUsersState } from '../state/store-users.state';
import { StoreUserEditModalComponent } from './store-user-edit-modal.component';

/**
 * QUI-1275 — El modal se cierra sólo con el éxito de SU propio guardado de
 * General o Roles; ante un fallo sigue abierto con lo escrito.
 */
describe('StoreUserEditModalComponent (QUI-1275)', () => {
  let component: StoreUserEditModalComponent;
  let store: MockStore;
  let actions$: Subject<Action>;
  let closed: number;
  const storeSettings = signal<unknown>(null);

  const ana = { id: 7, first_name: 'Ana', last_name: 'Ruiz' } as StoreUser;
  const anaDetail = {
    ...ana,
    email: 'ana@example.com',
    username: 'ana_ruiz',
    roles: [],
    panel_ui: {},
  } as unknown as StoreUserDetail;

  const open = (user: StoreUser) => {
    component.user.set(user);
    component.isOpen.set(true);
    component.ngOnChanges({ isOpen: new SimpleChange(false, true, false) });
  };

  beforeEach(() => {
    storeSettings.set(null);
    actions$ = new Subject<Action>();
    TestBed.configureTestingModule({
      providers: [
        provideMockStore({
          initialState: {
            storeUsers: {
              ...initialStoreUsersState,
              selected_user_detail: anaDetail,
            },
          },
        }),
        provideMockActions(() => actions$ as Observable<Action>),
        {
          provide: AuthFacade,
          useValue: {
            userRoles: signal<string[]>(['admin']),
            hasPermission: () => true,
            isOwner: () => false,
            isAdmin: () => true,
            storeSettings,
          },
        },
        {
          provide: StoreUsersManagementService,
          useValue: {
            checkUsernameAvailability: () => of({ available: true }),
          },
        },
        { provide: AccessGateService, useValue: { loyaltyAvailable: signal(false) } },
        {
          provide: ToastService,
          useValue: { success: () => undefined, error: () => undefined },
        },
      ],
    });
    store = TestBed.inject(MockStore);
    component = TestBed.runInInjectionContext(
      () => new StoreUserEditModalComponent(),
    );
    closed = 0;
    component.onUserUpdated.subscribe(() => closed++);
    open(ana);
    TestBed.tick();
  });

  it('cierra al guardar General con éxito', () => {
    const dispatch = spyOn(store, 'dispatch');
    component.saveInfo();
    expect(dispatch.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ type: StoreUsersActions.updateUser.type, id: 7 }),
    );
    expect(component.isOpen()).toBeTrue();

    actions$.next(StoreUsersActions.updateUserSuccess({ user: ana }));

    expect(component.isOpen()).toBeFalse();
    expect(closed).toBe(1);
    expect(dispatch).toHaveBeenCalledWith(StoreUsersActions.clearUserDetail());
  });

  it('QUI-1284: vaciar el código de vendedor envía null', () => {
    const dispatch = spyOn(store, 'dispatch');
    component.infoForm.patchValue({ seller_code: '' });
    component.saveInfo();
    const sent = dispatch.calls.mostRecent().args[0] as any;
    expect(sent.user.seller_code).toBeNull();

    component.infoForm.patchValue({ seller_code: 'ana-9' });
    component.saveInfo();
    expect((dispatch.calls.mostRecent().args[0] as any).user.seller_code).toBe('ANA-9');
  });

  it('cierra al guardar Roles con éxito', () => {
    component.saveRoles();
    actions$.next(
      StoreUsersActions.updateUserRolesSuccess({ user: anaDetail }),
    );
    expect(component.isOpen()).toBeFalse();
    expect(closed).toBe(1);
  });

  it('si falla sigue abierto, conserva lo escrito y marca el usuario tomado', () => {
    component.infoForm.patchValue({ first_name: 'Ana María' });
    component.saveInfo();
    actions$.next(
      StoreUsersActions.updateUserFailure({
        error: 'tomado',
        error_code: 'USER_USERNAME_TAKEN',
      }),
    );

    expect(component.isOpen()).toBeTrue();
    expect(component.infoForm.value.first_name).toBe('Ana María');
    expect(component.infoForm.controls['username'].hasError('usernameTaken')).toBeTrue();
  });

  it('si falla Roles sigue abierto con la selección', () => {
    component.selectedRoleIds.set(new Set([3]));
    component.saveRoles();
    actions$.next(StoreUsersActions.updateUserRolesFailure({ error: 'x' }));
    expect(component.isOpen()).toBeTrue();
    expect([...component.selectedRoleIds()]).toEqual([3]);
  });

  it('ignora el éxito de otro usuario y el de otra acción', () => {
    component.saveInfo();
    actions$.next(
      StoreUsersActions.updateUserSuccess({ user: { ...ana, id: 8 } }),
    );
    actions$.next(
      StoreUsersActions.updateUserRolesSuccess({ user: anaDetail }),
    );
    actions$.next(
      StoreUsersActions.updateUserPanelUISuccess({ user: anaDetail }),
    );
    expect(component.isOpen()).toBeTrue();
  });

  it('ignora el éxito de un guardado anterior a cerrar y reabrir', () => {
    component.saveInfo();
    component.onCancel();
    open(ana);
    actions$.next(StoreUsersActions.updateUserSuccess({ user: ana }));
    expect(component.isOpen()).toBeTrue();
  });

  it('al abrir descarta el detalle anterior y pide el del usuario', () => {
    const dispatch = spyOn(store, 'dispatch');
    open({ ...ana, id: 8 });
    expect(dispatch.calls.allArgs().map(([action]) => action as unknown)).toEqual([
      StoreUsersActions.clearUserDetail(),
      StoreUsersActions.loadUserDetail({ id: 8 }),
      StoreUsersActions.loadAvailableRoles(),
    ]);
  });

  it('QUI-1375: la pestaña Asistencia aparece solo si la tienda la lleva', () => {
    const tabs = () => component.tabItems().map((tab) => tab.id as string);
    expect(tabs()).not.toContain('attendance');
    storeSettings.set({ attendance: { enabled: true } });
    expect(tabs()).toContain('attendance');
  });

  it('una respuesta tardía de roles no pisa el detalle de otro usuario', () => {
    const late = StoreUsersActions.updateUserRolesSuccess({ user: anaDetail });
    const other = {
      ...initialStoreUsersState,
      selected_user_detail: { ...anaDetail, id: 8 },
    };
    expect(storeUsersReducer(other, late)).toBe(other);
    expect(
      storeUsersReducer(initialStoreUsersState, late).selected_user_detail,
    ).toBeNull();
  });
});
