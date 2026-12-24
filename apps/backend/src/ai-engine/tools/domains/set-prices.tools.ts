import { createHash } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { resolveLineTotals } from '../../../common/money-kernel/tax-inclusive-math';
import { extractTypedRates } from '../../../domains/store/taxes/utils/final-price.util';
import { ProductsService } from '../../../domains/store/products/products.service';
import {
  UpdateProductDto,
  UpdateProductVariantDto,
} from '../../../domains/store/products/dto';
import {
  applyPriceAdjustment,
  BULK_ADJUSTABLE_FIELD_MAX,
  PriceAdjustmentInstruction,
} from '../../../domains/store/products/services/bulk-price-adjustment.util';
import {
  approvedState,
  asideNote,
  bulkPreviewError,
  describeAside,
  INTERRUPTED,
  isRefusal,
  listLabels,
  MAX_BULK_ITEMS,
  notApplied,
  pesos,
  plural,
  SetAside,
  toNumberOrNull,
  toolError,
} from './bulk-write.helpers';
import { readBack } from './read-back';
import {
  cleanString,
  describeError,
  toPositiveInt,
  toValidatedDto,
} from './tool-write-helpers';

/**
 * Precios de una lista o de una categoría entera en UNA aprobación.
 *
 * La tarjeta muestra el precio de hoy y el nuevo de cada producto, y ese par
 * queda firmado con la propuesta: al aplicar, el que ya no tenga el precio que
 * vio la persona se aparta en vez de recalcularse. Por eso repetir la misma
 * aprobación no puede subir dos veces.
 */

export interface SetPricesToolDeps {
  productsService: ProductsService;
}

const LABEL = 'Cambio de precios';
const DOMAIN = 'products';
const PRICE_MAX = Number(BULK_ADJUSTABLE_FIELD_MAX.base_price);

type ApplyTo = 'base' | 'sale';
type ExpectedPrice = Record<string, number | boolean | null>;

interface PriceLine {
  key: string;
  productId: number;
  variantId: number | null;
  label: string;
  /** Precio que se cobra hoy en ese campo; `null` si no tenía oferta. */
  from: number | null;
  to: number;
  /** La variante usaba el precio del producto: deshacer es volver a heredar. */
  inherited: boolean;
  belowCost: number | null;
  /** Tarifas del producto; cada una dice si ya va dentro del precio. */
  rates: ReturnType<typeof extractTypedRates>;
  /** Lo que debe seguir igual en la fila para poder escribir. */
  expected: ExpectedPrice;
  /** Si la variante hereda, lo que cobra sale del producto: también se compara. */
  expectedProduct?: ExpectedPrice;
  /** Presentaciones con precio fijo, que no se mueven con este cambio. */
  ownPriced: string[];
  /** Sigue cobrando su precio de oferta aunque cambie el normal. */
  onSale: boolean;
  /** Variantes con oferta propia: siguen cobrándola aunque cambie el producto. */
  ownOffers: string[];
  /** Oferta del producto que la variante cobra hoy y deja de cobrar. */
  lostOffer: number | null;
}

interface AsideRow extends SetAside {
  key?: string;
}

interface PricePlan {
  lines: PriceLine[];
  aside: AsideRow[];
  applyTo: ApplyTo;
  rule: string | null;
}

type PlanResult =
  | { ok: true; plan: PricePlan }
  | { ok: false; message: string; nextStep?: string };

/**
 * Lo firmado: precio que mostró la tarjeta, precio nuevo, nombre, oferta que
 * pierde y huella de lo demás que la tarjeta dijo de ese producto.
 */
type ApprovedPrices = Record<
  string,
  [number | null, number, string, number | null, string]
>;

/** Producto, variante, precio anterior (`null` = heredado) y precio puesto. */
type UndoRow = [number, number | null, number | null, number];

const keyOf = (productId: number, variantId: number | null) =>
  `${productId}:${variantId ?? 0}`;

const CHECK_FIRST =
  'Los precios sin confirmar pudieron quedar guardados: míralos con get_product_pricing y NO los vuelvas a proponer hasta saber cuáles no cambiaron.';

const round2 = (value: number) => Math.round(value * 100) / 100;

/** Oferta que de verdad se cobra: una en cero es un campo sin llenar. */
const activeOffer = (row: any): number | null =>
  row?.is_on_sale === true ? toNumberOrNull(row.sale_price) || null : null;

const variantName = (row: any): string =>
  String(row.name ?? row.sku ?? `variante ${row.id}`);

const includesTax = (line: PriceLine) =>
  line.rates.some((row) => row.is_inclusive && Number(row.rate) > 0);

/** Lo que paga el cliente, con el mismo cálculo de la venta. */
function taxNote(line: PriceLine): string {
  const { total } = resolveLineTotals(line.to, line.rates);
  if (total > line.to) {
    return includesTax(line)
      ? `(${pesos(total)} con impuestos; una parte ya va incluida)`
      : `(${pesos(total)} con impuestos)`;
  }
  return includesTax(line) ? '(impuestos incluidos)' : '';
}

/** Impuestos, costo, ofertas y presentaciones que la tarjeta avisó. */
function noticesOf(line: PriceLine): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        taxNote(line),
        line.belowCost,
        line.onSale,
        [...line.ownOffers].sort(),
        [...line.ownPriced].sort(),
      ]),
    )
    .digest('hex')
    .slice(0, 12);
}

function labelOf(product: any, variant: any): string {
  const base = product.sku ? `${product.name} (${product.sku})` : product.name;
  return variant ? `${base} — ${variantName(variant)}` : String(base);
}

/** La regla común (porcentaje o monto), o por qué no sirve. */
function readRule(
  args: Record<string, any>,
): { rule: PriceAdjustmentInstruction | null } | { problem: string } {
  const percent = toNumberOrNull(args.percent_change);
  const amount = toNumberOrNull(args.amount_change);
  const roundTo = toNumberOrNull(args.round_to);
  if (percent !== null && amount !== null) {
    return {
      problem: 'Usa percent_change o amount_change, no los dos a la vez.',
    };
  }
  if (args.round_to != null && (roundTo === null || roundTo <= 0)) {
    return {
      problem: 'round_to debe ser mayor que cero: 100 redondea a la centena.',
    };
  }
  if (percent !== null && percent <= -100) {
    return { problem: 'Bajar 100 % o más dejaría los precios en cero.' };
  }
  const change = percent ?? amount;
  if (change === null) return { rule: null };
  const kind = percent !== null ? 'pct' : 'amount';
  return {
    rule: {
      op: `${change < 0 ? 'decrease' : 'increase'}_${kind}`,
      value: Math.abs(change),
      ...(roundTo !== null && { round_to: roundTo }),
    },
  };
}

function describeRule(rule: PriceAdjustmentInstruction | null): string | null {
  if (!rule) return null;
  const value = rule.op.endsWith('_pct')
    ? `${rule.value} %`
    : pesos(rule.value);
  const verb = rule.op.startsWith('increase') ? 'Sube' : 'Baja';
  return `${verb} ${value}${rule.round_to ? `, redondeado a ${pesos(rule.round_to)}` : ''}`;
}

/** Una línea lista para aplicar, o la razón por la que se aparta. */
function planItem(
  product: any,
  item: { variantId: number | null; exact: number | null },
  rule: PriceAdjustmentInstruction | null,
  applyTo: ApplyTo,
  reservedVariants: ReadonlySet<number>,
): PriceLine | AsideRow {
  const key = keyOf(product.id, item.variantId);
  const variants: any[] = product.product_variants ?? [];
  const variant = item.variantId
    ? variants.find((row) => row.id === item.variantId)
    : null;
  const label = labelOf(product, variant);
  const aside = (reason: string): AsideRow => ({ key, label, reason });

  if (product.state === 'archived') return aside('está archivado');
  if (item.variantId && !variant) {
    return aside(`la variante ${item.variantId} no es de este producto`);
  }
  if (!variant) {
    const own = variants.filter(
      (row) => toNumberOrNull(row.price_override) !== null,
    );
    if (own.length) {
      return aside(
        `tiene variantes con precio propio, que no cambiarían (${own
          .slice(0, 10)
          .map((row) => `${row.name ?? row.sku ?? 'variante'}, id ${row.id}`)
          .join('; ')})`,
      );
    }
  }
  if (variant && reservedVariants.has(variant.id)) {
    return aside('tiene unidades apartadas en pedidos y no deja editarse');
  }

  const base = Number(product.base_price ?? 0);
  const override = variant ? toNumberOrNull(variant.price_override) : null;
  const normal = override ?? base;
  const source = variant ?? product;
  const sale = toNumberOrNull(source.sale_price);
  const onSale = source.is_on_sale === true;
  const from = applyTo === 'base' ? normal : onSale ? sale : null;
  // La variante sin precio ni oferta propios cobra la oferta del producto, y
  // cualquiera de los dos que se le ponga la reemplaza.
  const lostOffer =
    variant && !override && activeOffer(variant) === null
      ? activeOffer(product)
      : null;

  let to = item.exact;
  if (to === null) {
    if (!rule) return aside('falta decir su precio nuevo');
    if (normal <= 0) return aside('no tiene precio sobre el cual calcular');
    // La oferta se calcula sobre el precio normal: «15 % menos» es eso.
    to = Number(applyPriceAdjustment(normal, rule).next);
    if (to <= 0) return aside('quedaría en cero');
    // $120 + 8 % redondeado a cientos es $100: subir no puede bajar el precio.
    const raises = rule.op.startsWith('increase');
    if (applyTo === 'base' && (raises ? to < normal : to > normal)) {
      return aside(
        `el redondeo a ${pesos(rule.round_to ?? 0)} lo ${raises ? 'bajaría en vez de subirlo' : 'subiría en vez de bajarlo'}: di su precio exacto o usa un redondeo menor`,
      );
    }
  }
  to = round2(to);
  if (to < 0) return aside('el precio no puede ser negativo');
  if (to > PRICE_MAX) return aside('el precio es demasiado alto');
  if (to === 0 && (variant || applyTo === 'sale')) {
    return aside('no puede quedar en cero');
  }
  if (applyTo === 'sale' && to >= normal) {
    return aside(
      `la oferta (${pesos(to)}) no es menor que su precio normal (${pesos(normal)})`,
    );
  }
  if (applyTo === 'base' && onSale && (sale ?? 0) >= to) {
    return aside(
      `está en oferta a ${pesos(sale ?? 0)} y el precio nuevo no la supera`,
    );
  }
  // Calculado sobre el precio normal, el cliente pagaría otro cambio del que se
  // pidió («sube 8 %» sería 35 %). Con un precio exacto sí se sabe qué quiere.
  if (
    lostOffer !== null &&
    item.exact === null &&
    (applyTo === 'base' || to >= lostOffer)
  ) {
    return aside(
      `hoy cobra ${pesos(lostOffer)} por la oferta del producto y la perdería: di su precio exacto o cambia el producto`,
    );
  }
  const offers = variant
    ? []
    : variants.flatMap((row) => {
        const price = activeOffer(row);
        return price === null ? [] : [{ row, price }];
      });
  const blocking = offers.filter(({ price }) => price >= to);
  if (applyTo === 'base' && blocking.length) {
    return aside(
      `tiene variantes en oferta que el precio nuevo no supera (${blocking
        .slice(0, 10)
        .map(
          ({ row, price }) =>
            `${variantName(row)} a ${pesos(price)}, id ${row.id}`,
        )
        .join('; ')})`,
    );
  }
  if (from === to && lostOffer === null) {
    return aside(`ya cuesta ${pesos(to)}`);
  }

  // Al recibir mercancía de una variante, el costo queda en ella y no en el
  // producto: se compara con la más cara de las que van a cobrar este precio.
  const followers = variants.filter((row) => activeOffer(row) === null);
  const costed = variant ? [variant] : followers.length ? followers : [null];
  const cost = Math.max(
    ...costed.map(
      (row) =>
        toNumberOrNull(row?.cost_price) ||
        toNumberOrNull(product.cost_price) ||
        0,
    ),
  );
  // Precio de N unidades («$5.000 el metro» con existencias en milímetros).
  const scale = Math.max(Number(product.price_unit_quantity ?? 1), 1);
  const rates = extractTypedRates(product);
  // Con impuesto incluido, a la tienda solo le queda la base.
  const { base: earned } = resolveLineTotals(to, rates);
  return {
    key,
    productId: product.id,
    variantId: variant ? variant.id : null,
    label,
    from,
    to,
    inherited: !!variant && override === null,
    belowCost: cost && earned < cost * scale ? round2(cost * scale) : null,
    rates,
    // La oferta se calcula sobre el precio normal: también debe seguir igual.
    expected: {
      ...(variant ? { price_override: override } : { base_price: base }),
      ...(applyTo === 'sale' && { is_on_sale: onSale, sale_price: sale }),
    },
    ...(variant &&
      !override && {
        expectedProduct: {
          base_price: base,
          is_on_sale: product.is_on_sale ?? null,
          sale_price: toNumberOrNull(product.sale_price),
        },
      }),
    ownPriced: (product.price_tier_overrides ?? [])
      .filter(
        (row: any) =>
          !row.variant_id || !variant || row.variant_id === variant.id,
      )
      .map((row: any) => String(row.price_tier?.name ?? 'presentación')),
    onSale: applyTo === 'base' && onSale,
    ownOffers: offers.map(
      ({ row, price }) => `${variantName(row)} a ${pesos(price)}`,
    ),
    lostOffer,
  };
}

/** Deja solo lo que la persona vio en la tarjeta, al precio que vio. */
function keepApproved(plan: PricePlan, approved: ApprovedPrices): void {
  const pending = new Map(Object.entries(approved));
  plan.lines = plan.lines.filter((line) => {
    const shown = pending.get(line.key);
    pending.delete(line.key);
    const samePrice = shown?.[0] === line.from;
    const sameOffer = shown?.[3] === line.lostOffer;
    if (shown && samePrice && sameOffer) {
      line.to = shown[1];
      if (shown[4] === noticesOf(line)) return true;
    }
    plan.aside.push({
      key: line.key,
      label: line.label,
      reason:
        shown && samePrice
          ? sameOffer
            ? 'su impuesto, su costo o sus ofertas cambiaron y la tarjeta ya no era exacta'
            : 'la oferta del producto cambió después de aprobar'
          : shown
            ? `cambió de precio después de aprobar (la tarjeta mostraba ${shown[0] === null ? 'sin oferta' : pesos(shown[0])} y ahora es ${line.from === null ? 'sin oferta' : pesos(line.from)})`
            : 'no estaba en la tarjeta aprobada',
    });
    return false;
  });
  const explained = new Set(plan.aside.map((row) => row.key));
  for (const [key, [, , label]] of pending) {
    if (explained.has(key)) continue;
    plan.aside.push({ key, label, reason: 'ya no está en la lista' });
  }
}

export function createSetPricesTools(
  deps: SetPricesToolDeps,
): RegisteredTool[] {
  const { productsService } = deps;

  /**
   * La corre la tarjeta para proponer y la vuelve a correr quien aplica: son
   * dos lecturas distintas de la tienda, a propósito.
   */
  async function resolvePlan(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<PlanResult> {
    const fail = (message: string, nextStep?: string): PlanResult => ({
      ok: false,
      message,
      nextStep,
    });
    if (!storeId) {
      return fail(
        'Sin tienda en contexto: los precios se cambian siempre dentro de una tienda.',
      );
    }
    const applyTo = cleanString(args.apply_to) ?? 'base';
    if (applyTo !== 'base' && applyTo !== 'sale') {
      return fail('apply_to solo acepta "base" (precio normal) o "sale" (oferta).');
    }
    const read = readRule(args);
    if ('problem' in read) return fail(read.problem);
    const { rule } = read;

    const items: any[] = Array.isArray(args.items) ? args.items : [];
    const categoryId = toPositiveInt(args.category_id);
    if (!items.length === !categoryId) {
      return fail(
        'Di a qué productos: items (la lista) o category_id (la categoría entera), uno de los dos.',
        'Consigue los product_id con find_products o la categoría con list_categories.',
      );
    }
    if (items.length > MAX_BULK_ITEMS) {
      return fail(
        `Caben hasta ${MAX_BULK_ITEMS} productos por aprobación y llegaron ${items.length}.`,
        `Parte la lista en grupos de ${MAX_BULK_ITEMS} y propón el primero.`,
      );
    }
    if (categoryId && !rule) {
      return fail(
        'Para una categoría entera falta percent_change o amount_change.',
      );
    }

    const ids = items
      .map((item) => toPositiveInt(item?.product_id))
      .filter((id): id is number => id !== null);
    const context = await productsService.findProductsForPriceChangeForAgent({
      ...(categoryId ? { category_id: categoryId } : { ids: [...new Set(ids)] }),
      take: MAX_BULK_ITEMS,
    });
    if (categoryId && !context.products.length) {
      return fail(
        'Esa categoría no existe en esta tienda o no tiene productos activos.',
        'Revisa el category_id con list_categories.',
      );
    }
    if (categoryId && context.total > MAX_BULK_ITEMS) {
      return fail(
        `La categoría tiene ${context.total} productos activos y caben hasta ${MAX_BULK_ITEMS} por aprobación.`,
        `Lista sus productos con list_products y propón grupos de ${MAX_BULK_ITEMS} con items.`,
      );
    }

    const byId = new Map(context.products.map((row) => [row.id, row]));
    const reserved = new Set(context.reserved_variant_ids);
    const wanted = categoryId
      ? context.products.map((row) => ({ product_id: row.id }))
      : items;
    const times = new Map<string, number>();
    const itemKey = (item: any) =>
      keyOf(Number(item?.product_id), toPositiveInt(item?.product_variant_id));
    for (const item of wanted) {
      times.set(itemKey(item), (times.get(itemKey(item)) ?? 0) + 1);
    }

    const plan: PricePlan = {
      lines: [],
      aside: [],
      applyTo,
      rule: describeRule(rule),
    };
    const seen = new Set<string>();
    for (const item of wanted as any[]) {
      const key = itemKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      const product = byId.get(Number(item?.product_id));
      if (!product) {
        plan.aside.push({
          key,
          label: `Producto ${item?.product_id ?? 'sin id'}`,
          reason: 'no se encontró en esta tienda',
        });
        continue;
      }
      if ((times.get(key) ?? 0) > 1) {
        plan.aside.push({
          key,
          label: labelOf(product, null),
          reason: 'viene repetido en la lista',
        });
        continue;
      }
      const outcome = planItem(
        product,
        {
          variantId: toPositiveInt(item.product_variant_id),
          exact: toNumberOrNull(item.new_price),
        },
        rule,
        applyTo,
        reserved,
      );
      if ('reason' in outcome) plan.aside.push(outcome);
      else plan.lines.push(outcome);
    }
    if (!plan.lines.length) {
      return fail(
        `No hay ningún precio para cambiar. ${describeAside(plan.aside)}.`,
        'Aclara estas dudas con la persona en un solo mensaje y vuelve a llamar una vez con la lista completa.',
      );
    }
    return { ok: true, plan };
  }

  function warningsOf(plan: PricePlan): string[] {
    const below = plan.lines.filter((line) => line.belowCost !== null);
    const onSale = plan.lines.filter((line) => line.onSale);
    const free = plan.lines.filter((line) => line.to === 0);
    const ownPriced = plan.lines.filter((line) => line.ownPriced.length);
    const ownOffers = plan.lines.filter((line) => line.ownOffers.length);
    const lost = plan.lines.filter((line) => line.lostOffer !== null);
    return [
      below.length
        ? `⚠ ${plural(below.length, 'producto quedaría', 'productos quedarían')} por debajo de su costo: van de primeros en la lista.`
        : null,
      free.length
        ? `⚠ ${plural(free.length, 'producto quedaría', 'productos quedarían')} en cero: se podrían vender gratis.`
        : null,
      onSale.length
        ? `${plural(onSale.length, 'está en oferta y sigue', 'están en oferta y siguen')} cobrando su precio de oferta.`
        : null,
      ownOffers.length
        ? `⚠ Tienen variantes con oferta propia, que siguen cobrando esa oferta: ${listLabels(ownOffers.map((line) => `${line.label} (${line.ownOffers.slice(0, 10).join(', ')}${line.ownOffers.length > 10 ? ` y ${line.ownOffers.length - 10} más` : ''})`))}.`
        : null,
      lost.length
        ? `⚠ Hoy cobran la oferta del producto y dejarían de usarla: ${listLabels(lost.map((line) => `${line.label} (de ${pesos(line.lostOffer!)} a ${pesos(line.to)})`))}.`
        : null,
      ownPriced.length
        ? `⚠ Tienen presentaciones o tarifas con precio propio, que no cambian: ${listLabels(ownPriced.map((line) => `${line.label} (${[...new Set(line.ownPriced)].join(', ')})`))}.`
        : null,
      asideNote(plan.aside),
    ].filter((note): note is string => note !== null);
  }

  function changeOf(line: PriceLine): ToolPreview['changes'][number] {
    return {
      field: `price:${line.key}`,
      label: line.label,
      from: [
        line.from === null ? 'Sin oferta' : pesos(line.from),
        line.lostOffer !== null
          ? `(hoy cobra ${pesos(line.lostOffer)} por la oferta del producto)`
          : '',
      ]
        .filter(Boolean)
        .join(' '),
      to: [
        pesos(line.to),
        taxNote(line),
        line.belowCost !== null
          ? `⚠ por debajo del costo (${pesos(line.belowCost)})`
          : '',
      ]
        .filter(Boolean)
        .join(' '),
    };
  }

  async function writePrice(
    line: Pick<PriceLine, 'productId' | 'variantId'>,
    data: Record<string, unknown>,
    /** Si otra persona lo cambió mientras tanto, no se escribe. */
    expected: ExpectedPrice,
    expectedProduct?: ExpectedPrice,
  ): Promise<void> {
    if (line.variantId) {
      const checked = toValidatedDto(UpdateProductVariantDto, data);
      if (!checked.ok) throw new BadRequestException(checked.message);
      await productsService.updateVariant(line.variantId, checked.dto, {
        expected_values: expected,
        ...(expectedProduct && { expected_product_values: expectedProduct }),
      });
      return;
    }
    const checked = toValidatedDto(UpdateProductDto, data);
    if (!checked.ok) throw new BadRequestException(checked.message);
    await productsService.update(line.productId, checked.dto, {
      lean: true,
      expected_values: expected,
    });
  }

  /** Precio guardado hoy en el mismo campo que se cambió. */
  function storedPrice(
    products: any[],
    row: Pick<PriceLine, 'productId' | 'variantId'>,
    applyTo: ApplyTo,
  ): number | null {
    const product = products.find((entry) => entry.id === row.productId);
    const source = row.variantId
      ? product?.product_variants?.find(
          (entry: any) => entry.id === row.variantId,
        )
      : product;
    return toNumberOrNull(
      applyTo === 'sale'
        ? source?.sale_price
        : row.variantId
          ? source?.price_override
          : source?.base_price,
    );
  }

  /** ¿Ya quedó como se pidió? La oferta también tiene que estar prendida. */
  function isApplied(products: any[], line: PriceLine, applyTo: ApplyTo): boolean {
    if (storedPrice(products, line, applyTo) !== line.to) return false;
    if (applyTo === 'base') return true;
    const product = products.find((entry) => entry.id === line.productId);
    const source = line.variantId
      ? product?.product_variants?.find((entry: any) => entry.id === line.variantId)
      : product;
    return source?.is_on_sale === true;
  }

  const reread = async (rows: ReadonlyArray<Pick<PriceLine, 'productId'>>) =>
    (
      await productsService.findProductsForPriceChangeForAgent({
        ids: [...new Set(rows.map((row) => row.productId))],
        take: MAX_BULK_ITEMS,
      })
    ).products;

  /** NO es atómico: cada precio se guarda aparte y se dice cuál no quedó. */
  async function applyPlan(
    plan: PricePlan,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const applied: PriceLine[] = [];
    const failed: SetAside[] = [];
    // Una falla que no sea un rechazo pudo alcanzar a guardar.
    const fallen: Array<{ line: PriceLine; reason: string }> = [];
    // Variantes primero: si la lista también cambia su producto, ese cambio
    // propio no debe confundirse con el de otra persona.
    const ordered = [
      ...plan.lines.filter((line) => line.variantId),
      ...plan.lines.filter((line) => !line.variantId),
    ];
    for (const line of ordered) {
      if (signal?.aborted) {
        failed.push({ label: line.label, reason: INTERRUPTED });
        continue;
      }
      try {
        await writePrice(
          line,
          plan.applyTo === 'sale'
            ? { sale_price: line.to, is_on_sale: true }
            : line.variantId
              ? { price_override: line.to }
              : { base_price: line.to },
          line.expected,
          line.expectedProduct,
        );
        applied.push(line);
      } catch (error) {
        const reason = describeError(error).message;
        if (isRefusal(error)) failed.push({ label: line.label, reason });
        else fallen.push({ line, reason });
      }
    }
    const unsure: SetAside[] = [];
    if (fallen.length) {
      // Se relee antes de sugerir repetir: el que ya quedó con su precio, cambió.
      const products = await reread(fallen.map(({ line }) => line)).catch(
        (): any[] => [],
      );
      for (const { line, reason } of fallen) {
        if (isApplied(products, line, plan.applyTo)) applied.push(line);
        else unsure.push({ label: line.label, reason });
      }
    }
    if (!applied.length) {
      return unsure.length
        ? toolError(
            `No pude confirmar si cambiaron ${plural(unsure.length, 'precio', 'precios')}. ${describeAside(unsure)}.${failed.length ? ` No se cambiaron: ${describeAside(failed)}.` : ''}`,
            CHECK_FIRST,
          )
        : notApplied(
            `No se cambió ningún precio. ${describeAside(failed)}.`,
            'Explica la razón; no repitas la misma propuesta sin corregirla.',
          );
    }

    const check = await readBack(
      () => reread(applied),
      (products) =>
        applied
          .filter(
            (line) => storedPrice(products, line, plan.applyTo) !== line.to,
          )
          .map((line) => line.label),
      'get_product_pricing',
    );
    const wrong = check.verificado ? check.quedo : [];
    return JSON.stringify({
      summary: [
        `${applied.length - wrong.length} de ${plural(plan.lines.length, 'precio quedó cambiado', 'precios quedaron cambiados')}`,
        failed.length ? `${failed.length} no se cambiaron` : '',
        unsure.length ? `${unsure.length} sin confirmar` : '',
        wrong.length ? `${wrong.length} no quedaron con el precio pedido` : '',
        plan.aside.length ? `${plan.aside.length} se apartaron` : '',
      ]
        .filter(Boolean)
        .join('; ')
        .concat('.'),
      data: {
        campo: plan.applyTo === 'sale' ? 'precio de oferta' : 'precio normal',
        columnas: [
          'product_id',
          'product_variant_id',
          'nombre',
          'antes',
          'ahora',
        ],
        cambiados: applied.map((line) => [
          line.productId,
          line.variantId,
          line.label,
          line.from,
          line.to,
        ]),
        ...(wrong.length && { no_quedaron: wrong }),
        ...(failed.length && { fallaron: describeAside(failed) }),
        ...(unsure.length && { sin_confirmar: describeAside(unsure) }),
        ...(plan.aside.length && { apartados: describeAside(plan.aside) }),
      },
      verificado: check.verificado,
      ...(!check.verificado && { nota: check.nota }),
      ...(plan.applyTo === 'base' && {
        para_volver_atras:
          'Si la persona pide devolverlos, propón set_prices con items y new_price = «antes».',
      }),
      ...((failed.length || unsure.length || plan.aside.length) && {
        next_step: [
          failed.length || plan.aside.length
            ? 'Cuenta cuáles no cambiaron y por qué. Si la persona lo corrige, llama otra vez SOLO con esos productos.'
            : '',
          unsure.length ? CHECK_FIRST : '',
        ]
          .filter(Boolean)
          .join(' '),
      }),
    });
  }

  return [
    {
      name: 'set_prices',
      version: '1',
      domain: DOMAIN,
      requiresConfirmation: true,
      revalidatesRows: true,
      description:
        'Cambia de una vez el precio de hasta 100 productos o variantes, o de una categoría entera. Úsala para «sube 8 % todo lo de aseo y redondea a cientos», «bájale $500 a estos» o una lista de precios nuevos. No la uses para un solo producto (update_product_price) ni para tarifas por volumen o cliente (manage_product_price_tiers). Requiere los product_id (find_products) o el category_id (list_categories). El precio va como se guarda: si el producto tiene el impuesto incluido, es el precio al público y NO se le quita el impuesto; si el impuesto se suma, va sin impuestos. Devuelve el precio de antes y el de ahora de cada uno; aparta con su razón los dudosos y avisa los que quedan bajo el costo. Propónla como ÚNICO paso de propose_write_batch, con la lista completa: así la tarjeta ofrece Deshacer. Ejemplo: {"category_id": 7, "percent_change": 8, "round_to": 100}.',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_BULK_ITEMS,
            description: 'La lista completa. Excluyente con category_id.',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'number' },
                product_variant_id: {
                  type: 'number',
                  description: 'Si el cambio es de una sola presentación.',
                },
                new_price: {
                  type: 'number',
                  description:
                    'Precio exacto; se guarda tal cual, sin redondear ni quitarle impuestos. Con impuesto incluido es lo que paga el cliente. Si falta, se calcula con la regla común.',
                },
              },
              required: ['product_id'],
            },
          },
          category_id: {
            type: 'number',
            description: 'Todos los productos activos de la categoría.',
          },
          percent_change: {
            type: 'number',
            description: '8 sube 8 %, -15 baja 15 %.',
          },
          amount_change: {
            type: 'number',
            description: 'Pesos que se suman (o se restan, si es negativo).',
          },
          round_to: {
            type: 'number',
            description: 'Redondea al múltiplo más cercano: 50, 100, 1000.',
          },
          apply_to: {
            type: 'string',
            enum: ['base', 'sale'],
            description:
              'base (por defecto): precio normal. sale: pone la oferta, calculada sobre el precio normal.',
          },
        },
      },
      discovery: {
        examples: [
          {
            intent: 'Subir 8 % una categoría y redondear a cientos',
            arguments: { category_id: 7, percent_change: 8, round_to: 100 },
          },
        ],
        dependencies: ['find_products', 'list_categories'],
      },
      requiredPermissions: ['store:products:update'],
      preview: async (args, context): Promise<ToolPreview> => {
        const resolved = await resolvePlan(args, context.store_id);
        if (!resolved.ok) {
          return bulkPreviewError(
            LABEL,
            DOMAIN,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
          );
        }
        const { plan } = resolved;
        const warnings = warningsOf(plan);
        const inclusive = plan.lines.filter(includesTax).length;
        const taxed = plan.lines.some((line) =>
          line.rates.some((row) => Number(row.rate) > 0),
        );
        const taxes = !taxed
          ? ''
          : inclusive === 0
            ? ', sin impuestos'
            : inclusive === plan.lines.length
              ? ', con el impuesto incluido'
              : `; ${inclusive} ya ${inclusive === 1 ? 'trae' : 'traen'} el impuesto incluido y los demás van sin impuestos`;
        const field =
          plan.applyTo === 'sale' ? 'precio de oferta' : 'precio normal';
        return {
          status: warnings.length ? 'warning' : 'ok',
          target: plural(plan.lines.length, 'producto', 'productos'),
          label: `Cambiar ${plural(plan.lines.length, 'precio', 'precios')}`,
          // En 100 filas, los que pierden plata no pueden quedar perdidos.
          changes: [
            ...plan.lines.filter((line) => line.belowCost !== null),
            ...plan.lines.filter((line) => line.belowCost === null),
          ].map(changeOf),
          message: [
            `${plan.rule ? `${plan.rule} el` : 'Cambia el'} ${field} de ${plural(plan.lines.length, 'producto', 'productos')}${taxes}.`,
            ...warnings,
          ].join(' '),
          domain: DOMAIN,
          affectedRecords: plan.lines.length,
          approvedState: Object.fromEntries(
            plan.lines.map((line) => [
              line.key,
              [
                line.from,
                line.to,
                line.label,
                line.lostOffer,
                noticesOf(line),
              ],
            ]),
          ) satisfies ApprovedPrices as Record<string, unknown>,
        };
      },
      handler: async (args, context) => {
        try {
          const resolved = await resolvePlan(args, context.store_id);
          if (!resolved.ok) {
            return notApplied(resolved.message, resolved.nextStep);
          }
          const { plan } = resolved;
          const approved = approvedState<ApprovedPrices>(args);
          if (approved) keepApproved(plan, approved);
          if (!plan.lines.length) {
            return notApplied(
              `No se cambió ningún precio. ${describeAside(plan.aside)}.`,
              'Cuéntale a la persona qué cambió y propón de nuevo SOLO si lo pide.',
            );
          }
          return await applyPlan(plan, context.signal);
        } catch (error) {
          return toolError(
            `No se pudieron cambiar los precios: ${describeError(error).message}`,
            'Comprueba con get_product_pricing cuáles alcanzaron a cambiar antes de volver a proponer.',
          );
        }
      },
      compensate: {
        label: 'Restaurar los precios anteriores',
        // La oferta también prende «en oferta»: devolverla inventaría estado.
        capture: async (args, context) => {
          const resolved = await resolvePlan(args, context.store_id);
          if (!resolved.ok || resolved.plan.applyTo === 'sale') return null;
          const { plan } = resolved;
          const approved = approvedState<ApprovedPrices>(args);
          if (approved) keepApproved(plan, approved);
          if (!plan.lines.length) return null;
          return plan.lines.map((line): UndoRow => [
            line.productId,
            line.variantId,
            line.inherited ? null : line.from,
            line.to,
          ]);
        },
        undo: async ({ snapshot }) => {
          const rows = (snapshot as UndoRow[]).map(
            ([productId, variantId, previous, applied]) => ({
              productId,
              variantId,
              previous,
              applied,
            }),
          );
          const products = await reread(rows);
          // Solo lo que sigue como lo dejó el lote: lo demás ya es de otro.
          const intact = rows.filter(
            (row) => storedPrice(products, row, 'base') === row.applied,
          );
          let restored = 0;
          for (const row of intact) {
            try {
              await writePrice(
                row,
                row.variantId
                  ? { price_override: row.previous }
                  : { base_price: row.previous },
                row.variantId
                  ? { price_override: row.applied }
                  : { base_price: row.applied },
              );
              restored += 1;
            } catch {
              // Se cuenta abajo como no restaurado; los demás siguen.
            }
          }
          if (!restored) {
            throw new VendixHttpException(
              ErrorCodes.SYS_CONFLICT_001,
              'Los precios cambiaron después del lote; no restauré ninguno.',
            );
          }
          const left = rows.length - restored;
          return `${plural(restored, 'precio restaurado', 'precios restaurados')}.${left ? ` ${left} no, porque ya no tenían el precio que puso el lote o no dejaron editarse.` : ''}`;
        },
      },
    },
  ];
}
