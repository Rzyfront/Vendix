import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  StickyHeaderComponent,
  ToastService,
} from '../../../../shared/components/index';
import type { BadgeVariant } from '../../../../shared/components/badge/badge.component';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { PartnerDocumentsService } from '../services/partner-documents.service';
import type { PartnerDocumentDetail } from '../interfaces/partner.interface';
import { formatCutoff } from '../merchants/merchant-status.util';
import { DIAN_STATUS_LABEL, DOCUMENT_TYPE_LABEL, uniqueCodeLabel } from './document-labels.util';

const DIAN_VARIANT: Record<string, BadgeVariant> = {
  pending: 'warning',
  accepted: 'success',
  rejected: 'error',
  error: 'error',
  not_applicable: 'neutral',
};

/** Detail of one document (S17): number, CUFE/CUDE, DIAN response, total, PDF and XML. */
@Component({
  selector: 'app-partner-document-detail-page',
  standalone: true,
  imports: [StickyHeaderComponent, CardComponent, BadgeComponent, ButtonComponent],
  template: `
    <div class="w-full">
      <app-sticky-header
        [title]="title()"
        [subtitle]="doc()?.store_name || ''"
        icon="file-text"
        [showBackButton]="true"
        backRoute="/admin/documents"
      />

      @if (loading() && !doc()) {
        <p class="p-4 text-sm text-text-secondary">Cargando documento…</p>
      }

      @if (doc(); as d) {
        <div class="grid gap-4 p-2 md:grid-cols-2 md:p-4">
          <app-card title="Documento">
            <dl class="grid grid-cols-1 gap-3 text-sm" data-testid="document-summary">
              <div><dt class="text-text-secondary">Número</dt><dd class="font-medium text-text-primary">{{ d.number || '—' }}</dd></div>
              <div><dt class="text-text-secondary">Tipo</dt><dd class="font-medium text-text-primary">{{ typeText() }}</dd></div>
              <div><dt class="text-text-secondary">Comercio</dt><dd class="font-medium text-text-primary">{{ d.store_name || '—' }}</dd></div>
              <div><dt class="text-text-secondary">Fecha de emisión</dt><dd class="font-medium text-text-primary">{{ issueText() }}</dd></div>
              <div><dt class="text-text-secondary">Cliente</dt><dd class="font-medium text-text-primary">{{ d.customer_name || '—' }}{{ d.customer_tax_id ? ' · ' + d.customer_tax_id : '' }}</dd></div>
              @if (d.related_document) {
                <div><dt class="text-text-secondary">Documento relacionado</dt><dd class="font-medium text-text-primary">{{ d.related_document.invoice_number || '#' + d.related_document.id }}</dd></div>
              }
              <div>
                <dt class="text-text-secondary">Total</dt>
                <dd class="text-lg font-bold text-text-primary" data-testid="document-total">{{ totalText() }}</dd>
              </div>
            </dl>
          </app-card>

          <app-card title="DIAN">
            <div class="space-y-3 text-sm" data-testid="document-dian">
              <div class="flex items-center justify-between gap-2">
                <span class="text-text-secondary">Estado</span>
                <app-badge [variant]="dianVariant()" size="sm">{{ dianText() }}</app-badge>
              </div>
              <div>
                <p class="text-text-secondary">{{ codeLabel() }}</p>
                <p class="break-all font-mono text-xs text-text-primary" data-testid="document-cufe">{{ d.cufe || '—' }}</p>
              </div>
              <div>
                <p class="text-text-secondary">Respuesta de la DIAN</p>
                <pre
                  class="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-border bg-background p-2 text-xs text-text-primary"
                  data-testid="document-dian-response"
                >{{ dianResponse() }}</pre>
              </div>
              <div class="flex flex-wrap gap-2">
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="!d.has_pdf"
                  [loading]="pdfLoading()"
                  data-testid="document-pdf"
                  (clicked)="openPdf()"
                >
                  PDF
                </app-button>
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="!d.has_xml"
                  [loading]="xmlLoading()"
                  data-testid="document-xml"
                  (clicked)="downloadXml()"
                >
                  XML
                </app-button>
              </div>
              @if (!d.has_pdf) {
                <p class="text-xs text-text-secondary">El PDF se genera cuando la DIAN acepta el documento.</p>
              }
            </div>
          </app-card>
        </div>
      }
    </div>
  `,
})
export class PartnerDocumentDetailPageComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly documents = inject(PartnerDocumentsService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly doc = signal<PartnerDocumentDetail | null>(null);
  readonly loading = signal(false);
  readonly pdfLoading = signal(false);
  readonly xmlLoading = signal(false);

  readonly title = computed(() => {
    const d = this.doc();
    return d ? `${this.typeText()} ${d.number ?? ''}`.trim() : 'Documento';
  });
  readonly typeText = computed(() => {
    const t = this.doc()?.invoice_type ?? '';
    return DOCUMENT_TYPE_LABEL[t] ?? t;
  });
  readonly codeLabel = computed(() => uniqueCodeLabel(this.doc()?.invoice_type ?? ''));
  readonly issueText = computed(() => formatCutoff(this.doc()?.issue_date));
  readonly totalText = computed(() => this.currency.format(this.doc()?.total_amount ?? 0));
  readonly dianText = computed(() => {
    const s = this.doc()?.dian_status ?? '';
    return DIAN_STATUS_LABEL[s] ?? s;
  });
  readonly dianVariant = computed<BadgeVariant>(() => DIAN_VARIANT[this.doc()?.dian_status ?? ''] ?? 'neutral');
  readonly dianResponse = computed(() => {
    const r = this.doc()?.dian_response;
    if (r === null || r === undefined) return 'Sin respuesta todavía.';
    return typeof r === 'string' ? r : JSON.stringify(r, null, 2);
  });

  private get id(): number {
    return Number(this.route.snapshot.paramMap.get('id'));
  }

  ngOnInit(): void {
    this.currency.loadCurrency();
    this.loading.set(true);
    this.documents
      .get(this.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.doc.set(res.data ?? null);
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.toast.error(err?.error?.message || 'No se pudo cargar el documento');
        },
      });
  }

  openPdf(): void {
    this.pdfLoading.set(true);
    this.documents
      .pdfUrl(this.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.pdfLoading.set(false);
          if (res.data?.url) window.open(res.data.url, '_blank', 'noopener');
        },
        error: (err) => {
          this.pdfLoading.set(false);
          this.toast.error(err?.error?.message || 'No se pudo abrir el PDF');
        },
      });
  }

  downloadXml(): void {
    this.xmlLoading.set(true);
    this.documents
      .xml(this.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          this.xmlLoading.set(false);
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${(this.doc()?.number || `documento-${this.id}`).replace(/[^A-Za-z0-9_-]/g, '')}.xml`;
          a.click();
          URL.revokeObjectURL(url);
        },
        error: () => {
          this.xmlLoading.set(false);
          this.toast.error('No se pudo descargar el XML');
        },
      });
  }
}
