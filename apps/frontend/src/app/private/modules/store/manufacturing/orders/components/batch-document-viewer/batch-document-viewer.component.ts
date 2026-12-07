import {
  Component,
  DestroyRef,
  ElementRef,
  OnDestroy,
  OnInit,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
} from '../../../../../../../shared/components/index';
import { ManufacturingOrdersService } from '../../../services';

/**
 * QUI-1011 — shows the batch record (documentación del lote) PDF of one
 * production order, ready to print or download. Print and download use the
 * same PDF, so both carry the same information. Mounted with `@if` by the
 * parent: it loads on init and emits `closed` when the modal closes.
 */
@Component({
  selector: 'app-batch-document-viewer',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, IconComponent],
  template: `
    <app-modal
      [(isOpen)]="open"
      size="xl"
      title="Documentación del lote"
      [subtitle]="orderNumber() ?? ''"
      (closed)="closed.emit()"
    >
      <div class="h-[70vh]">
        @if (loading()) {
          <div class="flex h-full items-center justify-center text-text-secondary">
            Generando documento...
          </div>
        } @else if (pdfUrl()) {
          <iframe
            #pdfIframe
            [src]="pdfUrl()"
            title="Documentación del lote"
            class="h-full w-full rounded-md border border-[var(--color-border)]"
          ></iframe>
        } @else if (error()) {
          <div
            class="flex h-full items-center justify-center text-[var(--color-destructive)]"
            data-testid="batch-document-error"
          >
            {{ error() }}
          </div>
        }
      </div>

      <div slot="footer" class="flex flex-col-reverse md:flex-row md:justify-end gap-2">
        <app-button variant="outline" (clicked)="open.set(false)">Cerrar</app-button>
        <app-button
          variant="outline"
          [disabled]="!pdfUrl()"
          (clicked)="download()"
          data-testid="batch-document-download"
        >
          <app-icon name="download" [size]="16" slot="icon" />
          Descargar PDF
        </app-button>
        <app-button
          variant="primary"
          [disabled]="!pdfUrl()"
          (clicked)="print()"
          data-testid="batch-document-print"
        >
          <app-icon name="printer" [size]="16" slot="icon" />
          Imprimir
        </app-button>
      </div>
    </app-modal>
  `,
})
export class BatchDocumentViewerComponent implements OnInit, OnDestroy {
  readonly orderId = input.required<number>();
  readonly orderNumber = input<string | null>(null);
  readonly closed = output<void>();

  readonly pdfIframe = viewChild<ElementRef<HTMLIFrameElement>>('pdfIframe');

  private readonly service = inject(ManufacturingOrdersService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly destroyRef = inject(DestroyRef);

  readonly open = signal(true);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly pdfUrl = signal<SafeResourceUrl | null>(null);

  private blobUrl: string | null = null;

  ngOnInit(): void {
    // Signal inputs are bound after construction: read `orderId` here.
    this.service
      .getBatchDocument(this.orderId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          this.revoke();
          this.blobUrl = URL.createObjectURL(blob);
          this.pdfUrl.set(this.sanitizer.bypassSecurityTrustResourceUrl(this.blobUrl));
          this.loading.set(false);
        },
        error: (e) => {
          this.error.set(typeof e === 'string' ? e : 'No se pudo generar el documento');
          this.loading.set(false);
        },
      });
  }

  print(): void {
    const frame = this.pdfIframe()?.nativeElement;
    try {
      frame?.contentWindow?.focus();
      frame?.contentWindow?.print();
    } catch {
      // Some browsers block printing a PDF viewer frame: open it in a tab instead.
      if (this.blobUrl) window.open(this.blobUrl, '_blank');
    }
  }

  download(): void {
    if (!this.blobUrl) return;
    const link = document.createElement('a');
    link.href = this.blobUrl;
    link.download = `documentacion-lote-${this.orderNumber() || this.orderId()}.pdf`;
    link.click();
  }

  ngOnDestroy(): void {
    this.revoke();
  }

  private revoke(): void {
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
  }
}
