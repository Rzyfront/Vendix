import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { ButtonComponent, IconComponent } from '../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { downloadBlob } from '../../../../../../shared/utils/download-blob.util';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  AiTopup,
  AiTopupDocument,
  AiTopupService,
  aiTopupMethodLabel,
  formatAiTokens,
} from '../../services/ai-topup.service';

const PAGE_SIZE = 10;

/** QUI-1475 — date, size, price, way to pay, what is left and expiry of each top-up. */
@Component({
  selector: 'app-ai-topup-history',
  standalone: true,
  imports: [ButtonComponent, IconComponent, CurrencyPipe, PanelDatePipe],
  template: `
    @if (error(); as message) {
      <div class="flex flex-col items-center text-center gap-3 py-6">
        <p class="text-sm text-text-secondary" role="alert">{{ message }}</p>
        <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
      </div>
    } @else if (loaded() && items().length === 0) {
      <div class="flex flex-col items-center text-center gap-2 py-6">
        <app-icon name="history" [size]="28" class="text-text-secondary"></app-icon>
        <p class="text-sm text-text-secondary">Todavía no has hecho recargas de IA.</p>
      </div>
    }
    <ul class="flex flex-col gap-2">
      @for (t of items(); track t.id) {
        <li class="rounded-xl border border-border bg-surface p-3 flex flex-col gap-1">
          <div class="flex items-baseline justify-between gap-3">
            <span class="text-sm font-semibold text-text-primary">{{ tokens(t.tokens_purchased) }} tokens</span>
            <span class="text-sm font-semibold text-text-primary">{{ t.amount | currency: 0 }}</span>
          </div>
          <div class="flex flex-wrap justify-between gap-x-3 text-xs text-text-secondary">
            <span>{{ t.purchased_at ?? t.created_at | panelDate: 'd MMM y, h:mm a' }}</span>
            <span>{{ method(t) }}</span>
          </div>
          <div class="flex flex-wrap justify-between gap-x-3 text-xs text-text-secondary">
            <span>{{ leftLabel(t) }}</span>
            @if (t.state === 'paid' && t.expires_at) {
              <span>{{ t.expired ? 'Venció' : 'Vence' }} el {{ t.expires_at | panelDate: 'd MMM y, h:mm a' }}</span>
            }
          </div>
          @if (t.invoice; as invoice) {
            <div class="flex flex-wrap items-center justify-between gap-x-3 text-xs text-text-secondary">
              @if (invoice.number; as number) {
                <span>Factura {{ number }}</span>
                <app-button
                  variant="ghost"
                  size="sm"
                  [loading]="downloading() === t.id + '-invoice'"
                  [disabled]="downloading() !== null"
                  [ariaLabel]="'Descargar la factura ' + number"
                  (clicked)="download(t, 'invoice', number)"
                >
                  Descargar
                </app-button>
              } @else {
                <span>Factura en proceso</span>
              }
            </div>
            @if (invoice.credit_note_number; as number) {
              <div class="flex flex-wrap items-center justify-between gap-x-3 text-xs text-text-secondary">
                <span>Nota crédito {{ number }}</span>
                <app-button
                  variant="ghost"
                  size="sm"
                  [loading]="downloading() === t.id + '-credit_note'"
                  [disabled]="downloading() !== null"
                  [ariaLabel]="'Descargar la nota crédito ' + number"
                  (clicked)="download(t, 'credit_note', number)"
                >
                  Descargar
                </app-button>
              </div>
            }
          }
        </li>
      }
    </ul>
    @if (loading()) {
      <p class="text-xs text-text-secondary text-center py-3" role="status">Cargando recargas…</p>
    } @else if (hasMore() && !error()) {
      <div class="flex justify-center pt-3">
        <app-button variant="ghost" size="sm" (clicked)="load()">Ver más</app-button>
      </div>
    }
  `,
  styles: [':host { display: block; }'],
})
export class AiTopupHistoryComponent {
  private readonly topups = inject(AiTopupService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly items = signal<AiTopup[]>([]);
  readonly loading = signal(false);
  readonly loaded = signal(false);
  readonly error = signal<string | null>(null);
  /** `<top-up>-<document>` being downloaded. */
  readonly downloading = signal<string | null>(null);
  private readonly total = signal(0);
  private page = 1;

  readonly hasMore = computed(() => this.items().length < this.total());

  constructor() {
    this.load();
  }

  load(): void {
    if (this.loading()) return;
    this.loading.set(true);
    this.error.set(null);
    this.topups
      .getHistory(this.page, PAGE_SIZE)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const known = new Set(this.items().map((t) => t.id));
          this.items.update((list) => [...list, ...res.data.filter((t) => !known.has(t.id))]);
          this.total.set(res.meta.total);
          this.page += 1;
          this.loading.set(false);
          this.loaded.set(true);
        },
        error: (err) => {
          this.error.set(extractApiErrorMessage(err));
          this.loading.set(false);
        },
      });
  }

  download(topup: AiTopup, document: AiTopupDocument, number: string): void {
    if (this.downloading()) return;
    this.downloading.set(`${topup.id}-${document}`);
    this.topups
      .downloadDocument(topup.id, document)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (pdf) => {
          this.downloading.set(null);
          downloadBlob(pdf, `${number}.pdf`);
        },
        error: () => {
          this.downloading.set(null);
          this.toast.error('No pudimos descargar el documento. Intenta de nuevo.');
        },
      });
  }

  tokens(value: number): string {
    return formatAiTokens(value);
  }

  method(topup: AiTopup): string {
    return aiTopupMethodLabel(topup);
  }

  leftLabel(topup: AiTopup): string {
    if (topup.state === 'pending') {
      // The history does not ask the bank: the person may have just paid.
      return topup.awaiting_payment ? 'Pago sin confirmar' : 'Pago en confirmación';
    }
    if (topup.state === 'reversed') return 'Pago devuelto: lo que quedaba ya no cuenta';
    if (topup.expired) {
      const unused = topup.tokens_purchased - topup.tokens_used;
      return unused > 0
        ? `Vencida: quedaron ${formatAiTokens(unused)} sin usar`
        : 'Usada por completo';
    }
    return topup.tokens_remaining > 0
      ? `Te quedan ${formatAiTokens(topup.tokens_remaining)}`
      : 'Usada por completo';
  }
}
