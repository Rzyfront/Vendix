import { Component, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  InputsearchComponent,
  QuantityControlComponent,
} from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import type { Product } from '../../../../pos/services/pos-product.service';
import { REGISTER_REQUIRED_MESSAGE } from '../../../../pos/utils/register-stock-gate.util';
import { ChatOrderCartService, ChatOrderPricedLine } from './chat-order-cart.service';
import {
  ChatOrderLine,
  lineNote,
  noteSays,
  reviewRequests,
  touch,
  unappliedRequests,
  unmatchedRequests,
} from './chat-order-lines.utils';

/** One product of the order of the chat: what was read, its options and price. */
@Component({
  selector: 'app-crm-chat-order-line',
  standalone: true,
  imports: [
    ButtonComponent,
    FormsModule,
    IconComponent,
    InputComponent,
    InputsearchComponent,
    QuantityControlComponent,
    CurrencyPipe,
  ],
  template: `
    @let l = line();
    <article
      class="rounded-xl border bg-surface p-3"
      [class]="issue() || l.dropped === 'ask' ? 'border-warning/50' : 'border-[var(--color-border)]'"
      data-testid="chat-order-line"
    >
      <div class="flex items-start gap-2">
        <div class="min-w-0 flex-1">
          <p class="break-words text-sm font-semibold text-[var(--color-text-primary)]">
            {{ product()?.name || l.product_text || 'Producto' }}
          </p>
          @if (l.phrase) {
            <p class="break-words text-xs text-[var(--color-text-secondary)]" data-testid="line-phrase">
              «{{ l.phrase }}»
            </p>
          }
          @if (l.internal_note) {
            <p class="break-words text-xs text-[var(--color-text-secondary)]" data-testid="line-internal-note">
              Nota interna: «{{ l.internal_note }}»
            </p>
          }
        </div>
        @if (badge(); as b) {
          <span
            class="shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold"
            [class]="b.sure ? 'bg-success/10 text-success' : 'bg-warning/10 text-warning'"
            data-testid="line-match"
            >{{ b.text }}</span
          >
        }
        <button
          type="button"
          class="-mr-1 -mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-[var(--color-text-secondary)] hover:bg-error/10 hover:text-error"
          [attr.aria-label]="'Quitar ' + (product()?.name || l.product_text || 'línea')"
          (click)="removed.emit()"
        >
          <app-icon name="trash-2" [size]="16"></app-icon>
        </button>
      </div>

      @if (l.dropped === 'ask') {
        <div class="mt-1 flex flex-wrap items-center gap-x-3 text-xs font-semibold" role="alert" data-testid="line-dropped">
          <span class="flex min-w-0 items-start gap-1 text-warning">
            <app-icon name="triangle-alert" [size]="14" class="shrink-0"></app-icon>
            <span class="min-w-0 break-words">Los mensajes ya no lo piden. ¿Lo quitas o lo dejas?</span>
          </span>
          <button
            type="button"
            class="inline-flex min-h-10 items-center px-1 text-primary hover:underline sm:min-h-8"
            data-testid="line-dropped-remove"
            (click)="removed.emit()"
          >
            Quitar
          </button>
          <button
            type="button"
            class="inline-flex min-h-10 items-center px-1 text-primary hover:underline sm:min-h-8"
            data-testid="line-dropped-keep"
            (click)="keep()"
          >
            Dejar
          </button>
        </div>
      }
      @if (loading()) {
        <p class="mt-1 text-xs text-[var(--color-text-secondary)]" role="status" data-testid="line-loading">
          {{ issue()?.text }}
        </p>
      } @else if (issue(); as i) {
        <div class="mt-1 flex flex-wrap items-center gap-x-3 text-xs font-semibold" role="alert" data-testid="line-issue">
          <span class="flex min-w-0 items-start gap-1 text-warning">
            <app-icon name="triangle-alert" [size]="14" class="shrink-0"></app-icon>
            <span class="min-w-0 break-words">{{ i.text }}</span>
          </span>
          @if (i.retry) {
            <button
              type="button"
              class="inline-flex min-h-10 items-center px-1 text-primary hover:underline sm:min-h-8"
              data-testid="line-retry"
              (click)="retryRequested.emit()"
            >
              Reintentar
            </button>
          }
        </div>
      } @else if (priced()?.warning; as warning) {
        <p class="mt-1 break-words text-xs text-warning">{{ warning }}</p>
      }
      @if (priced()?.tier; as tier) {
        <p class="mt-1 flex items-center gap-1 text-xs text-[var(--color-text-secondary)]" data-testid="line-tier">
          <app-icon name="tags" [size]="14" class="shrink-0"></app-icon>
          <span class="min-w-0 break-words">Tarifa {{ tier }}</span>
          <button
            type="button"
            class="inline-flex min-h-10 items-center px-1 font-semibold text-primary hover:underline sm:min-h-8"
            data-testid="line-tier-remove"
            (click)="tierRemoved.emit()"
          >
            Quitar
          </button>
        </p>
      }
      @if (product() && !loading() && toReview().length) {
        <p class="mt-1 break-words text-xs text-warning" data-testid="line-review-additions">
          Revisa las adiciones: {{ toReview().join(', ') }}
        </p>
      }
      @if (product() && !loading() && missing().length) {
        <p class="mt-1 break-words text-xs text-[var(--color-text-secondary)]" data-testid="line-unmatched">
          Sin opción en el catálogo, va en la nota: {{ missing().join(', ') }}
        </p>
      }
      @if (product() && !loading() && notNoted().length) {
        <p class="mt-1 break-words text-xs text-warning" data-testid="line-not-noted">
          Sin opción en el catálogo y no está en tu nota: {{ notNoted().join(', ') }}
        </p>
      }
      @if (product() && !loading() && unapplied(); as text) {
        <div class="mt-1 flex flex-wrap items-center gap-x-3 text-xs" role="status" data-testid="line-unapplied">
          <span class="min-w-0 break-words text-warning">{{ text }}</span>
          <button
            type="button"
            class="inline-flex min-h-10 items-center px-1 font-semibold text-primary hover:underline sm:min-h-8"
            data-testid="line-unapplied-done"
            (click)="settle()"
          >
            Listo
          </button>
        </div>
      }

      @if (product()) {
        <div class="mt-2 flex flex-wrap items-center gap-2">
          @if (measured()) {
            <button type="button" [class]="chip" data-testid="line-measure" (click)="measureRequested.emit()">
              <app-icon name="scale" [size]="14"></app-icon>
              {{ l.measure?.label || 'Indicar cantidad' }}
            </button>
          } @else {
            <app-quantity-control
              [value]="l.quantity"
              [min]="1"
              [editable]="true"
              size="sm"
              (valueChange)="setQuantity($event)"
            ></app-quantity-control>
          }
          @if (variants().length) {
            <button type="button" [class]="chip" data-testid="line-variant" (click)="variantRequested.emit()">
              {{ variantLabel() || 'Elegir variante' }}
              <app-icon name="chevron-down" [size]="14"></app-icon>
            </button>
          }
          @if (hasOptions()) {
            <button type="button" [class]="chip" data-testid="line-options" (click)="optionsRequested.emit()">
              <app-icon name="plus" [size]="14"></app-icon>
              <span class="min-w-0 break-words text-left">{{ optionLabels() || 'Adiciones' }}</span>
            </button>
          }
          <span class="ml-auto text-sm font-bold text-[var(--color-text-primary)]" data-testid="line-total">
            {{ priced()?.total === null || priced()?.total === undefined ? '—' : (priced()!.total | currency) }}
          </span>
        </div>
      }

      @if (choosing()) {
        <div class="mt-3 flex flex-col gap-2">
          @if (l.candidates.length) {
            <div class="flex flex-col gap-1" role="radiogroup" [attr.aria-label]="'Opciones para ' + l.product_text">
              @for (candidate of l.candidates; track candidate.product_id) {
                <button
                  type="button"
                  role="radio"
                  class="flex min-h-11 items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm"
                  [class]="
                    candidate.product_id === l.product_id
                      ? 'border-primary/40 bg-primary/10 font-semibold text-primary-on-tint'
                      : 'border-[var(--color-border)] text-[var(--color-text-primary)] hover:bg-primary/5'
                  "
                  [attr.aria-checked]="candidate.product_id === l.product_id"
                  data-testid="line-candidate"
                  (click)="choose(candidate.product_id)"
                >
                  <span class="min-w-0 flex-1 break-words">{{ candidate.name }}</span>
                  <span class="shrink-0 text-xs text-[var(--color-text-secondary)]">{{ candidate.score }} %</span>
                </button>
              }
            </div>
          }
          <app-inputsearch
            size="sm"
            placeholder="Buscar otro producto"
            ariaLabel="Buscar otro producto"
            (searchChange)="search($event)"
          ></app-inputsearch>
          @if (searching()) {
            <p class="text-xs text-[var(--color-text-secondary)]" role="status">Buscando…</p>
          } @else if (searchError()) {
            <p class="text-xs text-error" role="alert">No se pudo buscar. Intenta de nuevo.</p>
          } @else if (query() && !results().length) {
            <p class="text-xs text-[var(--color-text-secondary)]" role="status" data-testid="line-search-empty">
              {{ searchEmptyText() }}
            </p>
          }
          @for (found of results(); track found.id) {
            <button
              type="button"
              class="flex min-h-11 items-center gap-2 rounded-lg border border-[var(--color-border)] px-3 py-2 text-left text-sm hover:bg-primary/5"
              data-testid="line-found"
              (click)="choose(+found.id)"
            >
              <span class="min-w-0 flex-1 break-words">{{ found.name }}</span>
              <span class="shrink-0 text-xs text-[var(--color-text-secondary)]">{{ found.variants_price?.from ? 'Desde ' : '' }}{{
                found.variants_price?.price ?? found.active_promotion?.promotional_price ?? found.final_price ?? found.price | currency
              }}</span>
            </button>
          }
          @if (hasMore()) {
            <app-button
              variant="outline"
              size="sm"
              [fullWidth]="true"
              [loading]="searching()"
              data-testid="line-more"
              (clicked)="searchMore()"
            >
              Ver más
            </app-button>
          }
        </div>
      } @else {
        <button
          type="button"
          class="mt-2 inline-flex min-h-10 items-center gap-1 text-xs font-semibold text-primary hover:underline sm:min-h-8"
          data-testid="line-change"
          (click)="open.set(true)"
        >
          <app-icon name="search" [size]="12"></app-icon>
          {{ product() ? 'Cambiar producto' : 'Elegir producto' }}
        </button>
      }

      @if (product()) {
        <app-input
          class="mt-2 block"
          size="sm"
          placeholder="Nota para esta línea (opcional)"
          [maxlength]="255"
          [ngModel]="note()"
          (ngModelChange)="setNote($event)"
        ></app-input>
      }
    </article>
  `,
})
export class ChatOrderLineComponent {
  private readonly cart = inject(ChatOrderCartService);

  readonly line = input.required<ChatOrderLine>();
  readonly priced = input<ChatOrderPricedLine | null>(null);

  readonly changed = output<ChatOrderLine>();
  readonly productChosen = output<number>();
  readonly removed = output<void>();
  readonly variantRequested = output<void>();
  readonly optionsRequested = output<void>();
  readonly measureRequested = output<void>();
  readonly retryRequested = output<void>();
  readonly tierRemoved = output<void>();

  protected readonly chip =
    'inline-flex min-h-10 max-w-full items-center gap-1 rounded-full border border-[var(--color-border)] px-3 py-1 text-xs font-semibold text-[var(--color-text-primary)] hover:bg-primary/5 sm:min-h-8';
  protected readonly open = signal(false);
  protected readonly query = signal('');
  protected readonly results = signal<Product[]>([]);
  protected readonly hasMore = signal(false);
  private page = 1;
  protected readonly searching = signal(false);
  protected readonly searchError = signal(false);
  protected readonly searchEmptyText = computed(() =>
    this.cart.searchNeedsRegister() ? REGISTER_REQUIRED_MESSAGE : 'Ningún producto coincide.',
  );
  private seq = 0;

  protected readonly product = computed(() => this.cart.product(this.line().product_id));
  protected readonly variants = computed(() => this.cart.variants(this.line().product_id));
  protected readonly measured = computed(() => this.cart.isMeasured(this.line().product_id));
  protected readonly issue = computed(() => this.priced()?.issue ?? null);
  protected readonly loading = computed(() => this.issue()?.kind === 'loading');
  private readonly taken = computed(() => this.cart.taken(this.line()));
  protected readonly toReview = computed(() => reviewRequests(this.line(), this.taken()));
  private readonly unmatched = computed(() =>
    unmatchedRequests(this.line(), this.taken()).filter((text) => !this.toReview().includes(text)),
  );
  /** A note typed by hand may not say it: only then it is not «va en la nota». */
  protected readonly notNoted = computed(() => {
    const line = this.line();
    return line.touched.includes('note')
      ? this.unmatched().filter((text) => !noteSays(line.note, text))
      : [];
  });
  protected readonly missing = computed(() =>
    this.unmatched().filter((text) => !this.notNoted().includes(text)),
  );
  /** New in the messages and left out because the person had changed the line. */
  protected readonly unapplied = computed(() => {
    const { asks, gone } = unappliedRequests(this.line(), this.taken());
    const said = [
      ...(asks.length ? [`ahora pide ${asks.join(', ')}`] : []),
      ...(gone.length ? [`ya no pide ${gone.join(', ')}`] : []),
    ];
    return said.length ? `Revisa: el cliente ${said.join(' y ')}. Quedó lo que pusiste a mano.` : '';
  });
  protected readonly note = computed(() => {
    const line = this.line();
    // As it is being typed: trimming here would eat the space between words.
    return line.touched.includes('note') ? line.note : lineNote(line, this.taken());
  });
  protected readonly hasOptions = computed(
    () => this.cart.optionGroups(this.line().product_id).length > 0,
  );
  protected readonly variantLabel = computed(() => {
    const variant = this.variants().find((v) => Number(v.id) === this.line().variant_id);
    if (!variant) return '';
    return variant.attributes?.map((a) => a.attribute_value).join(' / ') || variant.sku || 'Variante';
  });
  protected readonly optionLabels = computed(() =>
    this.cart
      .chosenOptions(this.line())
      .map(({ option }) => option.name)
      .join(', '),
  );

  /** Match shown only while the product is the one that was read. */
  protected readonly badge = computed(() => {
    const line = this.line();
    if (line.manual) return null;
    const candidate = line.candidates.find((c) => c.product_id === line.product_id);
    if (!candidate) {
      if (line.product_id !== null) return null;
      return { sure: false, text: line.candidates.length ? 'Elige' : 'No encontrado' };
    }
    const sure = line.status === 'sure' || line.touched.includes('product');
    return { sure, text: sure ? `${candidate.score} %` : `Revisa · ${candidate.score} %` };
  });

  /** Doubtful or missing products open their options without asking. */
  protected readonly choosing = computed(() => {
    const line = this.line();
    return (
      this.open() ||
      !this.product() ||
      (line.status === 'doubtful' && !line.touched.includes('product'))
    );
  });

  protected keep(): void {
    this.changed.emit({ ...this.line(), dropped: 'keep' });
  }

  protected settle(): void {
    const line = this.line();
    this.changed.emit({ ...line, settled: line.read });
  }

  protected setQuantity(quantity: number): void {
    const line = this.line();
    if (quantity === line.quantity) return;
    this.changed.emit({ ...line, quantity, touched: touch(line, 'quantity') });
  }

  protected setNote(note: string | null): void {
    const line = this.line();
    if ((note ?? '') === this.note()) return;
    this.changed.emit({ ...line, note: note ?? '', touched: touch(line, 'note') });
  }

  protected choose(productId: number): void {
    this.open.set(false);
    this.query.set('');
    this.results.set([]);
    this.hasMore.set(false);
    this.productChosen.emit(productId);
  }

  protected async search(text: string): Promise<void> {
    const query = text.trim();
    const seq = ++this.seq;
    this.query.set(query);
    this.searchError.set(false);
    if (query.length < 2) {
      this.query.set('');
      this.results.set([]);
      this.hasMore.set(false);
      this.searching.set(false);
      return;
    }
    this.hasMore.set(false);
    await this.read(query, 1, seq);
  }

  protected async searchMore(): Promise<void> {
    if (this.searching()) return;
    this.searchError.set(false);
    await this.read(this.query(), this.page + 1, ++this.seq);
  }

  private async read(query: string, page: number, seq: number): Promise<void> {
    this.searching.set(true);
    try {
      const { products, hasMore } = await this.cart.search(query, page);
      if (seq !== this.seq) return;
      const shown = page === 1 ? [] : this.results();
      const ids = new Set(shown.map((product) => product.id));
      this.results.set([...shown, ...products.filter((product) => !ids.has(product.id))]);
      this.page = page;
      this.hasMore.set(hasMore);
    } catch {
      if (seq !== this.seq) return;
      if (page === 1) this.results.set([]);
      this.searchError.set(true);
    } finally {
      if (seq === this.seq) this.searching.set(false);
    }
  }
}
