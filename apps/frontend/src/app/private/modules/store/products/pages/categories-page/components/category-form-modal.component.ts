import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';

import {
  FormBuilder,
  FormGroup,
  Validators,
  ReactiveFormsModule,
} from '@angular/forms';

// Shared Components
import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  TextareaComponent,
  SettingToggleComponent,
  ToastService,
} from '../../../../../../../shared/components/index';

// Interfaces
import {
  ProductCategory,
  CreateCategoryDto,
  UpdateCategoryDto,
} from '../../../interfaces';
import { CategoriesService } from '../../../services/categories.service';
import { ProductImageSourceModalComponent } from '../../../components/product-image-source-modal.component';
import { AccountCodeSelectComponent } from '../../../components/account-code-select.component';
import { dataUrlToFile } from '../../../../../../../shared/utils';
import { extractApiErrorMessage } from '../../../../../../../core/utils';
import { AccountMappingDefaultsService } from '../../../../../../../shared/services/account-mapping-defaults.service';
import {
  DEFAULT_MAPPING_KEYS,
  defaultAccountProblemFor,
  inheritedHintFor,
  revenueChannelNoticeFor,
} from '../../../../../../../shared/utils/account-mapping-defaults.util';
import { REVENUE_ACCOUNT_PREFIXES } from '../../../../../../../shared/utils/account-prefixes';

@Component({
  selector: 'app-category-form-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    TextareaComponent,
    SettingToggleComponent,
    ProductImageSourceModalComponent,
    AccountCodeSelectComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onCancel()"
      [size]="'md'"
      [title]="category() ? 'Editar Categoría' : 'Nueva Categoría'"
      subtitle="Administra la información de la categoría"
    >
      <form [formGroup]="form" (ngSubmit)="onSubmit()">
        <div class="space-y-4">
          <!-- Name + Slug -->
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <app-input
              label="Nombre *"
              formControlName="name"
              placeholder="Nombre de la categoría"
              [error]="getError('name')"
            ></app-input>
            <app-input
              label="Slug"
              formControlName="slug"
              placeholder="nombre-categoria"
              [error]="getError('slug')"
            ></app-input>
          </div>

          <div class="rounded-lg border border-gray-100 bg-gray-50 p-3">
            <div class="flex items-center gap-3">
              <div
                class="h-16 w-16 flex-shrink-0 overflow-hidden rounded-lg border border-gray-200 bg-surface"
              >
                @if (imagePreviewUrl()) {
                  <img
                    [src]="imagePreviewUrl()"
                    alt="Imagen de categoría"
                    class="h-full w-full object-cover"
                  />
                } @else {
                  <div
                    class="flex h-full w-full items-center justify-center text-xs text-gray-400"
                  >
                    Imagen
                  </div>
                }
              </div>
              <div class="min-w-0 flex-1">
                <p class="text-sm font-medium text-gray-900">
                  Imagen para la tienda online
                </p>
                @if (failedImage()) {
                  <p class="text-xs text-red-600" role="alert">
                    No se pudo subir.
                    <button
                      type="button"
                      class="font-semibold underline"
                      (click)="retryImage()"
                    >
                      Reintentar
                    </button>
                  </p>
                } @else {
                  <p class="text-xs text-gray-500">
                    {{
                      isUploadingImage()
                        ? 'Subiendo…'
                        : 'Se usará en el inicio y en filtros visuales de categorías.'
                    }}
                  </p>
                }
              </div>
              <app-button
                variant="outline"
                type="button"
                size="sm"
                [loading]="isUploadingImage()"
                [disabled]="isUploadingImage()"
                (clicked)="openImageSourceModal()"
              >
                <app-icon slot="icon" name="image" size="16"></app-icon>
                {{ imagePreviewUrl() ? 'Cambiar' : 'Agregar' }}
              </app-button>
              @if (imagePreviewUrl() && !isUploadingImage()) {
                <app-button
                  variant="ghost"
                  type="button"
                  size="sm"
                  (clicked)="removeImage()"
                >
                  Quitar
                </app-button>
              }
            </div>
          </div>

          <!-- Description -->
          <app-textarea
            label="Descripción"
            formControlName="description"
            [rows]="3"
            placeholder="Descripción opcional..."
            [control]="form.get('description')"
          ></app-textarea>

          <!-- Active Toggle -->
          <app-setting-toggle
            formControlName="state"
            label="Categoría activa"
            description="Desactiva para ocultar esta categoría del catálogo"
          ></app-setting-toggle>

          <app-setting-toggle
            formControlName="is_featured"
            label="Categoría destacada"
            description="Dale prioridad en el inicio de la tienda online"
          ></app-setting-toggle>

          <app-account-code-select
            formControlName="account_code"
            label="Cuenta contable de ingreso (opcional)"
            placeholder="Por defecto (mapeo)"
            ariaLabel="Cuenta contable de ingreso de la categoría"
            [allowedPrefixes]="revenueAccountPrefixes"
            [inheritedAccount]="defaultAccount()"
            helperText="Subcuenta de ingresos (41 o 42, sin 4175) para las ventas de esta categoría; la del producto o la variante manda sobre esta, y vacía usa la cuenta por defecto de Mapeos."
          ></app-account-code-select>
          @if (defaultAccountProblem(); as problem) {
            <p class="mt-1 text-xs text-error" role="alert">{{ problem }}</p>
          }
          @if (revenueChannelNotice(); as notice) {
            <p class="mt-1 text-xs text-warning" role="status">{{ notice }}</p>
          }
        </div>
      </form>

      <!-- Footer -->
      <div slot="footer">
        <div
          class="flex items-center justify-end gap-3 p-3 bg-gray-50 rounded-b-xl border-t border-gray-100"
        >
          <app-button variant="outline" type="button" (clicked)="onCancel()">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            type="button"
            [loading]="isSubmitting()"
            [disabled]="form.invalid || isSubmitting() || isUploadingImage()"
            (clicked)="onSubmit()"
          >
            {{ category() ? 'Guardar Cambios' : 'Crear Categoría' }}
          </app-button>
        </div>
      </div>
    </app-modal>

    <app-product-image-source-modal
      [isOpen]="isImageSourceModalOpen()"
      (isOpenChange)="isImageSourceModalOpen.set($event)"
      [remainingSlots]="1"
      [allowAiEnhance]="false"
      (imagesAdded)="onImagesAdded($event)"
    ></app-product-image-source-modal>
  `,
})
export class CategoryFormModalComponent {
  /** 41/42 without 4175 devoluciones: same rule as the backend (PRODUCT_CATEGORY_ACCOUNT_RULE). */
  readonly revenueAccountPrefixes: readonly string[] = REVENUE_ACCOUNT_PREFIXES;
  private readonly mappingDefaults = inject(AccountMappingDefaultsService);
  private readonly mappingRows = toSignal(this.mappingDefaults.storeRows(), {
    initialValue: [],
  });
  /** L46 — cuenta de ingreso que usa el motor cuando la categoría no tiene la suya. */
  readonly defaultAccount = computed(() =>
    inheritedHintFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.revenue),
  );
  readonly defaultAccountProblem = computed(() =>
    defaultAccountProblemFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.revenue),
  );
  /** QUI-1234 — «Por defecto» es la cuenta de facturas; avisa si otro canal usa otra. */
  readonly revenueChannelNotice = computed(() =>
    revenueChannelNoticeFor(this.mappingRows()),
  );
  readonly isOpen = input(false);
  readonly category = input<ProductCategory | null>(null);
  readonly isSubmitting = input(false);

  readonly isOpenChange = output<boolean>();
  readonly cancel = output<void>();
  readonly save = output<CreateCategoryDto | UpdateCategoryDto>();

  readonly imagePreviewUrl = signal<string | null>(null);
  readonly isUploadingImage = signal(false);
  /** La que no se pudo subir, para reintentar sin volver a elegirla. */
  readonly failedImage = signal<string | null>(null);
  readonly isImageSourceModalOpen = signal(false);
  // True solo si el usuario subió/quitó imagen en esta sesión de edición.
  // Evita re-enviar la URL firmada de display (thumbnail) en el payload, que
  // se persistía como key `thumb_...` y rompía la imagen en la siguiente lectura.
  private readonly imageDirty = signal(false);

  form: FormGroup;
  private readonly categoriesService = inject(CategoriesService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  constructor(private fb: FormBuilder) {
    this.form = this.createForm();
    effect(() => {
      const cat = this.category();
      const isOpen = this.isOpen();
      if (cat) {
        this.patchForm(cat);
      } else if (isOpen && !cat) {
        this.form.reset({ state: true, is_featured: false });
        this.imagePreviewUrl.set(null);
        this.imageDirty.set(false);
        this.failedImage.set(null);
      }
    });
  }

  private createForm(): FormGroup {
    return this.fb.group({
      name: [
        '',
        [
          Validators.required,
          Validators.minLength(2),
          Validators.maxLength(255),
        ],
      ],
      slug: ['', [Validators.maxLength(255)]],
      description: ['', [Validators.maxLength(1000)]],
      image_url: ['', [Validators.maxLength(500)]],
      state: [true],
      is_featured: [false],
      account_code: [null as string | null],
    });
  }

  private patchForm(category: ProductCategory): void {
    this.form.patchValue({
      name: category.name ?? '',
      slug: category.slug ?? '',
      description: category.description ?? '',
      // El control solo lleva la KEY de S3, nunca la URL firmada de display.
      // La firma puede superar maxLength(500) e invalidar el form (botón Guardar
      // deshabilitado). El preview usa la URL firmada; el control queda vacío
      // hasta que el usuario cambie la imagen (imageDirty).
      image_url: '',
      state: category.state ? category.state === 'active' : true,
      is_featured: !!category.is_featured,
      account_code: category.account_code ?? null,
    });
    this.imagePreviewUrl.set(category.image_url ?? null);
    this.imageDirty.set(false);
    this.failedImage.set(null);
  }

  getError(field: string): string {
    const control = this.form.get(field);
    if (control?.touched && control?.errors) {
      if (control.errors['required']) return 'Este campo es requerido';
      if (control.errors['minlength']) {
        const min = control.errors['minlength'].requiredLength;
        return `Mínimo ${min} caracteres`;
      }
      if (control.errors['maxlength']) {
        const max = control.errors['maxlength'].requiredLength;
        return `Máximo ${max} caracteres`;
      }
    }
    return '';
  }

  onCancel(): void {
    this.isImageSourceModalOpen.set(false);
    this.cancel.emit();
  }

  onSubmit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    const raw = this.form.getRawValue();
    const payload: CreateCategoryDto | UpdateCategoryDto = {
      name: (raw.name ?? '').trim(),
    };

    const slug = (raw.slug ?? '').trim();
    if (slug) payload.slug = slug;

    const description = (raw.description ?? '').trim();
    if (description) payload.description = description;

    // Solo enviar image_url cuando el usuario lo cambió en esta sesión.
    // Si no se tocó, se omite → backend preserva la imagen actual (update
    // ignora campos undefined). Si se quitó → '' limpia la imagen.
    if (this.imageDirty()) {
      payload.image_url = (raw.image_url ?? '').trim();
    }

    payload.state = raw.state ? 'active' : 'inactive';

    const nextFeatured = !!raw.is_featured;
    const currentFeatured = !!this.category()?.is_featured;
    if (nextFeatured || (this.category() && nextFeatured !== currentFeatured)) {
      payload.is_featured = nextFeatured;
    }

    // Vacía ⇒ null explícito: así editar puede quitar la cuenta y la
    // categoría vuelve al mapeo por defecto.
    const accountCode = (raw.account_code ?? '').trim();
    if (accountCode || this.category()?.account_code) {
      payload.account_code = accountCode || null;
    }

    this.save.emit(payload);
  }

  openImageSourceModal(): void {
    if (this.isUploadingImage()) return;
    this.isImageSourceModalOpen.set(true);
  }

  async onImagesAdded(images: string[]): Promise<void> {
    const dataUrl = images?.[0];
    if (!dataUrl) return;

    // Se ve al instante; mientras tanto se sube.
    const previous = this.imagePreviewUrl();
    this.imagePreviewUrl.set(dataUrl);
    this.failedImage.set(null);
    this.isUploadingImage.set(true);
    try {
      const file = dataUrlToFile(dataUrl, `category-image-${Date.now()}.jpg`);
      const result = await firstValueFrom(
        this.categoriesService
          .uploadCategoryImage(file)
          .pipe(takeUntilDestroyed(this.destroyRef)),
      );

      this.form.patchValue({ image_url: result.key });
      this.imageDirty.set(true);
      this.form.markAsDirty();
      this.toastService.success('Imagen cargada correctamente');
    } catch (error) {
      this.imagePreviewUrl.set(previous);
      this.failedImage.set(dataUrl);
      this.toastService.error(extractApiErrorMessage(error));
    } finally {
      this.isUploadingImage.set(false);
    }
  }

  retryImage(): void {
    const dataUrl = this.failedImage();
    if (dataUrl) void this.onImagesAdded([dataUrl]);
  }

  removeImage(): void {
    this.failedImage.set(null);
    this.form.patchValue({ image_url: '' });
    this.imagePreviewUrl.set(null);
    this.imageDirty.set(true);
    this.form.markAsDirty();
  }
}
