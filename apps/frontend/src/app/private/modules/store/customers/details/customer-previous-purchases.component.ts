import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';

import { environment } from '../../../../../../environments/environment';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { BadgeComponent, ButtonComponent, IconComponent, SpinnerComponent } from '../../../../../shared/components';
import { IMPORT_PERMISSIONS } from '../../../../../shared/constants/imports-contract';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { formatDateOnlyUTC } from '../../../../../shared/utils/date.util';
import { CustomerSectionComponent } from '../components/customer-section/customer-section.component';

/** A sale of the previous system (`customer-sales-history.service.ts`). */
export interface PreviousPurchase {
  archive_id: number;
  row_number: number;
  /** `YYYY-MM-DD`. */
  date: string | null;
  number: string | null;
  /** `null`: the file does not say it. */
  total: string | null;
  /** What the other system said of it («Anulada»). */
  source_state: string | null;
  note: string | null;
}

export interface PreviousPurchaseDetail extends PreviousPurchase {
  lines: {
    row_number: number;
    sku: string | null;
    name: string | null;
    quantity: number | null;
    unit_price: number | null;
    total: number | null;
    product: { id: number; name: string } | null;
  }[];
  lines_note: string | null;
}

interface PurchasesResponse {
  data: PreviousPurchase[];
  meta?: { next_cursor?: string | null; notice?: string };
}

type DetailState = { status: 'loading' | 'error' } | { status: 'ready'; purchase: PreviousPurchaseDetail };

/** Both are needed; the server answers 403 without either. */
const PERMISSIONS = [IMPORT_PERMISSIONS.archive_read, 'store:customers:read'];

/**
 * «Compras anteriores» (odd/tasks/importador-universal.md §18.3, u6-06): what
 * the customer bought in the previous system of the store. Only to consult
 * it: nothing here goes to the indicators of the profile nor to a report, and
 * the block says so. Whoever cannot read the archive, or a customer without
 * purchases there, does not see it.
 */
@Component({
  selector: 'app-customer-previous-purchases',
  standalone: true,
  imports: [RouterLink, BadgeComponent, ButtonComponent, CurrencyPipe, IconComponent, SpinnerComponent, CustomerSectionComponent],
  template: `
    @if (visible()) {
      <app-customer-section
        title="Compras anteriores"
        icon="archive"
        hint="De tu sistema anterior; no suma en tus reportes"
        data-testid="previous-purchases"
      >
        @if (notice()) {
          <p class="mb-3 text-xs text-text-secondary" role="status">{{ notice() }}</p>
        }
        @if (purchases().length === 0 && !failed()) {
          <p class="text-sm text-text-secondary">Por ahora no vemos compras de este cliente.</p>
        }
        <ul class="flex flex-col" role="list">
          @for (purchase of purchases(); track keyOf(purchase)) {
            <li class="border-b border-border last:border-b-0">
              <button
                type="button"
                class="flex min-h-11 w-full items-center justify-between gap-3 rounded-md px-1 py-3 text-left hover:bg-background"
                [attr.aria-expanded]="opened().has(keyOf(purchase))"
                [attr.aria-controls]="opened().has(keyOf(purchase)) ? 'previous-purchase-' + keyOf(purchase) : null"
                (click)="toggle(purchase)"
              >
                <span class="min-w-0">
                  <span class="flex flex-wrap items-center gap-2">
                    <span class="break-all text-sm font-semibold text-text-primary">{{ purchase.number || 'Sin número' }}</span>
                    @if (purchase.source_state) {
                      <app-badge size="xs" variant="neutral">{{ purchase.source_state }}</app-badge>
                    }
                  </span>
                  <span class="block text-xs text-text-secondary">{{ dateOf(purchase) }}</span>
                  @if (purchase.note) {
                    <span class="block text-xs text-text-secondary">{{ purchase.note }}</span>
                  }
                </span>
                <span class="flex shrink-0 items-center gap-2">
                  @if (purchase.total !== null) {
                    <span class="text-sm font-bold text-text-primary">{{ +purchase.total | currency }}</span>
                  } @else {
                    <span class="text-xs text-text-secondary">Sin total</span>
                  }
                  <app-icon [name]="opened().has(keyOf(purchase)) ? 'chevron-up' : 'chevron-down'" [size]="14" class="text-muted"></app-icon>
                </span>
              </button>

              @if (opened().get(keyOf(purchase)); as detail) {
                <div [id]="'previous-purchase-' + keyOf(purchase)" class="mb-3 rounded-xl border border-border bg-background p-3">
                  @if (detail.status === 'loading') {
                    <div class="flex justify-center py-2"><app-spinner></app-spinner></div>
                  } @else if (detail.status === 'error') {
                    <div class="flex flex-wrap items-center justify-between gap-2 text-sm text-error" role="alert">
                      No pudimos abrir esta compra.
                      <app-button variant="outline" size="sm" (clicked)="open(purchase)">Reintentar</app-button>
                    </div>
                  } @else if (detail.status === 'ready') {
                    <ul class="flex flex-col gap-2" role="list" aria-label="Productos de la compra">
                      @for (line of detail.purchase.lines; track line.row_number) {
                        <li class="flex items-start justify-between gap-3 text-sm">
                          <div class="min-w-0">
                            @if (line.product && canReadProducts()) {
                              <a class="break-words font-semibold text-primary hover:underline" [routerLink]="['/admin/products/edit', line.product.id]">{{ line.name || line.product.name }}</a>
                            } @else {
                              <p class="break-words text-text-primary">{{ line.name || line.product?.name || line.sku }}</p>
                            }
                            <p class="text-xs text-text-secondary">
                              @if (line.sku) {
                                <span class="mr-2 break-all">SKU {{ line.sku }}</span>
                              }
                              @if (line.quantity !== null) {
                                <span>Cant. {{ quantityOf(line.quantity) }}</span>
                              }
                              @if (line.unit_price !== null) {
                                <span>{{ line.quantity !== null ? ' × ' : 'Precio ' }}{{ line.unit_price | currency }}</span>
                              }
                            </p>
                          </div>
                          @if (line.total !== null) {
                            <span class="shrink-0 font-bold text-text-primary">{{ line.total | currency }}</span>
                          }
                        </li>
                      }
                    </ul>
                    @if (detail.purchase.lines_note) {
                      <p class="text-xs text-text-secondary" [class.mt-2]="detail.purchase.lines.length">{{ detail.purchase.lines_note }}</p>
                    }
                  }
                </div>
              }
            </li>
          }
        </ul>
        @if (failed()) {
          <div class="flex flex-wrap items-center justify-between gap-2 py-2 text-sm text-error" role="alert">
            No pudimos cargar las compras anteriores.
            <app-button variant="outline" size="sm" [loading]="loading()" (clicked)="load()">Reintentar</app-button>
          </div>
        } @else if (cursor()) {
          <div class="mt-3 flex justify-center">
            <app-button variant="outline" size="sm" [loading]="loading()" (clicked)="load()">Ver más compras</app-button>
          </div>
        }
      </app-customer-section>
    }
  `,
})
export class CustomerPreviousPurchasesComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthFacade);

  readonly customerId = input.required<number>();

  readonly canRead = computed(() => PERMISSIONS.every((permission) => this.auth.hasPermission(permission)));
  readonly canReadProducts = computed(() => this.auth.isOwner() || this.auth.hasPermission('store:products:read'));

  readonly purchases = signal<PreviousPurchase[]>([]);
  readonly cursor = signal<string | null>(null);
  readonly notice = signal<string | null>(null);
  readonly loading = signal(false);
  readonly failed = signal(false);
  readonly opened = signal<ReadonlyMap<string, DetailState>>(new Map());

  /** While it is not known that there is something, or that something may be missing, it takes no place. */
  readonly visible = computed(() => this.canRead() && (this.purchases().length > 0 || this.failed() || this.notice() !== null));

  /** Only the answers of the customer on screen count. */
  private turn = 0;

  constructor() {
    effect(() => {
      this.customerId();
      const canRead = this.canRead();
      untracked(() => {
        this.turn += 1;
        this.purchases.set([]);
        this.cursor.set(null);
        this.notice.set(null);
        this.failed.set(false);
        this.loading.set(false);
        this.opened.set(new Map());
        if (canRead) this.load();
      });
    });
  }

  /** The first page, or the one after what is on screen. */
  load(): void {
    if (this.loading()) return;
    const turn = this.turn;
    const cursor = this.cursor();
    this.loading.set(true);
    this.http
      .get<PurchasesResponse>(this.url(), { params: cursor ? { cursor } : {} })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data, meta }) => {
          if (turn !== this.turn) return;
          this.purchases.update((shown) => [...shown, ...(data ?? [])]);
          this.cursor.set(meta?.next_cursor ?? null);
          this.notice.set(meta?.notice ?? null);
          this.failed.set(false);
          this.loading.set(false);
        },
        error: (error: HttpErrorResponse) => {
          if (turn !== this.turn) return;
          this.loading.set(false);
          // The permission was taken away meanwhile: as if it had never been there.
          if (error.status === 403) {
            this.purchases.set([]);
            this.notice.set(null);
          }
          this.failed.set(error.status !== 403);
        },
      });
  }

  toggle(purchase: PreviousPurchase): void {
    const key = this.keyOf(purchase);
    if (!this.opened().has(key)) return this.open(purchase);
    this.opened.update((opened) => new Map([...opened].filter(([other]) => other !== key)));
  }

  open(purchase: PreviousPurchase): void {
    const turn = this.turn;
    this.show(purchase, { status: 'loading' });
    this.http
      .get<{ data: PreviousPurchaseDetail }>(`${this.url()}/${purchase.archive_id}/${purchase.row_number}`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => this.answer(turn, purchase, { status: 'ready', purchase: data }),
        error: () => this.answer(turn, purchase, { status: 'error' }),
      });
  }

  keyOf({ archive_id, row_number }: PreviousPurchase): string {
    return `${archive_id}-${row_number}`;
  }

  dateOf({ date }: PreviousPurchase): string {
    return date ? formatDateOnlyUTC(date) : 'Sin fecha';
  }

  quantityOf(quantity: number): string {
    return quantity.toLocaleString('es-CO', { maximumFractionDigits: 4 });
  }

  /** Closed while it was loading, it stays closed. */
  private answer(turn: number, purchase: PreviousPurchase, state: DetailState): void {
    if (turn === this.turn && this.opened().has(this.keyOf(purchase))) this.show(purchase, state);
  }

  private show(purchase: PreviousPurchase, state: DetailState): void {
    this.opened.update((opened) => new Map(opened).set(this.keyOf(purchase), state));
  }

  private url(): string {
    return `${environment.apiUrl}/store/imports/archive/customers/${this.customerId()}/purchases`;
  }
}
