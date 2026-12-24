import { Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  ButtonComponent,
  CardComponent,
  IconComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import {
  describeFile,
  describeValidity,
  OfficialReferenceDocument,
} from '../../../../../../shared/official-fiscal/official-fiscal.model';
import { StoreOfficialFiscalService } from '../../../../../../shared/official-fiscal/store-official-fiscal.service';

/**
 * QUI-1208 — documentos que Vendix publica (decretos, resoluciones, tablas).
 * Si no hay ninguno publicado no ocupa espacio en la pantalla.
 */
@Component({
  selector: 'app-reference-documents-card',
  standalone: true,
  imports: [ButtonComponent, CardComponent, IconComponent],
  template: `
    @if (failed()) {
      <p class="mt-4 px-2 text-sm text-text-secondary" role="status">
        No se pudieron cargar los documentos de referencia.
        <button type="button" class="font-medium text-primary hover:underline" (click)="load()">
          Reintentar
        </button>
      </p>
    }
    @if (documents().length > 0) {
      <app-card class="block mt-4" [padding]="false" overflow="visible">
        <div class="p-3 md:px-6 md:py-4 border-b border-border">
          <h3 class="text-lg font-semibold text-text-primary">Documentos de referencia</h3>
          <p class="text-xs text-text-secondary mt-0.5">
            Normas y tablas publicadas por Vendix. Son de consulta: no cambian tus impuestos.
          </p>
        </div>
        <ul class="divide-y divide-border">
          @for (document of documents(); track document.id) {
            <li class="flex items-center gap-3 p-3 md:px-6">
              <app-icon name="file-text" [size]="20" class="shrink-0 text-text-secondary"></app-icon>
              <div class="min-w-0 flex-1">
                <p class="text-sm font-medium text-text-primary break-words">{{ document.title }}</p>
                <p class="text-xs text-text-secondary">
                  {{ document.source }} · {{ document.year }} · {{ validity(document) }} · {{ file(document) }}
                </p>
              </div>
              <app-button
                variant="outline"
                size="sm"
                [ariaLabel]="'Descargar ' + document.title"
                [loading]="downloadingId() === document.id"
                [disabled]="downloadingId() !== null"
                (clicked)="download(document)"
              >
                <app-icon name="download" [size]="16" slot="icon"></app-icon>
                Descargar
              </app-button>
            </li>
          }
        </ul>
      </app-card>
    }
  `,
})
export class ReferenceDocumentsCardComponent {
  private readonly api = inject(StoreOfficialFiscalService);
  private readonly errors = inject(ApiErrorService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly documents = signal<OfficialReferenceDocument[]>([]);
  readonly failed = signal(false);
  readonly downloadingId = signal<number | null>(null);
  readonly validity = describeValidity;
  readonly file = describeFile;

  constructor() {
    this.load();
  }

  load(): void {
    this.failed.set(false);
    this.api
      .getDocuments()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (documents) => this.documents.set(documents),
        error: () => this.failed.set(true),
      });
  }

  download(document: OfficialReferenceDocument): void {
    this.downloadingId.set(document.id);
    this.api
      .getDownload(document.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ url }) => {
          this.downloadingId.set(null);
          window.open(url, '_blank', 'noopener');
        },
        error: (err) => {
          this.downloadingId.set(null);
          this.toast.error(this.errors.humanize(err, 'No se pudo descargar el documento.'));
        },
      });
  }
}
