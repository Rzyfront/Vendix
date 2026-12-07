import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import { IconComponent } from '../icon/icon.component';
import { PrintDialogDetectorService } from '../../services/print/print-dialog-detector.service';
import { DirectPrintGuideModalComponent } from './direct-print-guide-modal.component';

/**
 * Notice shown where the cashier prints (QUI-951): once this device was seen
 * printing through the browser dialog, it links to the direct-printing guide.
 * Hidden on devices that already print directly, on devices never measured,
 * and on this device after "No volver a mostrar". Unless the device already
 * prints directly, a discreet link to the guide always stays in its place.
 */
@Component({
  selector: 'app-direct-print-notice',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, DirectPrintGuideModalComponent],
  template: `
    @if (detector.showDialogWarning()) {
      <div
        class="flex items-start gap-2 p-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs text-text-primary"
        role="status"
        data-testid="direct-print-notice"
      >
        <app-icon name="printer" [size]="14" class="shrink-0 mt-0.5"></app-icon>
        <p class="flex-1">
          Esta caja muestra el cuadro de impresión y ahí se pueden cambiar márgenes o escala.
          <button
            type="button"
            class="font-semibold underline"
            (click)="guideOpen.set(true)"
            data-testid="direct-print-notice-open"
          >
            Imprimir directo
          </button>
        </p>
        <button
          type="button"
          class="shrink-0 text-text-secondary hover:text-text-primary"
          title="No volver a mostrar en este equipo"
          aria-label="No volver a mostrar en este equipo"
          (click)="detector.dismissDialogWarning()"
          data-testid="direct-print-notice-dismiss"
        >
          <app-icon name="x" [size]="14"></app-icon>
        </button>
      </div>
    } @else if (detector.mode() !== 'direct') {
      <button
        type="button"
        class="inline-flex items-center gap-1.5 text-xs text-text-secondary hover:text-text-primary underline"
        (click)="guideOpen.set(true)"
        data-testid="direct-print-guide-link"
      >
        <app-icon name="printer" [size]="12"></app-icon>
        Imprimir sin el cuadro de impresión
      </button>
    }

    @if (guideOpen()) {
      <app-direct-print-guide-modal [(isOpen)]="guideOpen"></app-direct-print-guide-modal>
    }
  `,
})
export class DirectPrintNoticeComponent {
  readonly detector = inject(PrintDialogDetectorService);
  readonly guideOpen = signal(false);
}
