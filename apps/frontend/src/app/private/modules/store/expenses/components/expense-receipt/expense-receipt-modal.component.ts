import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  signal,
  untracked,
} from '@angular/core';
import { Subscription } from 'rxjs';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ReceiptViewerComponent } from '../../../payment-center/components/receipt-viewer/receipt-viewer.component';
import { ExpenseReceipt } from '../../interfaces/expense.interface';
import { ExpensesService } from '../../services/expenses.service';
import { describeReceiptError } from './expense-receipt-error.util';

/**
 * QUI-1369 — el comprobante de un gasto dentro de Vendix: imagen con zoom, PDF
 * por páginas (como imagen, para que también se vea en celular y tableta),
 * descargar, y aviso con reintento si no carga. Pide un enlace nuevo cada vez
 * que se abre: los enlaces son privados y vencen en minutos.
 */
@Component({
  selector: 'vendix-expense-receipt-modal',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ModalComponent, ReceiptViewerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      title="Comprobante del gasto"
      [subtitle]="receipt()?.name ?? ''"
      size="md"
      [fullScreenOnMobile]="true"
    >
      @if (pageCount() > 1) {
        <div class="mb-3 flex items-center justify-center gap-3" data-testid="receipt-pages">
          <app-button
            variant="outline"
            size="sm"
            ariaLabel="Página anterior"
            [disabled]="page() <= 1 || loading()"
            (clicked)="goTo(page() - 1)"
          >
            Anterior
          </app-button>
          <span class="text-sm font-semibold text-text-primary tabular-nums" aria-live="polite">
            Página {{ page() }} de {{ pageCount() }}
          </span>
          <app-button
            variant="outline"
            size="sm"
            ariaLabel="Página siguiente"
            [disabled]="page() >= pageCount() || loading()"
            (clicked)="goTo(page() + 1)"
          >
            Siguiente
          </app-button>
        </div>
      }

      @if (error(); as failure) {
        <div
          class="min-h-64 flex flex-col items-center justify-center gap-3 p-6 text-center"
          role="alert"
          data-testid="receipt-error"
        >
          <app-icon name="alert-triangle" [size]="32" class="text-warning" />
          <p class="text-sm font-semibold text-text-primary">{{ failure.message }}</p>
          @if (failure.retryable) {
            <app-button variant="outline" size="sm" (clicked)="retry()">Reintentar</app-button>
          }
        </div>
      } @else if (loading()) {
        <div
          class="min-h-64 flex flex-col items-center justify-center gap-3 text-text-secondary"
          role="status"
        >
          <span
            class="h-8 w-8 rounded-full border-2 border-border border-t-primary motion-safe:animate-spin"
          ></span>
          <p class="text-sm">Cargando comprobante…</p>
        </div>
      } @else if (receipt(); as r) {
        @if (r.external) {
          <div class="min-h-64 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <app-icon name="external-link" [size]="32" class="text-text-secondary" />
            <p class="text-sm text-text-secondary">
              Este comprobante es un enlace a otro sitio y solo se puede ver allá.
            </p>
            <a
              class="text-sm font-semibold text-primary hover:underline"
              [href]="r.url"
              target="_blank"
              rel="noopener noreferrer"
              >Abrir el enlace</a
            >
          </div>
        } @else if (imageUrl(); as src) {
          <app-receipt-viewer
            [url]="src"
            [contentType]="'image/*'"
            [alt]="'Comprobante ' + r.name"
            [embedded]="true"
            [retryable]="true"
            (retry)="retry()"
          />
        } @else {
          <div class="min-h-64 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <app-icon name="file" [size]="32" class="text-text-secondary" />
            <p class="text-sm text-text-secondary">
              Este tipo de archivo no se puede previsualizar. Descárgalo para verlo.
            </p>
          </div>
        }
      }

      <div slot="footer" class="flex items-center justify-end gap-2">
        <app-button variant="outline" size="sm" (clicked)="isOpen.set(false)">Cerrar</app-button>
        @if (receipt()?.download_url) {
          <app-button
            variant="primary"
            size="sm"
            [loading]="downloading()"
            [disabled]="downloading()"
            (clicked)="download()"
          >
            Descargar
          </app-button>
        }
      </div>
    </app-modal>
  `,
})
export class ExpenseReceiptModalComponent {
  private readonly expenses = inject(ExpensesService);

  readonly isOpen = model<boolean>(false);
  readonly expenseId = input<number | null>(null);

  readonly receipt = signal<ExpenseReceipt | null>(null);
  readonly error = signal<{ message: string; retryable: boolean } | null>(null);
  readonly loading = signal(false);
  readonly downloading = signal(false);
  readonly page = signal(1);
  readonly pageCount = signal(0);
  /** Páginas ya dibujadas: volver a una no la pide otra vez. */
  private readonly pages = signal<Record<number, string>>({});
  readonly imageUrl = computed(() => {
    const receipt = this.receipt();
    if (receipt?.kind === 'image') return receipt.url;
    return receipt?.kind === 'pdf' ? (this.pages()[this.page()] ?? null) : null;
  });

  private request?: Subscription;
  private downloadRequest?: Subscription;

  constructor() {
    effect(() => {
      const id = this.isOpen() ? this.expenseId() : null;
      untracked(() => {
        this.reset();
        if (id !== null) this.load(id);
      });
    });
    inject(DestroyRef).onDestroy(() => this.cancel());
  }

  retry(): void {
    const id = this.expenseId();
    if (id === null) return;
    // Con el PDF ya identificado solo falta la página; si no, todo de nuevo.
    if (this.receipt()?.kind === 'pdf') this.loadPage(id, this.page());
    else this.load(id);
  }

  goTo(page: number): void {
    const id = this.expenseId();
    if (id === null || page < 1 || page > this.pageCount()) return;
    this.page.set(page);
    this.error.set(null);
    if (!this.pages()[page]) this.loadPage(id, page);
  }

  /** Con enlace nuevo: el de la vista pudo vencer mientras se miraba. */
  download(): void {
    const id = this.expenseId();
    if (id === null || this.downloading()) return;
    this.downloading.set(true);
    this.downloadRequest = this.expenses.getReceipt(id).subscribe({
      next: ({ data }) => {
        this.downloading.set(false);
        if (data.download_url) this.saveFile(data.download_url, data.name);
      },
      error: (err: unknown) => {
        this.downloading.set(false);
        this.error.set(describeReceiptError(parseApiError(err).errorCode));
      },
    });
  }

  protected saveFile(url: string, name: string): void {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.rel = 'noopener';
    link.click();
  }

  private load(id: number): void {
    this.request?.unsubscribe();
    this.receipt.set(null);
    this.error.set(null);
    this.loading.set(true);
    this.request = this.expenses.getReceipt(id).subscribe({
      next: ({ data }) => {
        this.receipt.set(data);
        if (data.kind === 'pdf') this.loadPage(id, 1);
        else this.loading.set(false);
      },
      error: (err: unknown) => this.fail(err),
    });
  }

  private loadPage(id: number, page: number): void {
    this.request?.unsubscribe();
    this.error.set(null);
    this.loading.set(true);
    this.request = this.expenses.getReceiptPage(id, page).subscribe({
      next: ({ data }) => {
        this.pageCount.set(data.page_count);
        this.pages.update((pages) => ({ ...pages, [page]: data.image }));
        this.loading.set(false);
      },
      error: (err: unknown) => this.fail(err),
    });
  }

  private fail(err: unknown): void {
    this.loading.set(false);
    this.error.set(describeReceiptError(parseApiError(err).errorCode));
  }

  private cancel(): void {
    this.request?.unsubscribe();
    this.downloadRequest?.unsubscribe();
  }

  private reset(): void {
    this.cancel();
    this.receipt.set(null);
    this.error.set(null);
    this.loading.set(false);
    this.downloading.set(false);
    this.page.set(1);
    this.pageCount.set(0);
    this.pages.set({});
  }
}
