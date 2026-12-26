import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { AuthService } from '../../../core/services/auth.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { finalize, map } from 'rxjs';
import { ButtonComponent } from '../button/button.component';
import { InputComponent } from '../input/input.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../selector/selector.component';
import { ToastService } from '../toast/toast.service';
import { IconComponent } from '../icon/icon.component';
import { ImageSourceModalComponent } from '../image-source-modal/image-source-modal.component';
import {
  CountryService,
  Country,
  Department,
  City,
} from '../../../services/country.service';
import { ImageUploadService } from '../../services/image-upload.service';
import { dataUrlToFile } from '../../utils/data-url.util';
import {
  resolveAvatarSrc,
  UserAvatarComponent,
} from '../user-avatar/user-avatar.component';
import {
  DOCUMENT_TYPE_SELECT_OPTIONS,
  toDocumentTypeCode,
} from '../../constants/document-types';

/** «Mis datos»: photo, name, contact, document and address of the person. */
@Component({
  selector: 'app-my-profile-data',
  standalone: true,
  host: { class: 'block' },
  imports: [
    ReactiveFormsModule,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    IconComponent,
    ImageSourceModalComponent,
    UserAvatarComponent,
  ],
  template: `
    @if (!isEditing()) {
      <div class="rounded-2xl border border-border bg-surface shadow-sm">
        <div class="flex flex-wrap items-center gap-4 p-4 md:p-6">
          <div class="h-20 w-20 shrink-0 overflow-hidden rounded-full">
            <app-user-avatar
              class="bg-primary/10 text-2xl font-bold text-primary-on-tint"
              [src]="avatarSrc()"
              [initials]="getInitials()"
            ></app-user-avatar>
          </div>
          <div class="min-w-0 flex-1">
            <h2 class="text-lg font-bold text-text-primary">
              {{ userInfo()?.first_name }} {{ userInfo()?.last_name }}
            </h2>
            <p class="truncate text-sm text-text-secondary">{{ userInfo()?.email }}</p>
          </div>
          <app-button
            class="w-full sm:w-auto"
            variant="primary"
            [fullWidth]="true"
            [disabled]="!userInfo() || failed() || loading()"
            (clicked)="enableEditMode()"
          >
            Editar
          </app-button>
        </div>
        @if (failed()) {
          <div class="flex flex-wrap items-center gap-3 border-t border-border p-4 md:px-6" role="alert">
            <p class="min-w-0 flex-1 text-sm text-text-primary">No pudimos cargar tus datos.</p>
            <app-button variant="outline" size="sm" [loading]="loading()" (clicked)="loadProfile()">Reintentar</app-button>
          </div>
        } @else {
          <dl class="grid border-t border-border sm:grid-cols-2">
            @for (row of rows(); track row.label) {
              <div class="flex min-w-0 items-start gap-3 px-4 py-3 md:px-6">
                <app-icon [name]="row.icon" [size]="18" class="mt-0.5 shrink-0 text-text-secondary"></app-icon>
                <div class="min-w-0">
                  <dt class="text-xs text-text-secondary">{{ row.label }}</dt>
                  <dd class="break-words text-sm" [class]="row.value ? 'text-text-primary' : 'text-text-secondary'">
                    {{ row.value || (isInitialLoad() ? '…' : 'Sin registrar') }}
                  </dd>
                </div>
              </div>
            }
          </dl>
        }
      </div>
    } @else {
      <form
        [formGroup]="profileForm"
        (ngSubmit)="onSubmit()"
        class="space-y-5 rounded-2xl border border-border bg-surface p-4 shadow-sm md:p-6"
      >
        <!-- Foto de Perfil -->
        <div
          class="flex flex-col items-center gap-3 sm:flex-row sm:items-start sm:gap-4"
        >
          <div
            class="relative w-20 h-20 shrink-0 cursor-pointer overflow-hidden rounded-full group"
            (click)="openAvatarModal()"
          >
            <app-user-avatar
              class="bg-primary/10 text-2xl font-bold text-primary-on-tint"
              [src]="avatarPreview() || avatarSrc()"
              [initials]="getInitials()"
            ></app-user-avatar>
            <div
              class="absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
            >
              <app-icon
                name="camera"
                [size]="20"
                class="text-white"
              ></app-icon>
            </div>
          </div>
          <div class="flex flex-col items-center sm:items-start gap-1">
            <button
              type="button"
              class="min-h-11 text-sm font-semibold text-primary-on-tint disabled:opacity-40"
              (click)="openAvatarModal()"
              [disabled]="uploadingAvatar()"
            >
              {{ uploadingAvatar() ? 'Subiendo...' : 'Cambiar foto' }}
            </button>
            <span class="text-xs text-text-secondary"
              >JPG, PNG o WebP. Máx 5MB</span
            >
            @if (avatarPreview() || userInfo()?.avatar_url) {
              <button
                type="button"
                class="min-h-11 text-sm font-semibold text-error disabled:opacity-40"
                (click)="removeAvatar()"
                [disabled]="uploadingAvatar()"
              >
                Eliminar foto
              </button>
            }
          </div>
        </div>
        <app-image-source-modal
          [(isOpen)]="avatarModalOpen"
          [singleImage]="true"
          [headerTitle]="'Foto de perfil'"
          (imagesAdded)="onAvatarImages($event)"
        ></app-image-source-modal>
        <div class="border-t border-border"></div>
        <!-- Información personal -->
        <div class="space-y-3">
          <h2 class="text-sm font-semibold text-text-primary">
            Información personal
          </h2>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <app-input
              label="Nombre"
              formControlName="first_name"
              placeholder="Tu nombre"
              [error]="getError('first_name')"
            ></app-input>
            <app-input
              label="Apellido"
              formControlName="last_name"
              placeholder="Tu apellido"
              [error]="getError('last_name')"
            ></app-input>
            <app-input
              label="Email"
              formControlName="email"
              type="email"
              [disabled]="true"
              helperText="El email no se puede editar"
            ></app-input>
            <app-input
              label="Teléfono"
              formControlName="phone"
              type="tel"
              placeholder="+57 300 123 4567"
              [error]="getError('phone')"
            ></app-input>
            <app-selector
              [label]="'Tipo de Documento'"
              formControlName="document_type"
              [styleVariant]="'modern'"
              [placeholder]="'Selecciona tipo'"
              [options]="documentTypeOptions"
            ></app-selector>
            <app-input
              [label]="'Número de Documento'"
              formControlName="document_number"
              [styleVariant]="'modern'"
              [placeholder]="'12345678'"
            ></app-input>
          </div>
        </div>
        <div class="border-t border-border"></div>
        <!-- Dirección -->
        <div formGroupName="address" class="space-y-3">
          <h2 class="text-sm font-semibold text-text-primary">
            Dirección
          </h2>
          <div class="grid grid-cols-1 gap-3">
            <app-input
              label="Dirección (Calle y Número)"
              formControlName="address_line_1"
              placeholder="Calle Principal 123"
              [error]="getAddressError('address_line_1')"
            ></app-input>
            <app-input
              label="Detalles adicionales (Depto, Oficina)"
              formControlName="address_line_2"
              placeholder="Apto 4B"
            ></app-input>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <app-selector
                [label]="'País'"
                formControlName="country_code"
                [styleVariant]="'modern'"
                [placeholder]="'Selecciona un país'"
                [options]="countryOptions"
                [errorText]="getAddressError('country_code')"
              ></app-selector>
              <app-selector
                [label]="'Departamento'"
                formControlName="state_province"
                [styleVariant]="'modern'"
                [placeholder]="'Selecciona un departamento'"
                [options]="departmentOptions()"
                [errorText]="getAddressError('state_province')"
              ></app-selector>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <app-selector
                [label]="'Ciudad'"
                formControlName="city"
                [styleVariant]="'modern'"
                [placeholder]="'Selecciona una ciudad'"
                [options]="cityOptions()"
                [errorText]="getAddressError('city')"
              ></app-selector>
              <app-input
                [label]="'Código Postal'"
                formControlName="postal_code"
                [styleVariant]="'modern'"
                [placeholder]="'00000'"
                [error]="getAddressError('postal_code')"
              ></app-input>
            </div>
          </div>
        </div>
        <div class="flex flex-col-reverse gap-2 border-t border-border pt-4 sm:flex-row sm:justify-end">
          <app-button variant="outline" [disabled]="saving()" (clicked)="cancelEditMode()">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            type="submit"
            [loading]="saving()"
            [disabled]="profileForm.invalid || uploadingAvatar()"
          >
            Guardar cambios
          </app-button>
        </div>
      </form>
    }
  `,
})
export class MyProfileDataComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  private fb = inject(FormBuilder);
  private authService = inject(AuthService);
  private authFacade = inject(AuthFacade);
  private countryService = inject(CountryService);
  private toastService = inject(ToastService);
  private imageUploadService = inject(ImageUploadService);

  profileForm: FormGroup;

  readonly loading = signal(false);
  /** The last read failed: what is missing is unknown, so nothing is edited over it. */
  protected readonly failed = signal(false);
  readonly saving = signal(false);
  readonly isInitialLoad = signal(true); // Flag to track initial profile load

  readonly isEditing = signal(false);

  // Avatar upload state
  readonly avatarPreview = signal<string | null>(null);
  readonly uploadingAvatar = signal(false);
  readonly avatarModalOpen = signal(false);
  pendingAvatarKey: string | null = null;

  readonly userInfo = signal<any>(null);
  /**
   * QUI-982 — Only render absolute URLs (signed S3, data:, blob:). A bare S3
   * key (e.g. a session persisted before the backend signed it) would resolve
   * against the frontend host and 404; show initials until `getProfile()`
   * brings the signed URL.
   */
  readonly avatarSrc = computed<string | null>(() =>
    resolveAvatarSrc(this.userInfo()?.avatar_url),
  );
  readonly addressInfo = signal<any>(null);

  protected readonly rows = computed(() => {
    const info = this.userInfo();
    const address = this.addressInfo();
    const list = (...parts: unknown[]) => parts.filter(Boolean).join(', ');
    return [
      { icon: 'phone', label: 'Teléfono', value: info?.phone },
      {
        icon: 'file-text',
        label: 'Documento',
        value:
          info?.document_type && info?.document_number
            ? `${String(info.document_type).toUpperCase()} ${info.document_number}`
            : '',
      },
      {
        icon: 'map-pin',
        label: 'Dirección',
        value: address
          ? list(
              address.address_line_1,
              address.address_line_2,
              address.city,
              address.state,
              address.country,
              address.postal_code,
            )
          : '',
      },
      { icon: 'user', label: 'Usuario', value: info?.username || info?.email },
      {
        icon: 'calendar',
        label: 'Miembro desde',
        value: info?.created_at ? this.memberSince.format(new Date(info.created_at)) : '',
      },
    ];
  });
  private readonly memberSince = new Intl.DateTimeFormat('es-CO', { dateStyle: 'medium' });

  private readonly countries: Country[] = this.countryService.getCountries();
  private readonly departments = signal<Department[]>([]);
  private readonly cities = signal<City[]>([]);
  readonly countryOptions: SelectorOption[] = this.countries.map((c) => ({
    value: c.code,
    label: c.name,
  }));
  readonly departmentOptions = computed<SelectorOption[]>(() =>
    this.departments().map((d) => ({ value: d.id, label: d.name })),
  );
  readonly cityOptions = computed<SelectorOption[]>(() =>
    this.cities().map((c) => ({ value: c.id, label: c.name })),
  );

  // Uppercase codes of `identification_type_enum` (backend rejects lowercase).
  readonly documentTypeOptions: SelectorOption[] = DOCUMENT_TYPE_SELECT_OPTIONS;

  constructor() {
    this.profileForm = this.fb.group({
      first_name: ['', [Validators.required, Validators.minLength(2)]],
      last_name: ['', [Validators.required, Validators.minLength(2)]],
      email: [{ value: '', disabled: true }],
      phone: [''],
      document_type: [''],
      document_number: [''],
      avatar_url: [''],
      address: this.fb.group({
        address_line_1: ['', Validators.required],
        address_line_2: [''],
        country_code: ['', [Validators.required, Validators.maxLength(3)]],
        state_province: ['', Validators.required],
        city: ['', Validators.required],
        postal_code: ['', Validators.required],
      }),
    });

    this.authFacade.user$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((user) => {
      if (user) {
        this.updateLocalUserInfo(user);
      }
    });

    const countryControl = this.profileForm.get('address.country_code');
    const depControl = this.profileForm.get('address.state_province');
    const cityControl = this.profileForm.get('address.city');

    if (countryControl && depControl && cityControl) {
      countryControl.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((code: string) => {
        if (code === 'CO') {
          this.loadDepartments();
          depControl.enable();
          if (depControl.value) {
            cityControl.enable();
          }
        } else {
          this.departments.set([]);
          this.cities.set([]);
          depControl.setValue('');
          cityControl.setValue('');
          depControl.disable();
          cityControl.disable();
        }
      });

      depControl.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((depId: number) => {
        if (depId) {
          this.loadCities(depId);
          cityControl.enable();
        } else {
          this.cities.set([]);
          cityControl.setValue('');
          cityControl.disable();
        }
      });

      if (countryControl.value === 'CO') {
        depControl.enable();
        if (depControl.value) {
          cityControl.enable();
        } else {
          cityControl.disable();
        }
      } else {
        depControl.disable();
        cityControl.disable();
      }

      if (countryControl.value === 'CO') {
        this.loadDepartments();
      }
    }
  }

  ngOnInit(): void {
    this.loadProfile();
  }

  hasUnsavedChanges(): boolean {
    return (
      this.isEditing() &&
      (this.profileForm.dirty || this.uploadingAvatar() || this.avatarChanged())
    );
  }

  /** A photo was uploaded or removed and is not saved yet. */
  private avatarChanged(): boolean {
    return !!this.pendingAvatarKey || this.profileForm.get('avatar_url')?.value === null;
  }

  async enableEditMode() {
    this.isEditing.set(true);
    this.profileForm.markAsPristine();
    // Reset avatar state
    this.avatarPreview.set(null);
    this.pendingAvatarKey = null;

    // Ensure form is populated with current data
    const info = this.userInfo();
    if (info) {
      this.profileForm.patchValue({
        first_name: info.first_name,
        last_name: info.last_name,
        email: info.email,
        phone: info.phone,
        document_type: toDocumentTypeCode(info.document_type) ?? '',
        document_number: info.document_number,
        avatar_url: '', // Will be set only if changed
      });
    }

    const addr = this.addressInfo();
    if (addr) {
      // For editing, we need to convert names to IDs
      const countryCode = addr?.country;

      let stateProvinceId = '';
      let cityId = '';

      if (countryCode === 'CO') {
        // Load departments first, then map names to IDs
        try {
          await this.loadDepartments();

          // Now find IDs corresponding to saved names
          const department = this.departments().find(
            (d) => d.name === addr?.state,
          );

          if (department) {
            stateProvinceId = department.id.toString();

            // Load cities for this department
            await this.loadCities(department.id);

            // Once we have the cities, find the city
            const city = this.cities().find((c) => c.name === addr.city);

            if (city) {
              cityId = city.id.toString();
            }
          }
        } catch (error) {
          console.error('Error loading location data:', error);
          // Continue without pre-filling location data
        }
      }

      this.profileForm.patchValue({
        address: {
          address_line_1: addr.address_line_1,
          address_line_2: addr.address_line_2,
          country_code: countryCode,
          state_province: stateProvinceId, // ID, not name
          city: cityId, // ID, not name
          postal_code: addr.postal_code,
        },
      });
    }
  }

  cancelEditMode() {
    this.isEditing.set(false);
    this.avatarPreview.set(null);
    this.pendingAvatarKey = null;
    this.loadProfile();
  }

  loadProfile() {
    // Prevent concurrent loads
    if (this.loading()) {
      return;
    }

    // Don't call if not logged in to avoid 401 on startup or unauthorized access
    if (!this.authService.getToken()) {
      return;
    }

    this.loading.set(true);
    this.authService
      .getProfile()
      .pipe(
        map((response) => {
          // The server answers HTTP 200 with `success: false` when it fails.
          if (response?.success === false) throw new Error(this.messageOf(response) ?? undefined);
          return response;
        }),
        finalize(() => {
          this.loading.set(false);
          this.isInitialLoad.set(false); // Mark initial load as complete
        }),
      )
      .pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (response) => {
          this.failed.set(false);
          const userData = response.data || response.user || response;
          this.updateLocalUserInfo(userData);
        },
        error: (err) => {
          console.error('Error loading profile:', err);
          this.failed.set(true);

          // Durante carga inicial, no mostrar toasts para evitar molestar al usuario al cargar la página
          if (this.isInitialLoad()) {
            // Solo loggear el error, no mostrar toast
            return;
          }

          // Para cargas posteriores (cuando el usuario interactúa), sí mostrar toasts
          if (
            err.message?.includes('Token refresh failed') ||
            err.message?.includes('logged out') ||
            !this.authService.getToken()
          ) {
            this.toastService.warning(
              'Tu sesión ha expirado. Inicia sesión nuevamente.',
            );
            return;
          }

          this.toastService.error(
            'No se pudieron cargar tus datos. Actualiza la página para intentarlo nuevamente.',
          );
        },
      });
  }

  updateLocalUserInfo(user: any) {
    if (!user) {
      return;
    }

    this.userInfo.set(user);

    // The session user (/auth/me) comes without addresses: keep the ones read.
    if (user.addresses === undefined) return;

    // Handle addresses array - take primary address or first one
    if (
      user.addresses &&
      Array.isArray(user.addresses) &&
      user.addresses.length > 0
    ) {
      // Find primary address first, otherwise take the first one
      const primaryAddress =
        user.addresses.find((addr: any) => addr.is_primary) ||
        user.addresses[0];

      // Map backend field names to frontend expected names
      this.addressInfo.set({
        address_line_1: primaryAddress.address_line1,
        address_line_2: primaryAddress.address_line2,
        city: primaryAddress.city,
        state: primaryAddress.state_province,
        country: primaryAddress.country_code,
        postal_code: primaryAddress.postal_code,
      });
    } else {
      this.addressInfo.set(null);
    }
  }

  onSubmit() {
    if (this.profileForm.invalid) {
      this.profileForm.markAllAsTouched();
      this.toastService.error(
        'Completa los campos obligatorios marcados antes de guardar.',
      );
      return;
    }

    this.saving.set(true);
    // getRawValue: state/city controls are disabled outside Colombia and
    // `.value` would silently drop them from the payload.
    const formValue = this.profileForm.getRawValue();
    const addressData = formValue.address ?? {};

    // Selectors hold department/city IDs (number or string); the backend
    // stores names. Compare as strings so numeric IDs also resolve.
    const department = this.departments().find(
      (d) => String(d.id) === String(addressData.state_province ?? ''),
    );
    const city = this.cities().find(
      (c) => String(c.id) === String(addressData.city ?? ''),
    );

    // Build payload — CreateAddressDto fields are all strings.
    const payload: any = {
      first_name: formValue.first_name?.trim(),
      last_name: formValue.last_name?.trim(),
      phone: formValue.phone?.trim() || null,
      // Backend enum is uppercase (`CC`, `CE`, ...); empty clears the field.
      document_type: toDocumentTypeCode(formValue.document_type),
      document_number: formValue.document_number?.toString().trim() || null,
      address: {
        address_line_1: this.asText(addressData.address_line_1),
        address_line_2: this.asText(addressData.address_line_2),
        country: this.asText(addressData.country_code),
        state: department?.name ?? this.asText(addressData.state_province),
        city: city?.name ?? this.asText(addressData.city),
        postal_code: this.asText(addressData.postal_code),
      },
    };

    // Handle avatar_url: only include if changed
    if (this.pendingAvatarKey) {
      // New avatar was uploaded
      payload.avatar_url = this.pendingAvatarKey;
    } else if (formValue.avatar_url === null) {
      // Avatar was explicitly removed
      payload.avatar_url = null;
    }
    // If neither condition is true, avatar_url is not included in payload (unchanged)

    this.authService
      .updateProfile(payload)
      .pipe(finalize(() => this.saving.set(false)))
      .pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (response) => {
          // PUT /auth/profile answers HTTP 200 with `success: false` when the
          // update fails; never report that as saved.
          if (response?.success === false) {
            this.toastService.error(
              this.messageOf(response) ??
                'No se pudo guardar el perfil. Revisa los datos e intenta nuevamente.',
            );
            return;
          }
          this.isEditing.set(false);
          this.avatarPreview.set(null);
          this.pendingAvatarKey = null;
          // Reload via getProfile: it returns the signed avatar URL.
          this.loadProfile();
          // Refresh the session user (/auth/me) so the header dropdown shows
          // the new name and photo without reloading.
          this.authFacade.refreshUser();
          this.toastService.success('Datos guardados');
        },
        error: (err) => {
          // Detectar cuando el AuthInterceptor hizo logout automático por token expirado
          if (
            err.message?.includes('Token refresh failed') ||
            err.message?.includes('logged out') ||
            !this.authService.getToken()
          ) {
            this.toastService.warning(
              'Tu sesión ha expirado. Inicia sesión nuevamente.',
            );
            return;
          }

          // Mostrar mensaje más específico al usuario
          const message = this.messageOf(err.error);
          if (message) {
            this.toastService.error(message);
          } else if (err.error?.errors) {
            this.toastService.error(
              'Algunos campos tienen información incorrecta. Revisa y corrige los datos marcados.',
            );
          } else {
            this.toastService.error(
              'No se pudo guardar el perfil. Verifica tu conexión a internet e intenta nuevamente.',
            );
          }
        },
      });
  }

  getError(controlName: string): string {
    const control = this.profileForm.get(controlName);
    if (control?.touched && control?.errors) {
      if (control.errors['required']) return 'Este campo es requerido';

      if (control.errors['minlength']) return 'Mínimo 2 caracteres';
    }
    return '';
  }

  getAddressError(controlName: string): string {
    const control = this.profileForm.get(`address.${controlName}`);
    if (control?.touched && control?.errors) {
      if (control.errors['required']) return 'Este campo es requerido';
    }
    return '';
  }

  async loadDepartments(): Promise<void> {
    try {
      this.departments.set(await this.countryService.getDepartments());
    } catch (error) {
      console.error('Error loading departments', error);
      this.departments.set([]);
    }
  }

  async loadCities(departmentId: number): Promise<void> {
    try {
      this.cities.set(
        await this.countryService.getCitiesByDepartment(departmentId),
      );
    } catch (error) {
      console.error('Error loading cities', error);
      this.cities.set([]);
    }
  }

  private asText(value: unknown): string | undefined {
    if (value === null || value === undefined) return undefined;
    const text = String(value).trim();
    return text === '' ? undefined : text;
  }

  /** Backend messages may be a string or a ValidationPipe string array. */
  private messageOf(body: any): string | null {
    const message = body?.message;
    if (Array.isArray(message)) return message.filter(Boolean).join('. ') || null;
    return typeof message === 'string' && message.trim() ? message : null;
  }

  getInitials(): string {
    const info = this.userInfo();
    if (!info) return '';
    const first = info?.first_name ? info.first_name.charAt(0) : '';
    const last = info?.last_name ? info.last_name.charAt(0) : '';
    return (first + last).toUpperCase();
  }

  openAvatarModal() {
    if (this.uploadingAvatar()) return;
    this.avatarModalOpen.set(true);
  }

  onAvatarImages(dataUrls: string[]) {
    const dataUrl = dataUrls[0];
    if (!dataUrl) return;

    // Optimistic local preview while uploading
    this.avatarPreview.set(dataUrl);

    const file = dataUrlToFile(dataUrl, `avatar-${Date.now()}.jpg`);

    this.uploadingAvatar.set(true);
    this.imageUploadService
      .uploadFile(file, 'avatars')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          // Persist the S3 key on save; preview with the signed URL.
          this.pendingAvatarKey = result.key;
          this.avatarPreview.set(result.url);
          this.uploadingAvatar.set(false);
          this.toastService.success('Imagen cargada correctamente');
        },
        error: (err) => {
          console.error('Error uploading avatar:', err);
          this.avatarPreview.set(null);
          this.pendingAvatarKey = null;
          this.uploadingAvatar.set(false);
          this.toastService.error('Error al subir la imagen');
        },
      });
  }

  removeAvatar() {
    this.avatarPreview.set(null);
    this.pendingAvatarKey = null;
    // Mark avatar for removal by setting to null in form
    this.profileForm.patchValue({ avatar_url: null });
  }
}
