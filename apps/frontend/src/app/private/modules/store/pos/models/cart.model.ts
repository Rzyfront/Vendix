import type { WeighedAs } from '../utils/line-units.util';
import { Product, PosProductVariant } from '../services/pos-product.service';
import { PosCustomer } from '../models/customer.model';
import type { PosShippingMethod } from './shipping.model';
import { WithholdingLine } from '../../withholding-tax/interfaces/withholding.interface';
import type { OptionDeltaParts } from '../../../../../shared/utils/option-pricing.util';
import type { DepositPaymentInput } from '../../reservations/components/service-stations/service-stations.service';

/** QUI-999 — destination the cashier can pick on a choosable line. */
export type FulfillmentChoice = 'stock' | 'production';

export interface CartItem {
  id: string;
  itemType?: 'product' | 'custom';
  product: Product;
  quantity: number;
  unitPrice: number;
  finalPrice: number;
  totalPrice: number;
  taxAmount: number;
  addedAt: Date;
  notes?: string;
  description?: string;
  taxCategoryId?: number | null;
  taxRate?: number;
  originalFinalPrice?: number;
  isPriceOverridden?: boolean;
  priceOverrideReason?: string;
  discounts?: CartDiscount[];
  variant_id?: number;
  variant_sku?: string;
  variant_attributes?: string;
  variant_display_name?: string;
  /**
   * Image URL of the selected variant, captured from `PosProductVariant.image_url`
   * at add-to-cart time. Used by the POS cart templates as the primary image
   * source before falling back to the parent product's image. Falls back to
   * `product.image_url` when the variant has no own image (most seed variants
   * have `image_id = null` in the DB).
   */
  variant_image_url?: string;
  // Weight product fields (camino LEGADO: `quantity` queda en 1 y el peso es el
  // multiplicador). Se conserva para que las líneas de peso ya existentes no
  // cambien de lectura; los productos que declaran unidad de stock ya NO pasan
  // por acá — ver `sale_unit_code` abajo.
  weight?: number;
  /** QUI-978 — unidad en la que se digitó/pesó (`weight` va en ella). */
  weight_unit?: string;
  is_weight_product?: boolean;
  /** PR #1062 ronda 4 — unidad elegida al pesar, solo para el tiquete. */
  weighed_as?: WeighedAs | null;
  /**
   * Unidades de STOCK por cada unidad de `weight_unit` (kg con stock en g ⇒
   * 1000), para descontar la pesada real y no 1 por línea. Solo existe si el
   * producto declara unidad de stock; `null` = comportamiento histórico. Ver
   * `resolveStockUnitsConsumed`.
   */
  stock_units_per_weight_unit?: number | null;
  // ===== QUI-648 · captura por unidad de venta =====
  // `quantity` vive SIEMPRE en la unidad mínima del producto (mm, g, ml,
  // unidad), igual que `order_items.quantity`. Estos tres campos son los que
  // permiten mostrar la misma escala que el cajero capturó sin tocar la
  // cantidad que viaja al backend.
  /** Unidad en la que el cajero capturó la línea ("m", "kg"). */
  sale_unit_code?: string | null;
  /** Unidades mínimas que consume UNA unidad de venta (1000 mm por metro). */
  stock_units_per_sale_unit?: number | null;
  /**
   * QUI-1080 ronda 2 — dimensión de la unidad de venta (`mass`, `length`,
   * `volume`, `count`), del catálogo de unidades. Solo las medibles muestran
   * el botón de unidad y cuentan 1 en «Cantidad» (`isMeasurableLine`).
   */
  sale_unit_dimension?: string | null;
  /**
   * QUI-978 — unidad en la que está expresado el precio publicado (la de
   * captura automática). Cuando se pesa en otra, "Base: $X/…" usa esta para
   * no mentir. Ausente = se usa `sale_unit_code` (comportamiento histórico).
   */
  price_unit_code?: string | null;
  /** Escala del precio publicado (`products.price_unit_quantity`). */
  price_unit_quantity?: number | null;
  /**
   * La línea se capturó pesando en la balanza. La balanza dejó de ser un modo
   * del producto y es un método de captura de la línea: por eso el flag vive
   * acá y no en el producto. Una línea así no ofrece selector de presentación
   * —lo pesado ya define la cantidad— y se reedita volviendo a pesar.
   */
  captured_by_scale?: boolean;
  // Multi-tarifa (Phase 5) + Empaque por tarifa.
  applied_price_tier_id?: number | null;
  applied_price_tier_name?: string | null;
  /** Orden guardada: promoción de categoría que descontó esta línea. */
  saved_category_promotion_id?: number;
  /** Código propio de la presentación, si entró leyéndolo. Viaja al guardar y al cobrar. */
  scanned_barcode?: string;
  // `is_package_unit` is true when the applied tier resolves a pack size > 1.
  is_package_unit?: boolean;
  // Resolved pack size for the applied tier (packaging cascade:
  // override_units_per_package ?? tier.units_per_package). When > 1 the cart
  // `quantity` counts PACKAGES; stock consumed = quantity * units_per_package
  // and `unitPrice`/`finalPrice` are WHOLE-PACKAGE prices.
  units_per_package?: number | null;
  // Restaurant Suite — Fase K Gap 1: when true the cart item is
  // excluded from the kitchen-fire call (`fireOrderItems` will not
  // receive its order_item_id). The product's own stock is then
  // consumed at PAYMENT time as a regular `sale` movement. The flag
  // is purely cart-local — it is NOT persisted to `order_items` so
  // no DB migration is required. Defaults to false (legacy
  // behaviour: send to kitchen).
  skipKds?: boolean;
  // QUI-653 — la línea se empaca y el cliente se la lleva. A diferencia de
  // `skipKds`, este flag SÍ se persiste: viaja a `order_items.is_takeaway` vía
  // `TableSessionAddItem`, porque el ticket de cocina y el tiquete impreso lo
  // necesitan después del cobro.
  //
  // Solo tiene sentido en el camino POS -> mesa. En una venta directa del POS
  // (sin sesión de mesa) "para llevar" no significa nada.
  //
  // ATENCIÓN: participa en la identidad de la línea igual que `skipKds` (ver la
  // clave de fusión en pos-cart.service.ts). Dos líneas del mismo plato, una
  // para llevar y otra para la mesa, son líneas DISTINTAS; fusionarlas perdería
  // una de las dos decisiones en silencio.
  isTakeaway?: boolean;
  // QUI-999 — cashier's choice for a producible restaurant line that has
  // stock: 'stock' (default, when absent) or 'production'. Sent to the server
  // as `fulfillment_destination` only for choosable lines (see
  // `fulfillmentModeForLine`). Participates in the line identity.
  fulfillmentChoice?: FulfillmentChoice;
  // QUI-431 — Serial numbers chosen by the cashier for a serialized
  // product (`requires_serial_numbers=true`). `serial_ids` are existing
  // pool rows picked from the selector; `serial_numbers` are free-text
  // entries the backend resolves-or-creates as real pool rows at payment.
  // Both are threaded onto the POS order line and sent to the backend on
  // checkout. Ignored for non-serialized products.
  serial_ids?: number[];
  serial_numbers?: string[];
  // CP-POS-SVC-BOOKING-001 — Scheduled appointment details for service lines.
  booking?: CartItemBooking;
  // Adiciones (product_options). `option_ids` viaja al servidor, que valida las
  // reglas y recalcula el precio; los nombres y el delta (por unidad) son solo
  // de visualización. Participan en la identidad de la línea.
  option_ids?: number[];
  option_labels?: string[];
  /** Notas por adición (QUI-994); paralelas a `option_ids`. */
  option_notes?: Array<{ option_id: number; note: string }>;
  /** Delta por unidad aplicado HOY a la línea (depende de la cantidad). */
  option_delta?: number;
  /** Partes per_unit/per_line: el delta se recalcula al cambiar la cantidad. */
  option_delta_parts?: OptionDeltaParts;
}

export interface CartItemBooking {
  booking_id?: number;
  provider_id?: number | null;
  provider_name?: string;
  // QUI-970 — station chosen in the scheduler for requires_station lines.
  station_id?: number | null;
  station_name?: string;
  date: string;
  start_time: string;
  end_time: string;
  notes?: string;
  service_location_type?: 'shop' | 'home';
  /** Group package (plan): people, event and the server quote of the line. */
  pax_adults?: number;
  pax_children?: number;
  departure_id?: number | null;
  plan_price_mode?: 'per_group' | 'per_person';
  /** Server total of the package (the line price; quantity is always 1). */
  quoted_price?: number;
  quoted_unit_price?: number;
  quoted_total_pax?: number;
  /** r5 P3-1: server says whether the line names the group size. */
  plan_group_sized?: boolean;
  return_date?: string | null;
  /** Product name before the package label was appended to it. */
  plan_base_name?: string;
  /**
   * QUI-1193 — what the chosen station asks to reserve (server quote): the
   * station deposit, never a sale line. `rental` = included in the priced
   * service as its minimum prepayment; `consumable` = a separate deposit of a
   * free service. Absent when the station asks nothing.
   */
  station_charge?: StationLineCharge;
  /** QUI-1193 — deposit collected in the POS for a `consumable` station line (travels with the sale). */
  deposit?: DepositPaymentInput;
}

export interface StationLineCharge {
  /** `none`: the quote was read and the station asks nothing (tells it apart from a quote never read). */
  mode: 'rental' | 'consumable' | 'none';
  min_amount: number;
  /** QUI-1283: only to explain the deposit (`rental`: value it is part of; `consumable`: the station rules). */
  total_amount?: number;
  leftover_policy?: 'refund_or_credit' | 'minimum_spend';
  accumulates_consumption?: boolean;
}

export interface PromotionProductTier {
  product_ids: number[];
  type: 'percentage' | 'fixed';
  value: number;
}

/** Líneas a las que se limita el descuento de una promoción de producto o categoría. */
export interface PromotionLineScope {
  product_ids?: number[];
  category_ids?: number[];
  /** Escala en porcentaje: el descuento se redondea línea por línea. */
  tier_percentage?: number;
  /** Escala «Por producto»: el tramo que alcanzó cada producto. */
  product_tiers?: PromotionProductTier[];
  /** Prioridad de la promoción: la menor gana la línea que dos comparten. */
  priority?: number;
}

export interface CartDiscount {
  id: string;
  type: 'percentage' | 'fixed';
  value: number;
  description: string;
  amount: number;
  promotion_id?: number;
  coupon_id?: number;
  coupon_code?: string;
  /**
   * Promoción aplicada desde la casilla de código (cuando el código no es de
   * un cupón sino de una promoción). Ocupa el lugar del cupón en el carrito;
   * el backend la cotiza como promoción manual a partir de `coupon_code`.
   */
  code_promotion_id?: number;
  is_auto_applied?: boolean;
  /**
   * Human tier/benefit label for scaled (quantity_tiered) promotions, mirroring
   * the backend enrichment ("Desde N und: -X%" / "Desde N und: -$Y"). Presentation
   * only — the discount amount is already computed. Undefined for flat promos.
   */
  badge_label?: string;
  /**
   * Backend-defined promotion priority that determined this promo as the
   * winner. With the winner-takes-all engine, the cart has at most one
   * applied discount. Surfaced for the operator audit trail.
   */
  priority?: number;
  /**
   * Names of the cart products the discount was actually applied to. Empty
   * for `scope: 'order'` (whole order) — the POS UI hides the suffix in
   * that case. Used by the cart sidebar to show "(Guanabana, Mango)" so
   * the operator knows which line the discount is hitting. Mirrors the
   * ecommerce `AppliedPromotion.applicable_descriptions` so operators and
   * shoppers see the same UX.
   */
  affected_products?: string[];
  /** Ausente = promoción de toda la orden: el descuento se reparte entre todas las líneas. */
  line_scope?: PromotionLineScope;
  /**
   * Promoción puesta con un código: lo que descuenta por sí sola. `amount` es
   * lo que AGREGA a la automática, que puede ser menos.
   */
  full_amount?: number;
  /**
   * Cupón que va a su producto: lo que descuenta en cada línea, por
   * `CartItem.id`. Ausente (todos los cupones de hoy) = se reparte entre todas.
   */
  coupon_by_line?: Readonly<Record<string, number>>;
}

export interface CartSummary {
  subtotal: number;
  taxAmount: number;
  discountAmount: number;
  /** Productos con IVA ANTES del descuento: base de la propina sugerida y del cupón. */
  grossBeforeDiscount?: number;
  total: number;
  itemCount: number;
  totalItems: number;
  /**
   * Net withholding the CUSTOMER (agente retenedor) practices on this sale
   * (role='suffered'). Reduces the amount to collect. Sourced exclusively from
   * the backend preview endpoint — never computed client-side. 0 when there is
   * no customer or no applicable withholding.
   */
  withholdingAmount?: number;
  /** Resolved withholding lines for display/breakdown (preview, informative). */
  withholdingLines?: WithholdingLine[];
}

export interface PendingBooking {
  id: number;
  booking_number: string;
  /** Station allocation for requires_station lines (QUI-970). */
  station_id?: number | null;
  product_id: number;
  product_name: string;
  product_variant_id?: number;
  variant_name?: string;
  customer_id: number;
  date: string;
  start_time: string;
  end_time: string;
  provider_name?: string;
}

/**
 * Fulfillment context carried by the cart. Mirrors the editor payload shape
 * (`UpdateOrderEditorDto` accepts `delivery_type`, `shipping_address_id`,
 * `billing_address_id`, `shipping_method_id`, `shipping_rate_id`,
 * `shipping_cost`). Nulls are intentional: an order with no shipping
 * (direct_delivery) keeps every key null and the editor endpoint treats them as
 * "no change".
 *
 * F-FLETE — quién lo escribe y quién lo lee (antes esta nota MENTÍA: decía
 * "populated by `loadFromOrder`" cuando no existía un solo escritor en todo
 * el POS, y el carril vivo de edición reconstruía el envío desde cero):
 *
 *  - ESCRITOR: `PosCartService.loadFromOrder` (`pos-cart.service.ts`), en sus
 *    DOS ramas (orden con líneas y orden vacía).
 *  - LECTORES: `PosCheckoutShellComponent.buildEditorShippingPayload` (carril
 *    VIVO, el que arma el PUT /editor) y `PosComponent.buildEditorRequest`
 *    (carril legado). Ambos deciden con `hasShipmentContext()`.
 *  - MAPEO INVERSO al wizard: `deliveryTypeToEntregaChoice()` — único sitio
 *    donde `order_delivery_type_enum` (5 valores) se colapsa a los 3 de
 *    `EntregaChoice`.
 */
export interface ShippingAddressSnapshot {
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state_province: string | null;
  country_code: string | null;
  postal_code: string | null;
  phone_number: string | null;
  latitude: number | null;
  longitude: number | null;
  municipality_code?: string | null;
}

export interface ShippingContext {
  /** Immutable order identity/owner: customer changes must not adopt this address. */
  orderId?: number | null;
  customerId?: number | null;
  shippingAddress?: ShippingAddressSnapshot | null;
  shippingMethod?: PosShippingMethod | null;
  deliveryType: string | null;
  shippingAddressId: number | null;
  billingAddressId: number | null;
  shippingMethodId: number | null;
  shippingRateId: number | null;
  shippingCost: number | null;
}

/**
 * ¿El snapshot describe una orden CON flete? Es el predicado que separa
 * "preservar el envío de la orden" de "no hay nada que preservar".
 *
 * Evidencia de flete = método de envío asignado O costo > 0. Un
 * `delivery_type` por sí solo NO alcanza: `order_delivery_type_enum` tiene
 * `direct_delivery` como DEFAULT de columna (`schema.prisma:1522`), así que
 * una venta de mostrador creada sin especificar nada ya nace
 * `direct_delivery` sin un peso de flete.
 */
export function hasShipmentContext(
  context: Pick<ShippingContext, 'shippingMethodId' | 'shippingCost'> | null | undefined,
): boolean {
  if (!context) return false;
  if (context.shippingMethodId != null) return true;
  const cost = Number(context.shippingCost ?? 0);
  return Number.isFinite(cost) && cost > 0;
}

/**
 * Mapeo inverso `order_delivery_type_enum` → carril del wizard de checkout.
 *
 * ÚNICA definición. Antes vivía duplicada y coja en dos sitios de
 * `pos.component.ts` como `delivery_type === 'home_delivery' ? 'enviar' :
 * 'llevar'`: no reconocía `dine_in` (mesa QR se veía como "llevar") y
 * colapsaba `direct_delivery` y `other` a "llevar", que es justo lo que
 * llevaba al shell a forzar `delivery_type: 'pickup'` sobre un borrador que
 * era `direct_delivery` — cambiarle la naturaleza a la orden por el solo
 * hecho de reabrirla.
 *
 * `pickup` es una recogida diferida elegida como método de envío: vuelve al
 * carril Enviar, nunca al botón Para llevar. `direct_delivery` / `other` son
 * ambiguos por sí mismos (ver
 * {@link hasShipmentContext}): se resuelven por la EVIDENCIA de flete, no por
 * la etiqueta.
 */
export function deliveryTypeToEntregaChoice(
  context: ShippingContext | null | undefined,
): 'mesa' | 'llevar' | 'enviar' {
  switch (context?.deliveryType ?? null) {
    case 'home_delivery':
      return 'enviar';
    case 'dine_in':
      return 'mesa';
    case 'pickup':
      return 'enviar';
    case 'direct_delivery':
    case 'other':
    default:
      return hasShipmentContext(context) ? 'enviar' : 'llevar';
  }
}

/** QUI-1501 — producto cancelado de la orden cargada: se muestra, nunca se cobra ni se envía. */
export interface CancelledCartLine {
  id: number;
  name: string;
  quantity: string;
  total: number;
  reason: string | null;
}

export interface CartState {
  items: CartItem[];
  /** QUI-1501 — cancelados de la orden cargada, solo como información. */
  cancelledItems?: CancelledCartLine[];
  customer: PosCustomer | null;
  notes: string;
  /**
   * Staff-only notes restored from the order on edit (e.g. "Cliente pidió
   * factura con Nit X"). Persisted into `orders.internal_notes` by the
   * editor endpoint. Empty string = no notes.
   */
  internalNotes: string;
  appliedDiscounts: CartDiscount[];
  appliedCoupon?: {
    id: number;
    code: string;
    discount_type: string;
    discount_value: number;
    /** `promotion` cuando el código de la casilla es de una promoción. */
    kind?: 'coupon' | 'promotion';
  };
  pendingBookings: PendingBooking[];
  summary: CartSummary;
  createdAt: Date;
  updatedAt: Date;
  // QUI-649 — cuando la reserva retorna booking.order, el POS adopta esa
  // orden como la orden en curso. `linkedOrderId` no-null indica que el
  // carrito es un espejo del servidor; null = carrito local clásico.
  linkedOrderId: number | null;
  linkedOrderNumber: string | null;
  /**
   * Subtotal + impuesto guardados en la orden enlazada: base con la que el
   * servidor calcula la propina al cobrarla (`flow/pay`). Se refresca al cargar
   * y al guardar la orden, no con los cambios locales.
   */
  savedTipBase?: number;
  /**
   * QUI-1341 — venta a crédito sin productos que este carrito reemplaza. Va con
   * el carrito para que salir del POS y volver no la suelte en silencio.
   */
  replacesOrderId?: number;
  /**
   * QUI-1324 — el carrito espejo de una orden (`linkedOrderId`) tiene cambios
   * locales que el cajero todavía no guardó (cantidad, peso, ítem
   * personalizado, tarifa, cliente, descuento o cupón). La ponen esas
   * mutaciones; desaparece con `loadFromOrder` (estado nuevo desde el
   * servidor) y con `PosCartService.markSaved` tras guardar. Con la marca,
   * «Imprimir ticket» imprime la pre-cuenta del carrito y no la orden guardada.
   */
  hasUnsavedChanges?: boolean;
  /**
   * Fulfillment snapshot de la orden en edición. Lo escribe
   * `PosCartService.loadFromOrder`; lo consumen el shell (PUT /editor) y
   * `buildEditorRequest`. Undefined = carrito libre (no venimos de una
   * orden), que NO es lo mismo que "orden sin envío" — esa llega con el
   * objeto poblado y sus ids en `null`.
   */
  shippingContext?: ShippingContext;
}

export interface AddToCartRequest {
  product: Product;
  quantity: number;
  /** Adiciones elegidas (ver `CartItem.option_ids`). */
  option_ids?: number[];
  option_labels?: string[];
  option_notes?: Array<{ option_id: number; note: string }>;
  option_delta?: number;
  option_delta_parts?: OptionDeltaParts;
  notes?: string;
  variant?: PosProductVariant;
  // Weight product fields (camino legado; ver `CartItem.weight`).
  // QUI-978: `weight` viaja en la unidad del precio (la principal) y
  // `weight_unit` la nombra, para que `resolveLineUnits` (frontend y backend)
  // multiplique bien. Lo digitado en otra unidad se convierte antes de mandar.
  weight?: number;
  weight_unit?: string;
  /** PR #1062 ronda 4 — unidad y cantidad elegidas ("300 g") para el tiquete. */
  weighed_as?: WeighedAs | null;
  /** Ver `CartItem.stock_units_per_weight_unit`. */
  stock_units_per_weight_unit?: number | null;
  /**
   * QUI-648 — la línea se capturó pesando. `quantity` ya viene convertido a la
   * unidad mínima (2,35 kg de un producto en gramos ⇒ 2350), así que la línea
   * NO necesita `weight`.
   */
  capturedByScale?: boolean;
  /**
   * QUI-978 — unidad de venta ELEGIDA por el cajero (puede diferir de la
   * automática del config). Sin esto la línea anota la automática.
   * `price_unit_code` es la unidad en la que está expresado el precio (la
   * automática de captura): la línea "Base: $X/kg" la usa para no mentir
   * cuando se pesó en otra unidad.
   */
  sale_unit_override?: {
    code: string;
    stock_units_per_sale_unit: number;
    price_unit_code?: string | null;
  } | null;
  /**
   * QUI-648 — presentación pistoleada. El código de barras pertenece a una
   * tarifa `sale_unit` del producto: la línea entra con esa presentación ya
   * aplicada, sin que el cajero la elija.
   */
  scannedPriceTierId?: number | null;
  /**
   * Restaurant Suite — Fase K Gap 1: when true the item is added to
   * the cart with `skipKds=true`, meaning the POS will NOT fire it
   * to the kitchen. The product's own stock is deducted at payment
   * time. The cashier UI surfaces this choice via the
   * `pos-prepared-choice-modal` for `prepared` products that track
   * inventory and have stock > 0.
   */
  skipKds?: boolean;
  /**
   * QUI-653 — la línea se agrega marcada "para llevar". Participa en la
   * identidad de la línea, así que un mismo plato pedido para llevar y para la
   * mesa produce DOS líneas y no una fusionada.
   */
  isTakeaway?: boolean;
  // QUI-431 — Pre-selected serials for serialized products. The POS opens a
  // selector modal before calling addToCart and passes the cashier's choice
  // here. `serial_ids` are pool rows; `serial_numbers` are free-text entries.
  serial_ids?: number[];
  serial_numbers?: string[];
  // CP-POS-SVC-BOOKING-001 — Booking parameters when adding a service line.
  booking?: CartItemBooking;
}

export interface AddCustomItemRequest {
  name: string;
  description?: string;
  quantity: number;
  finalPrice: number;
  taxCategory?: {
    id: number;
    name: string;
    tax_rates?: Array<{ rate: string | number }>;
  } | null;
}

export interface UpdateCartItemRequest {
  itemId: string;
  quantity: number;
  notes?: string;
  /**
   * QUI-978 — al reeditar una línea medida en otra unidad, la línea anota
   * la nueva unidad y su factor. Ausentes = se conservan los actuales.
   */
  sale_unit_code?: string | null;
  stock_units_per_sale_unit?: number | null;
  price_unit_code?: string | null;
}

export interface UpdateCartItemPriceRequest {
  itemId: string;
  finalPrice: number;
  reason?: string;
}

export interface ApplyDiscountRequest {
  type: 'percentage' | 'fixed';
  value: number;
  description: string;
  promotion_id?: number;
}

export interface CartValidationError {
  field: string;
  message: string;
  itemId?: string;
}

/**
 * QUI-1277 — `option_ids` que la caja manda al servidor por línea. Viaja
 * siempre (vacío si no se eligió nada) cuando la caja ofrece el selector, así
 * el servidor exige los grupos obligatorios. Las líneas por peso o con
 * seriales nunca abren el selector: van sin el campo, como la app móvil.
 */
export function posLineOptionIds(
  item: Pick<CartItem, 'option_ids' | 'product'>,
): number[] | undefined {
  if (item.option_ids?.length) return item.option_ids;
  if (item.product?.pricing_type === 'weight' || item.product?.requires_serial_numbers === true) {
    return undefined;
  }
  return [];
}

/**
 * QUI-1362 — `option_ids` para la cuenta de una mesa (enviar a mesa, borrador
 * de mesa y adiciones sobre la cuenta abierta). Misma regla que el cobro
 * directo: viaja vacío si no se eligió nada, así el servidor exige los grupos
 * obligatorios aunque esta caja no haya mostrado el selector.
 */
export function tableLineOptionIds(
  item: Pick<CartItem, 'option_ids' | 'product'>,
): { option_ids?: number[] } {
  const ids = posLineOptionIds(item);
  return ids ? { option_ids: [...ids] } : {};
}

/**
 * Adiciones de una línea listas para pintar (carrito y recibo): nombre y nota.
 * `option_labels` es paralelo a `option_ids`; sin nombres devuelve [].
 */
export function cartOptionLines(
  item: Pick<CartItem, 'option_ids' | 'option_labels' | 'option_notes'>,
): Array<{ label: string; note: string | null }> {
  const labels = item.option_labels ?? [];
  const ids = item.option_ids ?? [];
  const notes = new Map((item.option_notes ?? []).map((n) => [n.option_id, n.note]));
  return labels.map((label, i) => ({
    label,
    note: notes.get(ids[i]) || null,
  }));
}

/**
 * QUI-999 — what the POS offers for a line, following the decision matrix:
 *  - `choose`: producible with stock >= quantity -> selector "Del stock / A producción".
 *  - `production`: producible without stock or without inventory -> fixed badge.
 *  - `null`: not producible (the server decides: KDS or stock) or custom line.
 * `is_producible` comes from the POS product payload (batch-produced with an
 * active recipe). Restaurant gating is the caller's job.
 */
export type LineFulfillmentMode = 'choose' | 'production' | null;

/**
 * A service reservation sale: it books at least one service (a line with its
 * `booking`, or a saved booking in `pendingBookings`, which the sale sends as
 * `booking_ids`) and every line is a service, so nothing is delivered.
 * Rafael's rule: a service reservation is not a scheduled order, so the POS
 * never offers, keeps or sends the scheduled-order slot for it. Same criterion
 * as the backend guard (`isServiceReservationSale`). A sale with no
 * reservation at all (e.g. a service sold without a booking) keeps the
 * scheduled-order flow it has today.
 */
export function isServiceReservationSale(
  cartState: (Pick<CartState, 'items'> & Partial<Pick<CartState, 'pendingBookings'>>) | null | undefined,
): boolean {
  const items = cartState?.items ?? [];
  const carriesReservation =
    items.some((item) => !!item.booking) ||
    (cartState?.pendingBookings ?? []).some((b) => Number(b?.id ?? 0) > 0);
  return (
    carriesReservation &&
    items.every(
      (item) =>
        item.itemType !== 'custom' &&
        (!!item.booking || item.product?.product_type === 'service'),
    )
  );
}

export function isProducibleProduct(product: Product | undefined | null): boolean {
  return product?.is_producible === true;
}

export function fulfillmentModeForLine(
  item: Pick<CartItem, 'itemType' | 'product' | 'booking' | 'quantity'>,
): LineFulfillmentMode {
  if (item.itemType === 'custom' || item.booking) return null;
  if (!isProducibleProduct(item.product)) return null;
  const tracksInventory =
    item.product.effective_track_inventory !== false &&
    item.product.track_inventory !== false;
  const stock = Number(item.product.available_stock ?? item.product.stock ?? 0);
  // Server rule (`resolveLineDestination`): stock covers the line only when
  // `available >= quantity`. Offering the choice with less stock than the
  // quantity would let the server override it to production behind the
  // cashier's back, so the selector shows only when the whole line fits.
  const quantity = Number(item.quantity ?? 0);
  return tracksInventory && stock > 0 && stock >= quantity
    ? 'choose'
    : 'production';
}

/** Destination chip of the line: the cashier's choice or the fixed one. */
export function cartLineDestination(
  item: Pick<
    CartItem,
    'itemType' | 'product' | 'booking' | 'fulfillmentChoice' | 'quantity'
  >,
): FulfillmentChoice | null {
  const mode = fulfillmentModeForLine(item);
  if (mode === 'production') return 'production';
  if (mode === 'choose') return item.fulfillmentChoice ?? 'stock';
  return null;
}
