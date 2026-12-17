import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormBuilder } from '@angular/forms';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { provideMockStore, MockStore } from '@ngrx/store/testing';
import { Action } from '@ngrx/store';
import { Observable, Subject } from 'rxjs';

import { StoreUserCreateModalComponent } from './store-user-create-modal.component';
import * as StoreUsersActions from '../state/actions/store-users.actions';
import { storeUsersReducer } from '../state/reducers/store-users.reducer';
import {
  StoreUsersState,
  initialStoreUsersState,
} from '../state/store-users.state';
import { Role } from '../interfaces/store-user.interface';
import { RoleScope } from '../../../../../../shared/constants/role-scope.constant';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

/**
 * QUI-554 — Regresión de la causa raíz.
 *
 * El modal llamaba `StoreUsersManagementService.createUser()` por HTTP directo,
 * así que la acción nunca se despachaba y el effect `mutationSuccess$` no
 * recargaba la lista. Estos casos fallan si alguien reintroduce ese atajo:
 * el submit debe producir UNA acción `createUser` y CERO peticiones HTTP.
 */
describe('StoreUserCreateModalComponent (QUI-554)', () => {
  let component: StoreUserCreateModalComponent;
  let store: MockStore;
  let httpMock: HttpTestingController;
  let actions$: Subject<Action>;

  const validUser = {
    first_name: 'Qui554',
    last_name: 'Spec',
    username: '',
    whatsapp_username: '',
    seller_code: '',
    email: 'qui554.spec@roku.test',
    password: 'Repro554@x',
    role_id: 3,
  };

  const isHospitality = signal(false);
  const userRoles = signal<string[]>(['admin']);

  beforeEach(() => {
    isHospitality.set(false);
    userRoles.set(['admin']);
    actions$ = new Subject<Action>();

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({
          initialState: { storeUsers: initialStoreUsersState },
        }),
        provideMockActions(() => actions$ as Observable<Action>),
        { provide: AuthFacade, useValue: { isHospitality, userRoles } },
      ],
    });

    store = TestBed.inject(MockStore);
    httpMock = TestBed.inject(HttpTestingController);

    component = TestBed.runInInjectionContext(
      () => new StoreUserCreateModalComponent(TestBed.inject(FormBuilder)),
    );
  });

  afterEach(() => {
    // Ninguna prueba de este spec debe generar tráfico HTTP desde el componente.
    httpMock.verify();
  });

  it('QUI-1257: envía el usuario de WhatsApp si lo hay y frena uno inválido', () => {
    const dispatch = spyOn(store, 'dispatch');
    component.userForm.setValue({ ...validUser, whatsapp_username: 'ab' });
    component.onSubmit();
    expect(dispatch).not.toHaveBeenCalled();

    component.userForm.patchValue({ whatsapp_username: '@Laura.G' });
    component.onSubmit();
    const dispatched = dispatch.calls.mostRecent().args[0] as unknown as {
      user: { whatsapp_username?: string };
    };
    expect(dispatched.user.whatsapp_username).toBe('@Laura.G');
  });

  it('QUI-1284: envía el código de vendedor en mayúsculas y frena uno inválido', () => {
    const dispatch = spyOn(store, 'dispatch');
    component.userForm.setValue({ ...validUser, seller_code: 'ab cd' });
    component.onSubmit();
    expect(dispatch).not.toHaveBeenCalled();

    component.userForm.patchValue({ seller_code: ' juan_01 ' });
    component.onSubmit();
    const dispatched = dispatch.calls.mostRecent().args[0] as unknown as {
      user: { seller_code?: string };
    };
    expect(dispatched.user.seller_code).toBe('JUAN_01');
  });

  it('despacha createUser en un submit válido y no hace ninguna petición HTTP', () => {
    const dispatch = spyOn(store, 'dispatch');
    component.userForm.setValue(validUser);

    component.onSubmit();

    expect(dispatch).toHaveBeenCalledTimes(1);
    const dispatched = dispatch.calls.mostRecent().args[0] as any;
    expect(dispatched.type).toBe(StoreUsersActions.createUser.type);
    // `username` vacío no viaja en el payload.
    expect(dispatched.user).toEqual({
      first_name: validUser.first_name,
      last_name: validUser.last_name,
      email: validUser.email,
      password: validUser.password,
      role_id: validUser.role_id,
    });
    httpMock.expectNone(() => true);
  });

  it('no despacha nada si el formulario es inválido', () => {
    const dispatch = spyOn(store, 'dispatch');
    component.userForm.setValue({ ...validUser, email: 'no-es-un-email' });

    component.onSubmit();

    expect(dispatch).not.toHaveBeenCalled();
  });

  it('cierra y avisa al padre sólo cuando llega createUserSuccess', () => {
    let notified = 0;
    component.onUserCreated.subscribe(() => notified++);
    component.isOpen.set(true);
    component.userForm.setValue(validUser);

    component.onSubmit();
    // Aún sin respuesta del effect: el modal sigue abierto.
    expect(component.isOpen()).toBeTrue();
    expect(notified).toBe(0);

    actions$.next(
      StoreUsersActions.createUserSuccess({ user: { id: 1 } as any }),
    );

    expect(component.isOpen()).toBeFalse();
    expect(notified).toBe(1);
    expect(component.userForm.get('email')?.value).toBeFalsy();
  });

  it('ante createUserFailure deja el modal abierto y conserva lo tecleado', () => {
    component.isOpen.set(true);
    component.userForm.setValue(validUser);

    component.onSubmit();
    actions$.next(StoreUsersActions.createUserFailure({ error: 'duplicado' }));

    expect(component.isOpen()).toBeTrue();
    expect(component.userForm.get('email')?.value).toBe(validUser.email);
    expect(component.userForm.get('password')?.value).toBe(validUser.password);
  });

  describe('roles del selector (QUI-1276)', () => {
    const role = (id: number, name: string, scope: RoleScope = 'system') =>
      ({ id, name, scope }) as Role;
    const roles: Role[] = [
      role(1, 'admin'),
      role(2, 'cashier'),
      role(3, 'employee'),
      role(4, 'waiter'),
      role(5, 'kitchen'),
      role(6, 'receptionist'),
      role(7, 'housekeeper'),
      role(8, 'customer'),
      role(9, 'owner'),
      role(10, 'super_admin'),
      role(11, 'Auditor', 'organization'),
      role(12, 'Barista', 'store'),
    ];
    const setState = (patch: Partial<StoreUsersState>) => {
      store.setState({ storeUsers: { ...initialStoreUsersState, ...patch } });
      TestBed.tick();
    };
    const labels = () => component.roleOptions().map((o) => o.label);

    it('ofrece los de restaurante, los de la organización y los de la tienda, sin los prohibidos', () => {
      setState({ available_roles: roles });
      expect(labels()).toEqual([
        'Cajero',
        'Cocina',
        'Empleado',
        'Mesero',
        'Auditor (Organización)',
        'Barista (Tienda)',
      ]);
    });

    it('el dueño puede además asignar administrador, nunca dueño ni cliente', () => {
      userRoles.set(['owner']);
      setState({ available_roles: roles });
      expect(labels()).toContain('Administrador');
      expect(labels()).not.toContain('Dueño');
      expect(labels()).not.toContain('Super administrador');
      expect(labels()).not.toContain('Cliente');
    });

    it('los roles de hotelería sólo salen en un hotel', () => {
      isHospitality.set(true);
      setState({ available_roles: roles });
      expect(labels()).toContain('Recepcionista');
      expect(labels()).toContain('Camarera');
    });

    it('pide los roles en cada apertura y preselecciona empleado', () => {
      const dispatch = spyOn(store, 'dispatch');
      const loads = () =>
        dispatch.calls
          .allArgs()
          .filter(
            ([a]) =>
              (a as unknown as Action).type ===
              StoreUsersActions.loadAvailableRoles.type,
          ).length;

      component.isOpen.set(true);
      setState({ available_roles: roles });
      expect(loads()).toBe(1);
      expect(component.userForm.value.role_id).toBe(3);

      component.onCancel();
      TestBed.tick();
      component.isOpen.set(true);
      TestBed.tick();
      expect(loads()).toBe(2);
      expect(component.userForm.value.role_id).toBe(3);
    });

    it('conserva el rol elegido si sigue en la lista', () => {
      component.isOpen.set(true);
      component.userForm.patchValue({ role_id: 12 });
      setState({ available_roles: roles });
      expect(component.userForm.value.role_id).toBe(12);
    });

    it('mientras carga o si falla no ofrece un catálogo viejo', () => {
      setState({ available_roles: roles, available_roles_loading: true });
      expect(component.roleOptions()).toEqual([]);
      setState({ available_roles: roles, available_roles_error: 'x' });
      expect(component.roleOptions()).toEqual([]);
      expect(component.rolesError()).toBe('x');
    });

    it('el estado de carga y de error de los roles se mueve con sus acciones', () => {
      const loading = storeUsersReducer(
        initialStoreUsersState,
        StoreUsersActions.loadAvailableRoles(),
      );
      expect(loading.available_roles_loading).toBeTrue();
      const failed = storeUsersReducer(
        loading,
        StoreUsersActions.loadAvailableRolesFailure({ error: 'x' }),
      );
      expect(failed.available_roles_loading).toBeFalse();
      expect(failed.available_roles_error).toBe('x');
      const retried = storeUsersReducer(
        failed,
        StoreUsersActions.loadAvailableRoles(),
      );
      expect(retried.available_roles_error).toBeNull();
    });
  });
});
