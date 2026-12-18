import {Component,
  input,
  output,
  OnInit,
  OnChanges,
  SimpleChanges,
  inject,
  DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  ReactiveFormsModule,
  FormBuilder,
  FormGroup,
  Validators} from '@angular/forms';
import {
  IconComponent,
  InputComponent,
  ButtonComponent,
  ModalComponent,
  PasswordRequirementsComponent,
  ToastService} from '../../../../../shared/components/index';
import { passwordPolicyValidator } from '../../../../../core/utils/password-policy';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  createUsernameFieldState,
  usernameAvailabilityValidator,
} from '../../../../../shared/utils/username-availability.validator';
import { UsersService } from '../services/users.service';
import { User, UpdateUserDto, UserState } from '../interfaces/user.interface';


@Component({
  selector: 'app-user-edit-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    IconComponent,
    InputComponent,
    ButtonComponent,
    ModalComponent,
    PasswordRequirementsComponent
],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onCancel()"
      [size]="'lg'"
      title="Editar Usuario"
      [subtitle]="
        user()
          ? 'Modificando información de ' +
            user()!.first_name +
            ' ' +
            user()!.last_name
          : ''
      "
    >
      <form [formGroup]="userForm" (ngSubmit)="onSubmit()">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <app-input
            formControlName="first_name"
            label="Nombre"
            placeholder="Juan"
            [required]="true"
            [control]="userForm.get('first_name')"
            [disabled]="isUpdating"
          ></app-input>

          <app-input
            formControlName="last_name"
            label="Apellido"
            placeholder="Pérez"
            [required]="true"
            [control]="userForm.get('last_name')"
            [disabled]="isUpdating"
          ></app-input>

          <div>
            <app-input
              formControlName="username"
              label="Nombre de Usuario"
              placeholder="juanperez"
              [required]="true"
              [control]="userForm.get('username')"
              [disabled]="isUpdating"
              [error]="usernameState.error() ?? undefined"
            ></app-input>
            @if (usernameState.pending()) {
              <p class="mt-1 text-sm text-[var(--color-text-secondary)]" aria-live="polite">Verificando…</p>
            } @else if (usernameState.available()) {
              <p class="mt-1 text-sm text-[var(--color-success)]" aria-live="polite">Disponible</p>
            }
          </div>

          <app-input
            formControlName="email"
            label="Email"
            type="email"
            placeholder="juan@ejemplo.com"
            [required]="true"
            [control]="userForm.get('email')"
            [disabled]="isUpdating"
          ></app-input>

          <app-input
            formControlName="organization_id"
            label="ID de Organización"
            type="number"
            placeholder="1"
            [required]="true"
            [control]="userForm.get('organization_id')"
            [disabled]="isUpdating"
          ></app-input>

          <app-input
            formControlName="password"
            label="Nueva Contraseña"
            type="password"
            placeholder="Dejar en blanco para no cambiar"
            [control]="userForm.get('password')"
            [disabled]="isUpdating"
          ></app-input>

          <app-password-requirements
            [control]="userForm.get('password')"
          ></app-password-requirements>

          <div class="space-y-2">
            <label
              class="block text-sm font-medium text-[var(--color-text-primary)]"
            >
              Estado
            </label>
            <select
              formControlName="state"
              class="w-full px-3 py-2 border border-[var(--color-border)] rounded-md bg-[var(--color-surface)] text-[var(--color-text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)] focus:border-[var(--color-primary)]"
              [disabled]="isUpdating"
            >
              <option value="">Seleccionar estado</option>
              <option [value]="UserState.ACTIVE">Activo</option>
              <option [value]="UserState.INACTIVE">Inactivo</option>
              <option [value]="UserState.PENDING_VERIFICATION">
                Pendiente de Verificación
              </option>
              <option [value]="UserState.SUSPENDED">Suspendido</option>
              <option [value]="UserState.ARCHIVED">Archivado</option>
            </select>
          </div>

          <!-- Security Options -->
          <div class="md:col-span-2 space-y-4">
            <h3
              class="text-sm font-medium text-[var(--color-text-primary)] mb-3"
            >
              Opciones de Seguridad
            </h3>
            <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
              <!-- Email Verification -->
              <div
                class="flex items-center justify-between p-4 bg-[var(--color-surface)] border border-[var(--color-border)] rounded-lg hover:shadow-md transition-shadow"
              >
                <div class="flex-1">
                  <p
                    class="text-sm font-medium text-[var(--color-text-primary)]"
                  >
                    Verificar Email
                  </p>
                  <p class="text-xs text-[var(--color-text-secondary)] mt-1">
                    {{
                      user()?.email_verified
                        ? 'Email ya verificado'
                        : 'Marcar email como verificado'
                    }}
                  </p>
                </div>
                <app-button
                  [variant]="user()?.email_verified ? 'success' : 'primary'"
                  size="sm"
                  (clicked)="verifyEmail()"
                  [disabled]="isUpdating || !!user()?.email_verified"
                >
                  <app-icon
                    [name]="user()?.email_verified ? 'check' : 'mail-check'"
                    class="w-4 h-4"
                    slot="icon"
                  ></app-icon>
                </app-button>
              </div>

              <!-- 2FA Toggle -->
              <div
                class="flex items-center justify-between p-4 bg-[var(--color-surface)] border border-[var(--color-border)] rounded-lg hover:shadow-md transition-shadow"
              >
                <div class="flex-1">
                  <p
                    class="text-sm font-medium text-[var(--color-text-primary)]"
                  >
                    2FA
                  </p>
                  <p class="text-xs text-[var(--color-text-secondary)] mt-1">
                    {{
                      user()?.two_factor_enabled ? '2FA activado' : 'Activar 2FA'
                    }}
                  </p>
                </div>
                <app-button
                  [variant]="user()?.two_factor_enabled ? 'danger' : 'primary'"
                  size="sm"
                  (clicked)="toggle2FA()"
                  [disabled]="isUpdating"
                >
                  <app-icon
                    [name]="user()?.two_factor_enabled ? 'shield-off' : 'shield'"
                    class="w-4 h-4"
                    slot="icon"
                  ></app-icon>
                </app-button>
              </div>

              <!-- Unlock User -->
              <div
                class="flex items-center justify-between p-4 bg-[var(--color-surface)] border border-[var(--color-border)] rounded-lg hover:shadow-md transition-shadow"
              >
                <div class="flex-1">
                  <p
                    class="text-sm font-medium text-[var(--color-text-primary)]"
                  >
                    Desbloquear
                  </p>
                  <p class="text-xs text-[var(--color-text-secondary)] mt-1">
                    @if (user()?.locked_until) {
                      Bloqueado hasta {{ lockedUntilDisplay }}
                    } @else {
                      Sin bloqueo en el panel. Si no puede ingresar a la tienda
                      en línea, desbloquéalo aquí.
                    }
                  </p>
                </div>
                <app-button
                  variant="outline"
                  size="sm"
                  (clicked)="unlockUser()"
                  [disabled]="isUpdating"
                >
                  <app-icon
                    name="unlock"
                    class="w-4 h-4"
                    slot="icon"
                  ></app-icon>
                </app-button>
              </div>
            </div>
          </div>
        </div>
      </form>

      <div slot="footer" class="flex justify-end gap-3">
        <app-button
          variant="outline"
          (clicked)="onCancel()"
          [disabled]="isUpdating"
        >
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          (clicked)="onSubmit()"
          [disabled]="userForm.invalid || usernameState.pending() || isUpdating"
          [loading]="isUpdating"
        >
          Actualizar Usuario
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
export class UserEditModalComponent implements OnInit, OnChanges {
  private destroyRef = inject(DestroyRef);
  user = input<User | null>(null);
  isOpen = input<boolean>(false);
  isOpenChange = output<boolean>();
  onUserUpdated = output<void>();

  private fb = inject(FormBuilder);
  private usersService = inject(UsersService);
  private toastService = inject(ToastService);

  userForm: FormGroup = this.fb.group({
    first_name: ['', [Validators.required, Validators.maxLength(100)]],
    last_name: ['', [Validators.required, Validators.maxLength(100)]],
    username: [
      '',
      [
        Validators.required,
        Validators.minLength(3),
        Validators.maxLength(50),
      ],
      // Default `updateOn: 'change'` on purpose: live feedback while typing.
      [
        usernameAvailabilityValidator(
          (username, excludeId) =>
            this.usersService.checkUsernameAvailability(username, excludeId),
          {
            originalValue: () => this.user()?.username,
            excludeUserId: () => this.user()?.id,
          },
        ),
      ],
    ],
    email: [
      '',
      [Validators.required, Validators.email, Validators.maxLength(255)],
    ],
    organization_id: [null, [Validators.required]],
    password: ['', [passwordPolicyValidator]],
    state: [UserState.ACTIVE]});

  readonly usernameState = createUsernameFieldState(
    this.userForm.get('username')!,
    () => this.user()?.username,
  );

  isUpdating: boolean = false;
  UserState = UserState;
ngOnInit(): void {
    const user = this.user();
    if (user) {
      this.patchUserForm(user);
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['user'] && changes['user'].currentValue) {
      this.patchUserForm(changes['user'].currentValue);
    }
  }

  private patchUserForm(user: User): void {
    this.userForm.patchValue({
      first_name: user.first_name,
      last_name: user.last_name,
      username: user.username,
      email: user.email,
      organization_id: user.organization_id,
      state: user.state,
      password: ''});
  }

  onCancel(): void {
    this.isOpenChange.emit(false);
  }
onSubmit(): void {
    const currentUser = this.user();
    if (
      this.userForm.invalid ||
      this.userForm.pending ||
      this.isUpdating ||
      !currentUser
    ) {
      return;
    }

    this.isUpdating = true;
    const updateData: UpdateUserDto = this.userForm.value;

    if (!updateData.password) {
      delete updateData.password;
    }

    this.usersService
      .updateUser(currentUser.id, updateData)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isUpdating = false;
          this.toastService.success('Usuario actualizado exitosamente');
          this.onUserUpdated.emit();
          this.onCancel();
        },
        error: (error: any) => {
          this.isUpdating = false;
          if (parseApiError(error).errorCode === 'USER_USERNAME_TAKEN') {
            const control = this.userForm.get('username');
            control?.setErrors({ usernameTaken: true });
            control?.markAsTouched();
            return;
          }
          this.toastService.error('Error al actualizar el usuario');
          console.error('Error updating user:', error);
        }});
  }

  verifyEmail(): void {
    const currentUser = this.user();
    if (!currentUser || this.isUpdating) return;

    this.isUpdating = true;
    this.usersService
      .verifyUserEmail(currentUser.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updatedUser: User) => {
          this.isUpdating = false;
          this.userForm.patchValue({ state: updatedUser.state });
          this.toastService.success('Email verificado exitosamente');
          this.onUserUpdated.emit();
        },
        error: (error: any) => {
          this.isUpdating = false;
          this.toastService.error('Error al verificar el email');
          console.error('Error verifying email:', error);
        }});
  }

  toggle2FA(): void {
    const currentUser = this.user();
    if (!currentUser || this.isUpdating) return;

    this.isUpdating = true;
    const newState = !currentUser.two_factor_enabled;

    this.usersService
      .toggleUser2FA(currentUser.id, newState)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updatedUser: User) => {
          this.isUpdating = false;
          this.toastService.success(
            `2FA ${newState ? 'activado' : 'desactivado'} exitosamente`,
          );
          this.onUserUpdated.emit();
        },
        error: (error: any) => {
          this.isUpdating = false;
          this.toastService.error('Error al cambiar estado de 2FA');
          console.error('Error toggling 2FA:', error);
        }});
  }

  unlockUser(): void {
    const currentUser = this.user();
    if (!currentUser || this.isUpdating) return;

    this.isUpdating = true;
    this.usersService
      .unlockUser(currentUser.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updatedUser: User) => {
          this.isUpdating = false;
          this.toastService.success('Usuario desbloqueado exitosamente');
          this.onUserUpdated.emit();
        },
        error: (error: any) => {
          this.isUpdating = false;
          this.toastService.error('Error al desbloquear el usuario');
          console.error('Error unlocking user:', error);
        }});
  }

  formatDate(dateString: string | null | undefined): string {
    if (!dateString) return '';
    return new Date(dateString).toLocaleDateString('es-ES');
  }

  get lockedUntilDisplay(): string {
    const currentUser = this.user();
    if (!currentUser?.locked_until) return '';
    return this.formatDate(currentUser.locked_until);
  }
}
