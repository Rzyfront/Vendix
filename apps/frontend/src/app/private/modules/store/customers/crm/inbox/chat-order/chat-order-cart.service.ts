import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { MenuFilterService } from '../../../../../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { isFreeService } from '../../../../../../../shared/utils/free-service.util';
import { optionUnitDelta, sumOptionDeltaParts } from '../../../../../../../shared/utils/option-pricing.util';
import type { AddToCartRequest, CartItem } from '../../../../pos/models/cart.model';
import type { PosCustomer } from '../../../../pos/models/customer.model';
import { PosApiService } from '../../../../pos/services/pos-api.service';
import { PosCartService } from '../../../../pos/services/pos-cart.service';
import { PosCashRegisterService } from '../../../../pos/services/pos-cash-register.service';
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
import {
  REGISTER_REQUIRED_MESSAGE,
  isRegisterStockGateActive,
} from '../../../../pos/utils/register-stock-gate.util';
import { posProductNeedsSchedule } from '../../../../pos/utils/pos-service-schedule.util';
import { acceptsTier } from '../../../../pos/utils/customer-tier-prompt.util';
import type { PriceTier } from '../../../../price-tiers/interfaces';
import { PriceTierCacheService } from '../../../../price-tiers/services/price-tier-cache.service';
import { ChatOrderLine, ChatOrderMeasure, ChatOrderTaken, lineNote } from './chat-order-lines.utils';

export type ChatOrderIssueKind =
  | 'product'
  | 'variant'
  | 'options'
  | 'measure'
  | 'blocked'
  | 'loading';

export interface ChatOrderIssue {
  kind: ChatOrderIssueKind;
  text: string;
  /** It could not be read: trying again may solve it. */
  retry?: boolean;
}

/** What the screen shows of a line once the POS cart priced it. */
export interface ChatOrderPricedLine {
  issue: ChatOrderIssue | null;
  /** Warning that does not stop the order (sells below the stock). */
  warning: string | null;
  total: number | null;
  /** Name of the price tier its price has. */
  tier: string | null;
}

/** What the server accepts as the note of an item. */
const MAX_ITEM_NOTE = 500;

/** Products per page of the search; «Ver más» brings the next one. */
const SEARCH_PAGE_SIZE = 12;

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
  private readonly auth = inject(AuthFacade);
  private readonly tiers = inject(PriceTierCacheService);
  private readonly cashRegister = inject(PosCashRegisterService);

  readonly state = this.cart.cartState.asReadonly();
  readonly total = computed(() => this.state().summary?.total ?? 0);

  private readonly products = signal<ReadonlyMap<number, Product>>(new Map());
  private readonly groups = signal<ReadonlyMap<number, PosProductOptionGroup[]>>(new Map());
  private readonly captures = signal<ReadonlyMap<number, Capture>>(new Map());
  /** Products being read right now: their lines wait, they are not «without add-ons». */
  private readonly reading = signal<readonly number[]>([]);
  private readonly failedProducts = signal<ReadonlySet<number>>(new Set());
  /** Products that did not come because the person has no open register. */
  private readonly registerProducts = signal<ReadonlySet<number>>(new Set());
  /** The last search came empty for the same reason. */
  readonly searchNeedsRegister = signal(false);
  private promotions: unknown[] | null = null;
  /** The total on screen may be higher than the one the server saves. */
  readonly promotionsFailed = signal(false);
  /** Each item of the cart with the lines of the screen it joins. */
  private readonly placed = signal<ReadonlyArray<{ item: CartItem; keys: string[] }>>([]);

  /** Same rule as the register. */
  readonly canApplyTier = computed(
    () =>
      this.auth.hasPermission('store:products:apply_pricing_tier') ||
      this.auth.hasAnyRole(['super_admin', 'SUPER_ADMIN']),
  );
  /** Items for the price tier windows of the POS, each with the key of its line. */
  readonly tierItems = computed<CartItem[]>(() =>
    this.placed().map(({ item, keys }) => ({ ...item, id: keys[0] })),
  );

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

  /** Everything needed to sell the chosen products; `shown` are only their options. */
  async load(chosen: number[], shown: number[] = []): Promise<void> {
    const ids = [...new Set([...chosen, ...shown])];
    this.reading.update((current) => [...current, ...ids]);
    try {
      await this.loadProducts(ids);
      await this.loadDetails(chosen);
    } finally {
      this.reading.update((current) => {
        const next = [...current];
        // One entry per reading: another one of the same product goes on.
        for (const id of ids) next.splice(next.indexOf(id), 1);
        return next;
      });
    }
  }

  /** Products as the POS lists them; the ones not sellable simply do not come. */
  private async loadProducts(ids: number[]): Promise<void> {
    const missing = ids.filter((id) => !this.products().has(id));
    if (!missing.length) return;
    try {
      const page = await firstValueFrom(
        this.productService.searchProducts(
          { ids: missing, pos_optimized: true, include_stock: true, exclude_plans: true },
          1,
          missing.length,
        ),
      );
      const needsRegister = await this.needsRegister(page.products);
      this.remember(page.products);
      this.registerProducts.update((set) => {
        const others = [...set].filter((id) => !missing.includes(id));
        return new Set(needsRegister ? [...others, ...missing] : others);
      });
      this.failedProducts.update(
        (set) => new Set([...set].filter((id) => !missing.includes(id))),
      );
    } catch (error) {
      this.failedProducts.update((set) => new Set([...set, ...missing]));
      throw error;
    }
  }

  /** From the cheapest to the most expensive, as every list that adds to an order. */
  async search(query: string, page = 1): Promise<{ products: Product[]; hasMore: boolean }> {
    const found = await firstValueFrom(
      this.productService.searchProducts(
        {
          query,
          pos_optimized: true,
          include_stock: true,
          exclude_plans: true,
          sort_by: 'price_asc',
        },
        page,
        SEARCH_PAGE_SIZE,
      ),
    );
    if (page === 1) this.searchNeedsRegister.set(await this.needsRegister(found.products));
    this.remember(found.products);
    return { products: found.products, hasMore: page < found.totalPages };
  }

  /**
   * Same rule as the POS: under «Bodega de la caja» the catalog comes empty until
   * the person opens a register. Only an empty answer is worth asking about.
   */
  private async needsRegister(found: Product[]): Promise<boolean> {
    const scope = this.productService.getPosStockScope();
    if (found.length || !isRegisterStockGateActive(scope, this.cashRegister.activeSession())) {
      return false;
    }
    return isRegisterStockGateActive(
      scope,
      await firstValueFrom(this.cashRegister.fetchActiveSession()),
    );
  }

  /** Add-ons and way of measuring of the chosen products. */
  private async loadDetails(ids: number[]): Promise<void> {
    // All of them end before the lines are priced again, also when one fails.
    const results = await Promise.allSettled(
      [...new Set(ids)].map(async (id) => {
        const product = this.product(id);
        if (!product) return;
        await Promise.all([
          this.loadCapture(id, product),
          this.loadGroups(id, product),
          this.loadTierPrices(id, product),
        ]);
      }),
    );
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /** The tier while it is still active, with its prices for these lines ready. */
  async activeTier(id: number, lines: ChatOrderLine[]): Promise<PriceTier | null> {
    const tiers = await firstValueFrom(this.tiers.getActiveTiers());
    await Promise.all(
      lines.map(async ({ product_id }) => {
        const product = this.product(product_id);
        if (product) await this.loadTierPrices(Number(product.id), product);
      }),
    );
    return tiers.find((tier) => Number(tier.id) === id) ?? null;
  }

  /** These lines and the ones that go in the same item of the cart. */
  joinedKeys(keys: string[]): ReadonlySet<string> {
    const joined = this.placed().filter((group) => group.keys.some((key) => keys.includes(key)));
    return new Set([...keys, ...joined.flatMap((group) => group.keys)]);
  }

  /** Same list the POS cart applies; without it the server still charges right. */
  async loadPromotions(): Promise<void> {
    if (this.promotions) return;
    try {
      const response = await firstValueFrom(this.api.getActivePromotions());
      const list = response?.data ?? response;
      this.promotions = Array.isArray(list) ? list : [];
      this.promotionsFailed.set(false);
    } catch {
      this.promotions = null;
      this.promotionsFailed.set(true);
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
      result.set(line.key, { issue, warning: null, total: null, tier: null });
      if (issue) continue;
      const request = this.toRequest(line);
      const twin = line.measure
        ? undefined
        : groups.find((group) => !group.lines[0].measure && sameItem(group.request, request));
      if (twin) twin.lines.push(line);
      else groups.push({ request, lines: [line] });
    }

    const placed: Array<{ id: string; lines: ChatOrderLine[] }> = [];
    const block = (blocked: ChatOrderLine[], text: string, tier: string | null = null) => {
      for (const { key } of blocked) {
        result.set(key, { issue: { kind: 'blocked', text }, warning: null, total: null, tier });
      }
    };
    // The cart puts the newest line first: added backwards it reads in order.
    for (const { request, lines: twins } of groups.reverse()) {
      const notes = joinedNote(twins, (line) => lineNote(line, this.taken(line)));
      if (notes && notes.length > MAX_ITEM_NOTE) {
        block(twins, `Las notas de este producto pasan de ${MAX_ITEM_NOTE} caracteres: acórtalas.`);
        continue;
      }
      const before = new Set(this.state().items.map((item) => item.id));
      this.cart
        .addToCart({ ...request, quantity: joinedQuantity(request, twins), notes })
        .subscribe({
          next: (state) => {
            const added = state.items.find((item) => !before.has(item.id));
            if (!added) return;
            const problem = this.applyTier(added, twins);
            if (problem) {
              this.cart.removeFromCart(added.id).subscribe();
              // The tier stays in sight: taking it off is a way out.
              block(twins, problem, tierOf(twins)?.name);
            } else placed.push({ id: added.id, lines: twins });
          },
          error: (error: unknown) =>
            block(twins, error instanceof Error ? error.message : 'No se pudo agregar el producto.'),
        });
    }
    if (this.promotions?.length && this.state().items.length) {
      this.cart.applyPromotions(this.promotions).subscribe();
    }

    const items: Array<{ item: CartItem; keys: string[] }> = [];
    for (const { id, lines: twins } of placed) {
      const item = this.state().items.find((candidate) => candidate.id === id);
      if (!item) continue;
      items.push({ item, keys: twins.map(({ key }) => key) });
      const units = twins.reduce((sum, line) => sum + line.quantity, 0);
      const warning = this.cart.getOversellWarningForItem(item);
      for (const line of twins) {
        const share = twins.length === 1 ? 1 : line.quantity / units;
        result.set(line.key, {
          issue: null,
          warning,
          total: item.totalPrice * share,
          tier: item.applied_price_tier_name ?? null,
        });
      }
    }
    this.placed.set(items.reverse());
    return result;
  }

  /**
   * Price tier of the lines on their item, with the calculation of the POS.
   * Returns why the item cannot be sold like that: a line never goes in with
   * a price or a quantity different from the one the person sees.
   */
  private applyTier(item: CartItem, lines: ChatOrderLine[]): string | null {
    const tier = tierOf(lines);
    if (!tier || !acceptsTier(item, Number(tier.id))) return null;
    let problem: string | null = 'El precio de la tarifa todavía está cargando.';
    // Its prices were loaded with the product, so it answers right away.
    this.cart
      .applyTierToCartItems([item.id], tier)
      .subscribe({
        next: (state) => {
          const quantity = state.items.find(({ id }) => id === item.id)?.quantity;
          problem =
            quantity === item.quantity ? null : `No hay existencias para la tarifa ${tier.name}.`;
        },
        error: (error: unknown) => {
          problem = error instanceof Error ? error.message : 'No se pudo aplicar la tarifa.';
        },
      })
      .unsubscribe();
    return problem;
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

  /** What the order takes for the line; the rest of what was read goes to its note. */
  taken(line: ChatOrderLine): ChatOrderTaken {
    const chosen = this.chosenOptions(line);
    return {
      product_name: this.product(line.product_id)?.name ?? null,
      option_ids: chosen.map(({ option }) => Number(option.id)),
      option_names: chosen.map(({ option }) => option.name),
    };
  }

  private variantOf(line: ChatOrderLine): PosProductVariant | null {
    return this.variants(line.product_id).find((v) => Number(v.id) === line.variant_id) ?? null;
  }

  private issueOf(line: ChatOrderLine): ChatOrderIssue | null {
    const product = this.product(line.product_id);
    const reading = line.product_id !== null && this.reading().includes(line.product_id);
    if (!product) {
      if (line.product_id === null) {
        return { kind: 'product', text: 'Elige el producto o quita esta línea.' };
      }
      if (reading) return { kind: 'loading', text: 'Cargando el producto…' };
      if (this.failedProducts().has(line.product_id)) {
        return { kind: 'product', text: 'No se pudo cargar el producto.', retry: true };
      }
      return this.registerProducts().has(line.product_id)
        ? { kind: 'product', text: REGISTER_REQUIRED_MESSAGE, retry: true }
        : { kind: 'product', text: 'Este producto ya no está a la venta: elige otro.' };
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
    // Not read yet is not «has none»: it would be sold without charging them.
    if (!this.groups().has(id) || !this.captures().has(id)) {
      return reading
        ? { kind: 'loading', text: 'Cargando las opciones del producto…' }
        : { kind: 'options', text: 'No se pudieron cargar las opciones del producto.', retry: true };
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

  private async loadTierPrices(id: number, product: Product): Promise<void> {
    if (!this.canApplyTier() || product.has_multiple_price_tiers !== true) return;
    await firstValueFrom(this.tiers.getProductOverrides(id));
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
    } catch {
      // Without its groups the line says it and offers to try again.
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
function joinedNote(
  lines: ChatOrderLine[],
  noteOf: (line: ChatOrderLine) => string,
): string | undefined {
  const notes = lines.map((line) => ({ quantity: line.quantity, note: noteOf(line) }));
  if (new Set(notes.map(({ note }) => note)).size === 1) return notes[0].note || undefined;
  return notes
    .filter(({ note }) => note)
    .map(({ quantity, note }) => `${quantity}: ${note}`)
    .join(' · ');
}

const tierOf = (lines: ChatOrderLine[]): PriceTier | null =>
  lines.find((line) => line.price_tier)?.price_tier ?? null;

const tracksStock = (product: Product): boolean =>
  product.effective_track_inventory !== false && product.track_inventory !== false;
