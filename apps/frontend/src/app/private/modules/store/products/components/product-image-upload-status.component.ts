import { Component, computed, inject, input } from '@angular/core';
import { IconComponent } from '../../../../../shared/components';
import { ProductImageUploads } from '../services/product-image-uploads.service';

/** Aviso sobre una foto que se está subiendo, o que no subió y se puede reintentar. */
@Component({
  selector: 'app-product-image-upload-status',
  standalone: true,
  imports: [IconComponent],
  template: `
    @switch (status()) {
      @case ('uploading') {
        <span
          class="absolute inset-x-0 bottom-0 z-10 flex items-center justify-center gap-1 bg-black/50 px-1 py-0.5 text-[10px] font-medium text-white pointer-events-none"
          role="status"
          aria-label="Subiendo foto"
        >
          <app-icon name="loader-2" size="12" [spin]="true"></app-icon>
          @if (!compact()) {
            <span>Subiendo…</span>
          }
        </span>
      }
      @case ('failed') {
        <button
          type="button"
          class="absolute inset-x-0 bottom-0 z-10 flex items-center justify-center gap-1 bg-black/70 px-1 py-0.5 text-[10px] font-semibold text-white"
          aria-label="La foto no subió. Reintentar"
          title="La foto no subió. Reintentar"
          (click)="retry($event)"
        >
          <app-icon name="refresh-cw" size="12"></app-icon>
          @if (!compact()) {
            <span>No subió. Reintentar</span>
          }
        </button>
      }
    }
  `,
})
export class ProductImageUploadStatusComponent {
  private readonly uploads = inject(ProductImageUploads);

  readonly image = input<string | null | undefined>(null);
  /** En miniaturas solo cabe el icono. */
  readonly compact = input(false);

  readonly status = computed(() => this.uploads.status(this.image()));

  retry(event: Event): void {
    event.stopPropagation();
    this.uploads.retry(this.image() ?? '');
  }
}
