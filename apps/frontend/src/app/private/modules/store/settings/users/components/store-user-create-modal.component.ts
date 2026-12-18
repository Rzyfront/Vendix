import {
  SELLER_CODE_MESSAGE,
  normalizeSellerCode,
  sellerCodeValidator,
} from '../../../../../../shared/utils/seller-code.util';
import {Component,
  computed,
  effect,
  untracked,
  output,
  model,
  inject,
  DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import { Actions, ofType } from '@ngrx/effects';

import {
  ReactiveFormsModule,
  FormBuilder,
  FormGroup,
  Validators} from '@angular/forms';
import {
  InputComponent,
  ButtonComponent,
  ModalComponent,
  PasswordRequirementsComponent,
  SelectorComponent} from '../../../../../../shared/components/index';
import type { SelectorOption } from '../../../../../../shared/components/index';
import { passwordPolicyValidator } from '../../../../../../core/utils/password-policy';
import * as StoreUsersActions from '../state/actions/store-users.actions';
import {
  selectAvailableRoles,
  selectAvailableRolesError,
  selectAvailableRolesLoading,
  selectUserSaving,
} from '../state/selectors/store-users.selectors';
import { CreateStoreUserDto } from '../interfaces/store-user.interface';
import {
  ROLE_SCOPE_LABELS,
  RoleScope,
  canAssignRoleScope,
} from '../../../../../../shared/constants/role-scope.constant';
import { roleLabel } from '../../../../../../shared/utils/role-label.util';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  whatsappUsernameValidator,
  WHATSAPP_USERNAME_MESSAGE,
} from '../../../../../../shared/utils/whatsapp-username.util';
import { StoreUsersManagementService } from '../services/store-users-management.service';
import {
  createUsernameFieldState,
  usernameAvailabilityValidator,
  USERNAME_INVALID_MESSAGE_STORE,
} from '../../../../../../shared/utils/username-availability.validator';

/** Rol preseleccionado: quien no toque el campo crea un empleado. */
const DEFAULT_ROLE = 'employee';

/** H0.5 — roles base de hotelería; sólo se ofrecen en tiendas Hotelería. */
const HOSPITALITY_ROLES: readonly string[] = ['receptionist', 'housekeeper'];

/** Orden de las opciones: de lo más global a lo más local. */
const ROLE_SCOPE_ORDER: readonly RoleScope[] = [
  'system',
  'organization',
  'store',
];

@Component({
  selector: 'app-store-user-create-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    InputComponent,
    ButtonComponent,
    ModalComponent,
    PasswordRequirementsComponent,
    SelectorComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      (cancel)="onCancel()"
      [size]="'lg'"
      title="Crear Nuevo Usuario"
      subtitle="Completa el formulario para agregar un nuevo usuario a la tienda"
    >
      <form [formGroup]="userForm" (ngSubmit)="onSubmit()">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <app-input
            formControlName="first_name"
            label="Nombre *"
            placeholder="Juan"
            [required]="true"
            [control]="userForm.get('first_name')"
            [disabled]="isCreating()"
          ></app-input>

          <app-input
            formControlName="last_name"
            label="Apellido *"
            placeholder="Perez"
            [required]="true"
            [control]="userForm.get('last_name')"
            [disabled]="isCreating()"
          ></app-input>

          <div>
            <app-input
              formControlName="username"
              label="Nombre de Usuario"
              placeholder="juanperez"
              [control]="userForm.get('username')"
              [disabled]="isCreating()"
              [error]="usernameState.error() ?? undefined"
              helpText="Opcional. Solo letras, numeros y guiones bajos"
            ></app-input>
            @if (usernameState.pending()) {
              <p class="mt-1 text-sm text-[var(--color-text-secondary)]" aria-live="polite">Verificando…</p>
            } @else if (usernameState.available()) {
              <p class="mt-1 text-sm text-[var(--color-success)]" aria-live="polite">Disponible</p>
            }
          </div>

          <app-input
            formControlName="email"
            label="Email *"
            type="email"
            placeholder="juan@ejemplo.com"
            [required]="true"
            [control]="userForm.get('email')"
            [disabled]="isCreating()"
          ></app-input>

          <app-input
            formControlName="whatsapp_username"
            label="Usuario de WhatsApp"
            placeholder="@usuario"
            helperText="Opcional. No se repite entre clientes y usuarios de la tienda."
            [control]="userForm.get('whatsapp_username')"
            [error]="whatsappUsernameError()"
            [disabled]="isCreating()"
            data-testid="user-whatsapp-username"
          ></app-input>

          <app-input
            formControlName="seller_code"
            label="Código de vendedor"
            placeholder="JUAN01"
            helperText="Opcional. Es el código con el que se registran sus ventas. No se repite."
            [maxlength]="20"
            [control]="userForm.get('seller_code')"
            [error]="sellerCodeError()"
            [disabled]="isCreating()"
            data-testid="user-seller-code"
          ></app-input>

          <app-input
            formControlName="password"
            label="Contraseña *"
            type="password"
            placeholder="••••••••••"
            [required]="true"
            [control]="userForm.get('password')"
            [disabled]="isCreating()"
          ></app-input>

          <app-password-requirements
            [control]="userForm.get('password')"
          ></app-password-requirements>

          <div>
            <app-selector
              formControlName="role_id"
              label="Rol *"
              [placeholder]="rolesLoading() ? 'Cargando roles…' : 'Selecciona un rol'"
              [options]="roleOptions()"
              [disabled]="isCreating() || rolesLoading() || !!rolesError()"
              [errorText]="rolesError() ? 'No se pudieron cargar los roles.' : ''"
              helpText="Define qué puede hacer el usuario. Se puede cambiar después."
            ></app-selector>
            @if (rolesError()) {
              <app-button
                class="mt-2 inline-block"
                variant="outline"
                size="sm"
                (clicked)="loadRoles()"
              >
                Reintentar
              </app-button>
            }
          </div>
        </div>
      </form>

      <div slot="footer" class="flex justify-end gap-3">
        <app-button
          variant="outline"
          (clicked)="onCancel()"
          [disabled]="isCreating()"
        >
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          (clicked)="onSubmit()"
          [disabled]="userForm.invalid || usernameState.pending() || isCreating()"
          [loading]="isCreating()"
        >
          Crear Usuario
        </app-button>
      </div>
    </app-modal>
  `,
  styles: [
    `
      :host {
        display: block;
      }
    `,
  ]})
/**
 * QUI-554 — Este modal NO llama HTTP. Despacha `createUser` y espera el
 * resultado en el stream de acciones:
 *
 *   createUser → createUser$ (POST + toast) → createUserSuccess
 *              → mutationSuccess$ → loadUsers + loadStats
 *
 * Antes llamaba `StoreUsersManagementService.createUser()` directo, así que la
 * acción nunca se despachaba, `createUserSuccess` nunca se emitía y el effect
 * `mutationSuccess$` —que ya existía— jamás recargaba la lista ni las stats.
 *
 * Se cierra sólo con `createUserSuccess`: cerrar antes de conocer el resultado
 * destruiría el formulario ante un 400 (email duplicado, validación).
 */
export class StoreUserCreateModalComponent {
  private destroyRef = inject(DestroyRef);
  /**
   * `model()` ya publica el output implícito `isOpenChange`; declarar además un
   * `output<boolean>()` homónimo crearía dos canales para un solo dato y dejaría
   * este `model` desincronizado. El cierre se hace con `isOpen.set(false)`.
   */
  readonly isOpen = model<boolean>(false);
  readonly onUserCreated = output<void>();

  userForm: FormGroup;
  readonly usernameState: ReturnType<typeof createUsernameFieldState>;
  private readonly usersService = inject(StoreUsersManagementService);
  private readonly authFacade = inject(AuthFacade);
  private store = inject(Store);
  private readonly availableRoles = this.store.selectSignal(selectAvailableRoles);
  readonly rolesLoading = this.store.selectSignal(selectAvailableRolesLoading);
  readonly rolesError = this.store.selectSignal(selectAvailableRolesError);

  /**
   * QUI-1276 — Roles reales de la tienda que este usuario puede asignar: misma
   * fuente y misma matriz (`canAssignRoleScope`) que el modal de edición. Vacío
   * mientras se recargan, para no ofrecer un catálogo viejo.
   */
  private readonly assignableRoles = computed(() => {
    if (this.rolesLoading() || this.rolesError()) return [];
    const actorRoles = this.authFacade.userRoles();
    const isHospitality = this.authFacade.isHospitality();
    return this.availableRoles().filter(
      (role) =>
        canAssignRoleScope(role, 'store', actorRoles) &&
        (isHospitality ||
          role.scope !== 'system' ||
          !HOSPITALITY_ROLES.includes(role.name)),
    );
  });

  /** Los roles propios llevan su alcance, por si se llaman igual que uno de sistema. */
  readonly roleOptions = computed<SelectorOption[]>(() =>
    ROLE_SCOPE_ORDER.flatMap((scope) =>
      this.assignableRoles()
        .filter((role) => role.scope === scope)
        .map((role) => ({
          value: role.id,
          label:
            scope === 'system'
              ? roleLabel(role.name)
              : `${roleLabel(role.name)} (${ROLE_SCOPE_LABELS[scope]})`,
        }))
        .sort((a, b) => a.label.localeCompare(b.label, 'es')),
    ),
  );
  private actions$ = inject(Actions);
  /** Progreso real de la mutación, tomado del state (no un flag local). */
  readonly isCreating = this.store.selectSignal(selectUserSaving);

  constructor(private fb: FormBuilder) {
    this.userForm = this.fb.group({
      first_name: ['', [Validators.required, Validators.maxLength(100)]],
      last_name: ['', [Validators.required, Validators.maxLength(100)]],
      username: [
        '',
        [
          Validators.minLength(3),
          Validators.maxLength(50),
          Validators.pattern(/^[a-zA-Z0-9_]+$/),
        ],
        // Default `updateOn: 'change'` on purpose: live feedback while typing.
        // Empty stays valid (the backend autogenerates the username).
        [
          usernameAvailabilityValidator((username, excludeId) =>
            this.usersService.checkUsernameAvailability(username, excludeId),
          ),
        ],
      ],
      email: [
        '',
        [Validators.required, Validators.email, Validators.maxLength(255)],
      ],
      whatsapp_username: ['', [whatsappUsernameValidator]],
      seller_code: ['', [sellerCodeValidator]],
      // Política única: `core/utils/password-policy`. El regex anterior exigía
      // uno de `@$!%*?&`, así que rechazaba símbolos legítimos como el punto y
      // divergía del resto de la app.
      password: ['', [Validators.required, passwordPolicyValidator]],
      // Se llena con `employee` al cargar los roles (ver effect de abajo).
      role_id: [null as number | null, [Validators.required]]});

    // Pedir los roles en cada apertura: uno recién creado debe aparecer.
    effect(() => {
      if (this.isOpen()) untracked(() => this.loadRoles());
    });

    // Preselecciona `employee` si lo elegido no está en la lista vigente.
    effect(() => {
      const roles = this.assignableRoles();
      if (!this.isOpen() || roles.length === 0) return;
      const control = this.userForm.controls['role_id'];
      if (roles.some((role) => role.id === control.value)) return;
      control.setValue(
        roles.find((r) => r.scope === 'system' && r.name === DEFAULT_ROLE)
          ?.id ?? null,
      );
    });

    // El código se ve siempre en mayúsculas.
    this.userForm.controls['seller_code'].valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => {
        if (typeof value === 'string' && value !== value.toUpperCase()) {
          this.userForm.controls['seller_code'].setValue(value.toUpperCase(), { emitEvent: false });
        }
      });

    this.usernameState = createUsernameFieldState(
      this.userForm.controls['username'],
      () => null,
      undefined,
      USERNAME_INVALID_MESSAGE_STORE,
    );

    // Éxito: limpiar, cerrar y avisar al padre. El toast y la recarga de lista
    // + stats los hacen `createUser$` y `mutationSuccess$` respectivamente.
    this.actions$
      .pipe(
        ofType(StoreUsersActions.createUserSuccess),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => {
        this.resetForm();
        this.isOpen.set(false);
        this.onUserCreated.emit();
      });

    // Fallo: el modal se queda abierto con lo tecleado intacto; el toast de
    // error lo emite `createUser$` y el botón se reactiva solo porque el
    // reducer devuelve `user_saving` a false. Única excepción: un username
    // tomado (409 USER_USERNAME_TAKEN) se marca en el campo, sin toast.
    this.actions$
      .pipe(
        ofType(StoreUsersActions.createUserFailure),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ error_code }) => {
        if (error_code === 'USER_USERNAME_TAKEN') {
          const control = this.userForm.controls['username'];
          control.setErrors({ usernameTaken: true });
          control.markAsTouched();
        }
      });
  }

  protected whatsappUsernameError(): string | undefined {
    const control = this.userForm.controls['whatsapp_username'];
    return control.touched && control.invalid ? WHATSAPP_USERNAME_MESSAGE : undefined;
  }

  protected sellerCodeError(): string | undefined {
    const control = this.userForm.controls['seller_code'];
    return control.touched && control.invalid ? SELLER_CODE_MESSAGE : undefined;
  }

  onSubmit(): void {
    if (
      this.userForm.invalid ||
      this.userForm.pending ||
      this.isCreating()
    ) {
      Object.keys(this.userForm.controls).forEach((key) => {
        this.userForm.get(key)?.markAsTouched();
      });
      return;
    }

    const userData: CreateStoreUserDto = { ...this.userForm.value };

    // Remove username if empty
    if (!userData.username) {
      delete userData.username;
    }
    if (!userData.whatsapp_username?.trim()) {
      delete userData.whatsapp_username;
    }
    const sellerCode = normalizeSellerCode(userData.seller_code);
    if (sellerCode) {
      userData.seller_code = sellerCode;
    } else {
      delete userData.seller_code;
    }

    this.store.dispatch(StoreUsersActions.createUser({ user: userData }));
  }

  loadRoles(): void {
    this.store.dispatch(StoreUsersActions.loadAvailableRoles());
  }

  onCancel(): void {
    this.isOpen.set(false);
    this.resetForm();
  }

  resetForm(): void {
    this.userForm.reset({
      first_name: '',
      last_name: '',
      username: '',
      email: '',
      whatsapp_username: '',
      seller_code: '',
      password: '',
      role_id: null});
  }
}
