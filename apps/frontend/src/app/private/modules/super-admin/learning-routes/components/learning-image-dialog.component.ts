import { ChangeDetectionStrategy, Component, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { LearningRoutesAdminService } from '../../../../../shared/learning-routes/learning-routes-admin.service';
import { LEARNING_LIMITS } from '../../../../../shared/learning-routes/learning-routes.contract';
import { FIELD_CLASS, LABEL_CLASS, valueOf } from './learning-field';

export interface PickedImage {
  key: string;
  url: string | null;
  alt: string;
}

const TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const MAX_BYTES = 10 * 1024 * 1024;

/** Sube una imagen, pide qué muestra y la entrega. */
@Component({
  selector: 'app-learning-image-dialog',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [isOpen]="isOpen()" (isOpenChange)="isOpen.set($event)" [title]="title()" size="md">
      <div class="flex flex-col gap-4">
        <label
          class="flex min-h-40 cursor-pointer flex-col items-center justify-center gap-2 overflow-hidden rounded-2xl border border-dashed border-primary/25 bg-primary/5 p-4 text-center text-sm text-text-primary transition-colors focus-within:ring-2 focus-within:ring-primary hover:bg-primary/10"
          (dragover)="$event.preventDefault()"
          (drop)="onDrop($event)"
        >
          @if (uploading()) {
            <app-icon name="loader-2" [size]="24" [spin]="true" />
            <span role="status">Subiendo la imagen…</span>
          } @else if (image()?.url; as url) {
            <img class="max-h-60 rounded-xl object-contain" [src]="url" alt="" />
            <span class="text-xs font-semibold text-primary-on-tint">Cambiar</span>
          } @else {
            <app-icon name="upload" [size]="24" class="text-primary" />
            <span class="font-semibold">Escoge una imagen o suéltala aquí</span>
            <span class="text-xs">JPG, PNG, WebP o GIF, hasta 10 MB</span>
          }
          <input #file type="file" class="sr-only" accept="image/jpeg,image/png,image/webp,image/gif" data-testid="image-file" [disabled]="uploading()" (change)="upload(file.files?.[0]); file.value = ''" />
        </label>
        @if (error()) {
          <p class="text-sm text-error" role="alert">{{ error() }}</p>
        }
        @if (withAlt()) {
          <label class="block">
            <span [class]="label">Qué muestra la imagen</span>
            <input type="text" [class]="field" placeholder="Ej.: Un mesero sirve un plato" [maxLength]="maxAlt" [value]="alt()" (input)="alt.set(value($event))" />
            <span class="mt-1 block text-xs text-text-primary">La oyen quienes no pueden verla.</span>
          </label>
        }
      </div>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button variant="primary" data-testid="image-use" [disabled]="!image() || uploading()" (clicked)="use()">Usar imagen</app-button>
      </div>
    </app-modal>
  `,
})
export class LearningImageDialogComponent {
  private readonly api = inject(LearningRoutesAdminService);
  readonly isOpen = model(false);
  readonly title = input('Imagen');
  readonly withAlt = input(true);
  readonly initialAlt = input('');
  readonly picked = output<PickedImage>();

  protected readonly label = LABEL_CLASS;
  protected readonly field = FIELD_CLASS;
  protected readonly maxAlt = LEARNING_LIMITS.image_alt;
  protected readonly value = valueOf;
  protected readonly uploading = signal(false);
  protected readonly error = signal('');
  protected readonly image = signal<{ key: string; url: string | null } | null>(null);
  protected readonly alt = signal('');
  /** Una subida de una ventana ya cerrada no llega a la siguiente. */
  private turn = 0;

  constructor() {
    effect(() => {
      const open = this.isOpen();
      untracked(() => {
        this.turn++;
        this.uploading.set(false);
        if (!open) return;
        this.image.set(null);
        this.error.set('');
        this.alt.set(this.initialAlt());
      });
    });
  }

  protected onDrop(event: DragEvent): void {
    event.preventDefault();
    void this.upload(event.dataTransfer?.files?.[0]);
  }

  protected async upload(file: File | undefined): Promise<void> {
    if (!file || this.uploading()) return;
    if (!TYPES.includes(file.type) || file.size > MAX_BYTES) {
      this.error.set('Usa una imagen JPG, PNG, WebP o GIF de hasta 10 MB.');
      return;
    }
    const turn = ++this.turn;
    this.error.set('');
    this.uploading.set(true);
    try {
      const image = await firstValueFrom(this.api.uploadImage(file));
      if (turn === this.turn) this.image.set(image);
    } catch (error) {
      if (turn === this.turn) this.error.set(parseApiError(error).userMessage);
    } finally {
      if (turn === this.turn) this.uploading.set(false);
    }
  }

  protected use(): void {
    const image = this.image();
    if (!image) return;
    this.picked.emit({ ...image, alt: this.alt().trim() });
    this.isOpen.set(false);
  }
}
