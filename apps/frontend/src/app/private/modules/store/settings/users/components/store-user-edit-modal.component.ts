import {
  SELLER_CODE_MESSAGE,
  normalizeSellerCode,
  sellerCodeValidator,
} from '../../../../../../shared/utils/seller-code.util';
import {
  Component,
  input,
  output,
  model,
  OnChanges,
  SimpleChanges,
  inject,
  signal,
  computed,
  effect,
  DestroyRef,
} from '@angular/core';
import { roleLabel } from '../../../../../../shared/utils/role-label.util';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { FormsModule } from '@angular/forms';
import {
  ReactiveFormsModule,
  FormBuilder,
  FormControl,
  FormGroup,
  Validators,
} from '@angular/forms';
import { Store } from '@ngrx/store';
import { Actions, ofType } from '@ngrx/effects';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  InputComponent,
  ButtonComponent,
  ModalComponent,
  IconComponent,
  SettingToggleComponent,
  BadgeComponent,
  PanelUiModulesEditorComponent,
  PasswordRequirementsComponent,
  SelectorComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import {
  whatsappUsernameValidator,
  WHATSAPP_USERNAME_MESSAGE,
} from '../../../../../../shared/utils/whatsapp-username.util';
import type { BadgeVariant, SelectorOption } from '../../../../../../shared/components/index';
import { passwordPolicyValidator } from '../../../../../../core/utils/password-policy';
import {
  ScrollableTabsComponent,
  ScrollableTab,
} from '../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import { getModulesHiddenByIndustries } from '../../../../../../shared/constants/industry-modules.constant';
import { modulesHiddenByKitchen } from '../../../../../../shared/constants/store-type-modules.constant';
import {
  RoleScope,
  ROLE_SCOPE_COLOR_MAP,
  ROLE_SCOPE_ICONS,
  ROLE_SCOPE_LABELS,
  canAssignRoleScope,
  getRoleNotAssignableReason,
} from '../../../../../../shared/constants/role-scope.constant';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  UsernameFieldState,
  createUsernameFieldState,
  usernameAvailabilityValidator,
  USERNAME_INVALID_MESSAGE_STORE,
} from '../../../../../../shared/utils/username-availability.validator';
import { ATTENDANCE_CONFIGURE } from '../../../attendance/attendance.models';
import { AttendanceExclusionsComponent } from '../../../attendance/components/attendance-exclusions.component';
import {
  Role,
  StoreUser,
  StoreUserDetail,
} from '../interfaces/store-user.interface';
import {
  StoreUsersManagementService,
  CarrierTariff,
} from '../services/store-users-management.service';
import * as StoreUsersActions from '../state/actions/store-users.actions';
import {
  selectUserDetail,
  selectDetailLoading,
  selectAvailableRoles,
} from '../state/selectors/store-users.selectors';

/** Orden fijo de los grupos del selector: de lo más global a lo más local. */
const ROLE_SCOPE_ORDER: readonly RoleScope[] = [
  'system',
  'organization',
  'store',
];

/** Un grupo del selector de roles agrupado por alcance. */
interface RoleScopeGroup {
  scope: RoleScope;
  label: string;
  icon: string;
  color: string;
  roles: Role[];
}

@Component({
  selector: 'app-store-user-edit-modal',
  standalone: true,
  imports: [
    FormsModule,
    ReactiveFormsModule,
    InputComponent,
    ButtonComponent,
    ModalComponent,
    IconComponent,
    ScrollableTabsComponent,
    PanelUiModulesEditorComponent,
    BadgeComponent,
    SelectorComponent,
    PasswordRequirementsComponent,
    AttendanceExclusionsComponent,
  ],
  template: `
    @if (isOpen()) {
      <app-modal
        [isOpen]="true"
        (isOpenChange)="isOpenChange.emit($event)"
        (cancel)="onCancel()"
        size="xl"
        [title]="
          user() ? user()!.first_name + ' ' + user()!.last_name : 'Usuario'
        "
        subtitle="Gestionar configuración del usuario"
      >
        <!-- Loading -->
        @if (detailLoading() && !userDetail()) {
          <div class="flex items-center justify-center py-10">
            <div
              class="inline-block animate-spin rounded-full h-6 w-6 border-b-2 border-primary"
            ></div>
            <span class="ml-2 text-sm text-text-secondary">Cargando...</span>
          </div>
        }

        @if (userDetail()) {
          <!-- Tabs -->
          <div class="bg-surface/50 rounded-lg p-1 mb-4">
            <app-scrollable-tabs
              [tabs]="tabItems()"
              [activeTab]="activeTab()"
              size="sm"
              (tabChange)="activeTab.set($event)"
            />
          </div>

          <div>
            @switch (activeTab()) {
              <!-- ── General ─────────────────────────────────── -->
              @case ('info') {
                <div class="space-y-4">
                  <div class="flex items-center gap-2.5">
                    <div class="p-1.5 bg-primary/10 rounded-lg">
                      <app-icon name="user" [size]="16" class="text-primary" />
                    </div>
                    <div>
                      <h4 class="text-sm font-semibold text-text-primary">
                        Información General
                      </h4>
                      <p class="text-[10px] text-text-secondary">
                        Datos básicos del usuario
                      </p>
                    </div>
                  </div>

                  <!-- Status bar -->
                  <div
                    class="flex flex-wrap items-center gap-2 px-3 py-2 rounded-lg border border-border bg-surface/50"
                  >
                    <app-badge
                      [variant]="
                        getStateBadgeVariant(userDetail()?.state || '')
                      "
                      size="xs"
                    >
                      {{ getStateLabel(userDetail()?.state || '') }}
                    </app-badge>
                    @for (role of userDetail()?.roles || []; track role.id) {
                      <app-badge
                        variant="primary"
                        size="xsm"
                        badgeStyle="outline"
                        >{{ roleName(role.name) }}</app-badge
                      >
                    }
                    @if ((userDetail()?.roles || []).length === 0) {
                      <app-badge
                        variant="neutral"
                        size="xsm"
                        badgeStyle="outline"
                        >Sin roles</app-badge
                      >
                    }
                    <span class="text-[10px] text-text-secondary">·</span>
                    <span class="text-[10px] text-text-secondary">
                      <app-icon
                        name="calendar"
                        [size]="10"
                        class="inline-block mr-0.5"
                      />
                      Creado {{ formatDate(userDetail()?.created_at || '') }}
                    </span>
                    @if (userDetail()?.last_login) {
                      <span class="text-[10px] text-text-secondary">·</span>
                      <span class="text-[10px] text-text-secondary">
                        <app-icon
                          name="clock"
                          [size]="10"
                          class="inline-block mr-0.5"
                        />
                        Último acceso
                        {{ formatDate(userDetail()!.last_login!) }}
                      </span>
                    }
                  </div>

                  <form [formGroup]="infoForm" class="space-y-3">
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <app-input
                        formControlName="first_name"
                        label="Nombre"
                        placeholder="Juan"
                        [required]="true"
                        [control]="infoForm.get('first_name')"
                      />
                      <app-input
                        formControlName="last_name"
                        label="Apellido"
                        placeholder="Perez"
                        [required]="true"
                        [control]="infoForm.get('last_name')"
                      />
                    </div>
                    <app-input
                      formControlName="email"
                      label="Email"
                      type="email"
                      placeholder="juan&#64;ejemplo.com"
                      [required]="true"
                      [control]="infoForm.get('email')"
                    />
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <app-input
                          formControlName="username"
                          label="Username"
                          placeholder="juan_perez"
                          [control]="infoForm.get('username')"
                          [error]="usernameState.error() ?? undefined"
                        />
                        @if (usernameState.pending()) {
                          <p class="mt-1 text-sm text-[var(--color-text-secondary)]" aria-live="polite">Verificando…</p>
                        } @else if (usernameState.available()) {
                          <p class="mt-1 text-sm text-[var(--color-success)]" aria-live="polite">Disponible</p>
                        }
                      </div>
                      <app-input
                        formControlName="phone"
                        label="Teléfono"
                        placeholder="+57 300 123 4567"
                        [control]="infoForm.get('phone')"
                      />
                      <app-input
                        formControlName="seller_code"
                        label="Código de vendedor"
                        placeholder="JUAN01"
                        helperText="Opcional. Es el código con el que se registran sus ventas. No se repite."
                        [maxlength]="20"
                        [control]="infoForm.get('seller_code')"
                        [error]="sellerCodeError()"
                        data-testid="user-seller-code"
                      ></app-input>
                      <app-input
                        formControlName="whatsapp_username"
                        label="Usuario de WhatsApp"
                        placeholder="@usuario"
                        [control]="infoForm.get('whatsapp_username')"
                        [error]="whatsappUsernameError()"
                        data-testid="user-whatsapp-username"
                      />
                    </div>
                  </form>
                </div>
              }

              <!-- ── Roles ───────────────────────────────────── -->
              @case ('roles') {
                <div class="space-y-3">
                  <div class="flex items-center gap-2.5">
                    <div class="p-1.5 bg-primary/10 rounded-lg">
                      <app-icon
                        name="shield"
                        [size]="16"
                        class="text-primary"
                      />
                    </div>
                    <div>
                      <h4 class="text-sm font-semibold text-text-primary">
                        Roles y Permisos
                      </h4>
                      <p class="text-[10px] text-text-secondary">
                        Asigna roles para controlar el acceso del usuario
                      </p>
                    </div>
                  </div>

                  @if (availableRoles().length === 0) {
                    <div class="text-center py-8">
                      <div
                        class="p-3 bg-surface rounded-full inline-block mb-2"
                      >
                        <app-icon
                          name="shield-off"
                          [size]="28"
                          class="text-text-secondary"
                        />
                      </div>
                      <p class="text-sm font-medium text-text-primary">
                        No hay roles disponibles
                      </p>
                      <p class="text-xs text-text-secondary mt-1">
                        Crea roles desde Configuración → Equipo y acceso → Roles
                      </p>
                    </div>
                  }

                  <!-- QUI-72 — Opciones AGRUPADAS por alcance (Sistema /
                       Organizacion / Tienda). Las cards siguen siendo compactas
                       (<=300px) y se acomodan con flex-wrap dentro de su grupo,
                       para dejar visible la seccion "Tipo de aplicacion". -->
                  @for (group of roleGroups(); track group.scope) {
                    <div class="space-y-1.5">
                      <div class="flex items-center gap-1.5">
                        <span
                          class="inline-block w-2 h-2 rounded-full shrink-0"
                          [style.background-color]="group.color"
                        ></span>
                        <app-icon
                          [name]="group.icon"
                          [size]="12"
                          class="text-text-secondary"
                        />
                        <span
                          class="text-[11px] font-semibold uppercase tracking-wide text-text-secondary"
                        >
                          {{ group.label }}
                        </span>
                        <span class="text-[10px] text-text-secondary"
                          >({{ group.roles.length }})</span
                        >
                      </div>

                      <div class="flex flex-wrap gap-2">
                        @for (role of group.roles; track role.id) {
                          <label
                            class="flex-1 min-w-[220px] max-w-[300px] flex items-center gap-2.5 p-2.5 rounded-lg border transition-all min-h-[44px]"
                            [class]="roleCardClass(role)"
                            [attr.title]="roleLockReason(role)"
                          >
                            <input
                              type="checkbox"
                              [checked]="isRoleChecked(role)"
                              [disabled]="isRoleLocked(role)"
                              (change)="toggleRole(role.id)"
                              class="w-4 h-4 rounded border-border text-primary focus:ring-primary shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
                            />
                            <div class="flex-1 min-w-0">
                              <div class="flex items-center gap-1.5 flex-wrap">
                                <span
                                  class="text-sm font-medium text-text-primary truncate"
                                  >{{ roleName(role.name) }}</span
                                >
                                @if (isRoleInherited(role)) {
                                  <app-badge
                                    variant="info"
                                    size="xsm"
                                    badgeStyle="outline"
                                    >Heredado</app-badge
                                  >
                                } @else if (isRoleChecked(role)) {
                                  <app-badge variant="success" size="xsm"
                                    >Asignado</app-badge
                                  >
                                }
                                <!-- QUI-581 — el badge marca lo que el backend
                                     realmente rechaza para ESTE actor, no todo
                                     rol de sistema. -->
                                @if (
                                  !isRoleAssignable(role) &&
                                  !isRoleInherited(role)
                                ) {
                                  <app-badge
                                    variant="neutral"
                                    size="xsm"
                                    badgeStyle="outline"
                                    >No asignable</app-badge
                                  >
                                }
                              </div>
                              @if (role.description) {
                                <p
                                  class="text-xs text-text-secondary mt-0.5 truncate"
                                >
                                  {{ role.description }}
                                </p>
                              }
                            </div>
                          </label>
                        }
                      </div>
                    </div>
                  }

                  <!-- ── Tipo de aplicacion (app_type) ─────────────── -->
                  <div class="pt-3 mt-1 border-t border-border space-y-2">
                    <div class="flex items-center gap-2.5">
                      <div class="p-1.5 bg-primary/10 rounded-lg">
                        <app-icon
                          name="layout-dashboard"
                          [size]="16"
                          class="text-primary"
                        />
                      </div>
                      <div>
                        <h4 class="text-sm font-semibold text-text-primary">
                          Tipo de aplicación
                        </h4>
                        <p class="text-[10px] text-text-secondary">
                          A que aplicación accede este usuario al iniciar sesión
                        </p>
                      </div>
                    </div>

                    <app-selector
                      [formControl]="appTypeControl"
                      label="Tipo de aplicación"
                      [options]="appTypeOptions()"
                      (valueChange)="onAppTypeChange($event)"
                    />

                    @if (!isCarrierUser()) {
                      <div
                        class="flex items-start gap-2 px-3 py-2 rounded-lg border border-border bg-surface/50"
                      >
                        <app-icon
                          name="info"
                          [size]="14"
                          class="text-text-secondary mt-0.5 shrink-0"
                        />
                        <p class="text-[11px] text-text-secondary">
                          Asigna el rol carrier para habilitar Repartos
                          (delivery).
                        </p>
                      </div>
                    }
                  </div>
                </div>
              }

              <!-- ── Modulos (Panel UI) ─────────────────────────── -->
              @case ('panel_ui') {
                <div class="space-y-4">
                  <!-- Header -->
                  <div class="flex items-center justify-between">
                    <div class="flex items-center gap-2.5">
                      <div class="p-1.5 bg-primary/10 rounded-lg">
                        <app-icon
                          name="layout"
                          [size]="16"
                          class="text-primary"
                        />
                      </div>
                      <div>
                        <h4 class="text-sm font-semibold text-text-primary">
                          Módulos:
                          {{
                            activePanelUITab() === 'STORE_ADMIN'
                              ? 'Tienda'
                              : 'Organización'
                          }}
                        </h4>
                        <p class="text-[10px] text-text-secondary">
                          Personaliza la visibilidad de herramientas
                        </p>
                      </div>
                    </div>
                  </div>

                  <!-- Sub-tabs por app_type -->
                  @if (isAdminOrOwner()) {
                    <div
                      class="flex gap-1 p-1 bg-surface rounded-lg border border-border"
                    >
                      @for (tab of panelUIAppTabs; track tab.id) {
                        <button
                          type="button"
                          class="flex-1 px-3 py-1.5 text-xs font-medium rounded-md transition-colors"
                          [class]="
                            activePanelUITab() === tab.id
                              ? 'bg-primary text-white shadow-sm'
                              : 'text-text-secondary hover:text-text-primary hover:bg-surface'
                          "
                          (click)="activePanelUITab.set(tab.id)"
                        >
                          {{ tab.label }}
                        </button>
                      }
                    </div>
                  }

                  <!-- Shared modules editor -->
                  <app-panel-ui-modules-editor
                    [appType]="activePanelUITab()"
                    [value]="editorValue()"
                    [hiddenByIndustry]="hiddenByIndustry()"
                    [hiddenByStore]="hiddenByStore()"
                    [searchable]="true"
                    [appsEnabled]="appsEnabled()"
                    [loyaltyAvailable]="loyaltyAvailable()"
                    [readOnly]="!canManageUsers()"
                    (valueChange)="onEditorValueChange($event)"
                  />
                </div>
              }

              <!-- ── Seguridad ───────────────────────────────── -->
              @case ('security') {
                <div class="space-y-4">
                  <div class="flex items-center gap-2.5">
                    <div class="p-1.5 bg-primary/10 rounded-lg">
                      <app-icon name="lock" [size]="16" class="text-primary" />
                    </div>
                    <div>
                      <h4 class="text-sm font-semibold text-text-primary">
                        Seguridad
                      </h4>
                      <p class="text-[10px] text-text-secondary">
                        Verificación de email y contraseña
                      </p>
                    </div>
                  </div>

                  <!-- Email status -->
                  <div
                    class="flex items-center gap-3 p-3 rounded-lg border border-border"
                  >
                    <app-icon
                      [name]="
                        userDetail()?.email_verified
                          ? 'shield-check'
                          : 'shield-alert'
                      "
                      [size]="18"
                      [class]="
                        userDetail()?.email_verified
                          ? 'text-green-600'
                          : 'text-yellow-600'
                      "
                    />
                    <div class="min-w-0">
                      <span class="text-sm font-medium text-text-primary">
                        Email
                        {{
                          userDetail()?.email_verified
                            ? 'verificado'
                            : 'no verificado'
                        }}
                      </span>
                      <p class="text-xs text-text-secondary truncate">
                        {{ userDetail()?.email }}
                      </p>
                    </div>
                  </div>

                  <!-- Reset password -->
                  <form [formGroup]="passwordForm" class="space-y-3">
                    <h4 class="text-sm font-medium text-text-primary">
                      Restablecer contraseña
                    </h4>
                    <app-input
                      formControlName="new_password"
                      label="Nueva contraseña"
                      type="password"
                      placeholder="Nueva contraseña"
                      [required]="true"
                      [control]="passwordForm.get('new_password')"
                    />
                    <app-password-requirements
                      [control]="passwordForm.get('new_password')"
                    ></app-password-requirements>
                    <app-input
                      formControlName="confirm_password"
                      label="Confirmar contraseña"
                      type="password"
                      placeholder="Repetir contraseña"
                      [required]="true"
                      [control]="passwordForm.get('confirm_password')"
                      [error]="
                        passwordForm.errors?.['mismatch'] &&
                        passwordForm.get('confirm_password')?.touched
                          ? 'Las contrasenas no coinciden'
                          : ''
                      "
                    />
                  </form>
                </div>
              }

              <!-- ── Tarifa de reparto (rol carrier) ─────────────── -->
              @case ('carrier_tariff') {
                <div class="space-y-4">
                  <div class="flex items-center gap-2.5">
                    <div class="p-1.5 bg-primary/10 rounded-lg">
                      <app-icon
                        name="coins"
                        [size]="16"
                        class="text-primary"
                      />
                    </div>
                    <div>
                      <h4 class="text-sm font-semibold text-text-primary">
                        Tarifa de reparto
                      </h4>
                      <p class="text-[10px] text-text-secondary">
                        Cuanto gana este repartidor por sus entregas
                      </p>
                    </div>
                  </div>

                  <form [formGroup]="carrierTariffForm" class="space-y-3">
                    <app-selector
                      formControlName="mode"
                      label="Modo de tarifa"
                      [options]="carrierTariffModeOptions"
                    />
                    <app-input
                      formControlName="amount"
                      label="Monto"
                      [currency]="true"
                      placeholder="0"
                    />
                  </form>

                  <div
                    class="flex items-start gap-2 px-3 py-2 rounded-lg border border-border bg-surface/50"
                  >
                    <app-icon
                      name="info"
                      [size]="14"
                      class="text-text-secondary mt-0.5 shrink-0"
                    />
                    <p class="text-[11px] text-text-secondary">
                      Si no configuras una tarifa, se usa el default de la
                      tienda.
                    </p>
                  </div>
                </div>
              }

              <!-- ── Asistencia (QUI-1375) ───────────────────────── -->
              @case ('attendance') {
                <div class="rounded-2xl border border-border">
                  <app-attendance-exclusions [userId]="user()!.id" />
                </div>
              }
            }
          </div>
        }

        <div
          slot="footer"
          class="flex items-center justify-between w-full gap-3"
        >
          <app-button variant="outline" size="sm" (clicked)="onCancel()"
            >Cerrar</app-button
          >
          <!-- Las exclusiones de asistencia se guardan una por una. -->
          @if (userDetail() && activeTab() !== 'attendance') {
            <app-button
              variant="primary"
              size="sm"
              (clicked)="saveCurrentTab()"
              [disabled]="isSaveDisabled()"
              [loading]="detailLoading() || savingTariff()"
              >{{ getSaveLabel() }}</app-button
            >
          }
        </div>
      </app-modal>
    }
  `,
  styles: [
    `
      :host {
        display: block;
      }
    `,
  ],
})
export class StoreUserEditModalComponent implements OnChanges {
  readonly user = model<StoreUser | null>(null);
  readonly isOpen = model<boolean>(false);
  readonly isOpenChange = output<boolean>();
  readonly onUserUpdated = output<void>();

  private store = inject(Store);
  private fb = inject(FormBuilder);
  private authFacade = inject(AuthFacade);
  private destroyRef = inject(DestroyRef);
  private storeUsersService = inject(StoreUsersManagementService);
  private toast = inject(ToastService);

  userDetail = this.store.selectSignal(selectUserDetail);
  detailLoading = this.store.selectSignal(selectDetailLoading);
  availableRoles = this.store.selectSignal(selectAvailableRoles);

  activeTab = signal('info');
  selectedRoleIds = signal<Set<number>>(new Set());
  localPanelUI = signal<Record<string, Record<string, boolean>>>({});
  /**
   * Snapshot of the user's `panel_ui` at the time the detail loaded.
   * Used in the save diff so modules gated by industry or the store
   * panel UI keep their stored user value untouched — if the ceiling
   * later re-allows the module, the user's previous preference resurfaces.
   */
  originalPanelUI = signal<Record<string, Record<string, boolean>>>({});
  activePanelUITab = signal('STORE_ADMIN');

  /** Loading flag for the carrier-tariff save (direct HTTP, no NgRx action). */
  savingTariff = signal(false);

  /** Loading flag for the app_type save (direct HTTP, no NgRx action). */
  savingAppType = signal(false);

  /**
   * Control del selector de app_type. Se precarga desde `userDetail()?.app_type`
   * en el effect (con `emitEvent: false` para no disparar el guardado). El
   * guardado se hace por `(valueChange)` — que solo emite en interaccion del
   * usuario, no en `writeValue` — vía HTTP directo (no NgRx).
   */
  readonly appTypeControl = new FormControl<string>('STORE_ADMIN', {
    nonNullable: true,
  });

  /**
   * QUI-72 — Roles del detalle cuya asignación es HEREDADA de la organización
   * (`assignment_store_id === null`). El nivel tienda no puede quitarlas: el
   * backend las conserva al guardar porque su `deleteMany` sólo alcanza las
   * asignaciones de ESTA tienda. Por eso van marcadas y bloqueadas, y NO viajan
   * en `role_ids` (incluirlas crearía una asignación duplicada store-scoped).
   */
  readonly inheritedRoleIds = computed<Set<number>>(
    () =>
      new Set(
        (this.userDetail()?.roles ?? [])
          .filter((r) => r.assignment_store_id == null)
          .map((r) => r.id),
      ),
  );

  /** Conjunto efectivo de roles del usuario: propios de la tienda + heredados. */
  readonly effectiveRoleIds = computed<Set<number>>(
    () => new Set([...this.selectedRoleIds(), ...this.inheritedRoleIds()]),
  );

  /**
   * True when the edited user has the `carrier` role — derived from the roles
   * currently toggled in the Roles tab (`effectiveRoleIds` ∩ `availableRoles`)
   * OR from the loaded detail. Gates the "Tarifa" tab (Vendix Repartos F9).
   */
  readonly isCarrierUser = computed<boolean>(() => {
    const byId = new Map(
      this.availableRoles().map((r) => [r.id, r.name.toLowerCase()]),
    );
    const fromAssigned = Array.from(this.effectiveRoleIds()).some(
      (id) => byId.get(id) === 'carrier',
    );
    const fromDetail = (this.userDetail()?.roles ?? []).some(
      (r) => r.name.toLowerCase() === 'carrier',
    );
    return fromAssigned || fromDetail;
  });

  /** Tabs of the modal; the "Tarifa" tab appears only for carrier users. */
  readonly tabItems = computed<ScrollableTab[]>(() => {
    const base: ScrollableTab[] = [
      { id: 'info', label: 'General', icon: 'user' },
      { id: 'roles', label: 'Roles', icon: 'shield' },
      { id: 'panel_ui', label: 'Módulos', icon: 'layout-dashboard' },
      { id: 'security', label: 'Seguridad', icon: 'lock' },
    ];
    if (this.isCarrierUser()) {
      base.push({ id: 'carrier_tariff', label: 'Tarifa', icon: 'coins' });
    }
    if (
      this.authFacade.storeSettings?.()?.attendance?.enabled === true &&
      this.authFacade.hasPermission(ATTENDANCE_CONFIGURE)
    ) {
      base.push({ id: 'attendance', label: 'Asistencia', icon: 'calendar-check' });
    }
    return base;
  });

  readonly carrierTariffModeOptions: SelectorOption[] = [
    { value: 'per_stop', label: 'Por parada' },
    { value: 'per_route', label: 'Por ruta' },
  ];

  /**
   * Opciones del selector de app_type. `STORE_ADMIN` siempre disponible;
   * `STORE_DELIVERY` (Repartos) SOLO si el usuario tiene el rol carrier
   * (`isCarrierUser()`), replicando la regla del backend. Reactivo: al marcar
   * el rol carrier en la pestaña Roles, la opcion de Repartos aparece.
   */
  readonly appTypeOptions = computed<SelectorOption[]>(() => {
    const options: SelectorOption[] = [
      { value: 'STORE_ADMIN', label: 'Panel de tienda' },
    ];
    if (this.isCarrierUser()) {
      options.push({ value: 'STORE_DELIVERY', label: 'Repartos (delivery)' });
    }
    return options;
  });

  panelUIAppTabs = [
    { id: 'STORE_ADMIN', label: 'Tienda' },
    { id: 'ORG_ADMIN', label: 'Organización' },
  ];

  infoForm: FormGroup;
  readonly usernameState: UsernameFieldState;
  private readonly actions$ = inject(Actions);
  /**
   * QUI-1275 — Guardado de General o Roles que este modal espera. Sólo su éxito
   * cierra el modal: el de otro usuario, o uno lanzado antes de cerrar y
   * reabrir, se ignora.
   */
  private pendingSave: { type: string; userId: number } | null = null;
  passwordForm: FormGroup;
  carrierTariffForm: FormGroup;

  private readonly IMMUTABLE_ROLES = ['owner', 'super_admin'];

  /** Roles sorted: assigned first, then available. Excludes immutable roles. */
  sortedRoles = computed(() => {
    const roles = this.availableRoles().filter(
      (r) => !this.IMMUTABLE_ROLES.includes(r.name.toLowerCase()),
    );
    const assigned = this.effectiveRoleIds();
    return [...roles].sort((a, b) => {
      const aAssigned = assigned.has(a.id) ? 0 : 1;
      const bAssigned = assigned.has(b.id) ? 0 : 1;
      return aAssigned - bAssigned;
    });
  });

  /**
   * QUI-72 — Catálogo del selector agrupado por ALCANCE, reutilizando las
   * constantes compartidas. Los grupos vacíos no se renderizan.
   */
  readonly roleGroups = computed<RoleScopeGroup[]>(() => {
    const roles = this.sortedRoles();
    return ROLE_SCOPE_ORDER.map((scope) => ({
      scope,
      label: ROLE_SCOPE_LABELS[scope],
      icon: ROLE_SCOPE_ICONS[scope],
      color: ROLE_SCOPE_COLOR_MAP[scope],
      roles: roles.filter((r) => r.scope === scope),
    })).filter((group) => group.roles.length > 0);
  });

  /** Check if user has admin or owner role */
  isAdminOrOwner = computed(() => {
    const roles = this.availableRoles();
    const assigned = this.effectiveRoleIds();
    return roles.some(
      (r) =>
        assigned.has(r.id) &&
        (r.name.toLowerCase().includes('admin') ||
          r.name.toLowerCase().includes('owner')),
    );
  });

  /**
   * Authorization of the LOGGED-IN user to manage other store users.
   * This is independent from `isAdminOrOwner()` (which inspects the EDITED
   * target's roles to pick which app_type tabs to show — pure UX). Here we
   * gate the ability to edit/save another user's data + panel_ui.
   *
   * Prefers the named permission `store:users:update` when present, falling
   * back to the owner/admin role of the logged-in user. Backed by AuthFacade
   * signals (`userPermissions`/`ownerFlag`/`adminFlag`) so it stays reactive.
   */
  readonly canManageUsers = computed<boolean>(
    () =>
      this.authFacade.hasPermission('store:users:update') ||
      this.authFacade.isOwner() ||
      this.authFacade.isAdmin(),
  );

  /** `value` for the shared editor — the active app_type's flat map. */
  readonly editorValue = computed<Record<string, boolean>>(() => {
    const appType = this.activePanelUITab();
    const v = this.localPanelUI()[appType] || {};
    const result: Record<string, boolean> = {};
    for (const k of Object.keys(v)) {
      result[k] = v[k] !== false;
    }
    return result;
  });

  /** Industry ∩ store_panel ceiling — only applies to `STORE_ADMIN`
   *  (industries are store-scoped; `ORG_ADMIN` is untouched, per the
   *  `vendix-panel-ui` rules). Other app_types see no gating. */
  readonly hiddenByIndustry = computed<string[]>(() => {
    if (this.activePanelUITab() !== 'STORE_ADMIN') return [];
    return getModulesHiddenByIndustries(this.authFacade.userIndustries());
  });

  protected readonly loyaltyAvailable = inject(AccessGateService).loyaltyAvailable;
  protected readonly appsEnabled = computed(
    () => this.authFacade.storeSettings()?.apps?.enabled === true,
  );

  readonly hiddenByStore = computed<string[]>(() => {
    if (this.activePanelUITab() !== 'STORE_ADMIN') return [];
    const settings = this.authFacade.storeSettings();
    const storePanelMap: Record<string, boolean> = settings?.panel_ui?.STORE_ADMIN ?? {};
    return [
      ...Object.keys(storePanelMap).filter((k) => storePanelMap[k] === false),
      ...modulesHiddenByKitchen(settings?.restaurant?.kitchen_mode),
    ];
  });

  /** Per-key gating helper used by `buildPanelUIDiff` to mirror the
   *  same arrays the editor renders against. */
  private isGated(key: string, appType: string): boolean {
    if (appType !== 'STORE_ADMIN') return false;
    return this.hiddenByIndustry().includes(key) || this.hiddenByStore().includes(key);
  }

  constructor() {
    this.infoForm = this.fb.group({
      first_name: ['', [Validators.required, Validators.maxLength(100)]],
      last_name: ['', [Validators.required, Validators.maxLength(100)]],
      email: ['', [Validators.required, Validators.email]],
      // Default `updateOn: 'change'` on purpose: live feedback while typing.
      username: [
        '',
        [],
        [
          usernameAvailabilityValidator(
            (username, excludeId) =>
              this.storeUsersService.checkUsernameAvailability(username, excludeId),
            {
              originalValue: () => this.userDetail()?.username,
              excludeUserId: () => this.user()?.id,
            },
          ),
        ],
      ],
      phone: [''],
      whatsapp_username: ['', [whatsappUsernameValidator]],
      seller_code: ['', [sellerCodeValidator]],
    });

    // El código se ve siempre en mayúsculas.
    this.infoForm.controls['seller_code'].valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => {
        if (typeof value === 'string' && value !== value.toUpperCase()) {
          this.infoForm.controls['seller_code'].setValue(value.toUpperCase(), { emitEvent: false });
        }
      });

    this.usernameState = createUsernameFieldState(
      this.infoForm.controls['username'],
      () => this.userDetail()?.username,
      undefined,
      USERNAME_INVALID_MESSAGE_STORE,
    );

    // QUI-1275 — Guardado con éxito: cerrar. El aviso y la recarga de la lista
    // los hacen los effects. Si falla, el modal sigue abierto con lo escrito.
    this.actions$
      .pipe(
        ofType(
          StoreUsersActions.updateUserSuccess,
          StoreUsersActions.updateUserRolesSuccess,
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ type, user }) => {
        if (
          this.pendingSave?.type === type &&
          this.pendingSave.userId === user.id
        ) {
          this.onCancel();
        }
      });

    // A taken username (409 USER_USERNAME_TAKEN) is flagged on the field; the
    // effect skips the generic toast for it.
    this.actions$
      .pipe(
        ofType(StoreUsersActions.updateUserFailure),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ error_code }) => {
        if (error_code === 'USER_USERNAME_TAKEN') {
          const control = this.infoForm.controls['username'];
          control.setErrors({ usernameTaken: true });
          control.markAsTouched();
        }
      });

    this.passwordForm = this.fb.group(
      {
        new_password: ['', [Validators.required, passwordPolicyValidator]],
        confirm_password: ['', [Validators.required]],
      },
      { validators: this.passwordMatchValidator },
    );

    this.carrierTariffForm = this.fb.group({
      mode: ['per_stop' as 'per_stop' | 'per_route', [Validators.required]],
      amount: [0, [Validators.required, Validators.min(0)]],
    });

    effect(() => {
      const detail = this.userDetail();
      if (detail) {
        this.infoForm.patchValue({
          first_name: detail.first_name,
          last_name: detail.last_name,
          email: detail.email,
          username: detail.username || '',
          phone: detail.phone || '',
          whatsapp_username: detail.whatsapp_username || '',
          seller_code: detail.seller_code || '',
        });
        // Sólo las asignaciones PROPIAS de esta tienda son editables. Las
        // heredadas (`assignment_store_id === null`) viven en
        // `inheritedRoleIds()` y se pintan bloqueadas. El eje que decide si una
        // asignación es editable desde la tienda es `assignment_store_id != null`
        // (propia, no heredada) — NO el `scope` del rol: los diez roles
        // canónicos de tienda son `scope === 'system'` por diseño del seed, y
        // `canAssignRoleScope` (no el alcance) es quien autoriza a este actor
        // a tenerlos. Antes se filtraba `scope !== 'system'`, lo que vaciaba la
        // pestaña Roles y, vía `buildRoleIdsPayload`, borraba asignaciones al
        // guardar (QUI-600).
        this.selectedRoleIds.set(
          new Set(
            (detail.roles ?? [])
              .filter((r) => r.assignment_store_id != null)
              .map((r) => r.id),
          ),
        );
        const snapshot = detail.panel_ui
          ? JSON.parse(JSON.stringify(detail.panel_ui))
          : {};
        this.localPanelUI.set(snapshot);
        this.originalPanelUI.set(JSON.parse(JSON.stringify(snapshot)));

        // Preload the carrier tariff from the detail when present; fall back to
        // per_stop + 0 so a carrier without a tariff yet does not break.
        const tariff = (
          detail as StoreUserDetail & {
            user_settings?: { config?: { carrier_tariff?: CarrierTariff } };
          }
        )?.user_settings?.config?.carrier_tariff;
        this.carrierTariffForm.patchValue({
          mode: tariff?.mode ?? 'per_stop',
          amount: tariff ? Number(tariff.amount) || 0 : 0,
        });

        // Precarga el app_type actual sin disparar `(valueChange)` (writeValue
        // no lo emite y `emitEvent: false` evita statusChanges innecesarios).
        this.appTypeControl.setValue(detail.app_type ?? 'STORE_ADMIN', {
          emitEvent: false,
        });
      }
    });

    // Sincroniza el estado habilitado/deshabilitado del selector de app_type
    // de forma programatica (no via `[disabled]` en plantilla, que dispararia
    // el warning de reactive forms al convivir con `[formControl]`). Se apaga
    // mientras guarda o si el usuario logueado no puede gestionar.
    effect(() => {
      const shouldDisable = this.savingAppType() || !this.canManageUsers();
      if (shouldDisable && this.appTypeControl.enabled) {
        this.appTypeControl.disable({ emitEvent: false });
      } else if (!shouldDisable && this.appTypeControl.disabled) {
        this.appTypeControl.enable({ emitEvent: false });
      }
    });
  }

  ngOnChanges(changes: SimpleChanges): void {
    const currentUser = this.user();
    if (changes['isOpen'] && this.isOpen() && currentUser) {
      this.activeTab.set('info');
      this.activePanelUITab.set('STORE_ADMIN');
      this.passwordForm.reset();
      this.pendingSave = null;
      // Descarta un detalle que haya llegado con el modal ya cerrado.
      this.store.dispatch(StoreUsersActions.clearUserDetail());
      this.store.dispatch(
        StoreUsersActions.loadUserDetail({ id: currentUser.id }),
      );
      this.store.dispatch(StoreUsersActions.loadAvailableRoles());
    }
  }

  // ── Info ────────────────────────────────────────────────────────

  protected whatsappUsernameError(): string | undefined {
    const control = this.infoForm.controls['whatsapp_username'];
    return control.touched && control.invalid ? WHATSAPP_USERNAME_MESSAGE : undefined;
  }

  protected sellerCodeError(): string | undefined {
    const control = this.infoForm.controls['seller_code'];
    return control.touched && control.invalid ? SELLER_CODE_MESSAGE : undefined;
  }

  saveInfo(): void {
    const currentUser = this.user();
    if (this.infoForm.invalid || this.infoForm.pending || !currentUser) return;
    this.pendingSave = {
      type: StoreUsersActions.updateUserSuccess.type,
      userId: currentUser.id,
    };
    this.store.dispatch(
      StoreUsersActions.updateUser({
        id: currentUser.id,
        user: {
          ...this.infoForm.value,
          // Vacío lo quita: el backend espera null.
          seller_code: normalizeSellerCode(this.infoForm.value.seller_code),
        },
      }),
    );
  }

  // ── Roles ──────────────────────────────────────────────────────

  /** Spanish label for a role key (never show the raw key). */
  readonly roleName = roleLabel;

  isRoleAssigned(roleId: number): boolean {
    return this.effectiveRoleIds().has(roleId);
  }

  /** Asignación heredada de la organización: se ve, no se toca desde aquí. */
  isRoleInherited(role: Role): boolean {
    return this.inheritedRoleIds().has(role.id);
  }

  /**
   * QUI-581 — ¿el backend aceptaría asignar este rol a este usuario?
   *
   * Antes se bloqueaba todo `role.scope === 'system'`, y como los diez roles
   * canónicos se siembran con `is_system_role: true`, el catálogo COMPLETO salía
   * "No asignable" y la gestión de personal quedaba muerta. Ahora consulta la
   * matriz de asignación, que eleva al `owner` a nivel organización — necesario
   * porque la mayoría de los tenants son de tienda única y no tienen panel
   * ORG_ADMIN al que salir.
   */
  isRoleAssignable(role: Role): boolean {
    return canAssignRoleScope(role, 'store', this.authFacade.userRoles());
  }

  /**
   * Motivos independientes de bloqueo:
   *  - heredado de la organización (la tienda no administra esa asignación);
   *  - no asignable por este actor según la matriz (el backend responde 403
   *    `ROLE_ASSIGN_003` / `ROLE_ASSIGN_002`).
   */
  isRoleLocked(role: Role): boolean {
    return this.isRoleInherited(role) || !this.isRoleAssignable(role);
  }

  isRoleChecked(role: Role): boolean {
    return this.effectiveRoleIds().has(role.id);
  }

  roleLockReason(role: Role): string | null {
    if (this.isRoleInherited(role)) {
      return 'Rol heredado de la organización: se administra desde el panel de la organización.';
    }
    return getRoleNotAssignableReason(
      role,
      'store',
      this.authFacade.userRoles(),
    );
  }

  roleCardClass(role: Role): string {
    if (this.isRoleLocked(role)) {
      return this.isRoleChecked(role)
        ? 'border-border bg-surface/60 opacity-80 cursor-not-allowed'
        : 'border-border bg-surface/40 opacity-60 cursor-not-allowed';
    }
    return this.isRoleChecked(role)
      ? 'border-primary/30 bg-primary/5 hover:bg-primary/10 cursor-pointer'
      : 'border-border hover:bg-surface cursor-pointer';
  }

  toggleRole(roleId: number): void {
    const role = this.availableRoles().find((r) => r.id === roleId);
    if (role && this.isRoleLocked(role)) return;

    const current = new Set(this.selectedRoleIds());
    if (current.has(roleId)) {
      current.delete(roleId);
    } else {
      current.add(roleId);
    }
    this.selectedRoleIds.set(current);
  }

  /**
   * `role_ids` describe SÓLO las asignaciones de esta tienda:
   *  - se excluyen las heredadas (el backend las conserva; mandarlas crearía una
   *    fila duplicada store-scoped para el mismo rol);
   *  - se intersecta con lo que la matriz de asignación permite a ESTE actor
   *    (QUI-581) — enviar un rol que el backend rechaza aborta el guardado
   *    completo con 403, no sólo ese rol.
   *
   * QUI-600 — Esa intersección deja fuera del payload los roles que el actor NO
   * puede asignar (p. ej. `fiscal_supervisor` visto por un `admin`), y eso es
   * correcto: evita el 403. Lo que antes convertía la omisión en revocación era
   * el backend, cuyo `deleteMany` borraba por tienda sin mirar autoridad. Ahora
   * `replaceUserRoles` acota el borrado a `loadManageableRoleIds(actor)`, así que
   * lo omitido aquí sobrevive intacto. Las dos piezas van juntas: si alguna vez
   * se amplía este filtro, hay que ampliar el del borrado en el mismo commit.
   */
  private buildRoleIdsPayload(): number[] {
    const assignable = new Set(
      this.availableRoles()
        .filter((r) => this.isRoleAssignable(r))
        .map((r) => r.id),
    );
    const inherited = this.inheritedRoleIds();
    return Array.from(this.selectedRoleIds()).filter(
      (id) => assignable.has(id) && !inherited.has(id),
    );
  }

  saveRoles(): void {
    const currentUser = this.user();
    if (!currentUser) return;

    this.pendingSave = {
      type: StoreUsersActions.updateUserRolesSuccess.type,
      userId: currentUser.id,
    };
    this.store.dispatch(
      StoreUsersActions.updateUserRoles({
        id: currentUser.id,
        role_ids: this.buildRoleIdsPayload(),
      }),
    );
  }

  // ── Panel UI ───────────────────────────────────────────────────

  /** Patch the active app_type's `localPanelUI` with the editor's emitted
   *  map. Gated keys are not in the emission (the editor filters them
   *  out), so their stored value is preserved untouched. */
  onEditorValueChange(next: Record<string, boolean>): void {
    const appType = this.activePanelUITab();
    this.localPanelUI.update((prev) => ({
      ...prev,
      [appType]: { ...(prev[appType] || {}), ...next },
    }));
  }

  savePanelUI(): void {
    const currentUser = this.user();
    if (!currentUser) return;
    this.store.dispatch(
      StoreUsersActions.updateUserPanelUI({
        id: currentUser.id,
        panel_ui: this.buildPanelUIDiff(),
      }),
    );
  }

  /**
   * Build the per-user panel_ui save payload. For the active app_type,
   * keys gated by industry or the store panel UI are excluded — the
   * user's original stored value is preserved so the module resurfaces
   * if the ceiling later lifts. Other app_types are forwarded as-is.
   */
  private buildPanelUIDiff(): Record<string, Record<string, boolean>> {
    const appType = this.activePanelUITab();
    const local = JSON.parse(JSON.stringify(this.localPanelUI()));
    const original = JSON.parse(JSON.stringify(this.originalPanelUI()));

    if (appType !== 'STORE_ADMIN') {
      return local;
    }

    const localForApp: Record<string, boolean> = local[appType] || {};
    const originalForApp: Record<string, boolean> = original[appType] || {};
    const mergedForApp: Record<string, boolean> = { ...originalForApp };

    for (const key of Object.keys(localForApp)) {
      if (this.isGated(key, appType)) continue;
      mergedForApp[key] = localForApp[key];
    }

    return {
      ...local,
      [appType]: mergedForApp,
    };
  }

  // ── Security ───────────────────────────────────────────────────

  resetPassword(): void {
    const currentUser = this.user();
    if (this.passwordForm.invalid || !currentUser) return;
    const { new_password, confirm_password } = this.passwordForm.value;
    this.store.dispatch(
      StoreUsersActions.resetPassword({
        id: currentUser.id,
        new_password,
        confirm_password,
      }),
    );
    this.passwordForm.reset();
  }

  // ── Tarifa de reparto (carrier) ────────────────────────────────

  /**
   * Persiste la tarifa de reparto del usuario vía HTTP directo (no NgRx). El
   * `amount` viaja como Decimal string con 2 decimales (contrato B8). Toast de
   * exito/error con `parseApiError` para el mensaje UX.
   */
  private saveCarrierTariff(): void {
    const currentUser = this.user();
    if (!currentUser || this.carrierTariffForm.invalid) return;
    const { mode, amount } = this.carrierTariffForm.value;
    this.savingTariff.set(true);
    this.storeUsersService
      .setCarrierTariff(currentUser.id, {
        mode: mode as 'per_stop' | 'per_route',
        amount: (Number(amount) || 0).toFixed(2),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.savingTariff.set(false);
          this.toast.success('Tarifa de reparto guardada');
        },
        error: (err) => {
          this.savingTariff.set(false);
          this.toast.error(parseApiError(err).userMessage);
        },
      });
  }

  // ── Tipo de aplicacion (app_type) ──────────────────────────────

  /**
   * Persiste el app_type del usuario vía HTTP directo (no NgRx), calcando el
   * patron de `saveCarrierTariff`. Se dispara desde `(valueChange)` del
   * selector — solo en interaccion del usuario. En exito refresca el detalle
   * (recarga NgRx) para que el effect re-sincronice el valor confirmado.
   */
  onAppTypeChange(value: string | number | null): void {
    const currentUser = this.user();
    if (!currentUser || value == null || this.savingAppType()) return;
    const appType = String(value);
    this.savingAppType.set(true);
    // Enviamos los roles seleccionados localmente (incluye carrier aun sin
    // guardar) para que el backend los persista ANTES de validar el app_type.
    // Asi asignar rol carrier + STORE_DELIVERY funciona en un solo paso.
    // Mismo saneo que `saveRoles`: sin heredados y sin roles que la matriz de
    // asignación rechaza para este actor — `buildRoleIdsPayload` ya intersecta
    // con `canAssignRoleScope`, así que un cambio de `app_type` solo no puede
    // vaciar las asignaciones vigentes (QUI-600).
    const roleIds = this.buildRoleIdsPayload();
    this.storeUsersService
      .setAppType(currentUser.id, appType, roleIds)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.savingAppType.set(false);
          this.toast.success('Tipo de aplicación actualizado');
          this.store.dispatch(
            StoreUsersActions.loadUserDetail({ id: currentUser.id }),
          );
        },
        error: (err) => {
          this.savingAppType.set(false);
          this.toast.error(parseApiError(err).userMessage);
          // Revierte el selector al valor previo confirmado del detalle.
          this.appTypeControl.setValue(
            this.userDetail()?.app_type ?? 'STORE_ADMIN',
            { emitEvent: false },
          );
        },
      });
  }

  // ── Footer ─────────────────────────────────────────────────────

  saveCurrentTab(): void {
    switch (this.activeTab()) {
      case 'info':
        this.saveInfo();
        break;
      case 'roles':
        this.saveRoles();
        break;
      case 'panel_ui':
        this.savePanelUI();
        break;
      case 'security':
        this.resetPassword();
        break;
      case 'carrier_tariff':
        this.saveCarrierTariff();
        break;
    }
  }

  getSaveLabel(): string {
    const labels: Record<string, string> = {
      info: 'Guardar cambios',
      roles: 'Guardar roles',
      panel_ui: 'Guardar módulos',
      security: 'Restablecer contraseña',
      carrier_tariff: 'Guardar tarifa',
    };
    return labels[this.activeTab()] || 'Guardar';
  }

  isSaveDisabled(): boolean {
    // Defense in depth: a non owner/admin (or user without the
    // `store:users:update` permission) can never save any tab of another
    // user, regardless of the form/tab state.
    if (!this.canManageUsers()) return true;
    switch (this.activeTab()) {
      case 'info':
        return (
          this.infoForm.invalid ||
          this.usernameState.pending() ||
          this.detailLoading()
        );
      case 'security':
        return this.passwordForm.invalid || this.detailLoading();
      case 'carrier_tariff':
        return (
          this.carrierTariffForm.invalid ||
          this.savingTariff() ||
          this.detailLoading()
        );
      default:
        return this.detailLoading();
    }
  }

  // ── Helpers ────────────────────────────────────────────────────

  passwordMatchValidator(group: FormGroup): { mismatch: boolean } | null {
    const password = group.get('new_password')?.value;
    const confirm = group.get('confirm_password')?.value;
    return password === confirm ? null : { mismatch: true };
  }

  onCancel(): void {
    this.pendingSave = null;
    this.isOpen.set(false);
    this.store.dispatch(StoreUsersActions.clearUserDetail());
    // QUI-554 — `onUserUpdated` estaba declarado y nunca se emitía, así que el
    // padre jamás limpiaba `editingUser` y su handler quedaba inalcanzable. Un
    // output declarado sin emisor es exactamente lo que ocultó este bug: hacía
    // creer que el padre cubría el refresh. Se emite o no se declara.
    this.onUserUpdated.emit();
  }

  getStateLabel(state: string): string {
    const map: Record<string, string> = {
      active: 'Activo',
      inactive: 'Inactivo',
      pending_verification: 'Pendiente',
      suspended: 'Suspendido',
      archived: 'Archivado',
    };
    return map[state] || state;
  }

  getStateBadgeVariant(state: string): BadgeVariant {
    const map: Record<string, BadgeVariant> = {
      active: 'success',
      inactive: 'neutral',
      pending_verification: 'warning',
      suspended: 'error',
      archived: 'neutral',
    };
    return map[state] || 'neutral';
  }

  formatDate(dateString: string): string {
    if (!dateString) return '-';
    return new Date(dateString).toLocaleDateString('es-CO', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  }
}
