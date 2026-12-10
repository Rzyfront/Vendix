import { ChangeDetectionStrategy, Component } from '@angular/core';

/**
 * QUI-1200 (r2 N3) · Upload bar of the print gallery: one sliding segment
 * while an image goes up (the request reports no progress), shared by the
 * gallery and the «Imagen» panel so both look and read the same. With reduced
 * motion it stays as a full, still bar.
 */
@Component({
  selector: 'app-print-upload-progress',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="h-1 w-full overflow-hidden rounded-full bg-surface-secondary"
      role="progressbar"
      aria-label="Subiendo imagen"
      aria-busy="true"
      data-testid="print-image-upload-progress"
    >
      <div class="vx-upload-bar h-full w-1/3 rounded-full bg-primary"></div>
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
      }
      .vx-upload-bar {
        animation: vx-upload-slide 1.1s ease-in-out infinite;
      }
      @keyframes vx-upload-slide {
        from {
          transform: translateX(-100%);
        }
        to {
          transform: translateX(300%);
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .vx-upload-bar {
          animation: none;
          width: 100%;
        }
      }
    `,
  ],
})
export class PrintUploadProgressComponent {}
