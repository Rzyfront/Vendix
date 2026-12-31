import { order_state_enum } from '@prisma/client';
import { generateSlug, slugLookupCandidates } from '@common/utils/slug.util';
import {
  DOCUMENT_TYPE_CODES,
  DOCUMENT_TYPE_RULES,
  DocumentTypeCode,
} from '@common/constants/document-types';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { resolveLineTotals } from '../../../common/money-kernel/tax-inclusive-math';
import {
  extractTypedRates,
  TypedTaxRate,
} from '../../../domains/store/taxes/utils/final-price.util';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { cautionSummary, readBack, warningsLine } from './read-back';
import {
  cleanString,
  describeError,
  toPositiveInt,
  toValidatedDto,
} from './tool-write-helpers';
import { ProductsService } from '../../../domains/store/products/products.service';
import {
  CreateProductDto,
  UpdateProductDto,
  UpdateProductVariantDto,
} from '../../../domains/store/products/dto';
import { ProductType } from '../../../domains/store/products/dto/product-enums';
import { CustomersService } from '../../../domains/store/customers/customers.service';
import { CreateCustomerDto } from '../../../domains/store/customers/dto/create-customer.dto';
import { UpdateCustomerDto } from '../../../domains/store/customers/dto/update-customer.dto';
import {
  OrderFlowService,
  VALID_TRANSITIONS,
} from '../../../domains/store/orders/order-flow/order-flow.service';
import { orderBalanceDue } from '../../../domains/store/orders/shared/pending-balance.util';
import { ORDER_STATE_LABELS } from '../../../domains/store/orders/utils/order-labels.util';
import { getSettledOrderAmount } from '../../../domains/store/payments/services/payment-validator.service';
import { isCancelledCreditSale } from '../../../domains/store/orders/order-flow/credit-sale-closed.util';
import { DispatchNotesService } from '../../../domains/store/dispatch-notes/dispatch-notes.service';
import type { DispatchTicketQueueService } from '../../../domains/store/vendix-print/services/dispatch-ticket-queue.service';
import { unprintedTicketsNotice } from '../../../domains/store/vendix-print/utils/unprinted-tickets.util';
import {
  EVERY_LINE_CANCELLED_MESSAGE,
  dispatchedUnitsByLine,
  isEveryLineCancelled,
  pendingOrderLines,
  pendingUnits as sumPendingUnits,
  type DispatchableOrderLine,
} from '../../../domains/store/dispatch-notes/utils/pending-order-lines.util';
import { CreateFromOrderDto } from '../../../domains/store/dispatch-notes/dto/create-from-order.dto';

/**
 * Las escrituras TIPADAS de Vexi: los seis dominios donde vale la pena una
 * herramienta a mano en vez del puente genérico.
 *
 * ## Esto ya NO es una lista de veto
 *
 * Este bloque declaraba que Vexi no podía tocar fiscal, nómina, suscripción,
 * cierres de caja, movimientos de dinero ni archivados, y que ante una petición de
 * esas familias debía negarse. **Eso dejó de ser cierto.** El puente genérico
 * (`api-bridge.tools.ts`) alcanza cualquier ruta que el catálogo de permisos
 * autorice al usuario, incluidas todas esas, y el registro de capacidades
 * (`capability-registry.service.ts`) las publica como capacidades reales. Un
 * comentario que afirme lo contrario es peor que ninguno: el próximo desarrollador
 * lo lee, cree que existe un veto que el código no aplica, y diseña sobre una
 * garantía inexistente.
 *
 * Lo que protege esos dominios hoy no es una lista de prohibiciones, son tres
 * mecanismos que aplican a TODA escritura, tipada o no:
 *
 *  1. **Aprobación explícita, una por cambio.** Todo `requiresConfirmation` acuña
 *     un token de un solo uso ligado a (usuario, herramienta, argumentos). Nada se
 *     aplica sin que la persona haya visto ese diff exacto y dicho sí.
 *  2. **Permisos reales del usuario.** El puente replica el token del llamante
 *     sobre HTTP interno, así que atraviesa los mismos guards que el navegador. Si
 *     la persona no puede liquidar nómina, Vexi tampoco.
 *  3. **Advertencia de irreversibilidad.** `IRREVERSIBLE_DOMAINS` inyecta en la
 *     tarjeta la frase que explica qué no se deshace —una emisión ante la DIAN, un
 *     cierre de caja, un pago aplicado— antes de pedir el sí.
 *
 * La razón para escribir una herramienta tipada aquí sigue siendo válida, pero es
 * otra: mejor `preview`, mejores mensajes de error y validación de dominio que el
 * puente genérico no puede derivar del DTO. No es un permiso que el puente no tenga.
 *
 * ## Por qué cada herramienta tiene `preview` y `requiresConfirmation`
 *
 * `AIToolRegistry.executeTool()` intercepta toda herramienta con
 * `requiresConfirmation: true` que llegue sin token: corre este `preview`,
 * acuña un token ligado a (usuario, herramienta, argumentos) y lanza
 * `AI_AGENT_005` con el diff dentro. **El rechazo ES la propuesta.** Por eso
 * aquí no hay ningún plumbing de propose/confirm: basta con que el `preview`
 * describa fielmente el cambio.
 *
 * Un `preview` que devuelve `status: 'error'` no acuña token: la ejecución
 * muere ahí. Se usa para lo imposible (producto inexistente, orden ya
 * remisionada, transición vetada), nunca para lo meramente arriesgado — eso es
 * `warning`, que sí deja aprobar.
 *
 * ## Doctrina: el `handler` NO confía en el `preview`
 *
 * Entre la propuesta y la aprobación pasa tiempo real: alguien vendió, otro
 * ajustó el precio, la orden cambió de estado. Cada `handler` vuelve a leer y
 * a validar sus propias precondiciones desde cero — misma doctrina que
 * `products-bulk-edit.service.ts:137-150`, donde el preview replica las
 * precondiciones en lectura y el apply delega íntegramente en el servicio de
 * dominio.
 *
 * ## Doctrina: los handlers NO lanzan
 *
 * Un `throw` sale del handler y el registry lo convierte en `AI_AGENT_003`, un
 * error opaco que el modelo no puede explicarle al usuario ni corregir. Todo
 * handler captura y devuelve `JSON.stringify({ error, next_step })` en español.
 * (El registry sí lanza para el gate de confirmación: eso es otra cosa y está
 * bien.)
 *
 * ## Reparto del registro (decisión)
 *
 * Las escrituras curadas son CUATRO fábricas en vez de una (la de inventario
 * vive en `stock-adjust.tools.ts`), y cada módulo de dominio
 * registra la suya desde su propio `onModuleInit`:
 *
 *  | Fábrica                     | Módulo que la registra | Servicios que inyecta            |
 *  | --------------------------- | ---------------------- | -------------------------------- |
 *  | `createInventoryWriteTools` | `InventoryModule`      | `InventoryAdjustmentsService`    |
 *  | `createProductWriteTools`   | `ProductsModule`       | `ProductsService`                |
 *  | `createCustomerWriteTools`  | `CustomersModule`      | `CustomersService`               |
 *  | `createOrderWriteTools`     | `OrdersModule`         | `OrderFlowService`, `DispatchNotesService` |
 *
 * La alternativa —un solo módulo registrando las seis— obligaría a ese módulo a
 * importar los otros tres para inyectar sus servicios, creando aristas
 * cruzadas entre dominios que hoy no existen (Inventario no conoce Clientes, y
 * Productos no conoce Órdenes). Cada dominio ya inyecta el servicio que su
 * escritura necesita, así que este reparto no cuesta un import nuevo en ningún
 * módulo. `AIToolRegistry` viene del `AIEngineModule` `@Global()`: se inyecta
 * SIN importar ese módulo, que es justo lo que evita el ciclo.
 *
 * ## Doctrina: se reutiliza el servicio de dominio, nunca la base cruda
 *
 * Ni siquiera para LEER: previsualizar y re-verificar también pasa por
 * métodos `*ForAgent` del servicio dueño, que es quien conoce el scope tenant
 * y la forma del schema. Toda escritura pasa por el servicio dueño de la
 * regla, porque ahí viven efectos que una escritura directa se saltaría en
 * silencio:
 *
 *  - `InventoryAdjustmentsService.createAdjustment` → `StockLevelManager`
 *    (costeo CPP/FIFO, `inventory_transactions`, `syncProductStock`) + evento
 *    `inventory.adjusted`, que es lo que produce el asiento contable.
 *  - `ProductsService.update/create` → unicidad de slug/SKU/código de barras,
 *    UoM, categorías, impuestos, tramos, guardas de reserva activa.
 *  - `CustomersService.create/update` → rol `customer`, `store_users`,
 *    normalización de documento, unicidad por organización, `customer.created`.
 *  - `OrderFlowService.forceOrderState` → único escritor de `orders.state`;
 *    libera o consume reservas y emite `order.shipped` (QUI-557).
 *  - `DispatchNotesService.createFromOrder` → numeración, snapshot de
 *    dirección, `dispatch_fulfillment` y el evento `dispatch_note.confirmed`.
 *
 * ## Multi-tenant
 *
 * El scope tenant lo aplica el servicio dueño en cada método `*ForAgent`.
 * Dos trampas ya documentadas en el repo (`vendix-prisma-scopes`): `stores`
 * y `users` devuelven el cliente SIN scope, así que esos métodos llevan su
 * filtro de tienda/organización escrito a mano. Las transacciones viven
 * dentro de los servicios de dominio; aquí no se abre ninguna.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Utilidades compartidas
// ─────────────────────────────────────────────────────────────────────────────

/** Resultado uniforme de una resolución previa a escribir. */
type Resolution<T> =
  | { ok: true; value: T }
  | { ok: false; label: string; message: string; nextStep?: string };

function failure(
  label: string,
  message: string,
  nextStep?: string,
): { ok: false; label: string; message: string; nextStep?: string } {
  return { ok: false, label, message, nextStep };
}

/** `ToolPreview` de error: el registry aborta sin acuñar token. */
function previewError(
  label: string,
  message: string,
  domain: string,
): ToolPreview {
  return { status: 'error', target: label, changes: [], message, domain };
}

/** Respuesta de fallo de un handler. Nunca se lanza: el modelo debe poder leerla. */
function toolError(message: string, nextStep?: string): string {
  return JSON.stringify({
    error: message,
    ...(nextStep && { next_step: nextStep }),
  });
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function fullName(user: {
  first_name?: string | null;
  last_name?: string | null;
}): string {
  return [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// 2 y 5. PRODUCTOS — update_product_price, create_product
// ─────────────────────────────────────────────────────────────────────────────

export interface ProductWriteToolDeps {
  productsService: ProductsService;
}

/** Qué campo de precio se está tocando. */
type PriceField = 'base_price' | 'sale_price' | 'price_override';

interface PriceTarget {
  productId: number;
  variantId: number | null;
  label: string;
  field: PriceField;
  currentPrice: number;
  newPrice: number;
  basePrice: number;
  activatesSale: boolean;
  rates: TypedTaxRate[];
}

/** State kept by `update_product_price.compensate.capture`. */
interface PriceUndoSnapshot {
  product_id: number;
  variant_id: number | null;
  field: PriceField;
  previous: number;
  applied: number;
}

const PRICE_FIELD_LABELS: Record<PriceField, string> = {
  base_price: 'Precio base',
  sale_price: 'Precio de oferta',
  price_override: 'Precio de la variante',
};

/** El rótulo dice si el precio guardado ya trae el impuesto adentro. */
function priceLabel(target: PriceTarget): string {
  const charged = target.rates.filter((row) => Number(row.rate) > 0);
  const included = charged.filter((row) => row.is_inclusive).length;
  const taxes =
    included === 0
      ? 'sin impuestos'
      : included === charged.length
        ? 'impuestos incluidos'
        : 'una parte del impuesto ya va incluida';
  return `${PRICE_FIELD_LABELS[target.field]} (${taxes})`;
}

/** Lo que paga el cliente: la misma cuenta del catálogo y de la caja. */
function publicPriceOf(target: PriceTarget): number {
  return round2(resolveLineTotals(target.newPrice, target.rates).total);
}

export function createProductWriteTools(
  deps: ProductWriteToolDeps,
): RegisteredTool[] {
  const { productsService } = deps;

  /**
   * Precondición replicada de `products.service.ts` (`update` y
   * `ProductVariantService.updateVariant`): con reservas activas el servicio
   * lanza `INV_STOCK_001`. Mejor decirlo en la propuesta que fallar al aplicar.
   */
  async function hasActiveReservations(
    productId: number,
    variantId: number | null,
  ): Promise<boolean> {
    return productsService.hasActiveStockReservationsForAgent(
      productId,
      variantId,
    );
  }

  async function resolvePriceTarget(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<Resolution<PriceTarget>> {
    const label = 'Cambio de precio';

    if (!storeId) {
      return failure(
        label,
        'Sin tienda en contexto: los precios se cambian siempre dentro de una tienda.',
      );
    }

    const productId = toPositiveInt(args.product_id);
    if (!productId) {
      return failure(
        label,
        'product_id inválido.',
        'Usa find_products para obtener el product_id antes de cambiar un precio.',
      );
    }

    const newPriceArg = toNumberOrNull(args.new_price);
    const percentArg = toNumberOrNull(args.percent_change);

    if (newPriceArg === null && percentArg === null) {
      return failure(
        label,
        'Falta el precio: indica new_price (valor exacto) o percent_change (porcentaje, positivo para subir y negativo para bajar).',
      );
    }
    if (newPriceArg !== null && percentArg !== null) {
      return failure(
        label,
        'new_price y percent_change son excluyentes: usa uno u otro, no los dos.',
      );
    }
    if (newPriceArg !== null && newPriceArg < 0) {
      return failure(label, 'El precio no puede ser negativo.');
    }
    if (percentArg !== null && percentArg <= -100) {
      return failure(
        label,
        'Un descuento del 100% o más dejaría el precio en cero o negativo.',
      );
    }

    const applyTo = cleanString(args.apply_to) ?? 'base';
    if (applyTo !== 'base' && applyTo !== 'sale') {
      return failure(
        label,
        'apply_to solo acepta "base" (precio normal) o "sale" (precio de oferta).',
      );
    }

    const product: any =
      await productsService.findProductForPriceChangeForAgent(productId);

    if (!product) {
      return failure(
        label,
        `No existe un producto con id ${productId} en esta tienda.`,
        'Usa find_products para obtener el product_id correcto.',
      );
    }

    const productLabel = product.sku
      ? `${product.name} (${product.sku})`
      : String(product.name);

    // Réplica de `products.service.ts:1912-1923`: archivado ⇒ PROD_FIND_001.
    if (product.state === 'archived') {
      return failure(
        productLabel,
        'El producto fue eliminado: no se le puede cambiar el precio.',
      );
    }

    const requestedVariantId = args.product_variant_id
      ? toPositiveInt(args.product_variant_id)
      : null;
    if (args.product_variant_id && !requestedVariantId) {
      return failure(productLabel, 'product_variant_id inválido.');
    }

    const variants: any[] = product.product_variants ?? [];
    const variant =
      requestedVariantId != null
        ? variants.find((row) => row.id === requestedVariantId)
        : undefined;

    if (requestedVariantId != null && !variant) {
      return failure(
        productLabel,
        `La variante ${requestedVariantId} no pertenece a "${product.name}".`,
        'Llama a get_product para ver las variantes válidas y sus product_variant_id.',
      );
    }

    // Un producto con variantes no tiene "un" precio: cada variante puede
    // sobrescribirlo. Cambiar el base sin decirlo movería a unas y a otras no.
    if (!variant && variants.length > 0) {
      const overridden = variants.filter(
        (row) => toNumberOrNull(row.price_override) !== null,
      );
      if (overridden.length > 0) {
        const names = overridden
          .slice(0, 10)
          .map((row) => `${row.name ?? row.sku ?? row.id} (id ${row.id})`)
          .join('; ');
        return failure(
          productLabel,
          `"${product.name}" tiene ${overridden.length} variante(s) con precio propio (${names}); cambiar el precio base no las afecta.`,
          'Pregunta al usuario si el cambio es del precio base o de una variante concreta, y en ese caso pasa su product_variant_id.',
        );
      }
    }

    const basePrice = Number(product.base_price ?? 0);
    const label2 = variant
      ? `${productLabel} — ${variant.name ?? variant.sku ?? `variante ${variant.id}`}`
      : productLabel;

    let field: PriceField;
    let currentPrice: number;

    if (variant) {
      if (applyTo === 'sale') {
        field = 'sale_price';
        currentPrice = toNumberOrNull(variant.sale_price) ?? 0;
      } else {
        field = 'price_override';
        // Sin override la variante hereda el precio del producto: ese es el
        // precio vigente sobre el que se calcula un porcentaje.
        currentPrice = toNumberOrNull(variant.price_override) ?? basePrice;
      }
    } else if (applyTo === 'sale') {
      field = 'sale_price';
      currentPrice = toNumberOrNull(product.sale_price) ?? 0;
    } else {
      field = 'base_price';
      currentPrice = basePrice;
    }

    if (percentArg !== null && currentPrice <= 0) {
      return failure(
        label2,
        `No hay un precio vigente sobre el cual aplicar ${percentArg}%.`,
        'Indica el precio exacto con new_price.',
      );
    }

    const newPrice =
      newPriceArg !== null
        ? round2(newPriceArg)
        : round2(currentPrice * (1 + percentArg! / 100));

    if (newPrice === currentPrice) {
      return failure(
        label2,
        `El precio ya es ${currentPrice}: el cambio no modificaría nada.`,
      );
    }

    // Regla de negocio de `vendix-product-pricing`: la oferta solo tiene
    // sentido por debajo del precio normal.
    const referenceBase = variant
      ? (toNumberOrNull(variant.price_override) ?? basePrice)
      : basePrice;
    if (applyTo === 'sale' && newPrice >= referenceBase && referenceBase > 0) {
      return failure(
        label2,
        `Un precio de oferta de ${newPrice} no puede ser mayor o igual al precio normal (${referenceBase}).`,
        'Baja el precio de oferta o cambia el precio normal con apply_to = "base".',
      );
    }

    if (await hasActiveReservations(productId, variant ? variant.id : null)) {
      return failure(
        label2,
        'El producto tiene reservas de stock activas (pedidos en curso apartando unidades) y el sistema bloquea editarlo mientras existan.',
        'Despacha o cancela esos pedidos y vuelve a intentarlo.',
      );
    }

    const isOnSale = variant
      ? variant.is_on_sale === true
      : product.is_on_sale === true;

    return {
      ok: true,
      value: {
        productId,
        variantId: variant ? variant.id : null,
        label: label2,
        field,
        currentPrice,
        newPrice,
        basePrice: referenceBase,
        activatesSale: applyTo === 'sale' && !isOnSale,
        rates: extractTypedRates(product),
      },
    };
  }

  /** Datos ya validados para crear un producto nuevo. */
  interface NewProduct {
    dto: CreateProductDto;
    label: string;
    initialStock: number;
    costPrice: number | null;
    stockUom: { id: number; code: string; name: string } | null;
  }

  function normalizeUomToken(value: string): string {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  async function resolveNewProduct(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<Resolution<NewProduct>> {
    const label = 'Producto nuevo';

    if (!storeId) {
      return failure(
        label,
        'Sin tienda en contexto: los productos se crean siempre dentro de una tienda.',
      );
    }

    const name = cleanString(args.name);
    if (!name || name.length < 2 || name.length > 255) {
      return failure(
        label,
        'El nombre del producto es obligatorio y debe tener entre 2 y 255 caracteres.',
      );
    }

    const basePrice = toNumberOrNull(args.base_price);
    if (basePrice === null || basePrice < 0) {
      return failure(
        name,
        'base_price es obligatorio y no puede ser negativo. Es el precio de venta SIN impuestos.',
      );
    }

    const costPrice = toNumberOrNull(args.cost_price);
    if (costPrice !== null && costPrice < 0) {
      return failure(name, 'cost_price no puede ser negativo.');
    }

    const productType = cleanString(args.product_type) ?? ProductType.PHYSICAL;
    if (
      productType !== ProductType.PHYSICAL &&
      productType !== ProductType.SERVICE &&
      productType !== ProductType.PREPARED
    ) {
      return failure(
        name,
        'product_type solo acepta "physical" (producto físico), "service" (servicio) o "prepared" (plato o preparación).',
      );
    }

    const isIngredient =
      typeof args.is_ingredient === 'boolean' ? args.is_ingredient : undefined;
    if (isIngredient === true && productType === ProductType.SERVICE) {
      return failure(
        name,
        'Un servicio no puede marcarse como insumo de receta.',
        'Usa product_type "physical" o "prepared" para crear un insumo.',
      );
    }

    let stockUom: { id: number; code: string; name: string } | null = null;
    if (args.stock_unit !== undefined && args.stock_unit !== null) {
      const rawUnit = cleanString(args.stock_unit);
      if (!rawUnit) {
        return failure(
          name,
          'stock_unit no puede ir vacío.',
          'Indica un código válido del catálogo de unidades (ej. "g", "kg", "ml", "L", "unit").',
        );
      }
      const catalog = await productsService.listActiveStockUomsForAgent();
      const needleLower = rawUnit.toLowerCase();
      const needleNormalized = normalizeUomToken(rawUnit);
      const matched =
        catalog.find((u) => u.code.toLowerCase() === needleLower) ??
        catalog.find((u) => normalizeUomToken(u.name) === needleNormalized);
      const eligibleList = catalog
        .filter((u) => u.is_stock_eligible)
        .map((u) => `${u.code} (${u.name})`)
        .join(', ');
      if (!matched) {
        return failure(
          name,
          `La unidad de medida "${rawUnit}" no existe en el catálogo.`,
          eligibleList
            ? `Usa una unidad válida del catálogo: ${eligibleList}.`
            : 'Usa una unidad válida del catálogo de unidades de medida.',
        );
      }
      if (!matched.is_stock_eligible) {
        return failure(
          name,
          `${matched.name} (${matched.code}) no puede ser la unidad de inventario porque su factor de conversión no es entero.`,
          eligibleList
            ? `Usa una unidad exacta del catálogo: ${eligibleList}.`
            : 'Usa una unidad exacta de inventario (ej. g, ml, unit).',
        );
      }
      stockUom = { id: matched.id, code: matched.code, name: matched.name };
    }

    const initialStock = toNumberOrNull(args.initial_stock) ?? 0;
    if (!Number.isInteger(initialStock) || initialStock < 0) {
      return failure(
        name,
        'initial_stock debe ser un entero mayor o igual a cero.',
      );
    }
    if (initialStock > 0 && productType === ProductType.SERVICE) {
      return failure(
        name,
        'Un servicio no lleva existencias: no se le puede cargar una cantidad inicial.',
        'Quita initial_stock, o usa product_type "physical" si en realidad es un producto.',
      );
    }
    if (initialStock > 0 && args.track_inventory === false) {
      return failure(
        name,
        'Pide cargar existencias con el control de inventario apagado: esas unidades no quedarían guardadas.',
        'Quita track_inventory para que maneje inventario, o quita initial_stock si no se van a llevar existencias.',
      );
    }

    const sku = cleanString(args.sku);
    const barcode = cleanString(args.barcode);

    // Réplicas de lectura de las precondiciones de `ProductsService.create`:
    // slug, SKU y código de barras únicos dentro de la tienda (PROD_DUP_001 /
    // PROD_BARCODE_DUP_001). El servicio re-valida al aplicar.
    const slug = generateSlug(name);
    const conflicts =
      await productsService.findProductUniquenessConflictsForAgent({
        slug,
        slug_candidates: slugLookupCandidates(name),
        sku: sku ?? null,
        barcode: barcode ?? null,
      });
    const slugConflict: any = conflicts.slug;
    if (slugConflict) {
      return failure(
        name,
        `Ya existe un producto con un nombre equivalente: "${slugConflict.name}" (id ${slugConflict.id}).`,
        'Confirma con el usuario si quiere editar ese producto en vez de crear otro, o dale un nombre distinto.',
      );
    }

    if (sku) {
      const skuConflict: any = conflicts.sku;
      if (skuConflict) {
        return failure(
          name,
          `El SKU "${sku}" ya lo usa "${skuConflict.name}" (id ${skuConflict.id}).`,
        );
      }
    }

    if (barcode) {
      const barcodeProduct: any = conflicts.barcodeProduct;
      if (barcodeProduct) {
        return failure(
          name,
          `El código de barras "${barcode}" ya lo usa "${barcodeProduct.name}" (id ${barcodeProduct.id}).`,
        );
      }
      const barcodeVariant: any = conflicts.barcodeVariant;
      if (barcodeVariant) {
        return failure(
          name,
          `El código de barras "${barcode}" ya lo usa la variante ${barcodeVariant.id}.`,
        );
      }
    }

    const categoryIds = Array.isArray(args.category_ids)
      ? args.category_ids
          .map((value: unknown) => toPositiveInt(value))
          .filter((value): value is number => value !== null)
      : undefined;
    const brandId = args.brand_id ? toPositiveInt(args.brand_id) : null;

    const dto: CreateProductDto = {
      name,
      base_price: round2(basePrice),
      ...(costPrice !== null && { cost_price: round2(costPrice) }),
      ...(sku && { sku }),
      ...(barcode && { barcode }),
      ...(cleanString(args.description) && {
        description: cleanString(args.description),
      }),
      product_type: productType as ProductType,
      ...(typeof args.track_inventory === 'boolean' && {
        track_inventory: args.track_inventory,
      }),
      ...(typeof args.is_sellable === 'boolean' && {
        is_sellable: args.is_sellable,
      }),
      ...(isIngredient !== undefined && {
        is_ingredient: isIngredient,
      }),
      ...(stockUom && {
        stock_uom_id: stockUom.id,
      }),
      ...(typeof args.available_for_ecommerce === 'boolean' && {
        available_for_ecommerce: args.available_for_ecommerce,
      }),
      ...(brandId && { brand_id: brandId }),
      ...(categoryIds?.length && { category_ids: categoryIds }),
      ...(initialStock > 0 && { stock_quantity: initialStock }),
    };

    // En el resolver para que el `preview` tampoco proponga lo inválido.
    const checked = toValidatedDto(
      CreateProductDto,
      dto as unknown as Record<string, unknown>,
    );
    if (!checked.ok) {
      return failure(name, checked.message);
    }

    return {
      ok: true,
      value: {
        dto: checked.dto,
        label: name,
        initialStock,
        costPrice,
        stockUom,
      },
    };
  }

  return [
    // ─── Tool 2: update_product_price ────────────────────────────────
    {
      name: 'update_product_price',
      version: '1',
      domain: 'products',
      requiresConfirmation: true,
      description:
        'Cambia el precio de venta de un producto o de una variante. Úsala para «sube el café a 4.500» o «bájale 15 % a las camisetas talla M». No la uses para descuentos por promoción (create_promotion) ni para precios por volumen o empaque (manage_product_price_tiers). Requiere el product_id (de find_products); si una variante tiene precio propio hay que indicar cuál; no puede haber stock apartado por pedidos en curso; la oferta debe ser menor que el precio normal. Acepta precio exacto (new_price) o porcentaje (percent_change); apply_to "sale" cambia la oferta y activa la promoción. El precio va como se guarda: si el producto tiene el impuesto incluido, es el precio al público y NO se le quita el impuesto; si el impuesto se suma, va sin impuestos. Devuelve el precio anterior, el nuevo y el precio al público. Ejemplo: product_id 12, percent_change 5.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto, obtenido con find_products.',
          },
          product_variant_id: {
            type: 'number',
            description:
              'Variante cuyo precio se cambia. Obligatorio cuando el cambio es de una presentación concreta.',
          },
          new_price: {
            type: 'number',
            description:
              'Precio exacto, como se guarda: con impuesto incluido es lo que paga el cliente. Excluyente con percent_change.',
          },
          percent_change: {
            type: 'number',
            description:
              'Variación porcentual sobre el precio vigente: 10 sube un 10%, -15 baja un 15%. Excluyente con new_price.',
          },
          apply_to: {
            type: 'string',
            enum: ['base', 'sale'],
            description:
              'base (por defecto): precio normal. sale: precio de oferta, que además pone el producto en promoción.',
          },
        },
        required: ['product_id'],
      },
      requiredPermissions: ['store:products:update'],
      preview: async (args, context) => {
        const resolved = await resolvePriceTarget(args, context.store_id);
        if (!resolved.ok) {
          return previewError(
            resolved.label,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            'products',
          );
        }

        const target = resolved.value;
        const changes: ToolPreview['changes'] = [
          {
            field: target.field,
            label: priceLabel(target),
            from: target.currentPrice,
            to: target.newPrice,
          },
        ];
        if (target.activatesSale) {
          changes.push({
            field: 'is_on_sale',
            label: 'Producto en oferta',
            from: false,
            to: true,
          });
        }

        const variationPct =
          target.currentPrice > 0
            ? round2(
                ((target.newPrice - target.currentPrice) /
                  target.currentPrice) *
                  100,
              )
            : null;

        const notes: string[] = [];
        if (variationPct !== null) {
          notes.push(
            `Variación de ${variationPct > 0 ? '+' : ''}${variationPct}%.`,
          );
        }
        notes.push(
          target.rates.some((row) => Number(row.rate) > 0)
            ? `Precio al público con impuestos: ${publicPriceOf(target)}.`
            : 'El producto no tiene impuestos asignados: el precio al público es el mismo.',
        );

        const warning =
          target.newPrice === 0
            ? 'El producto quedaría en cero: se podría vender gratis.'
            : null;
        if (warning) notes.push(warning);

        return {
          status: warning ? 'warning' : 'ok',
          target: target.label,
          changes,
          message: notes.join(' '),
          domain: 'products',
        };
      },
      handler: async (args, context) => {
        try {
          // Re-cálculo contra el precio VIGENTE, no contra el que vio el
          // preview: si alguien movió el precio entretanto, un porcentaje se
          // aplica sobre el nuevo valor y la respuesta lo dice explícitamente.
          const resolved = await resolvePriceTarget(args, context.store_id);
          if (!resolved.ok) {
            return toolError(resolved.message, resolved.nextStep);
          }
          const target = resolved.value;

          if (target.variantId) {
            const dto: UpdateProductVariantDto =
              target.field === 'sale_price'
                ? { sale_price: target.newPrice, is_on_sale: true }
                : { price_override: target.newPrice };
            const checked = toValidatedDto(
              UpdateProductVariantDto,
              dto as unknown as Record<string, unknown>,
            );
            if (!checked.ok) {
              return toolError(checked.message);
            }
            await productsService.updateVariant(target.variantId, checked.dto);
          } else {
            const dto: UpdateProductDto =
              target.field === 'sale_price'
                ? { sale_price: target.newPrice, is_on_sale: true }
                : { base_price: target.newPrice };
            const checked = toValidatedDto(
              UpdateProductDto,
              dto as unknown as Record<string, unknown>,
            );
            if (!checked.ok) {
              return toolError(checked.message);
            }
            await productsService.update(target.productId, checked.dto, {
              lean: true,
            });
          }

          return JSON.stringify({
            summary: `${target.label}: ${priceLabel(target)} ${target.currentPrice} → ${target.newPrice}.`,
            data: {
              product_id: target.productId,
              product_variant_id: target.variantId,
              field: target.field,
              previous_price: target.currentPrice,
              new_price: target.newPrice,
              public_price_with_tax: publicPriceOf(target),
            },
            ...(await readBack(
              () =>
                productsService.findProductForPriceChangeForAgent(
                  target.productId,
                ),
              (product: any) => {
                const variant = target.variantId
                  ? product.product_variants.find(
                      (row: any) => row.id === target.variantId,
                    )
                  : null;
                return {
                  product_id: product.id,
                  nombre: product.name,
                  estado: product.state,
                  precio_base: toNumberOrNull(product.base_price),
                  precio_oferta: toNumberOrNull(product.sale_price),
                  en_oferta: product.is_on_sale,
                  // Si la variante no aparece, lanza y queda «sin comprobar».
                  ...(target.variantId && {
                    variante: {
                      product_variant_id: variant.id,
                      precio_propio: toNumberOrNull(variant.price_override),
                      precio_oferta: toNumberOrNull(variant.sale_price),
                      en_oferta: variant.is_on_sale,
                    },
                  }),
                };
              },
              'get_product_pricing',
            )),
            note: 'El precio se aplicó sobre el valor vigente en el momento de confirmar.',
          });
        } catch (error) {
          const { message } = describeError(error);
          return toolError(
            `No se pudo cambiar el precio: ${message}`,
            'Mira cómo quedó el precio con get_product_pricing antes de proponer otro cambio.',
          );
        }
      },
      // T36 "Deshacer": honest inverse only for the normal price of a product
      // (`base_price`) or of a variant (`price_override`) that HAD its own
      // value. The sale price toggles `is_on_sale` too, and a variant without
      // override inherits the product price: restoring those would invent
      // state, so they stay "no reversible desde Vex" (capture returns null).
      compensate: {
        label: 'Restaurar el precio anterior',
        capture: async (args, context) => {
          const resolved = await resolvePriceTarget(args, context.store_id);
          if (!resolved.ok) return null;
          const target = resolved.value;
          if (target.field === 'sale_price') return null;
          let previous: number | null = target.currentPrice;
          if (target.field === 'price_override') {
            const product: any =
              await productsService.findProductForPriceChangeForAgent(
                target.productId,
              );
            const variant = (product?.product_variants ?? []).find(
              (row: any) => row.id === target.variantId,
            );
            previous = toNumberOrNull(variant?.price_override);
          }
          if (previous === null) return null;
          return {
            product_id: target.productId,
            variant_id: target.variantId,
            field: target.field,
            previous,
            applied: target.newPrice,
          } satisfies PriceUndoSnapshot;
        },
        undo: async ({ snapshot }) => {
          const snap = snapshot as PriceUndoSnapshot;
          const product: any =
            await productsService.findProductForPriceChangeForAgent(
              snap.product_id,
            );
          const variant = snap.variant_id
            ? (product?.product_variants ?? []).find(
                (row: any) => row.id === snap.variant_id,
              )
            : null;
          const current = snap.variant_id
            ? toNumberOrNull(variant?.price_override)
            : toNumberOrNull(product?.base_price);
          if (current === null || round2(current) !== round2(snap.applied)) {
            throw new VendixHttpException(
              ErrorCodes.SYS_CONFLICT_001,
              'El valor cambió después del lote; no lo revertí.',
            );
          }
          if (snap.variant_id) {
            const checked = toValidatedDto(UpdateProductVariantDto, {
              price_override: snap.previous,
            });
            if (!checked.ok) throw new Error(checked.message);
            await productsService.updateVariant(snap.variant_id, checked.dto);
          } else {
            const checked = toValidatedDto(UpdateProductDto, {
              base_price: snap.previous,
            });
            if (!checked.ok) throw new Error(checked.message);
            await productsService.update(snap.product_id, checked.dto, {
              lean: true,
            });
          }
          return `Precio restaurado a ${snap.previous}.`;
        },
      },
    },

    // ─── Tool 5: create_product ──────────────────────────────────────
    {
      name: 'create_product',
      version: '1',
      domain: 'products',
      requiresConfirmation: true,
      description:
        'Crea un producto, artículo o servicio nuevo en el catálogo, con stock inicial si quieres. Úsala para «crea la hamburguesa especial a 18.000». No la uses para sumar cantidad a uno que ya existe (adjust_stock) ni para cambiarle el precio (update_product_price). Requiere nombre y precio de venta SIN impuestos (pídelos siempre) y que no haya otro con un nombre equivalente: búscalo antes con find_products, porque los duplicados rompen los informes. Lo demás es opcional. Un insumo de receta va con is_ingredient true, is_sellable false, base_price 0 y su unidad en stock_unit (g, kg, ml, L, unit, lb). initial_stock carga existencias en la bodega principal. No crea variantes ni asigna impuestos. Devuelve el producto creado. Ejemplo: name "Gaseosa 400 ml", base_price 3000, initial_stock 24.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description:
              'Nombre comercial del producto. Entre 2 y 255 caracteres.',
          },
          base_price: {
            type: 'number',
            description: 'Precio de venta SIN impuestos.',
          },
          cost_price: {
            type: 'number',
            description: 'Costo de compra o de producción por unidad.',
          },
          sku: {
            type: 'string',
            description:
              'Código interno del producto. Debe ser único en la tienda.',
          },
          barcode: {
            type: 'string',
            description: 'Código de barras. Debe ser único en la tienda.',
          },
          description: {
            type: 'string',
            description: 'Descripción del producto.',
          },
          product_type: {
            type: 'string',
            enum: [
              ProductType.PHYSICAL,
              ProductType.SERVICE,
              ProductType.PREPARED,
            ],
            description:
              'physical (por defecto): producto físico. service: servicio. prepared: plato o preparación de cocina.',
          },
          track_inventory: {
            type: 'boolean',
            description:
              'Si el producto lleva control de existencias. Por defecto lo decide la tienda; los servicios normalmente no.',
          },
          is_sellable: {
            type: 'boolean',
            description:
              'Si se puede vender directamente al público. Para un insumo de receta que no se vende, envía is_ingredient: true junto con is_sellable: false (y base_price: 0).',
          },
          is_ingredient: {
            type: 'boolean',
            description:
              'Si es true, marca el producto como insumo/ingrediente para recetas (restaurantes). Para insumos de receta que no se venden al público, combínalo con is_sellable: false y stock_unit.',
          },
          stock_unit: {
            type: 'string',
            description:
              'Código de la unidad de medida de inventario del catálogo (ej. "g", "kg", "lb", "ml", "L", "unit", "mm", "cm", "m"). En insumos para receta inclúyelo siempre; se valida contra el catálogo existente y debe ser elegible para stock.',
          },
          available_for_ecommerce: {
            type: 'boolean',
            description: 'Si se publica en la tienda en línea.',
          },
          brand_id: { type: 'number', description: 'ID de la marca.' },
          category_ids: {
            type: 'array',
            items: { type: 'number' },
            description: 'IDs de las categorías a las que pertenece.',
          },
          initial_stock: {
            type: 'number',
            description:
              'Unidades con las que nace el producto en la bodega por defecto. Entero. Omítelo si la mercancía todavía no llegó.',
          },
        },
        required: ['name', 'base_price'],
      },
      requiredPermissions: ['store:products:create'],
      preview: async (args, context) => {
        const resolved = await resolveNewProduct(args, context.store_id);
        if (!resolved.ok) {
          return previewError(
            resolved.label,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            'products',
          );
        }

        const { dto, label, initialStock, costPrice, stockUom } = resolved.value;
        const changes: ToolPreview['changes'] = [
          { field: 'name', label: 'Nombre', from: null, to: dto.name },
          {
            field: 'base_price',
            label: 'Precio base (sin impuestos)',
            from: null,
            to: dto.base_price,
          },
        ];
        if (dto.cost_price !== undefined) {
          changes.push({
            field: 'cost_price',
            label: 'Costo',
            from: null,
            to: dto.cost_price,
          });
        }
        if (dto.sku) {
          changes.push({ field: 'sku', label: 'SKU', from: null, to: dto.sku });
        }
        if (dto.barcode) {
          changes.push({
            field: 'barcode',
            label: 'Código de barras',
            from: null,
            to: dto.barcode,
          });
        }
        changes.push({
          field: 'product_type',
          label: 'Tipo',
          from: null,
          to: dto.product_type,
        });
        if (dto.is_ingredient !== undefined) {
          changes.push({
            field: 'is_ingredient',
            label: 'Insumo para recetas',
            from: null,
            to: dto.is_ingredient ? 'Sí' : 'No',
          });
        }
        if (dto.is_sellable !== undefined) {
          changes.push({
            field: 'is_sellable',
            label: 'Vendible',
            from: null,
            to: dto.is_sellable ? 'Sí' : 'No',
          });
        }
        if (stockUom) {
          changes.push({
            field: 'stock_uom_id',
            label: 'Unidad de medida',
            from: null,
            to: `${stockUom.name} (${stockUom.code})`,
          });
        }
        if (initialStock > 0) {
          changes.push({
            field: 'stock_quantity',
            label: 'Existencias iniciales (bodega por defecto)',
            from: 0,
            to: initialStock,
          });
        }

        const warnings: string[] = [];
        if (
          dto.is_sellable !== false &&
          costPrice !== null &&
          dto.base_price <= costPrice
        ) {
          warnings.push(
            `El precio de venta (${dto.base_price}) no supera al costo (${costPrice}): el producto se vendería a pérdida.`,
          );
        }
        if (dto.is_ingredient === true && !stockUom) {
          warnings.push(
            'El insumo se creará sin unidad de medida; indícala en stock_unit (p. ej. "g", "ml", "unit") para que aparezca en las recetas.',
          );
        }
        if (initialStock > 0) {
          warnings.push(
            `Se cargarán ${initialStock} unidades como existencias iniciales en la bodega por defecto.`,
          );
        }

        return {
          status: warnings.length ? 'warning' : 'ok',
          target: label,
          changes,
          message:
            warnings.length > 0
              ? warnings.join(' ')
              : dto.is_ingredient === true && dto.is_sellable === false
                ? 'El insumo se crea activo para usar en recetas y no se publicará a la venta.'
                : 'El producto se crea activo y sin impuestos asignados; revisa sus impuestos en el módulo de productos.',
          domain: 'products',
        };
      },
      handler: async (args, context) => {
        try {
          // Re-verificación: otro usuario pudo crear el mismo SKU, nombre o
          // código de barras entre la propuesta y la confirmación.
          const resolved = await resolveNewProduct(args, context.store_id);
          if (!resolved.ok) {
            return toolError(resolved.message, resolved.nextStep);
          }

          const created: any = await productsService.create(resolved.value.dto);

          return JSON.stringify({
            summary: `Producto "${created?.name ?? resolved.value.label}" creado.`,
            data: {
              product_id: created?.id,
              name: created?.name,
              sku: created?.sku ?? null,
              base_price: resolved.value.dto.base_price,
              product_type: resolved.value.dto.product_type,
              is_ingredient:
                created?.is_ingredient ??
                Boolean(resolved.value.dto.is_ingredient),
              is_sellable:
                created?.is_sellable ??
                (resolved.value.dto.is_sellable ?? true),
              stock_uom_id:
                created?.stock_uom_id ??
                resolved.value.dto.stock_uom_id ??
                null,
              stock_unit:
                resolved.value.stockUom?.code ?? created?.stock_unit ?? null,
              initial_stock: resolved.value.initialStock,
              manages_inventory:
                created?.track_inventory ??
                (resolved.value.dto.product_type !== ProductType.SERVICE &&
                  resolved.value.dto.track_inventory !== false),
            },
            ...(await readBack(
              async () =>
                created?.id ? productsService.findOne(created.id) : null,
              (product: any) => ({
                product_id: product.id,
                nombre: product.name,
                estado: product.state,
                sku: product.sku ?? null,
                precio_base: toNumberOrNull(product.base_price),
                costo: toNumberOrNull(product.cost_price),
                tipo: product.product_type,
                existencias: toNumberOrNull(product.stock_quantity),
              }),
              'get_product',
            )),
            next_step:
              'Si el producto lleva impuestos, variantes o tarifas por empaque, configúralos en el módulo de productos. Para ajustar existencias más adelante usa adjust_stock.',
          });
        } catch (error) {
          const { message } = describeError(error);
          return toolError(
            `No se pudo crear el producto: ${message}`,
            'Comprueba con find_products si quedó creado antes de proponerlo otra vez.',
          );
        }
      },
    },
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. CLIENTES — upsert_customer
// ─────────────────────────────────────────────────────────────────────────────

export interface CustomerWriteToolDeps {
  customersService: CustomersService;
}

/** Campos que la herramienta sabe escribir, con su etiqueta para la propuesta. */
const CUSTOMER_FIELD_LABELS: Record<string, string> = {
  first_name: 'Nombres',
  last_name: 'Apellidos',
  legal_name: 'Razón social',
  email: 'Correo',
  phone: 'Teléfono',
  document_type: 'Tipo de documento',
  document_number: 'Número de documento',
  person_type: 'Tipo de persona',
  tax_regime: 'Régimen fiscal',
  is_withholding_agent: 'Agente de retención',
};

const PHONE_PATTERN = /^[\d+#*\s()-]*$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface CustomerUpsert {
  mode: 'create' | 'update';
  customerId: number | null;
  label: string;
  payload: Record<string, unknown>;
  changes: ToolPreview['changes'];
}

/** Quién tiene ya un correo; solo se nombra a los clientes de esta tienda. */
function describeEmailOwner(
  email: string,
  user: any,
  storeId: number,
): {
  owner: 'store_customer' | 'other_store_customer' | 'other';
  message: string;
} {
  if (!(user.user_roles ?? []).length) {
    return {
      owner: 'other',
      message: `El correo ${email} ya está en uso en la organización.`,
    };
  }
  const inStore = (user.store_users ?? []).some(
    (link: { store_id: number }) => link.store_id === storeId,
  );
  return inStore
    ? {
        owner: 'store_customer',
        message: `El correo ${email} ya lo tiene ${fullName(user) || `el usuario ${user.id}`}.`,
      }
    : {
        owner: 'other_store_customer',
        message: `El correo ${email} ya lo tiene un cliente de otra tienda.`,
      };
}

export function createCustomerWriteTools(
  deps: CustomerWriteToolDeps,
): RegisteredTool[] {
  const { customersService } = deps;

  async function resolveOrganizationId(
    storeId: number,
    contextOrgId?: number,
  ): Promise<number | null> {
    if (contextOrgId) return contextOrgId;
    return customersService.findOrganizationIdByStoreForAgent(storeId);
  }

  function readCustomer(storeId: number, customerId: number) {
    return readBack(
      async () =>
        customerId ? customersService.findOne(storeId, customerId) : null,
      (customer: any) => ({
        customer_id: customer.id,
        nombre: fullName(customer) || null,
        razon_social: customer.legal_name ?? null,
        tipo_documento: customer.document_type ?? null,
        documento: customer.document_number ?? null,
        telefono: customer.phone ?? null,
        correo: customer.email ?? null,
        tipo_persona: customer.person_type ?? null,
        regimen: customer.tax_regime ?? null,
        agente_retencion: customer.is_withholding_agent ?? null,
        estado: customer.state ?? null,
      }),
      'find_customer',
    );
  }

  async function resolveUpsert(
    args: Record<string, any>,
    storeId: number | undefined,
    contextOrgId: number | undefined,
  ): Promise<Resolution<CustomerUpsert>> {
    const label = 'Cliente';

    if (!storeId) {
      return failure(
        label,
        'Sin tienda en contexto: los clientes pertenecen siempre a una tienda.',
      );
    }

    const customerId = args.customer_id
      ? toPositiveInt(args.customer_id)
      : null;
    if (args.customer_id && !customerId) {
      return failure(
        label,
        'customer_id inválido.',
        'Usa find_customer para obtener el customer_id, o omítelo para crear un cliente nuevo.',
      );
    }

    const firstName = cleanString(args.first_name);
    const lastName = cleanString(args.last_name);
    const legalName = cleanString(args.legal_name);
    const email = cleanString(args.email);
    const phone = cleanString(args.phone);
    const documentType = cleanString(args.document_type)?.toUpperCase();
    const documentNumber = cleanString(args.document_number);
    const personType = cleanString(args.person_type)?.toUpperCase();
    const taxRegime = cleanString(args.tax_regime);
    const isWithholdingAgent =
      typeof args.is_withholding_agent === 'boolean'
        ? args.is_withholding_agent
        : undefined;

    // ── Validaciones de formato: aquí no corre el ValidationPipe, así que las
    // reglas de los DTOs (@IsEmail, @Matches, @IsIn, @DocumentNumberMatchesType)
    // se replican a mano o el fallo aparecería como un 500 opaco.
    if (email && !EMAIL_PATTERN.test(email)) {
      return failure(label, `"${email}" no es un correo válido.`);
    }
    if (phone && !PHONE_PATTERN.test(phone)) {
      return failure(
        label,
        'El teléfono solo puede tener números y los símbolos + # * ( ) -.',
      );
    }
    if (
      documentType &&
      !DOCUMENT_TYPE_CODES.includes(documentType as DocumentTypeCode)
    ) {
      return failure(
        label,
        `El tipo de documento "${documentType}" no existe. Válidos: ${DOCUMENT_TYPE_CODES.join(', ')}.`,
      );
    }
    if (documentNumber && !documentType) {
      return failure(
        label,
        'Falta el tipo de documento: un número sin tipo no se puede validar ni usar para facturar.',
      );
    }
    if (documentType && documentNumber) {
      const rule = DOCUMENT_TYPE_RULES[documentType as DocumentTypeCode];
      if (rule && !rule.regex.test(documentNumber)) {
        return failure(
          label,
          `El número "${documentNumber}" no tiene el formato de ${rule.label}.`,
        );
      }
    }
    if (personType && personType !== 'NATURAL' && personType !== 'JURIDICA') {
      return failure(label, 'person_type solo acepta NATURAL o JURIDICA.');
    }

    const organizationId = await resolveOrganizationId(storeId, contextOrgId);
    if (!organizationId) {
      return failure(
        label,
        'No se pudo resolver la organización de la tienda: sin ella no se puede validar que el documento no esté repetido.',
      );
    }

    // ── Alta ────────────────────────────────────────────────────────────────
    if (!customerId) {
      // JURIDICA usa razón social EN VEZ DE nombres (regla DIAN JuridicaNameRule:
      // legal_name presente + first/last vacíos). Sin esta rama el alta B2B era
      // un dead-end: el DTO rechaza lo que la tool exigía.
      let newLabel: string;
      if (personType === 'JURIDICA') {
        if (!legalName) {
          return failure(
            label,
            'Para crear una empresa (persona jurídica) hace falta la razón social.',
            'Pide la razón social y pásala como legal_name, sin first_name ni last_name.',
          );
        }
        if (firstName || lastName) {
          return failure(
            label,
            'Una persona jurídica se crea solo con razón social: los nombres pertenecen a persona natural.',
            'Reintenta pasando únicamente legal_name (o quita person_type si en realidad es persona natural).',
          );
        }
        newLabel = legalName;
      } else {
        if (!firstName || !lastName) {
          return failure(
            label,
            'Para crear un cliente hacen falta al menos los nombres y los apellidos.',
            'Pídeselos al usuario. El correo es opcional; el documento es necesario si se le va a facturar.',
          );
        }
        newLabel = `${firstName} ${lastName}`.trim();
      }

      if (email) {
        const emailConflict: any =
          await customersService.findUserByEmailInOrganizationForAgent(
            email.toLowerCase(),
            organizationId,
          );
        if (emailConflict) {
          // QUI-1265: find_customer solo ve los clientes de esta tienda.
          const { owner, message } = describeEmailOwner(
            email,
            emailConflict,
            storeId,
          );
          return failure(
            newLabel,
            message,
            {
              store_customer:
                'Usa find_customer para localizarlo y edítalo pasando su customer_id.',
              other_store_customer:
                'Es cliente de otra tienda de la organización: indica al usuario que lo agregue desde Clientes o el POS, creándolo con ese correo y eligiendo «Agregar a esta tienda».',
              other: 'Pide otro correo para el cliente.',
            }[owner],
          );
        }
      }

      if (documentType && documentNumber) {
        const documentConflict: any =
          await customersService.findByDocumentInOrganization(
            organizationId,
            documentNumber,
            documentType,
            storeId,
          );
        if (documentConflict) {
          return failure(
            newLabel,
            `Ya existe un cliente con documento ${documentType} ${documentNumber}: ${fullName(documentConflict) || `id ${documentConflict.id}`} (customer_id ${documentConflict.id}).`,
            'Es el mismo cliente: edítalo pasando ese customer_id en vez de crear uno nuevo.',
          );
        }
      }

      const payload: Record<string, unknown> = {
        first_name: firstName,
        last_name: lastName,
        ...(legalName && { legal_name: legalName }),
        ...(email && { email }),
        ...(phone && { phone }),
        ...(documentType && { document_type: documentType }),
        ...(documentNumber && { document_number: documentNumber }),
        ...(personType && { person_type: personType }),
        ...(taxRegime && { tax_regime: taxRegime }),
        ...(isWithholdingAgent !== undefined && {
          is_withholding_agent: isWithholdingAgent,
        }),
      };

      const changes: ToolPreview['changes'] = Object.entries(payload).map(
        ([field, value]) => ({
          field,
          label: CUSTOMER_FIELD_LABELS[field] ?? field,
          from: null,
          to: value,
        }),
      );

      // En el resolver para que el `preview` tampoco proponga lo inválido.
      const checkedCreate = toValidatedDto(CreateCustomerDto, payload);
      if (!checkedCreate.ok) {
        return failure(
          newLabel,
          checkedCreate.message,
          'Corrige el dato que indica el mensaje y reintenta; si es empresa usa legal_name sin first_name ni last_name.',
        );
      }

      return {
        ok: true,
        value: {
          mode: 'create',
          customerId: null,
          label: newLabel,
          payload: checkedCreate.dto as unknown as Record<string, unknown>,
          changes,
        },
      };
    }

    // ── Edición ─────────────────────────────────────────────────────────────
    let existing: any;
    try {
      existing = await customersService.findOne(storeId, customerId);
    } catch {
      return failure(
        label,
        `No existe un cliente con id ${customerId} en esta tienda.`,
        'Usa find_customer con el nombre, el documento o el teléfono para obtener el customer_id correcto.',
      );
    }

    const currentLabel = fullName(existing) || `Cliente ${customerId}`;

    const candidate: Record<string, unknown> = {
      ...(firstName !== undefined && { first_name: firstName }),
      ...(lastName !== undefined && { last_name: lastName }),
      ...(legalName !== undefined && { legal_name: legalName }),
      ...(email !== undefined && { email }),
      ...(phone !== undefined && { phone }),
      ...(documentType !== undefined && { document_type: documentType }),
      ...(documentNumber !== undefined && { document_number: documentNumber }),
      ...(personType !== undefined && { person_type: personType }),
      ...(taxRegime !== undefined && { tax_regime: taxRegime }),
      ...(isWithholdingAgent !== undefined && {
        is_withholding_agent: isWithholdingAgent,
      }),
    };

    const changes: ToolPreview['changes'] = [];
    const payload: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(candidate)) {
      const current = existing[field] ?? null;
      const normalizedCurrent =
        typeof current === 'string' ? current : (current ?? null);
      if (String(normalizedCurrent ?? '') === String(value ?? '')) continue;
      payload[field] = value;
      changes.push({
        field,
        label: CUSTOMER_FIELD_LABELS[field] ?? field,
        from: normalizedCurrent,
        to: value,
      });
    }

    if (!changes.length) {
      return failure(
        currentLabel,
        'Los datos enviados son idénticos a los que ya tiene el cliente: no hay nada que cambiar.',
      );
    }

    // Unicidad de documento dentro de la tienda, réplica de
    // `CustomersService.update`.
    if (payload.document_number || payload.document_type) {
      const effectiveType =
        (payload.document_type as string | undefined) ??
        existing.document_type ??
        null;
      const effectiveNumber =
        (payload.document_number as string | undefined) ??
        existing.document_number ??
        null;
      if (effectiveType && effectiveNumber && existing.organization_id) {
        const conflict: any =
          await customersService.findByDocumentInOrganization(
            existing.organization_id,
            effectiveNumber,
            effectiveType,
            storeId,
            customerId,
          );
        if (conflict && conflict.id !== customerId) {
          // QUI-1265: si el otro cliente no es de esta tienda, no se nombra.
          const { message } = await customersService.documentConflict(
            storeId,
            customerId,
            conflict,
          );
          return failure(currentLabel, `${message}.`);
        }
      }
    }

    if (payload.email && existing.organization_id) {
      const emailConflict: any =
        await customersService.findUserByEmailInOrganizationForAgent(
          String(payload.email).toLowerCase(),
          existing.organization_id,
          customerId,
        );
      if (emailConflict) {
        return failure(
          currentLabel,
          describeEmailOwner(String(payload.email), emailConflict, storeId)
            .message,
        );
      }
    }

    // En el resolver para que el `preview` tampoco proponga lo inválido.
    const checkedUpdate = toValidatedDto(UpdateCustomerDto, payload);
    if (!checkedUpdate.ok) {
      return failure(currentLabel, checkedUpdate.message);
    }

    return {
      ok: true,
      value: {
        mode: 'update',
        customerId,
        label: currentLabel,
        payload: checkedUpdate.dto as unknown as Record<string, unknown>,
        changes,
      },
    };
  }

  return [
    {
      name: 'upsert_customer',
      version: '1',
      domain: 'customers',
      requiresConfirmation: true,
      description:
        'Crea un cliente nuevo o corrige los datos de uno existente. Úsala para «registra a Ana Ruiz con cédula 123» o «cambia el correo de ese cliente». No la uses para buscar clientes (find_customer) ni para crear usuarios del equipo (invite_store_user). Requiere: sin customer_id, persona natural con nombres y apellidos, o empresa (JURIDICA) con razón social (legal_name) sin nombres; busca antes con find_customer, porque un duplicado parte su historial y su cartera. El documento (tipo y número) permite facturarle y no se repite en la tienda. Con customer_id cambia solo lo que envíes. No borra clientes ni cambia contraseñas. Devuelve el id del cliente y qué cambió.',
      parameters: {
        type: 'object',
        properties: {
          customer_id: {
            type: 'number',
            description:
              'ID del cliente a editar, obtenido con find_customer. Omítelo para crear uno nuevo.',
          },
          first_name: {
            type: 'string',
            description:
              'Nombres. Obligatorio al crear persona natural; prohibido con person_type JURIDICA.',
          },
          last_name: {
            type: 'string',
            description:
              'Apellidos. Obligatorio al crear persona natural; prohibido con person_type JURIDICA.',
          },
          legal_name: {
            type: 'string',
            description:
              'Razón social. Obligatoria al crear persona jurídica (JURIDICA), en vez de nombres y apellidos.',
          },
          email: {
            type: 'string',
            description: 'Correo electrónico. Opcional.',
          },
          phone: {
            type: 'string',
            description: 'Teléfono. Solo números y los símbolos + # * ( ) -.',
          },
          document_type: {
            type: 'string',
            enum: DOCUMENT_TYPE_CODES,
            description:
              'Tipo de documento DIAN: CC (cédula), CE, NIT, TI, RC, PA (pasaporte), PEP, PPT, DIE, NUIP.',
          },
          document_number: {
            type: 'string',
            description:
              'Número de documento. Debe ir acompañado del tipo y no puede repetirse en la tienda.',
          },
          person_type: {
            type: 'string',
            enum: ['NATURAL', 'JURIDICA'],
            description:
              'Persona natural o jurídica. Determina cómo se le aplican las retenciones. Con JURIDICA usa legal_name y omite first_name/last_name.',
          },
          tax_regime: {
            type: 'string',
            description: 'Régimen fiscal del cliente.',
          },
          is_withholding_agent: {
            type: 'boolean',
            description: 'Si el cliente es agente de retención.',
          },
        },
      },
      /**
       * Se exigen los DOS permisos porque la herramienta hace las dos cosas y
       * el registry filtra con `every`. Un rol que solo puede crear no la ve:
       * es fail-closed a propósito — preferimos que Vexi no ofrezca la
       * herramienta a que la ofrezca y falle en la mitad de los casos.
       */
      requiredPermissions: ['store:customers:create', 'store:customers:update'],
      preview: async (args, context) => {
        const resolved = await resolveUpsert(
          args,
          context.store_id,
          context.organization_id,
        );
        if (!resolved.ok) {
          return previewError(
            resolved.label,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            'customers',
          );
        }

        const upsert = resolved.value;
        const isCreate = upsert.mode === 'create';
        const hasDocument =
          !!upsert.payload.document_number || !!upsert.payload.document_type;

        return {
          status: isCreate && !hasDocument ? 'warning' : 'ok',
          target: upsert.label,
          changes: upsert.changes,
          message: isCreate
            ? hasDocument
              ? 'Se crea el cliente y queda asociado a esta tienda.'
              : 'Se crea el cliente sin documento: no se le podrá emitir factura electrónica hasta que se lo registres.'
            : `Se actualizan ${upsert.changes.length} dato(s) del cliente.`,
          domain: 'customers',
        };
      },
      handler: async (args, context) => {
        try {
          const storeId = context.store_id;
          if (!storeId) {
            return toolError(
              'Sin tienda en contexto: los clientes pertenecen siempre a una tienda.',
            );
          }

          // Re-verificación: el documento o el correo pudieron quedar tomados
          // por otro cliente entre la propuesta y la confirmación.
          const resolved = await resolveUpsert(
            args,
            storeId,
            context.organization_id,
          );
          if (!resolved.ok) {
            return toolError(resolved.message, resolved.nextStep);
          }
          const upsert = resolved.value;

          if (upsert.mode === 'create') {
            const created: any = await customersService.create(
              storeId,
              upsert.payload as unknown as CreateCustomerDto,
            );
            return JSON.stringify({
              summary: `Cliente "${fullName(created) || upsert.label}" creado.`,
              data: {
                customer_id: created?.id,
                name: fullName(created) || upsert.label,
                document: created?.document_number ?? null,
                phone: created?.phone ?? null,
                email: created?.email ?? null,
              },
              ...(await readCustomer(storeId, created?.id)),
              next_step:
                'Ya puedes usar este customer_id para consultar su historial con get_customer_history.',
            });
          }

          const updated: any = await customersService.update(
            storeId,
            upsert.customerId!,
            upsert.payload as unknown as UpdateCustomerDto,
          );
          return JSON.stringify({
            summary: `Cliente "${fullName(updated) || upsert.label}" actualizado (${upsert.changes.length} campo(s)).`,
            data: {
              customer_id: upsert.customerId,
              updated_fields: upsert.changes.map((change) => change.field),
            },
            ...(await readCustomer(storeId, upsert.customerId!)),
          });
        } catch (error) {
          const { message } = describeError(error);
          return toolError(
            `No se pudo guardar el cliente: ${message}`,
            'Comprueba con find_customer cómo quedó antes de proponerlo otra vez.',
          );
        }
      },
    },
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// 4 y 6. ÓRDENES — update_order_status, create_dispatch_note
// ─────────────────────────────────────────────────────────────────────────────

export interface OrderWriteToolDeps {
  /**
   * `OrderFlowService` y NO una escritura directa: es el único escritor
   * legítimo de `orders.state`. Escribir el estado a mano deja reservas de
   * stock huérfanas y se salta el evento `order.shipped` (QUI-557).
   */
  orderFlowService: OrderFlowService;
  dispatchNotesService: DispatchNotesService;
  /** Ninguna pantalla imprime lo que confirma el asistente: lo encola el servidor. */
  dispatchTickets: DispatchTicketQueueService;
}

/**
 * Estados que Vexi puede fijar. `refunded` queda FUERA por la lista de veto:
 * un reembolso mueve dinero y se hace desde el módulo de órdenes, que calcula
 * el monto, escoge el medio de devolución y genera la nota crédito.
 */
const ASSIGNABLE_ORDER_STATES: readonly order_state_enum[] = [
  'draft',
  'created',
  'pending_payment',
  'processing',
  'shipped',
  'delivered',
  'finished',
  'cancelled',
];

/** Qué dispara cada transición, en lenguaje de negocio. */
const STATE_EFFECTS: Partial<Record<order_state_enum, string>> = {
  cancelled:
    'Cancelar libera las unidades apartadas para este pedido y anula sus pagos pendientes.',
  shipped:
    'Marcar como enviada sella la fecha de salida y, en organizaciones con bodega central, consume las unidades reservadas.',
  delivered: 'Marcar como entregada sella la fecha de entrega.',
  finished:
    'Finalizar descuenta definitivamente el inventario y cierra la orden; si no hay existencias suficientes, la operación falla.',
};

const stateLabel = (state: string) => ORDER_STATE_LABELS[state] ?? state;

interface OrderTransition {
  orderId: number;
  orderNumber: string;
  label: string;
  from: order_state_enum;
  to: order_state_enum;
  forced: boolean;
  remainingBalance: number;
  hasCollectedMoney: boolean;
}

interface DispatchPlan {
  orderId: number;
  label: string;
  targetStatus: 'draft' | 'confirmed';
  pendingUnits: number;
  pendingLines: number;
  totalUnits: number;
  deliveryType: string | null;
  orderState: string;
}

export function createOrderWriteTools(
  deps: OrderWriteToolDeps,
): RegisteredTool[] {
  const { orderFlowService, dispatchNotesService, dispatchTickets } = deps;

  async function resolveTransition(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<Resolution<OrderTransition>> {
    const label = 'Orden';

    if (!storeId) {
      return failure(
        label,
        'Sin tienda en contexto: las órdenes se gestionan siempre dentro de una tienda.',
      );
    }

    const orderId = toPositiveInt(args.order_id);
    if (!orderId) {
      return failure(
        label,
        'order_id inválido.',
        'Usa find_order o list_orders para obtener el order_id.',
      );
    }

    const requested = cleanString(args.new_state);
    if (!requested) {
      return failure(
        label,
        'Falta new_state: el estado al que se quiere llevar la orden.',
      );
    }

    const order: any =
      await orderFlowService.findOrderForStatusTransitionForAgent(orderId);

    if (!order) {
      return failure(
        label,
        `No existe la orden ${orderId} en esta tienda.`,
        'Usa find_order con el número de orden o el nombre del cliente.',
      );
    }

    const orderLabel = `Orden ${order.order_number ?? orderId}`;
    const from = order.state as order_state_enum;

    if (requested === 'refunded') {
      return failure(
        orderLabel,
        'Los reembolsos no se hacen desde aquí: mueven dinero y generan nota crédito.',
        'Deriva al usuario al detalle de la orden, en el módulo de órdenes, donde se registra la devolución con su monto y su medio de pago.',
      );
    }

    if (!ASSIGNABLE_ORDER_STATES.includes(requested as order_state_enum)) {
      return failure(
        orderLabel,
        `El estado "${requested}" no existe. Valores válidos: ${ASSIGNABLE_ORDER_STATES.join(', ')}.`,
      );
    }
    const to = requested as order_state_enum;

    if (from === to) {
      return failure(
        orderLabel,
        `La orden ya está en estado "${from}": no hay nada que cambiar.`,
      );
    }

    if (from === 'refunded') {
      return failure(
        orderLabel,
        'La orden está reembolsada, que es un estado final: ya no admite más transiciones.',
      );
    }

    // QUI-1361 — `forceOrderState` la rechaza: se avisa antes de proponer.
    if (isCancelledCreditSale(order)) {
      return failure(
        orderLabel,
        ErrorCodes.ORD_CREDIT_REACTIVATE_REQUIRED_001.devMessage,
        'Deriva al usuario al detalle de la orden, en el módulo de órdenes, donde está el botón «Reactivar».',
      );
    }

    return {
      ok: true,
      value: {
        orderId,
        orderNumber: String(order.order_number ?? orderId),
        label: orderLabel,
        from,
        to,
        forced: !(VALID_TRANSITIONS[from] ?? []).includes(to),
        remainingBalance: orderBalanceDue(order),
        hasCollectedMoney: getSettledOrderAmount(order).gt(0),
      },
    };
  }

  async function resolveDispatchPlan(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<Resolution<DispatchPlan>> {
    const label = 'Remisión';

    if (!storeId) {
      return failure(
        label,
        'Sin tienda en contexto: las remisiones se generan siempre dentro de una tienda.',
      );
    }

    const orderId = toPositiveInt(args.order_id);
    if (!orderId) {
      return failure(
        label,
        'order_id inválido.',
        'Usa find_order o list_orders para obtener el order_id.',
      );
    }

    const targetStatus = cleanString(args.target_status) ?? 'draft';
    if (targetStatus !== 'draft' && targetStatus !== 'confirmed') {
      return failure(
        label,
        'target_status solo acepta "draft" (borrador) o "confirmed" (confirmada).',
      );
    }

    const order: any =
      await dispatchNotesService.findOrderForDispatchPlanForAgent(orderId);

    if (!order) {
      return failure(
        label,
        `No existe la orden ${orderId} en esta tienda.`,
        'Usa find_order con el número de orden o el nombre del cliente.',
      );
    }

    const orderLabel = `Orden ${order.order_number ?? orderId}`;

    // Precondiciones replicadas de `DispatchNotesService.createFromOrder`.
    if (order.state !== 'processing' && order.state !== 'pending_payment') {
      return failure(
        orderLabel,
        `Una remisión solo se genera para órdenes en preparación (processing) o pendientes de pago con cobro contra entrega (pending_payment); esta está en "${order.state}".`,
        'Si el pedido ya está listo para salir, primero llévalo a processing con update_order_status.',
      );
    }

    if (order.delivery_type === 'direct_delivery') {
      return failure(
        orderLabel,
        'Es una entrega inmediata en mostrador: la mercancía se entrega en el acto y no pasa por el ciclo de remisión.',
      );
    }

    const snapshot = order.shipping_address_snapshot;
    const hasSnapshotAddress =
      !!snapshot &&
      typeof snapshot === 'object' &&
      Object.keys(snapshot as Record<string, unknown>).length > 0;
    if (
      order.delivery_type !== 'pickup' &&
      !hasSnapshotAddress &&
      !order.shipping_address_id
    ) {
      return failure(
        orderLabel,
        'La orden no tiene dirección de entrega y no es recogida en tienda: sin dirección no se puede remisionar.',
        'Registra la dirección de envío en el detalle de la orden y vuelve a intentarlo.',
      );
    }

    // Pendientes por renglón, con la MISMA contabilidad que el servicio:
    // remisiones no anuladas, enlazadas por `sales_order_item_id`.
    const notes: any[] = (await dispatchNotesService.getByOrder(
      orderId,
    )) as any[];
    const orderLines: DispatchableOrderLine[] = order.order_items ?? [];
    const pending = pendingOrderLines(orderLines, dispatchedUnitsByLine(notes));
    const pendingUnits = sumPendingUnits(pending);
    const pendingLines = pending.length;
    const totalUnits = orderLines
      .filter((line) => !line.cancelled_at)
      .reduce((sum, line) => sum + Number(line.quantity ?? 0), 0);

    if (pendingUnits <= 0) {
      if (isEveryLineCancelled(orderLines)) {
        return failure(orderLabel, `${EVERY_LINE_CANCELLED_MESSAGE}.`);
      }
      return failure(
        orderLabel,
        'La orden ya está totalmente remisionada: no queda nada por despachar.',
        'Consulta get_dispatch_status para ver las remisiones que ya tiene.',
      );
    }

    return {
      ok: true,
      value: {
        orderId,
        label: orderLabel,
        targetStatus,
        pendingUnits,
        pendingLines,
        totalUnits,
        deliveryType: order.delivery_type ?? null,
        orderState: String(order.state),
      },
    };
  }

  return [
    // ─── Tool 4: update_order_status ─────────────────────────────────
    {
      name: 'update_order_status',
      version: '1',
      domain: 'orders',
      requiresConfirmation: true,
      description:
        'Cambia a mano el estado de una orden, con sus efectos reales (apartar o descontar unidades, fechas). Úsala para «pásala a preparación» o «finaliza la orden 88». No la uses para cancelar (cancel_order), despachar (ship_order), entregar (deliver_order_items), mover varias (bulk_transition_orders) ni devolver dinero (refund_order). Requiere el order_id (de find_order); una venta a crédito cancelada no se reactiva y no se finaliza con saldo por cobrar ni con platos de cocina sin entregar. Devuelve la orden, el estado anterior y el nuevo, y si fue un cambio forzado. Ejemplo: order_id 88, new_state "processing".',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'ID de la orden, obtenido con find_order o list_orders.',
          },
          new_state: {
            type: 'string',
            enum: ASSIGNABLE_ORDER_STATES,
            description:
              'draft: borrador. created: creada. pending_payment: pendiente de pago. processing: en preparación. shipped: enviada. delivered: entregada. finished: finalizada (descuenta inventario). cancelled: cancelada (libera lo apartado).',
          },
          reason: {
            type: 'string',
            description:
              'Motivo del cambio. Queda en la traza de auditoría de la orden; es obligatorio de hecho para cancelaciones, aunque el sistema ponga uno genérico.',
          },
        },
        required: ['order_id', 'new_state'],
      },
      requiredPermissions: ['store:orders:update'],
      preview: async (args, context) => {
        const resolved = await resolveTransition(args, context.store_id);
        if (!resolved.ok) {
          return previewError(
            resolved.label,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            'orders',
          );
        }

        const transition = resolved.value;
        const notes: string[] = [];
        const effect = STATE_EFFECTS[transition.to];
        if (effect) notes.push(effect);

        if (transition.forced) {
          notes.push(
            `El flujo normal no permite pasar de "${transition.from}" a "${transition.to}"; se registrará como transición forzada con tu nombre y el motivo.`,
          );
        }
        if (
          transition.to === 'cancelled' &&
          transition.remainingBalance > 0 &&
          transition.hasCollectedMoney
        ) {
          notes.push(
            `La orden tiene un saldo pendiente de ${transition.remainingBalance}: cancelarla no devuelve dinero ya cobrado.`,
          );
        }

        return {
          status: transition.forced ? 'warning' : 'ok',
          target: transition.label,
          changes: [
            {
              field: 'state',
              label: 'Estado de la orden',
              from: transition.from,
              to: transition.to,
            },
          ],
          message: notes.join(' '),
          domain: 'orders',
        };
      },
      handler: async (args, context) => {
        try {
          // Re-verificación: la orden pudo avanzar sola (pago conciliado,
          // remisión entregada) entre la propuesta y la confirmación.
          const resolved = await resolveTransition(args, context.store_id);
          if (!resolved.ok) {
            return toolError(resolved.message, resolved.nextStep);
          }
          const transition = resolved.value;

          const reason =
            cleanString(args.reason) ?? 'Cambio de estado solicitado al asistente IA';

          const result: any = await orderFlowService.forceOrderState(
            transition.orderId,
            transition.to,
            { reason },
          );
          const check = await readBack(
            () =>
              orderFlowService.findOrderForStatusTransitionForAgent(
                transition.orderId,
              ),
            (order: any) => ({
              estado: String(order.state),
              saldo_pendiente: orderBalanceDue(order),
            }),
            'get_order',
          );
          const reached =
            check.verificado && check.quedo.estado === transition.to;
          // Lo que no salió al cancelar (p. ej. la pasarela no devolvió el dinero).
          const avisos: unknown[] = Array.isArray(result?.warnings)
            ? result.warnings
            : [];

          return JSON.stringify({
            ...cautionSummary(
              !check.verificado
                ? `${transition.label}: se pidió pasarla de «${stateLabel(transition.from)}» a «${stateLabel(transition.to)}».`
                : reached
                  ? `${transition.label}: ${stateLabel(transition.from)} → ${stateLabel(transition.to)}.`
                  : `${transition.label}: quedó en «${stateLabel(check.quedo.estado)}», no en «${stateLabel(transition.to)}».`,
              warningsLine(avisos),
            ),
            data: {
              order_id: transition.orderId,
              order_number: transition.orderNumber,
              previous_state: transition.from,
              forced: transition.forced,
              reason,
            },
            ...check,
            ...(check.verificado &&
              !reached && {
                nota: 'Di en qué estado quedó; no digas que quedó hecho.',
              }),
            ...(avisos.length && { avisos }),
            ...(reached && { note: STATE_EFFECTS[transition.to] }),
          });
        } catch (error) {
          const { message } = describeError(error);
          return toolError(
            `No se pudo cambiar el estado de la orden: ${message}`,
            'Consulta get_order para ver en qué estado quedó realmente.',
          );
        }
      },
    },

    // ─── Tool 6: create_dispatch_note ────────────────────────────────
    {
      name: 'create_dispatch_note',
      version: '1',
      domain: 'orders',
      requiresConfirmation: true,
      description:
        'Genera la remisión de una orden con todas las unidades que falten por despachar. Úsala para «hazle la remisión al pedido 412». No la uses para confirmar, anular o editar remisiones que ya existen (manage_dispatch_notes) ni para solo ver cómo va (get_dispatch_status). Requiere la orden en processing o pending_payment con cobro contra entrega, con dirección (o recogida en tienda), sin estar ya totalmente remisionada y, si la entrega está por definir, con método de envío. Nace en borrador salvo que pidas confirmarla; al confirmar se entregan los platos según el ajuste de la tienda, y si la cocina lo impide la respuesta dice cuál falta. Devuelve número, estado y unidades. Ejemplo: order_id 412, target_status "draft".',
      parameters: {
        type: 'object',
        properties: {
          order_id: {
            type: 'number',
            description:
              'ID de la orden, obtenido con find_order o list_orders.',
          },
          target_status: {
            type: 'string',
            enum: ['draft', 'confirmed'],
            description:
              'draft (por defecto): queda en borrador para revisar antes de que salga la mercancía. confirmed: la deja lista para despachar de una vez.',
          },
          notes: {
            type: 'string',
            description: 'Observaciones que quedan impresas en la remisión.',
          },
        },
        required: ['order_id'],
      },
      requiredPermissions: ['store:dispatch_notes:create'],
      preview: async (args, context) => {
        const resolved = await resolveDispatchPlan(args, context.store_id);
        if (!resolved.ok) {
          return previewError(
            resolved.label,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            'dispatch',
          );
        }

        const plan = resolved.value;
        const partial = plan.pendingUnits < plan.totalUnits;
        const notes: string[] = [];
        if (partial) {
          notes.push(
            `La orden ya tenía unidades remisionadas: esta remisión cubre las ${plan.pendingUnits} que faltaban de ${plan.totalUnits}.`,
          );
        }
        if (plan.targetStatus === 'confirmed') {
          notes.push(
            'Al confirmarla queda lista para salir y ya no es un borrador editable.',
          );
        }
        if (plan.deliveryType === 'pickup') {
          notes.push(
            'Es una recogida en tienda: la remisión documenta la entrega en mostrador.',
          );
        }

        return {
          status:
            plan.targetStatus === 'confirmed' || partial ? 'warning' : 'ok',
          target: plan.label,
          changes: [
            {
              field: 'dispatch_note',
              label: 'Unidades a remisionar',
              from: 0,
              to: `${plan.pendingUnits} unidad(es) en ${plan.pendingLines} renglón(es)`,
            },
            {
              field: 'status',
              label: 'Estado de la remisión',
              from: null,
              to: plan.targetStatus === 'confirmed' ? 'confirmada' : 'borrador',
            },
          ],
          message: notes.join(' '),
          domain: 'dispatch',
        };
      },
      handler: async (args, context) => {
        try {
          // Re-verificación: otro usuario pudo remisionar la orden, cancelarla
          // o cambiarle la dirección mientras el usuario decidía.
          const resolved = await resolveDispatchPlan(args, context.store_id);
          if (!resolved.ok) {
            return toolError(resolved.message, resolved.nextStep);
          }
          const plan = resolved.value;

          // `items: []` activa el carril "quick-accept" del servicio: despacha
          // todo lo pendiente calculado por él mismo, con su propia lectura.
          const dispatchDto = {
            items: [],
            target_status: plan.targetStatus,
            ...(cleanString(args.notes) && {
              notes: cleanString(args.notes),
            }),
          };
          const checkedDispatch = toValidatedDto(
            CreateFromOrderDto,
            dispatchDto as unknown as Record<string, unknown>,
          );
          if (!checkedDispatch.ok) {
            return toolError(
              checkedDispatch.message,
              'Consulta get_dispatch_status para ver el estado real del despacho de esa orden.',
            );
          }
          const note: any = await dispatchNotesService.createFromOrder(
            plan.orderId,
            checkedDispatch.dto,
            // La misma regla del botón «Despachar» y del lote.
            { deliver_dishes: true },
          );

          const tickets = await dispatchTickets.printCreated(note?.id ? [note.id] : []);

          return JSON.stringify({
            ...unprintedTicketsNotice(tickets),
            summary: `Remisión ${note?.dispatch_number ?? note?.id} creada para la ${plan.label} (${plan.pendingUnits} unidad(es)).`,
            data: {
              dispatch_note_id: note?.id,
              dispatch_number: note?.dispatch_number ?? null,
              status: note?.status ?? plan.targetStatus,
              order_id: plan.orderId,
              units: plan.pendingUnits,
            },
            ...(await readBack(
              async () =>
                note?.id ? dispatchNotesService.findOne(note.id) : null,
              (saved: any) => ({
                dispatch_note_id: saved.id,
                numero: saved.dispatch_number,
                estado: saved.status,
                order_id: saved.order_id,
                renglones: saved.dispatch_note_items.length,
                unidades: saved.dispatch_note_items.reduce(
                  (sum: number, item: any) =>
                    sum + Number(item.dispatched_quantity),
                  0,
                ),
              }),
              'get_dispatch_status',
            )),
            next_step:
              'Usa get_dispatch_status para ver cómo quedó el cumplimiento de la orden. La asignación a una ruta de reparto se hace desde el módulo de despachos.',
          });
        } catch (error) {
          const { message } = describeError(error);
          return toolError(
            `No se pudo crear la remisión: ${message}`,
            'Consulta get_dispatch_status para ver el estado real del despacho de esa orden. Si falta el método de envío, la persona lo asigna en el detalle de la orden.',
          );
        }
      },
    },
  ];
}
