import {
  Component,
  output,
  model,
  signal,
  computed,
  effect,
  inject,
  viewChild,
  ElementRef,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { startWith } from 'rxjs';

import {
  ModalComponent,
  ButtonComponent,
  InputComponent,
  SelectorComponent,
  TextareaComponent,
  IconComponent,
} from '../../../../../../../shared/components';
import {
  FormBuilder,
  FormGroup,
  Validators,
  ReactiveFormsModule,
} from '@angular/forms';
import {
  CreateTicketRequest,
  TicketCategory,
  TicketPriority,
} from '../../models/ticket.model';
import { compressImage } from '../../../../../../../shared/utils/compress-image';

@Component({
  selector: 'app-create-ticket-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    TextareaComponent,
    IconComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [canClose]="canCloseModal"
      (cancel)="onCancel()"
      [size]="'lg'"
      [title]="'Crear Nuevo Ticket'"
      subtitle="Describe tu problema y te ayudaremos lo antes posible"
    >
      <form [formGroup]="form" class="space-y-6">
        <!-- Title -->
        <app-input
          formControlName="title"
          label="Asunto *"
          placeholder="Describe brevemente tu problema..."
          [required]="true"
          [error]="getFieldError('title')"
          (blur)="onFieldBlur('title')"
          customLabelClass="mb-3"
        ></app-input>

        <!-- Category -->
        <app-selector
          formControlName="category"
          label="¿Qué tipo de problema tienes?"
          placeholder="Selecciona una categoría"
          [options]="categoryOptions"
          customLabelClass="mb-3"
        ></app-selector>

        <!-- Priority -->
        <app-selector
          formControlName="priority"
          label="¿Qué tan urgente es?"
          placeholder="Selecciona la prioridad"
          [options]="priorityOptions"
          customLabelClass="mb-3"
        ></app-selector>

        <!-- Description -->
        <app-textarea
          formControlName="description"
          label="Describe el problema *"
          placeholder="Cuéntanos más detalles sobre lo que está pasando..."
          [required]="true"
          [error]="getFieldError('description')"
          (blur)="onFieldBlur('description')"
          [rows]="6"
          customLabelClass="mb-3"
        ></app-textarea>

        <!-- Attachments -->
        <div>
          <label class="block text-sm font-semibold text-text-primary mb-2">
            Imagen (opcional)
          </label>
          <p class="text-xs text-text-secondary mb-3">
            Puedes adjuntar una captura de pantalla para ayudarnos a entender
            mejor el problema.
          </p>

          <!-- Upload area - only show if no image selected -->
          @if (selectedImages().length === 0) {
            <div
              class="border-2 border-dashed border-border rounded-xl p-6 text-center hover:border-primary hover:bg-primary/5 transition-all cursor-pointer"
              (dragover)="onDragOver($event)"
              (dragleave)="onDragLeave($event)"
              (drop)="onDrop($event)"
              (click)="triggerFileSelect()"
              [class.border-primary]="isDragging()"
              [class.bg-primary/5]="isDragging()"
            >
              <input
                type="file"
                accept="image/*"
                (change)="onFileSelected($event)"
                class="hidden"
                #fileInput
              />
              <div class="flex flex-col items-center justify-center">
                <app-icon
                  name="upload-cloud"
                  [size]="32"
                  class="text-gray-400 mb-2"
                  [class.text-primary]="isDragging()"
                ></app-icon>
                <p class="text-sm font-medium text-gray-700">
                  Arrastra una imagen aquí
                </p>
                <p class="text-xs text-gray-500 mt-1">
                  o haz clic para seleccionar
                </p>
              </div>
            </div>
          }

          <!-- Preview of selected image -->
          @if (selectedImages().length > 0) {
            <div class="mt-3">
              <div class="relative group inline-block">
                <img
                  [src]="selectedImages()[0].preview"
                  class="w-32 h-32 object-cover rounded-lg border border-border"
                />
                <button
                  type="button"
                  (click)="removeImage(0)"
                  class="absolute -top-2 -right-2 w-6 h-6 bg-red-500 text-white rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                >
                  ×
                </button>
              </div>
            </div>
          }

          @if (imageError()) {
            <p class="text-xs text-destructive mt-2" role="alert">
              {{ imageError() }}
            </p>
          }
        </div>
      </form>

      <!-- Footer -->
      <div slot="footer" class="flex justify-end gap-3">
        <app-button
          variant="ghost"
          [disabled]="loading()"
          (clicked)="onCancel()"
        >
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          [disabled]="isSubmitDisabled()"
          [loading]="loading()"
          (clicked)="onSubmit()"
        >
          Crear Ticket
        </app-button>
      </div>
    </app-modal>
  `,
})
export class CreateTicketModalComponent {
  private readonly fb = inject(FormBuilder);

  readonly isOpen = model<boolean>(false);
  readonly loading = model<boolean>(false);
  readonly closed = output<void>();
  readonly save = output<CreateTicketRequest>();

  private readonly defaultFormValues = {
    title: '',
    description: '',
    category: 'QUESTION',
    priority: 'P3',
  };

  readonly form: FormGroup = this.fb.group({
    title: [
      this.defaultFormValues.title,
      [
        Validators.required,
        Validators.minLength(3),
        Validators.maxLength(255),
      ],
    ],
    description: [
      this.defaultFormValues.description,
      [
        Validators.required,
        Validators.minLength(10),
        Validators.maxLength(5000),
      ],
    ],
    category: [this.defaultFormValues.category],
    priority: [this.defaultFormValues.priority],
  });

  private readonly formStatus = toSignal(
    this.form.statusChanges.pipe(startWith(this.form.status)),
    { initialValue: this.form.status },
  );

  readonly isReadingImage = signal(false);
  readonly imageError = signal('');

  readonly isSubmitDisabled = computed(
    () =>
      this.formStatus() !== 'VALID' || this.loading() || this.isReadingImage(),
  );

  readonly canCloseModal = (): boolean => !this.loading();

  categoryOptions = [
    { value: 'QUESTION', label: 'Duda' },
    { value: 'SERVICE_REQUEST', label: 'Solicitud' },
    { value: 'INCIDENT', label: 'Incidente' },
    { value: 'PROBLEM', label: 'Problema' },
    { value: 'CHANGE', label: 'Cambio' },
  ];

  priorityOptions = [
    { value: 'P4', label: 'P4 - Baja' },
    { value: 'P3', label: 'P3 - Normal' },
    { value: 'P2', label: 'P2 - Alta' },
    { value: 'P1', label: 'P1 - Urgente' },
    { value: 'P0', label: 'P0 - Crítica' },
  ];

  readonly selectedImages = signal<
    Array<{ file: File; preview: string; base64: string }>
  >([]);
  readonly isDragging = signal(false);
  readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');

  private wasOpen = false;
  private imageReadVersion = 0;

  constructor() {
    effect(() => {
      const open = this.isOpen();
      if (this.wasOpen && !open) {
        this.resetForm();
      }
      this.wasOpen = open;
    });
  }

  onCancel() {
    if (this.loading()) {
      return;
    }
    this.isOpen.set(false);
    this.closed.emit();
    this.resetForm();
  }

  onSubmit() {
    if (this.loading() || this.isReadingImage()) {
      return;
    }

    if (this.form.valid) {
      const value = this.form.value;
      const request: CreateTicketRequest = {
        title: value.title,
        description: value.description,
        category: (value.category as TicketCategory) || undefined,
        priority: value.priority as TicketPriority,
      };

      const images = this.selectedImages();
      if (images.length > 0) {
        request.attachments = images.map((img) => ({
          base64_data: img.base64,
          file_name: img.file.name,
          mime_type: img.file.type,
        }));
      }

      this.save.emit(request);
    } else {
      this.form.markAllAsTouched();
    }
  }

  onFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      void this.readImageFile(input.files[0]);
    }
    // Clear input value to allow selecting the same file again
    input.value = '';
  }

  removeImage(index: number) {
    this.imageReadVersion++;
    this.isReadingImage.set(false);
    this.selectedImages.update((images) =>
      images.filter((_, i) => i !== index),
    );
  }

  triggerFileSelect() {
    this.fileInput()?.nativeElement.click();
  }

  onDragOver(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(true);
  }

  onDragLeave(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);
  }

  onDrop(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);

    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      void this.readImageFile(files[0]);
    }
  }

  private async readImageFile(original: File) {
    if (!original.type.startsWith('image/')) {
      this.imageError.set(
        'Solo puedes adjuntar imágenes. El archivo no se agregó.',
      );
      return;
    }

    this.imageError.set('');

    const readVersion = ++this.imageReadVersion;
    this.isReadingImage.set(true);

    // Una foto de celular viaja dentro de la solicitud: se aligera antes.
    const file = await compressImage(original, 'photo');
    // La persona ya eligió otra, la quitó o cerró la ventana.
    if (readVersion !== this.imageReadVersion || !this.isOpen()) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      if (readVersion !== this.imageReadVersion || !this.isOpen()) {
        return;
      }
      const dataUrl = (e.target as FileReader).result as string;
      const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
      // Replace any existing image with the new one
      this.selectedImages.set([
        {
          file,
          preview: dataUrl,
          base64,
        },
      ]);
      this.isReadingImage.set(false);
    };
    reader.onerror = () => {
      if (readVersion === this.imageReadVersion) {
        this.isReadingImage.set(false);
        this.imageError.set(
          'No se pudo leer la imagen. Intenta de nuevo o elige otra.',
        );
      }
    };
    reader.onabort = () => {
      if (readVersion === this.imageReadVersion) {
        this.isReadingImage.set(false);
      }
    };
    reader.readAsDataURL(file);
  }

  private resetForm() {
    this.imageReadVersion++;
    this.isReadingImage.set(false);
    this.imageError.set('');
    this.form.reset(this.defaultFormValues);
    this.selectedImages.set([]);
    this.isDragging.set(false);
  }

  getFieldError(field: string): string {
    const control = this.form.get(field);
    if (control?.touched && control?.errors) {
      if (control.errors['required']) return 'Este campo es requerido';
      if (control.errors['minlength'])
        return `Mínimo ${control.errors['minlength'].requiredLength} caracteres`;
      if (control.errors['maxlength'])
        return `Máximo ${control.errors['maxlength'].requiredLength} caracteres`;
    }
    return '';
  }

  onFieldBlur(field: string) {
    this.form.get(field)?.markAsTouched();
  }
}
