import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, debounceTime, map, of, switchMap } from 'rxjs';

import { SelectorComponent, type SelectorOption } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { LoyaltyService, type LoyaltyProduct } from '../services/loyalty.service';

export interface LoyaltyRewardPick {
  product_id: number | null;
  variant_id: number | null;
  /** With its variant, as the card says it. */
  name: string | null;
}

/** One product to give away and, when it has them, which variant. */
@Component({
  selector: 'app-loyalty-reward-picker',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SelectorComponent],
  // Its selectors take their place in the grid of whoever uses it.
  host: { class: 'contents' },
  template: `
    <app-selector
      label="Producto"
      placeholder="Escoge un producto"
      searchPlaceholder="Buscar producto"
      [searchable]="true"
      [remoteSearch]="true"
      [options]="options()"
      [value]="productId()"
      [errorText]="error()"
      (searchChange)="search$.next($event)"
      (valueChange)="pickProduct($event)"
    />
    @if (variants().length) {
      <app-selector
        label="Presentación"
        [options]="variants()"
        [value]="variantId() ?? 0"
        (valueChange)="pickVariant($event)"
      />
    }
  `,
})
export class LoyaltyRewardPickerComponent {
  private readonly api = inject(LoyaltyService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  /** Empty: the current store. */
  readonly storeId = input<number>();
  readonly productId = input.required<number | null>();
  readonly variantId = input.required<number | null>();
  /** Name of the saved product, before searching for anything. */
  readonly productName = input<string | null>(null);
  readonly picked = output<LoyaltyRewardPick>();

  protected readonly search$ = new Subject<string>();
  private readonly found = signal<LoyaltyProduct[]>([]);
  private readonly product = signal<LoyaltyProduct | null>(null);
  protected readonly error = signal('');

  protected readonly options = computed<SelectorOption[]>(() => {
    const id = this.productId();
    const options = this.found().map((product) => ({
      value: product.id,
      label: product.name,
      detail: this.currency.format(product.price),
    }));
    if (id == null || options.some(({ value }) => value === id)) return options;
    const name = this.product()?.id === id ? this.product()?.name : this.productName();
    return [{ value: id, label: name ?? 'Producto escogido' }, ...options];
  });

  protected readonly variants = computed<SelectorOption[]>(() => {
    const product = this.product();
    if (!product || product.id !== this.productId() || !product.variants.length) return [];
    return [
      { value: 0, label: 'Cualquiera' },
      ...product.variants.map(({ id, name }) => ({ value: id, label: name })),
    ];
  });

  constructor() {
    this.search$
      .pipe(
        debounceTime(250),
        switchMap((text) =>
          this.api.products(text, this.storeId()).pipe(
            map((products) => ({ products, error: '' })),
            catchError(() => of({ products: [], error: 'No se pudieron cargar los productos.' })),
          ),
        ),
        takeUntilDestroyed(),
      )
      .subscribe(({ products, error }) => {
        this.found.set(products);
        this.error.set(error);
      });

    // The saved product comes without its variants.
    effect(() => {
      const [id, name] = [this.productId(), this.productName()];
      if (!id || !name || untracked(this.product)?.id === id) return;
      this.api
        .products(name, untracked(this.storeId))
        .pipe(
          catchError(() => of([])),
          takeUntilDestroyed(this.destroyRef),
        )
        .subscribe((products) => {
          const saved = products.find((product) => product.id === id);
          if (saved && this.productId() === id) this.product.set(saved);
        });
    });
  }

  protected pickProduct(value: string | number | null): void {
    const product = this.found().find(({ id }) => id === Number(value)) ?? null;
    if (!product) return;
    this.product.set(product);
    this.picked.emit({ product_id: product.id, variant_id: null, name: product.name });
  }

  protected pickVariant(value: string | number | null): void {
    const product = this.product();
    if (!product) return;
    const variant = product.variants.find(({ id }) => id === Number(value));
    this.picked.emit({
      product_id: product.id,
      variant_id: variant?.id ?? null,
      name: variant ? `${product.name} · ${variant.name}` : product.name,
    });
  }
}
