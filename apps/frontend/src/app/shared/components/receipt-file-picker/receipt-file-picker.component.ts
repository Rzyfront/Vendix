import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  model,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import { compressReceiptImage } from '../../utils/compress-receipt-image';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';

const ACCEPT =
  'image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.pdf';
const TYPE_ERROR = 'Usa una foto (JPG, PNG, WEBP, HEIC) o un PDF.';
const EMPTY_ERROR = 'El archivo está vacío. Elige otro.';

const isPdf = (file: File): boolean => file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
const isImage = (file: File): boolean =>
  file.type.startsWith('image/') || /\.(jpe?g|png|webp|hei[cf])$/i.test(file.name);

/**
 * QUI-1519 — elige la foto o el PDF de un comprobante y lo muestra, sin subirlo:
 * lo envía quien arma el aviso. El servidor vuelve a revisar el archivo.
 */
@Component({
  selector: 'app-receipt-file-picker',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (file(); as chosen) {
      <div class="flex items-center gap-3 rounded-2xl border border-border bg-surface p-2" data-testid="receipt-chosen">
        @if (preview(); as url) {
          <img [src]="url" alt="Vista previa del comprobante" class="h-14 w-14 shrink-0 rounded-xl object-cover" (error)="previewFailed.set(true)" />
        } @else {
          <span class="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary-on-tint">
            <app-icon name="file-text" [size]="22" />
          </span>
        }
        <div class="min-w-0 flex-1">
          <p class="text-sm font-semibold text-text-primary" role="status">Comprobante listo</p>
          <p class="truncate text-xs text-text-secondary">{{ chosen.name }}</p>
        </div>
        <app-button variant="ghost" size="sm" [disabled]="disabled()" (clicked)="pickFile()">Cambiar</app-button>
      </div>
    } @else {
      <div class="grid grid-cols-2 gap-2">
        <app-button
          variant="outline"
          size="md"
          [fullWidth]="true"
          [disabled]="disabled() || reading()"
          [loading]="reading()"
          (clicked)="pickCamera()"
        >
          <app-icon slot="icon" name="camera" [size]="16" />
          Tomar foto
        </app-button>
        <app-button variant="outline" size="md" [fullWidth]="true" [disabled]="disabled() || reading()" (clicked)="pickFile()">
          <app-icon slot="icon" name="upload" [size]="16" />
          Subir archivo
        </app-button>
      </div>
    }
    <input #camera type="file" class="hidden" accept="image/*" capture="environment" data-testid="receipt-camera-input" (change)="onSelected($event)" />
    <input #picker type="file" class="hidden" [accept]="accept" data-testid="receipt-file-input" (change)="onSelected($event)" />
    @if (error(); as message) {
      <p class="mt-2 text-xs font-medium text-error" role="alert">{{ message }}</p>
    }
  `,
})
export class ReceiptFilePickerComponent {
  readonly file = model<File | null>(null);
  readonly disabled = input(false);
  readonly maxMb = input(10);
  /** Reduce la foto antes de enviarla: el comensal suele estar con datos móviles. */
  readonly compress = input(false);

  protected readonly accept = ACCEPT;
  protected readonly reading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly previewFailed = signal(false);
  private readonly objectUrl = signal<string | null>(null);
  /** Un HEIC no se pinta en todos los navegadores: queda el ícono del archivo. */
  protected readonly preview = computed(() => (this.previewFailed() ? null : this.objectUrl()));

  private readonly camera = viewChild<ElementRef<HTMLInputElement>>('camera');
  private readonly picker = viewChild<ElementRef<HTMLInputElement>>('picker');

  constructor() {
    effect(() => {
      const file = this.file();
      untracked(() => {
        this.release();
        this.previewFailed.set(false);
        if (file && !isPdf(file)) this.objectUrl.set(URL.createObjectURL(file));
      });
    });
    inject(DestroyRef).onDestroy(() => this.release());
  }

  pickCamera(): void {
    this.camera()?.nativeElement.click();
  }

  pickFile(): void {
    this.picker()?.nativeElement.click();
  }

  onSelected(event: Event): void {
    const target = event.target as HTMLInputElement;
    const file = target.files?.[0];
    // Elegir el mismo archivo otra vez también debe avisar.
    target.value = '';
    if (file) void this.choose(file);
  }

  async choose(original: File): Promise<void> {
    if (this.reading() || this.disabled()) return;
    this.error.set(null);
    if (!original.size) return this.error.set(EMPTY_ERROR);
    if (!isPdf(original) && !isImage(original)) return this.error.set(TYPE_ERROR);
    let file = original;
    if (this.compress()) {
      this.reading.set(true);
      try {
        file = await compressReceiptImage(original);
      } catch {
        return this.error.set('No pudimos leer la imagen. Intenta con otra o con una captura de pantalla.');
      } finally {
        this.reading.set(false);
      }
    }
    if (file.size > this.maxMb() * 1024 * 1024) {
      return this.error.set(`El comprobante supera los ${this.maxMb()} MB. Toma otra foto o elige un archivo más liviano.`);
    }
    this.file.set(file);
  }

  private release(): void {
    const url = this.objectUrl();
    if (url) URL.revokeObjectURL(url);
    this.objectUrl.set(null);
  }
}
