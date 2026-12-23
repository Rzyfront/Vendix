import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { MenuFilterService } from '../../../../../../../core/services/menu-filter.service';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { isFreeService } from '../../../../../../../shared/utils/free-service.util';
import { optionUnitDelta, sumOptionDeltaParts } from '../../../../../../../shared/utils/option-pricing.util';
import type { AddToCartRequest } from '../../../../pos/models/cart.model';
import type { PosCustomer } from '../../../../pos/models/customer.model';
import { PosApiService } from '../../../../pos/services/pos-api.service';
import { PosCartService } from '../../../../pos/services/pos-cart.service';
import {
  PosProductOptionGroup,
  PosProductOptionsService,
} from '../../../../pos/services/pos-product-options.service';
import {
  PosProductService,
  PosProductVariant,
  Product,
} from '../../../../pos/services/pos-product.service';
import { PosSaleUnitService } from '../../../../pos/services/pos-sale-unit.service';
import { PosScaleService } from '../../../../pos/services/pos-scale.service';
import {
  MAX_WEIGH_AMOUNT,
  capturesInSaleUnit,
  weighMaxFor,
} from '../../../../pos/utils/manual-weigh.util';
import { posProductNeedsSchedule } from '../../../../pos/utils/pos-service-schedule.util';
import { ChatOrderLine, ChatOrderMeasure, lineNote } from './chat-order-lines.utils';

export type ChatOrderIssueKind = 'product' | 'variant' | 'options' | 'measure' | 'blocked';

export interface ChatOrderIssue {
  kind: ChatOrderIssueKind;
  text: string;
}

/** What the screen shows of a line once the POS cart priced it. */
export interface ChatOrderPricedLine {
  issue: ChatOrderIssue | null;
  /** Warning that does not stop the order (sells below the stock). */
  warning: string | null;
  total: number | null;
}

/** How the product is captured: by units, by its sale unit or by weight. */
type Capture = 'unit' | 'measured' | 'weight';

/**
 * QUI-1312 · Prices the order of the chat with the cart of the POS. It is used
 * with an isolated `PosCartService` provided by the modal, so prices, taxes,
 * promotions and stock rules are the ones of the POS and the sale open at the
 * register is never touched.
 */
@Injectable()
export class ChatOrderCartService {
  private readonly cart = inject(PosCartService);
  private readonly api = inject(PosApiService);
  private readonly productService = inject(PosProductService);
  private readonly optionsService = inject(PosProductOptionsService);
  private readonly saleUnits = inject(PosSaleUnitService);
  private readonly scale = inject(PosScaleService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly menuFilter = inject(MenuFilterService);
  private readonly money = inject(CurrencyFormatService);

  readonly state = this.cart.cartState.asReadonly();
  readonly total = computed(() => this.state().summary?.total ?? 0);

  private readonly products = signal<ReadonlyMap<number, Product>>(new Map());
  private readonly groups = signal<ReadonlyMap<number, PosProductOptionGroup[]>>(new Map());
  private readonly captures = signal<ReadonlyMap<number, Capture>>(new Map());
  private readonly failedGroups = signal<ReadonlySet<number>>(new Set());
  private promotions: unknown[] | null = null;

  product(id: number | null): Product | null {
    return id === null ? null : (this.products().get(id) ?? null);
  }

  optionGroups(id: number | null): PosProductOptionGroup[] {
    return id === null ? [] : (this.groups().get(id) ?? []);
  }

  isMeasured(id: number | null): boolean {
    return id !== null && (this.captures().get(id) ?? 'unit') !== 'unit';
  }

  variants(id: number | null): PosProductVariant[] {
    const product = this.product(id);
    if (!product?.has_variants) return [];
    return (product.product_variants ?? []).filter((variant) => variant.is_active !== false);
  }

  /** Products as the POS lists them; the ones not sellable simply do not come. */
  async loadProducts(ids: number[]): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !this.products().has(id));
    if (!missing.length) return;
    const page = await firstValueFrom(
      this.productService.searchProducts(
        { ids: missing, pos_optimized: true, include_stock: true, exclude_plans: true },
        1,
        missing.length,
      ),
    );
    this.remember(page.products);
  }

  async search(query: string): Promise<Product[]> {
    const page = await firstValueFrom(
      this.productService.searchProducts(
        { query, pos_optimized: true, include_stock: true, exclude_plans: true },
        1,
        12,
      ),
    );
    this.remember(page.products);
    return page.products;
  }

  /** Add-ons and way of measuring of the chosen products. */
  async loadDetails(ids: number[]): Promise<void> {
    await Promise.all(
      [...new Set(ids)].map(async (id) => {
        const product = this.product(id);
        if (!product) return;
        await Promise.all([this.loadCapture(id, product), this.loadGroups(id, product)]);
      }),
    );
  }

  /** Same list the POS cart applies; without it the server still charges right. */
  async loadPromotions(): Promise<void> {
    if (this.promotions) return;
    try {
      const response = await firstValueFrom(this.api.getActivePromotions());
      const list = response?.data ?? response;
      this.promotions = Array.isArray(list) ? list : [];
    } catch {
      this.promotions = null;
    }
  }

  /**
   * Rebuilds the cart with the lines on screen. Lines that cannot be sold yet
   * stay out of it and say why. Every step of the cart is synchronous.
   */
  rebuild(
    lines: ChatOrderLine[],
    customer: PosCustomer | null,
    note: string,
  ): Map<string, ChatOrderPricedLine> {
    this.cart.clearCart().subscribe();
    if (customer) this.cart.setCustomer(customer).subscribe();
    this.cart.updateNotes(note).subscribe();

    const result = new Map<string, ChatOrderPricedLine>();
    const groups: Array<{ request: AddToCartRequest; lines: ChatOrderLine[] }> = [];
    for (const line of lines) {
      const issue = this.issueOf(line);
      result.set(line.key, { issue, warning: null, total: null });
      if (issue) continue;
      const request = this.toRequest(line);
      const twin = line.measure
        ? undefined
        : groups.find((group) => !group.lines[0].measure && sameItem(group.request, request));
      if (twin) twin.lines.push(line);
      else groups.push({ request, lines: [line] });
    }

    const placed: Array<{ id: string; lines: ChatOrderLine[] }> = [];
    // The cart puts the newest line first: added backwards it reads in order.
    for (const { request, lines: twins } of groups.reverse()) {
      const before = new Set(this.state().items.map((item) => item.id));
      this.cart
        .addToCart({ ...request, quantity: joinedQuantity(request, twins), notes: joinedNote(twins) })
        .subscribe({
          next: (state) => {
            const added = state.items.find((item) => !before.has(item.id));
            if (added) placed.push({ id: added.id, lines: twins });
          },
          error: (error: unknown) => {
            const text = error instanceof Error ? error.message : 'No se pudo agregar el producto.';
            for (const line of twins) {
              result.set(line.key, { issue: { kind: 'blocked', text }, warning: null, total: null });
            }
          },
        });
    }
    if (this.promotions?.length && this.state().items.length) {
      this.cart.applyPromotions(this.promotions).subscribe();
    }

    for (const { id, lines: twins } of placed) {
      const item = this.state().items.find((candidate) => candidate.id === id);
      if (!item) continue;
      const units = twins.reduce((sum, line) => sum + line.quantity, 0);
      const warning = this.cart.getOversellWarningForItem(item);
      for (const line of twins) {
        const share = twins.length === 1 ? 1 : line.quantity / units;
        result.set(line.key, { issue: null, warning, total: item.totalPrice * share });
      }
    }
    return result;
  }

  /** Cart lines the kitchen never prepares from an order (they leave the stock). */
  leavesFromStock(productId: number, variantId: number | null): boolean {
    return this.state().items.some(
      (item) =>
        item.skipKds === true &&
        Number(item.product.id) === productId &&
        (item.variant_id ?? null) === variantId,
    );
  }

  /** Asks for the weight or measure with the window of the POS. */
  async askMeasure(line: ChatOrderLine): Promise<ChatOrderMeasure | null> {
    const product = this.product(line.product_id);
    if (!product) return null;
    const variant = this.variantOf(line);
    const weighOnly = this.captures().get(Number(product.id)) === 'weight';
    const config = weighOnly
      ? this.saleUnits.configFor(product)
      : await this.saleUnits.resolveFor(product);
    const captureCode = weighOnly
      ? (this.scaleSettings()?.default_weight_unit ?? 'kg')
      : (config.captureUnit?.code ?? config.stockUnit?.code ?? '');
    const units = await this.saleUnits.weighModalUnits(
      product,
      captureCode,
      config.unitsPerCapture > 1 ? config.unitsPerCapture : 1,
    );
    const principal = units.find((unit) => unit.isPrincipal) ?? units[0];
    const price = Number(variant?.final_price ?? variant?.price_override ?? product.final_price ?? 0);
    const perStockUnit = price / (Number(product.price_unit_quantity ?? 1) || 1);
    const captured = await this.scale.showManualWeightModal({
      title: weighOnly ? 'Ingresar peso' : `Cantidad en ${captureCode}`,
      message: `${product.name}\nPrecio: ${this.money.format(perStockUnit * principal.factorToBase)}/${principal.code}`,
      units,
      pricePerStockUnit: weighOnly ? null : perStockUnit,
      pricePerPrincipal: weighOnly ? perStockUnit * principal.factorToBase : undefined,
      stockUnitCode: weighOnly ? '' : (config.stockUnit?.code ?? ''),
      confirmText: 'Usar',
      enforceStockQuantity: !weighOnly,
      availableStock: weighOnly || this.cart.allowNegativeStock() || !tracksStock(product)
        ? null
        : Number(product.stock ?? 0),
      maxAmount: weighOnly ? MAX_WEIGH_AMOUNT : weighMaxFor(config.stockUnit?.dimension),
    });
    if (!captured) return null;
    const label = `${captured.amount} ${captured.unitCode}`;
    if (weighOnly) {
      return {
        label,
        request: {
          quantity: 1,
          weight: captured.principalAmount,
          weight_unit: captured.principalCode,
          weighed_as: { code: captured.unitCode, amount: captured.amount },
          stock_units_per_weight_unit: await this.saleUnits.stockUnitsPerUnit(
            product,
            captured.principalCode,
          ),
        },
      };
    }
    if (captured.stockQuantity <= 0) return null;
    const factor = units.find((unit) => unit.code === captured.unitCode)?.factorToBase;
    return {
      label,
      request: {
        quantity: captured.stockQuantity,
        // Each measure is its own line, as when it is weighed at the register.
        capturedByScale: true,
        sale_unit_override: {
          code: captured.unitCode,
          stock_units_per_sale_unit:
            factor && factor > 0
              ? factor
              : Math.max(1, Math.round(captured.stockQuantity / captured.amount)),
          price_unit_code: captureCode,
        },
      },
    };
  }

  /** Options of the line that exist in its groups, within each group's limit. */
  chosenOptions(line: ChatOrderLine) {
    return this.optionGroups(line.product_id).flatMap((group) => {
      const chosen = group.options.filter((option) => line.option_ids.includes(Number(option.id)));
      const limit = Number(group.max_select) > 0 ? Number(group.max_select) : chosen.length;
      return chosen.slice(0, limit).map((option) => ({ option, scope: group.scope }));
    });
  }

  private variantOf(line: ChatOrderLine): PosProductVariant | null {
    return this.variants(line.product_id).find((v) => Number(v.id) === line.variant_id) ?? null;
  }

  private issueOf(line: ChatOrderLine): ChatOrderIssue | null {
    const product = this.product(line.product_id);
    if (!product) {
      return {
        kind: 'product',
        text:
          line.product_id === null
            ? 'Elige el producto o quita esta línea.'
            : 'Este producto ya no está a la venta: elige otro.',
      };
    }
    if (posProductNeedsSchedule(product)) {
      return { kind: 'blocked', text: 'Este servicio necesita fecha y hora: agéndalo en el POS.' };
    }
    if (product.has_variants && product.product_variants?.length && !this.variantOf(line)) {
      return { kind: 'variant', text: 'Elige la variante.' };
    }
    if (Number(product.price) <= 0 && !isFreeService(product)) {
      return { kind: 'blocked', text: 'Este producto no tiene un precio de venta válido.' };
    }
    const id = Number(product.id);
    if (this.failedGroups().has(id)) {
      return { kind: 'options', text: 'No se pudieron cargar las adiciones. Intenta de nuevo.' };
    }
    const chosen = this.chosenOptions(line);
    for (const group of this.optionGroups(id)) {
      const min = Math.max(Number(group.min_select ?? 0), group.is_required ? 1 : 0);
      const count = chosen.filter(({ option }) => group.options.includes(option)).length;
      if (count < min) return { kind: 'options', text: `Falta elegir: ${group.name}.` };
    }
    if (this.isMeasured(id) && !line.measure) {
      return { kind: 'measure', text: 'Indica el peso o la cantidad.' };
    }
    return null;
  }

  private toRequest(line: ChatOrderLine): AddToCartRequest {
    const product = this.product(line.product_id) as Product;
    const variant = this.variantOf(line);
    const chosen = this.chosenOptions(line);
    const parts = sumOptionDeltaParts(
      chosen.map(({ option, scope }) => ({ scope, price_delta: option.price_delta })),
    );
    const ids = chosen.map(({ option }) => Number(option.id));
    const notes = line.option_notes.filter((note) => ids.includes(note.option_id));
    return {
      product,
      quantity: line.quantity,
      ...(variant ? { variant } : {}),
      ...(ids.length
        ? {
            option_ids: ids,
            option_labels: chosen.map(({ option }) => option.name),
            ...(notes.length ? { option_notes: notes } : {}),
            option_delta: optionUnitDelta(parts, 1),
            option_delta_parts: parts,
          }
        : {}),
      ...(line.measure?.request ?? {}),
    };
  }

  private async loadCapture(id: number, product: Product): Promise<void> {
    if (this.captures().has(id)) return;
    const byWeight = product.pricing_type === 'weight' && this.scaleSettings()?.enabled === true;
    // Only products that declare a measure need the extra read (POS rule).
    const declares =
      byWeight ||
      product.has_multiple_price_tiers === true ||
      (product.enabled_price_tier_ids?.length ?? 0) > 0 ||
      product.stock_uom_id != null;
    const config = declares
      ? await this.saleUnits.resolveFor(product)
      : this.saleUnits.configFor(product);
    const measured = capturesInSaleUnit(
      config.stockUnit != null,
      config.unitsPerCapture,
      this.saleUnits.saleUnitsFor(product).length,
    );
    const capture: Capture = measured ? 'measured' : byWeight ? 'weight' : 'unit';
    this.captures.update((map) => new Map(map).set(id, capture));
  }

  private async loadGroups(id: number, product: Product): Promise<void> {
    if (this.groups().has(id)) return;
    const applies =
      this.settings.settings()?.product_options?.enabled === true &&
      this.menuFilter.industryAllowsModule('products_option_groups') &&
      product.pricing_type !== 'weight' &&
      product.requires_serial_numbers !== true;
    try {
      const groups = applies
        ? await firstValueFrom(this.optionsService.getGroupsForProduct(id))
        : [];
      this.groups.update((map) => new Map(map).set(id, groups));
      this.failedGroups.update((set) => new Set([...set].filter((value) => value !== id)));
    } catch {
      this.failedGroups.update((set) => new Set(set).add(id));
    }
  }

  private remember(products: Product[]): void {
    this.products.update((map) => {
      const next = new Map(map);
      for (const product of products) next.set(Number(product.id), product);
      return next;
    });
  }

  private scaleSettings() {
    return this.settings.pos()?.scale ?? null;
  }
}

/** The lines the cart would join: same product, variant and add-ons. */
function sameItem(a: AddToCartRequest, b: AddToCartRequest): boolean {
  const key = (request: AddToCartRequest) =>
    [
      request.product.id,
      request.variant?.id ?? '',
      [...(request.option_ids ?? [])].sort((x, y) => x - y).join(','),
      JSON.stringify(request.option_notes ?? []),
    ].join('|');
  return key(a) === key(b);
}

function joinedQuantity(request: AddToCartRequest, lines: ChatOrderLine[]): number {
  return lines.length === 1
    ? request.quantity
    : lines.reduce((sum, line) => sum + line.quantity, 0);
}

/** «2: sin cebolla · 1: término medio» when equal products have different notes. */
function joinedNote(lines: ChatOrderLine[]): string | undefined {
  const notes = lines.map((line) => ({ quantity: line.quantity, note: lineNote(line) }));
  if (new Set(notes.map(({ note }) => note)).size === 1) return notes[0].note || undefined;
  return notes
    .filter(({ note }) => note)
    .map(({ quantity, note }) => `${quantity}: ${note}`)
    .join(' · ');
}

const tracksStock = (product: Product): boolean =>
  product.effective_track_inventory !== false && product.track_inventory !== false;
