import {
  Component,
  DestroyRef,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AbstractControl,
  FormGroup,
  FormBuilder,
  ValidationErrors,
  Validators,
  ReactiveFormsModule,
} from '@angular/forms';
import {
  StoreAddressPayload,
  StoreListItem,
} from '../../interfaces/store.interface';
import {
  ButtonComponent,
  ModalComponent,
  InputComponent,
  SelectorComponent,
  SelectorOption,
  IconComponent,
  ToastService,
  DialogService,
} from '../../../../../../shared/components/index';
import { ImageSourceModalComponent } from '../../../../../../shared/components/image-source-modal/image-source-modal.component';
import { ImageUploadService } from '../../../../../../shared/services/image-upload.service';
import { dataUrlToFile } from '../../../../../../shared/utils/data-url.util';
import {
  STORE_SLUG_HELPER_TEXT,
  storeSlugFormatValidator,
} from '../../../../../../shared/utils/store-slug.util';
import {
  StoreSlugFieldState,
  createStoreSlugFieldState,
  storeSlugAvailabilityValidator,
} from '../../../../../../shared/utils/store-slug-availability.validator';
import {
  confirmStoreSlugChange,
  detectStoreSlugChange,
} from '../../../../../../shared/utils/store-slug-change-confirm';
import { OrganizationStoresService } from '../../services/organization-stores.service';

/**
 * The phone is stored in the primary address, which the backend only upserts
 * when street and city are present. Block the save instead of silently
 * dropping the phone (QUI-1076).
 */
function phoneRequiresAddress(group: AbstractControl): ValidationErrors | null {
  const phone = (group.get('phone')?.value || '').trim();
  const street = (group.get('address.street')?.value || '').trim();
  const city = (group.get('address.city')?.value || '').trim();
  return phone && (!street || !city) ? { phoneNeedsAddress: true } : null;
}

@Component({
  selector: 'app-store-edit-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ButtonComponent,
    ModalComponent,
    InputComponent,
    SelectorComponent,
    IconComponent,
    ImageSourceModalComponent,
  ],
  styles: [
    `
      :host {
        display: block;
      }
    `,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onCancel()"
      [size]="'lg'"
      title="Editar Tienda"
      subtitle="Actualiza la información de la tienda seleccionada"
    >
      @if (store()) {
        <ng-container>
      <form [formGroup]="editForm" class="space-y-6">
        <!-- Store Information -->
        <div>
          <h3 class="text-lg font-medium text-text-primary mb-4">
            Información de la Tienda
          </h3>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <!-- Store Name -->
            <app-input
              [label]="'Nombre de la Tienda'"
              formControlName="name"
              styleVariant="modern"
              placeholder="Ingresa el nombre de la tienda"
              [required]="true"
              [control]="editForm.get('name')"
            ></app-input>

            <!-- Slug (QUI-1003): se verifica (formato + único) sólo si cambia -->
            <div>
              <app-input
                [label]="'Slug (URL)'"
                formControlName="slug"
                styleVariant="modern"
                placeholder="tienda-central"
                [required]="true"
                [control]="editForm.get('slug')"
                [error]="slugState.error() ?? ''"
                [helperText]="slugHelperText"
              >
                <app-icon name="link" [size]="16" slot="prefix" />
              </app-input>
              @if (slugState.pending()) {
                <p class="mt-1 flex items-center gap-1 text-sm text-text-secondary" aria-live="polite">
                  <app-icon name="loader-2" [size]="14" [spin]="true" />
                  Verificando disponibilidad…
                </p>
              } @else if (slugState.available()) {
                <p class="mt-1 flex items-center gap-1 text-sm text-[var(--color-success)]" aria-live="polite">
                  <app-icon name="circle-check" [size]="14" />
                  Disponible
                </p>
              }
            </div>

            <!-- Phone -->
            <app-input
              [label]="'Teléfono'"
              type="tel"
              formControlName="phone"
              styleVariant="modern"
              placeholder="+57 (1) 000-0000"
              [error]="phoneNeedsAddress() ? 'Para guardar el teléfono completa Dirección y Ciudad' : ''"
            ></app-input>

            <!-- Status -->
            <app-selector
              [label]="'Estado'"
              formControlName="status"
              styleVariant="modern"
              [options]="statusOptions"
            ></app-selector>
          </div>
        </div>

        <!-- Brand Assets -->
        <div>
          <h3 class="text-lg font-medium text-text-primary mb-4">
            Recursos de Marca
          </h3>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <!-- Logo -->
            <div class="flex items-center gap-4">
              <div
                class="w-16 h-16 rounded-lg border border-border bg-surface-secondary flex items-center justify-center overflow-hidden flex-shrink-0"
              >
                @if (logoPreview()) {
                  <img
                    [src]="logoPreview()"
                    alt="Logo de la tienda"
                    class="w-full h-full object-contain"
                  />
                } @else {
                  <app-icon name="image" size="20" class="text-gray-300" />
                }
              </div>
              <div class="flex flex-col gap-1">
                <span class="text-sm font-medium text-text-primary">Logo</span>
                <span class="text-xs text-text-secondary">PNG, JPG o SVG</span>
                <div class="flex items-center gap-2 mt-1">
                  <app-button
                    variant="outline"
                    size="sm"
                    [loading]="uploadingLogo()"
                    (clicked)="openLogoModal()"
                  >
                    <app-icon name="upload" size="14" slot="icon" />
                    <span>{{ logoPreview() ? 'Cambiar' : 'Subir' }}</span>
                  </app-button>
                  @if (logoPreview()) {
                    <app-button
                      variant="outline-danger"
                      size="sm"
                      (clicked)="removeLogo()"
                    >
                      <app-icon name="x" size="14" slot="icon" />
                    </app-button>
                  }
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Address Information -->
        <div>
          <h3 class="text-lg font-medium text-text-primary mb-4">
            Información de Dirección
          </h3>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4" formGroupName="address">
            <!-- Street -->
            <div class="md:col-span-2">
              <app-input
                [label]="'Dirección'"
                formControlName="street"
                styleVariant="modern"
                placeholder="Calle 123 #45-67"
              ></app-input>
            </div>

            <!-- Complement (address_line2) -->
            <div class="md:col-span-2">
              <app-input
                [label]="'Complemento (opcional)'"
                formControlName="address_line2"
                styleVariant="modern"
                placeholder="Oficina 301, Torre A"
              ></app-input>
            </div>

            <!-- City -->
            <app-input
              [label]="'Ciudad'"
              formControlName="city"
              styleVariant="modern"
              placeholder="Bogotá"
            ></app-input>

            <!-- State -->
            <app-input
              [label]="'Departamento'"
              formControlName="state"
              styleVariant="modern"
              placeholder="Cundinamarca"
            ></app-input>

            <!-- ZIP Code -->
            <app-input
              [label]="'Código Postal'"
              formControlName="zipCode"
              styleVariant="modern"
              placeholder="110111"
            ></app-input>

            <!-- Country -->
            <app-input
              [label]="'País'"
              formControlName="country"
              styleVariant="modern"
              placeholder="Colombia"
            ></app-input>
          </div>
        </div>
      </form>

      <!-- Image source modals (subir / URL / cámara + recorte) -->
      <app-image-source-modal
        [(isOpen)]="logoModalOpen"
        [singleImage]="true"
        [headerTitle]="'Logo'"
        (imagesAdded)="onLogoImages($event)"
      ></app-image-source-modal>

      <div slot="footer" class="flex justify-end gap-3">
        <app-button (clicked)="onCancel()" variant="outline">
          Cancelar
        </app-button>
        <app-button
          (clicked)="onSubmit()"
          [disabled]="
            !editForm.valid ||
            slugState.pending() ||
            isSubmitting() ||
            uploadingLogo()
          "
          variant="primary"
          [loading]="isSubmitting()"
        >
          Actualizar Tienda
        </app-button>
      </div>
        </ng-container>
      } 
    </app-modal>
  `,
})
export class StoreEditModalComponent {
  private imageUploadService = inject(ImageUploadService);
  private storesService = inject(OrganizationStoresService);
  private toastService = inject(ToastService);
  private dialogService = inject(DialogService);
  private destroyRef = inject(DestroyRef);

  readonly isOpen = input(false);
  readonly isSubmitting = input(false);
  readonly store = input<StoreListItem>();

  readonly isOpenChange = output<boolean>();
  readonly submit = output<any>();
  readonly cancel = output<void>();

  editForm: FormGroup;

  readonly slugHelperText = STORE_SLUG_HELPER_TEXT;
  /** QUI-1003 — «Verificando…» / «Disponible» / error del slug. */
  readonly slugState: StoreSlugFieldState;

  // Brand assets upload state
  readonly logoModalOpen = signal(false);
  readonly logoPreview = signal<string | null>(null);
  readonly uploadingLogo = signal(false);

  statusOptions: SelectorOption[] = [
    { value: 'active', label: 'Activo' },
    { value: 'inactive', label: 'Inactivo' },
    { value: 'maintenance', label: 'Mantenimiento' }
  ];

  constructor(private fb: FormBuilder) {
    this.editForm = this.fb.group({
      id: [''],
      name: ['', [Validators.required, Validators.minLength(2)]],
      // QUI-1076: stores have no email/description/domain columns (the
      // public domain lives in the Dominios module), so the modal only edits
      // what PATCH /organization/stores/:id persists. The phone is the
      // primary address phone_number.
      // QUI-1003 r2 — el slug cambiado se verifica en el backend (formato +
      // único en la organización) antes de poder guardar; el que la tienda ya
      // tiene no se valida (un slug viejo fuera de formato no bloquea).
      slug: [
        '',
        [storeSlugFormatValidator(() => this.store()?.slug)],
        [
          storeSlugAvailabilityValidator(
            (slug) =>
              this.storesService.checkSlugAvailability(slug, this.store()?.id),
            { originalValue: () => this.store()?.slug },
          ),
        ],
      ],
      phone: [''],
      address: this.fb.group({
        street: [''],
        address_line2: [''],
        city: [''],
        state: [''],
        zipCode: [''],
        country: [''],
      }),
      status: ['active', Validators.required],
      logoUrl: [''],
    }, { validators: phoneRequiresAddress });

    this.slugState = createStoreSlugFieldState(
      this.editForm.get('slug')!,
      () => this.store()?.slug,
    );
  }

  phoneNeedsAddress(): boolean {
    return this.editForm.hasError('phoneNeedsAddress');
  }

  ngOnChanges(): void {
    const store = this.store();
    if (store) {
      const physicalAddr =
        store.addresses?.find((a) => a.type === 'store_physical' && a.is_primary) ||
        store.addresses?.find((a) => a.type === 'store_physical') ||
        store.addresses?.find((a) => a.is_primary) ||
        store.addresses?.[0];

      const street =
        physicalAddr?.address_line1 ||
        (typeof store.address === 'object'
          ? store.address?.street
          : typeof store.address === 'string'
            ? store.address
            : '') ||
        '';
      const city =
        physicalAddr?.city ||
        (typeof store.address === 'object' ? store.address?.city : '') ||
        '';
      const state =
        physicalAddr?.state_province ||
        (typeof store.address === 'object' ? store.address?.state : '') ||
        '';
      const zipCode =
        physicalAddr?.postal_code ||
        (typeof store.address === 'object' ? store.address?.zipCode : '') ||
        '';
      const country =
        physicalAddr?.country_code ||
        (typeof store.address === 'object' ? store.address?.country : '') ||
        'Colombia';

      this.editForm.patchValue({
        id: store.id,
        name: store.name,
        slug: store.slug || '',
        phone: physicalAddr?.phone_number || store.phone || '',
        address: {
          street,
          address_line2: physicalAddr?.address_line2 || '',
          city,
          state,
          zipCode,
          country,
        },
        // The list endpoint only returns `is_active`; derive the selector
        // from it so saving untouched never (de)activates the store.
        status: store.status || (store.is_active ? 'active' : 'inactive'),
        logoUrl: store.logo_url || '',
      });

      // El backend persiste keys de S3 y devuelve previews firmados en el
      // listado; aquí mostramos la URL/clave existente como preview inicial.
      this.logoPreview.set(store.logo_url || null);
    }
  }

  // --- Logo upload (via app-image-source-modal) ---
  openLogoModal(): void {
    this.logoModalOpen.set(true);
  }

  onLogoImages(dataUrls: string[]): void {
    const dataUrl = dataUrls[0];
    if (!dataUrl) return;
    this.logoPreview.set(dataUrl);
    this.uploadStoreAsset(dataUrl, 'store_logos', 'logoUrl', this.uploadingLogo);
  }

  removeLogo(): void {
    this.logoPreview.set(null);
    this.editForm.get('logoUrl')?.setValue('');
  }

  /**
   * Sube el data URL recortado al endpoint genérico y persiste la `key` de S3
   * en el control de formulario indicado (la enviará `onSubmit` al padre).
   *
   * El upload apunta SIEMPRE a la tienda que se está editando (no a la del
   * `RequestContext`): se envía `storeId` con el id de la tienda del input,
   * para que el backend construya el path S3 de esa tienda (validando que
   * pertenezca a la organización del usuario).
   */
  private uploadStoreAsset(
    dataUrl: string,
    entityType: 'store_logos',
    controlName: 'logoUrl',
    uploadingFlag: ReturnType<typeof signal<boolean>>,
  ): void {
    const storeId = this.store()?.id;
    if (!storeId) {
      this.toastService.error('No se pudo identificar la tienda a editar');
      return;
    }

    const fileName = `${controlName}-${Date.now()}.jpg`;
    const file = dataUrlToFile(dataUrl, fileName);

    uploadingFlag.set(true);
    this.imageUploadService
      .uploadFile(file, entityType, { storeId })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.editForm.get(controlName)?.setValue(result.key);
          uploadingFlag.set(false);
        },
        error: (err) => {
          console.error(`Error uploading ${entityType}:`, err);
          this.toastService.error('Error al subir la imagen');
          uploadingFlag.set(false);
        },
      });
  }

  onCancel(): void {
    this.isOpenChange.emit(false);
    this.cancel.emit();
  }

  async onSubmit(): Promise<void> {
    if (this.editForm.valid) {
      // QUI-1149 — a slug change is confirmed with its impact first.
      // «Cancelar» puts the saved slug back and keeps the modal open with the
      // rest of the edits.
      const slugChange = detectStoreSlugChange(
        this.editForm.get('slug')?.value,
        this.store()?.slug,
      );
      if (slugChange) {
        const accepted = await confirmStoreSlugChange(
          this.dialogService,
          slugChange,
        );
        if (!accepted) {
          const slugControl = this.editForm.get('slug')!;
          slugControl.setValue(slugChange.from);
          slugControl.markAsPristine();
          return;
        }
      }

      const formVal = this.editForm.value;
      const addrVal = formVal.address;
      // Only the keys of StoreAddressPayload, which are what the backend reads.
      const normalizedAddress: StoreAddressPayload | undefined = addrVal
        ? {
            address_line1: (addrVal.street || '').trim(),
            address_line2: (addrVal.address_line2 || '').trim() || null,
            city: (addrVal.city || '').trim(),
            state_province: (addrVal.state || '').trim() || null,
            postal_code: (addrVal.zipCode || '').trim() || null,
            country_code: (addrVal.country || 'CO').trim(),
            phone_number: (formVal.phone || '').trim() || null,
          }
        : undefined;

      const updatedStore = {
        ...formVal,
        address: normalizedAddress,
      };
      this.submit.emit(updatedStore);
    }
  }

  private resetForm(): void {
    this.editForm.reset();
  }

  // Getters para validación
  get f() {
    return this.editForm.controls;
  }

  // Validación de formulario
  isFieldInvalid(fieldName: string): boolean {
    const field = this.editForm.get(fieldName);
    return field ? field.invalid && (field.dirty || field.touched) : false;
  }

  getErrorMessage(fieldName: string): string {
    const field = this.editForm.get(fieldName);

    if (!field) return '';

    if (field.errors?.['required']) return 'Este campo es requerido';
    if (field.errors?.['minlength'])
      return `Mínimo ${field.errors['minlength'].requiredLength} caracteres`;
    if (field.errors?.['email']) return 'Email inválido';
    if (field.errors?.['pattern']) return 'Formato inválido';

    return 'Campo inválido';
  }
}
