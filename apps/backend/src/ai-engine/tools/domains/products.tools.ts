import { HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { RequestContextService } from '../../../common/context/request-context.service';
import { VendixHttpException } from '../../../common/errors';
import { isStoreProductImageKey } from '../../../common/helpers/s3-path.helper';
import { ProductsService } from '../../../domains/store/products/products.service';
import {
  ProductImageDto,
  UpdateProductDto,
  UpdateProductPromotionsDto,
} from '../../../domains/store/products/dto';
import {
  applyServicePriceFactor,
  PriceResolverService,
  servicePricingFieldsOf,
} from '../../../domains/store/products/services/price-resolver.service';

/** QUI-1090: override de servicio por variante (no nulo gana sobre el producto). */
function variantServiceFieldsOf(variant: any): {
  service_pricing_type: string | null;
  service_duration_minutes: number | null;
} {
  return {
    service_pricing_type: variant?.service_pricing_type ?? null,
    service_duration_minutes:
      variant?.service_duration_minutes != null
        ? Number(variant.service_duration_minutes)
        : null,
  };
}
import { SettingsService } from '../../../domains/store/settings/settings.service';
import { resolvePricedUnits } from '../../../domains/store/products/services/tier-margin.util';
import {
  effectiveTracking,
  taxBreakdown,
  variantLabel,
  parseAttributes,
} from '../_adapters/product.adapter';
import { withReadMany } from '../read-many';
import { givenArg } from '../tool-args.validator';
import { readBack } from './read-back';
import { confirmGone } from './read-back-existence';

export interface ProductToolDeps {
  productsService: ProductsService;
  priceResolver: PriceResolverService;
  settingsService: SettingsService;
}

/**
 * Bound for the in-memory pass of `find_product`. It runs only when the SQL
 * pass came back empty and exists because Postgres `ILIKE` is case-insensitive
 * but not accent-insensitive: "cafe con leche" never matches "Café con leche".
 */
const FUZZY_SCAN_CAP = 800;

/** Hard ceiling on variants embedded per product, so a 200-variant catalog product cannot blow the context window. */
const MAX_VARIANTS_INLINE = 25;

/** Una IA externa sigue la lista por páginas: a ella no se le corta nada. */
const inlineVariants = (variants: any[]): any[] =>
  RequestContextService.getContext()?.external_ai === true
    ? variants
    : variants.slice(0, MAX_VARIANTS_INLINE);

/** Ceiling on gallery images listed by `get_product`; the count is always real. */
const MAX_IMAGES_INLINE = 20;

/**
 * The variant's own image for `get_product`: id + raw S3 key, or null when
 * the variant has none (it then shows the product images).
 */
function variantImageOf(
  variant: {
    image_id?: number | null;
    product_images?: { id?: number } | null;
  },
  imageById: Map<number, { id: number; image_url: string }>,
): { image_id: number; s3_key: string | null } | null {
  const imageId = variant.image_id ?? variant.product_images?.id ?? null;
  if (!imageId) return null;
  return {
    image_id: imageId,
    s3_key: imageById.get(imageId)?.image_url ?? null,
  };
}

function deburr(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function normalize(value: unknown): string {
  return deburr(value).toLowerCase().trim();
}

function clampLimit(raw: unknown, fallback: number, max: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), max);
}

/** Prisma `Decimal` → plain number. `null`/`undefined` collapse to `null`. */
function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toNumber(value: unknown): number {
  return toNumberOrNull(value) ?? 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

const PRODUCT_STATES = ['active', 'inactive', 'archived'] as const;

/**
 * F5 (conversation 314): one card deletes up to this many products. More is
 * split into batches and the person is told so.
 */
export const MAX_PRODUCTS_PER_DELETION = 100;
/** Shown on every product-deletion card (Rafael: deletions are final). */
export const DELETION_IS_FINAL = 'Esta acción no se puede deshacer.';
const PRODUCT_STATE_LABELS: Record<string, string> = {
  active: 'Activo',
  inactive: 'Inactivo',
  archived: 'Eliminado',
};
const PRODUCT_TYPES = ['physical', 'service', 'prepared'] as const;

/** Claves con las que `update_product` responde lo que releyó. */
const UPDATED_FIELD_KEYS: Record<string, string> = {
  name: 'nombre',
  description: 'descripcion',
  sku: 'sku',
  barcode: 'codigo_barras',
  base_price: 'precio_base',
  cost_price: 'costo',
  profit_margin: 'margen',
  is_on_sale: 'en_oferta',
  sale_price: 'precio_oferta',
  track_inventory: 'controla_inventario',
  is_sellable: 'vendible',
  available_for_ecommerce: 'en_tienda_en_linea',
  is_featured: 'destacado',
  allow_pos_price_override: 'precio_editable_en_caja',
  brand_id: 'marca_id',
};
const UPDATED_NUMERIC_FIELDS = [
  'base_price',
  'cost_price',
  'profit_margin',
  'sale_price',
];

/** Solo los campos que se cambiaron, con su valor guardado. */
function updatedProductView(fresh: any, fields: string[]) {
  const view: Record<string, unknown> = {
    product_id: fresh.id,
    nombre: fresh.name,
    estado: fresh.state,
  };
  for (const field of fields) {
    const raw = field === 'brand_id' ? fresh.brand?.id : fresh[field];
    view[UPDATED_FIELD_KEYS[field] ?? field] = UPDATED_NUMERIC_FIELDS.includes(
      field,
    )
      ? toNumberOrNull(raw)
      : typeof raw === 'string'
        ? raw.slice(0, 300)
        : (raw ?? null);
  }
  return view;
}

/** El borrado es lógico: se confirma leyendo el estado archivado. */
function archivedView(rows: any[], ids: number[]) {
  const states = new Map(rows.map((row) => [row.id, row.state]));
  const pending = ids.filter((id) => states.get(id) !== 'archived');
  return {
    comprobados: ids.length,
    eliminados: ids.length - pending.length,
    ...(pending.length && { sin_eliminar: pending }),
    ...(ids.length === 1 && {
      nombre: rows[0]?.name ?? null,
      estado: states.get(ids[0]) ?? null,
    }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Doctrina de escritura de O-1 `update_product` (misma que `writes.tools.ts`:
// el `preview` es proyección, no transacción; el `handler` re-verifica; los
// handlers NO lanzan, devuelven `{error, next_step}`; ninguna lectura directa
// a la base aquí).
// ─────────────────────────────────────────────────────────────────────────────

/** Resultado uniforme de una resolución previa a escribir. */
type WriteResolution<T> =
  | { ok: true; value: T }
  | { ok: false; label: string; message: string; nextStep?: string };

function writeFailure(
  label: string,
  message: string,
  nextStep?: string,
): { ok: false; label: string; message: string; nextStep?: string } {
  return { ok: false, label, message, nextStep };
}

/** `ToolPreview` de error: el registry aborta sin acuñar token. */
function writePreviewError(
  label: string,
  message: string,
  domain: string,
): ToolPreview {
  return { status: 'error', target: label, changes: [], message, domain };
}

/** Respuesta de fallo de un handler. Nunca se lanza: el modelo debe poder leerla. */
function writeToolError(message: string, nextStep?: string): string {
  return JSON.stringify({
    error: message,
    ...(nextStep && { next_step: nextStep }),
  });
}

/**
 * Valida un DTO ya construido como lo haría el `ValidationPipe` global del
 * HTTP (`whitelist` + `forbidNonWhitelisted`): las tools llaman a los
 * servicios directo, sin pasar por el pipe.
 */
function toValidatedWriteDto<T extends object>(
  DtoClass: new () => T,
  plain: Record<string, unknown>,
): { ok: true; dto: T } | { ok: false; message: string } {
  const dto = plainToInstance(DtoClass, plain, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (!errors.length) return { ok: true, dto };
  const details = errors
    .flatMap((entry) => Object.values(entry.constraints ?? {}))
    .join('; ');
  return {
    ok: false,
    message: `Los datos no pasaron la validación: ${details || 'revisa los campos enviados'}.`,
  };
}

/** Traduce una excepción del dominio a texto que el modelo pueda narrar. */
function describeWriteError(error: unknown): {
  code?: string;
  message: string;
} {
  if (error instanceof VendixHttpException) {
    const response = error.getResponse() as { message?: string } | string;
    const message =
      typeof response === 'string'
        ? response
        : (response?.message ?? error.message);
    return { code: error.errorCode, message };
  }
  if (error instanceof HttpException) {
    const response = error.getResponse() as
      | { message?: unknown; error_code?: string }
      | string;
    if (typeof response === 'string') return { message: response };
    const raw = response?.message;
    const message = Array.isArray(raw)
      ? raw.join('; ')
      : typeof raw === 'string'
        ? raw
        : error.message;
    return {
      ...(response?.error_code && { code: response.error_code }),
      message,
    };
  }
  if (error instanceof Error) return { message: error.message };
  return { message: 'Error desconocido' };
}

function toWritePositiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

/** Texto limpio o `undefined`. Nunca cadena vacía: eso confunde a los DTOs. */
function cleanWriteString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

/** Campos que `update_product` sabe escribir, con su etiqueta para la propuesta. */
const PRODUCT_EDIT_FIELD_LABELS: Record<string, string> = {
  name: 'Nombre',
  description: 'Descripción',
  sku: 'SKU',
  barcode: 'Código de barras',
  base_price: 'Precio base (sin impuestos)',
  cost_price: 'Costo',
  profit_margin: 'Margen (%)',
  is_on_sale: 'En oferta',
  sale_price: 'Precio de oferta',
  track_inventory: 'Control de inventario',
  is_sellable: 'Vendible',
  available_for_ecommerce: 'Publicado en tienda en línea',
  is_featured: 'Destacado',
  allow_pos_price_override: 'Precio manual en POS',
  brand_id: 'Marca',
};

export function createProductTools(deps: ProductToolDeps): RegisteredTool[] {
  /** `findOne` oculta los archivados: se leen las fichas, que no filtran. */
  const readArchived = (ids: number[]) =>
    readBack(
      async () => {
        const rows: any[] =
          await deps.productsService.findProductCardsForAgent(ids, 1);
        return rows.length ? rows : null;
      },
      (rows) => archivedView(rows, ids),
      'find_products',
    );

  const readImages = (
    productId: number,
    focus: { variantId?: number; imageId?: number },
  ) =>
    readBack(
      () => deps.productsService.findProductImagesForAgent(productId),
      (images) => ({
        product_id: productId,
        total_imagenes: images.length,
        principal_id: images.find((image) => image.is_main)?.id ?? null,
        ...(focus.variantId && {
          product_variant_id: focus.variantId,
          imagen_variante_id:
            images.find((image) =>
              image.variant_ids.includes(focus.variantId!),
            )?.id ?? null,
        }),
        ...(focus.imageId && {
          image_id: focus.imageId,
          existe: images.some((image) => image.id === focus.imageId),
        }),
      }),
      'get_product',
    );

  const { productsService, priceResolver, settingsService } = deps;

  async function storeCurrency(): Promise<string | undefined> {
    try {
      return await settingsService.getStoreCurrency();
    } catch {
      // Currency is decoration here; never fail a catalog answer over it.
      return undefined;
    }
  }

  /**
   * Full card for a bounded set of product ids, preserving the ranking order
   * the caller resolved. Everything the agent needs to either answer or chain
   * another tool: identity, price with tax, and stock that respects effective
   * tracking at the product AND variant level.
   */
  async function hydrateProductCards(orderedIds: number[]) {
    if (!orderedIds.length) return [];

    const rows: any[] = await productsService.findProductCardsForAgent(
      orderedIds,
      MAX_VARIANTS_INLINE,
    );

    const byId = new Map<number, any>(rows.map((row) => [row.id, row]));

    return orderedIds
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((product) => {
        const taxRate = productsService.getEffectiveTaxRate(product);
        const variantCount = product._count?.product_variants ?? 0;
        const hasVariants = variantCount > 0;

        const availableByVariant = new Map<number, number>();
        let baseAvailable = 0;
        for (const level of product.stock_levels ?? []) {
          const quantity = level.quantity_available ?? 0;
          if (level.product_variant_id == null) baseAvailable += quantity;
          else {
            availableByVariant.set(
              level.product_variant_id,
              (availableByVariant.get(level.product_variant_id) ?? 0) +
                quantity,
            );
          }
        }
        // With variants the product aggregate sums ONLY variant rows: a base
        // row on a variant product is orphan stock nobody can sell (QUI-486).
        const productAvailable = hasVariants
          ? Array.from(availableByVariant.values()).reduce((a, b) => a + b, 0)
          : baseAvailable;

        // QUI-1090 (r3 P2-3): un servicio `per_hour` vale tarifa × horas, igual
        // que el POS (`calculateFinalPrice` ya lo aplica en `unit_price`).
        const netPrice = applyServicePriceFactor(
          product.is_on_sale && toNumberOrNull(product.sale_price)
            ? toNumber(product.sale_price)
            : toNumber(product.base_price),
          servicePricingFieldsOf(product),
        );

        const variants = (product.product_variants ?? []).map(
          (variant: any) => {
            const tracked = effectiveTracking(product, variant);
            const stock = availableByVariant.get(variant.id) ?? 0;
            const resolved = priceResolver.resolvePrice(
              {
                product: {
                  base_price: toNumber(product.base_price),
                  is_on_sale: product.is_on_sale === true,
                  sale_price: toNumberOrNull(product.sale_price),
                  track_inventory: product.track_inventory === true,
                  ...servicePricingFieldsOf(product),
                },
                variant: {
                  price_override: toNumberOrNull(variant.price_override),
                  is_on_sale: variant.is_on_sale === true,
                  sale_price: toNumberOrNull(variant.sale_price),
                  track_inventory_override:
                    variant.track_inventory_override ?? null,
                  ...variantServiceFieldsOf(variant),
                },
              },
              taxRate,
            );

            return {
              product_variant_id: variant.id,
              label: variantLabel(variant),
              sku: variant.sku,
              barcode: variant.barcode ?? null,
              attributes: parseAttributes(variant.attributes),
              // Only when the variant has its own image (get_product lists it).
              image_id: variant.image_id ?? undefined,
              net_price: round2(resolved.unitPrice),
              unit_price: round2(resolved.unitPriceWithTax),
              inventory_tracked: tracked,
              // `null` means "this variant does not keep stock", which is NOT
              // the same as "0 units". Never treat it as unavailable.
              available_stock: tracked ? stock : null,
              is_available: !tracked || stock > 0,
            };
          },
        );

        return {
          product_id: product.id,
          name: product.name,
          sku: product.sku ?? null,
          barcode: product.barcode ?? null,
          brand: product.brands?.name ?? null,
          state: product.state,
          product_type: product.product_type,
          is_sellable: product.is_sellable,
          requires_booking: product.requires_booking === true,
          stock_unit: product.stock_unit ?? null,
          net_price: round2(netPrice),
          unit_price: round2(productsService.calculateFinalPrice(product)),
          tax_rate_pct: round2(taxRate * 100),
          inventory_tracked: product.track_inventory === true,
          available_stock:
            product.track_inventory === true ? productAvailable : null,
          has_variants: hasVariants,
          variant_count: variantCount,
          variants_truncated: variantCount > variants.length || undefined,
          requires_variant_selection: hasVariants,
          variants: hasVariants ? variants : undefined,
          has_multiple_price_tiers: product.has_multiple_price_tiers === true,
        };
      });
  }

  /** Datos ya validados para editar un producto existente (O-1). */
  interface ProductEdit {
    dto: UpdateProductDto;
    productId: number;
    label: string;
    changes: ToolPreview['changes'];
  }

  async function resolveProductEdit(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<WriteResolution<ProductEdit>> {
    const label = 'Edición de producto';

    if (!storeId) {
      return writeFailure(
        label,
        'Sin tienda en contexto: los productos se editan siempre dentro de una tienda.',
      );
    }

    const productId = toWritePositiveInt(args.product_id);
    if (!productId) {
      return writeFailure(
        label,
        'product_id inválido.',
        'Usa find_products para obtener el product_id antes de editar.',
      );
    }

    // `final_price` es un calculado de lectura (precio + impuestos asignados),
    // no un campo persistido: el DTO ni siquiera lo declara y el servicio lo
    // ignoraría en silencio. Se rechaza en voz alta para que el modelo corrija
    // el precio que sí se persiste (`base_price` o `sale_price`).
    if (args.final_price !== undefined) {
      return writeFailure(
        label,
        'final_price no se puede editar: es el precio calculado con impuestos que muestran las lecturas.',
        'Para cambiar lo que paga el cliente edita base_price (precio normal) o sale_price con is_on_sale (oferta).',
      );
    }

    let product: any;
    try {
      // `findOne` excluye archivados: un producto archivado cae al mismo error
      // guiado que uno inexistente.
      product = await productsService.findOne(productId);
    } catch {
      return writeFailure(
        label,
        `No existe un producto activo con id ${productId} en esta tienda (los eliminados no se editan).`,
        'Usa find_products con el nombre o el SKU para obtener el product_id correcto.',
      );
    }

    const targetLabel = product.sku
      ? `${product.name} (${product.sku})`
      : String(product.name);

    // Se arma el DTO solo con los campos que viajaron: semántica PATCH.
    const dto: Record<string, unknown> = {};
    const name = cleanWriteString(args.name);
    if (name) {
      if (name.length < 2 || name.length > 255) {
        return writeFailure(
          targetLabel,
          'El nombre del producto debe tener entre 2 y 255 caracteres.',
        );
      }
      dto.name = name;
    }
    const description = cleanWriteString(args.description);
    if (description) dto.description = description;
    const sku = cleanWriteString(args.sku);
    if (sku) dto.sku = sku;
    const barcode = cleanWriteString(args.barcode);
    if (barcode) dto.barcode = barcode;
    if (toNumberOrNull(args.base_price) !== null) {
      const basePrice = toNumberOrNull(args.base_price)!;
      if (basePrice < 0) {
        return writeFailure(
          targetLabel,
          'El precio base no puede ser negativo.',
        );
      }
      dto.base_price = round2(basePrice);
    }
    if (toNumberOrNull(args.cost_price) !== null) {
      const costPrice = toNumberOrNull(args.cost_price)!;
      if (costPrice < 0) {
        return writeFailure(targetLabel, 'El costo no puede ser negativo.');
      }
      dto.cost_price = round2(costPrice);
    }
    if (toNumberOrNull(args.profit_margin) !== null) {
      const margin = toNumberOrNull(args.profit_margin)!;
      if (margin < 0) {
        return writeFailure(targetLabel, 'El margen no puede ser negativo.');
      }
      dto.profit_margin = round2(margin);
    }
    if (typeof args.is_on_sale === 'boolean') dto.is_on_sale = args.is_on_sale;
    if (toNumberOrNull(args.sale_price) !== null) {
      dto.sale_price = round2(toNumberOrNull(args.sale_price)!);
    }
    if (typeof args.track_inventory === 'boolean')
      dto.track_inventory = args.track_inventory;
    if (typeof args.is_sellable === 'boolean')
      dto.is_sellable = args.is_sellable;
    if (typeof args.available_for_ecommerce === 'boolean')
      dto.available_for_ecommerce = args.available_for_ecommerce;
    if (typeof args.is_featured === 'boolean')
      dto.is_featured = args.is_featured;
    if (typeof args.allow_pos_price_override === 'boolean')
      dto.allow_pos_price_override = args.allow_pos_price_override;
    if (args.brand_id !== undefined) {
      const brandId = toWritePositiveInt(args.brand_id);
      if (!brandId) {
        return writeFailure(targetLabel, 'brand_id inválido.');
      }
      dto.brand_id = brandId;
    }

    if (!Object.keys(dto).length) {
      return writeFailure(
        targetLabel,
        'No hay cambios: indica al menos un campo a editar (name, base_price, sale_price, sku…).',
      );
    }

    // Regla de `vendix-product-pricing`: la oferta solo tiene sentido por
    // debajo del precio normal y con un precio de oferta vigente.
    const effectiveOnSale =
      (dto.is_on_sale as boolean | undefined) ?? product.is_on_sale === true;
    const effectiveSale =
      (dto.sale_price as number | undefined) ??
      toNumberOrNull(product.sale_price);
    const effectiveBase =
      (dto.base_price as number | undefined) ?? toNumber(product.base_price);
    if (effectiveOnSale) {
      if (effectiveSale === null || effectiveSale <= 0) {
        return writeFailure(
          targetLabel,
          'El producto queda en oferta pero no tiene un sale_price mayor que cero.',
          'Envía sale_price junto con is_on_sale, o apaga la oferta.',
        );
      }
      if (effectiveBase > 0 && effectiveSale >= effectiveBase) {
        return writeFailure(
          targetLabel,
          `El precio de oferta (${effectiveSale}) debe ser menor que el precio normal (${effectiveBase}).`,
        );
      }
    }

    const checked = toValidatedWriteDto(UpdateProductDto, dto);
    if (!checked.ok) {
      return writeFailure(targetLabel, checked.message);
    }

    const current: Record<string, unknown> = {
      name: product.name,
      description: product.description ?? null,
      sku: product.sku ?? null,
      barcode: product.barcode ?? null,
      base_price: toNumberOrNull(product.base_price),
      cost_price: toNumberOrNull(product.cost_price),
      profit_margin: toNumberOrNull(product.profit_margin),
      is_on_sale: product.is_on_sale === true,
      sale_price: toNumberOrNull(product.sale_price),
      track_inventory: product.track_inventory === true,
      is_sellable: product.is_sellable,
      available_for_ecommerce: product.available_for_ecommerce,
      is_featured: product.is_featured,
      allow_pos_price_override: product.allow_pos_price_override,
      brand_id: product.brand_id ?? product.brand?.id ?? null,
    };

    const changes: ToolPreview['changes'] = Object.entries(checked.dto).map(
      ([field, to]) => ({
        field,
        label: PRODUCT_EDIT_FIELD_LABELS[field] ?? field,
        from: current[field] ?? null,
        to: to as unknown,
      }),
    );

    return {
      ok: true,
      value: { dto: checked.dto, productId, label: targetLabel, changes },
    };
  }

  /** Etiqueta humana de un producto: "Coca Cola 1L (COCA-1L)", nunca "#101". */
  function productTargetLabel(product: {
    name: string;
    sku?: string | null;
  }): string {
    return product.sku
      ? `${product.name} (${product.sku})`
      : String(product.name);
  }

  // ─── O-2 deactivate_product ────────────────────────────────────────────

  interface ProductDeactivation {
    productId: number;
    label: string;
    fromState: string;
  }

  async function resolveProductDeactivation(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<WriteResolution<ProductDeactivation>> {
    const label = 'Desactivación de producto';

    if (!storeId) {
      return writeFailure(
        label,
        'Sin tienda en contexto: los productos se desactivan siempre dentro de una tienda.',
      );
    }

    const productId = toWritePositiveInt(args.product_id);
    if (!productId) {
      return writeFailure(
        label,
        'product_id inválido.',
        'Usa find_products para obtener el product_id antes de desactivar.',
      );
    }

    let product: any;
    try {
      // `findOne` excluye archivados: un archivado cae al error guiado.
      product = await productsService.findOne(productId);
    } catch {
      return writeFailure(
        label,
        `No existe un producto con id ${productId} en esta tienda (los eliminados no se desactivan: ya están fuera del catálogo).`,
        'Usa find_products con el nombre o el SKU para obtener el product_id correcto.',
      );
    }

    const targetLabel = productTargetLabel(product);

    if (product.state === 'inactive') {
      return writeFailure(
        targetLabel,
        `"${product.name}" ya está desactivado: no hay nada que cambiar.`,
      );
    }

    return {
      ok: true,
      value: { productId, label: targetLabel, fromState: product.state },
    };
  }

  // ─── O-3/O-4 archivado ─────────────────────────────────────────────────

  /**
   * Contexto de archivado ya resuelto: etiqueta humana + plan de castigo +
   * bandera de reservas. Lo usan el read O-3 (lo devuelve tal cual) y el
   * write O-4 (lo re-verifica en preview y en handler).
   */
  interface ArchiveContext {
    productId: number;
    label: string;
    state: string;
    plan: {
      requires_confirmation: boolean;
      total_units: number;
      total_value: number;
      zero_cost_units: number;
      lines: Array<{
        location_id: number;
        location_name: string;
        product_variant_id: number | null;
        variant_sku: string | null;
        quantity_on_hand: number;
        unit_cost: number;
        value: number;
        has_known_cost: boolean;
      }>;
      out_of_scope_units: number;
      out_of_scope: Array<{
        location_id: number;
        location_name: string;
        store_id: number | null;
        quantity_on_hand: number;
      }>;
    };
    hasActiveReservations: boolean;
  }

  async function resolveArchiveContext(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<WriteResolution<ArchiveContext>> {
    const label = 'Eliminación de producto';

    if (!storeId) {
      return writeFailure(
        label,
        'Sin tienda en contexto: los productos se eliminan siempre dentro de una tienda.',
      );
    }

    const productId = toWritePositiveInt(args.product_id);
    if (!productId) {
      return writeFailure(
        label,
        'product_id inválido.',
        'Usa find_products para obtener el product_id antes de eliminar.',
      );
    }

    const context =
      await productsService.findProductArchivePreviewForAgent(productId);
    if (!context?.product || !context?.plan) {
      return writeFailure(
        label,
        `No existe un producto que se pueda eliminar con id ${productId} en esta tienda (inexistente o ya eliminado).`,
        'Usa find_products con el nombre o el SKU para obtener el product_id correcto.',
      );
    }

    return {
      ok: true,
      value: {
        productId,
        label: productTargetLabel(context.product),
        state: context.product.state,
        plan: context.plan,
        hasActiveReservations: context.hasActiveReservations === true,
      },
    };
  }

  /** Datos ya validados para archivar (O-4): el contexto + la cifra aprobada. */
  interface ProductArchive extends ArchiveContext {
    confirmedUnits: number;
    confirmedValue: number;
  }

  function toWriteNumber(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  async function resolveProductArchive(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<WriteResolution<ProductArchive>> {
    // Cadena O-3→O-4: el agente pasa las cifras que `preview_archive_product`
    // le devolvió y acá se re-verifican contra el plan vigente. Si el
    // inventario se movió entre el preview y la propuesta, no procede.
    const confirmedUnits = toWriteNumber(args.confirmed_total_units);
    const confirmedValue = toWriteNumber(args.confirmed_total_value);
    if (confirmedUnits === null || confirmedValue === null) {
      return writeFailure(
        'Eliminación de producto',
        'Toda eliminación exige preview_archive_product primero: llama a esa lectura y pasa sus confirmed_total_units y confirmed_total_value tal cual.',
        'Llama preview_archive_product con el product_id y reintenta con las cifras que devuelva.',
      );
    }

    const base = await resolveArchiveContext(args, storeId);
    if (!base.ok) return base;
    const context = base.value;

    if (context.hasActiveReservations) {
      return writeFailure(
        context.label,
        'El producto tiene reservas de stock activas (pedidos en curso apartando unidades). Libéralas antes de eliminarlo: la eliminación nunca destruye existencia comprometida.',
        'Despacha o cancela esos pedidos y repite preview_archive_product.',
      );
    }

    if (context.plan.out_of_scope_units > 0) {
      const where = context.plan.out_of_scope
        .map((row) => row.location_name)
        .join(', ');
      return writeFailure(
        context.label,
        `El producto tiene ${context.plan.out_of_scope_units} unidades en ubicaciones fuera de esta tienda (${where}). Transfiérelas o ajústalas desde Inventario antes de eliminarlo.`,
      );
    }

    if (
      context.plan.total_units !== confirmedUnits ||
      round2(context.plan.total_value) !== round2(confirmedValue)
    ) {
      return writeFailure(
        context.label,
        `El inventario se movió desde el preview (ahora: ${context.plan.total_units} unidades por ${round2(context.plan.total_value)}; aprobado: ${confirmedUnits} por ${round2(confirmedValue)}).`,
        'Repite preview_archive_product para cotizar con el estado actual y reintenta.',
      );
    }

    return {
      ok: true,
      value: { ...context, confirmedUnits, confirmedValue },
    };
  }

  /** One product of a deletion preview list (F5). */
  interface ArchivePreviewRow {
    product_id: number;
    name: string | null;
    total_units: number;
    total_value: number;
    archivable: boolean;
    blocked_reason: string | null;
  }

  /** Validates a 1..100 list of positive ids; duplicates collapse. */
  function deletionIdList(
    raw: unknown,
    field: string,
  ): WriteResolution<number[]> {
    const label = 'Eliminación de productos';
    if (!Array.isArray(raw) || raw.length === 0)
      return writeFailure(label, `${field} debe ser una lista con al menos un producto.`);
    if (raw.length > MAX_PRODUCTS_PER_DELETION)
      return writeFailure(
        label,
        `Una tarjeta elimina como máximo ${MAX_PRODUCTS_PER_DELETION} productos y llegaron ${raw.length}.`,
        `Parte la lista en tandas de hasta ${MAX_PRODUCTS_PER_DELETION}, propón la primera y dile a la persona que el resto irá en otra tarjeta.`,
      );
    const ids: number[] = [];
    for (const value of raw) {
      const id = toWritePositiveInt(
        value && typeof value === 'object'
          ? (value as Record<string, unknown>).product_id
          : value,
      );
      if (!id)
        return writeFailure(
          label,
          `${field} trae un product_id inválido.`,
          'Usa find_products para obtener los product_id antes de eliminar.',
        );
      ids.push(id);
    }
    return { ok: true, value: ids };
  }

  async function previewArchiveRow(
    productId: number,
    storeId: number | undefined,
  ): Promise<ArchivePreviewRow> {
    const resolved = await resolveArchiveContext(
      { product_id: productId },
      storeId,
    );
    if (!resolved.ok)
      return {
        product_id: productId,
        name: null,
        total_units: 0,
        total_value: 0,
        archivable: false,
        blocked_reason: resolved.message,
      };
    const { label, plan, hasActiveReservations } = resolved.value;
    const blocked_reason = hasActiveReservations
      ? 'Tiene reservas de stock activas (pedidos en curso): despáchalos o cancélalos antes de eliminarlo.'
      : plan.out_of_scope_units > 0
        ? `Tiene ${plan.out_of_scope_units} unidades fuera de esta tienda: transfiérelas o ajústalas desde Inventario antes de eliminarlo.`
        : null;
    return {
      product_id: productId,
      name: label,
      total_units: plan.total_units,
      total_value: round2(plan.total_value),
      archivable: blocked_reason === null,
      blocked_reason,
    };
  }

  /**
   * F5: the N products of ONE deletion card. Every item is re-verified
   * against the current plan; if any fails, the whole batch fails and nothing
   * is deleted (no half batches).
   */
  async function resolveProductArchiveBatch(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<WriteResolution<ProductArchive[]>> {
    const ids = deletionIdList(args.items, 'items');
    if (!ids.ok) return ids;
    if (new Set(ids.value).size !== ids.value.length)
      return writeFailure(
        'Eliminación de productos',
        'items repite un mismo producto.',
        'Deja cada product_id una sola vez y vuelve a proponer el lote.',
      );
    const archives: ProductArchive[] = [];
    for (const item of args.items as Array<Record<string, any>>) {
      const resolved = await resolveProductArchive(item, storeId);
      if (!resolved.ok)
        return writeFailure(
          'Eliminación de productos',
          `No se eliminó ninguno de los ${ids.value.length} productos: ${resolved.label}: ${resolved.message}`,
          'Repite preview_archive_product con product_ids de todo el lote y vuelve a proponer archive_product con las cifras nuevas.',
        );
      archives.push(resolved.value);
    }
    return { ok: true, value: archives };
  }

  // ─── O-5 manage_product_images ─────────────────────────────────────────

  type ProductImageAction = 'add' | 'remove' | 'set' | 'clear';
  const PRODUCT_IMAGE_ACTIONS: ProductImageAction[] = [
    'add',
    'remove',
    'set',
    'clear',
  ];

  interface ProductImageChange {
    action: ProductImageAction;
    label: string;
    dto?: ProductImageDto;
    productId?: number;
    imageId?: number;
    imageUrl?: string;
    isMain?: boolean;
    /** Con variante: la imagen va a esa variante, no a la galería. */
    variantId?: number;
    keepPrevious?: boolean;
    altText?: string;
    changes: ToolPreview['changes'];
    status: 'ok' | 'warning';
    message?: string;
  }

  /**
   * Rechaza lo que no se puede guardar como imagen: una URL firmada vence (la
   * ficha quedaría rota en una hora) y cualquier clave fuera de los prefijos
   * de esta tienda (`vexi-generated/stores/<storeId>/` u
   * `organizations/.../stores/...-<storeId>/products/`) no se asigna aquí.
   * Devuelve el mensaje de error o null si sirve.
   */
  function imageSourceProblem(
    imageUrl: string,
    storeId: number,
    organizationId?: number,
  ): string | null {
    if (/[?&]X-Amz-(Signature|Expires|Credential)=/i.test(imageUrl)) {
      return 'image_url es una URL firmada que vence: pasa la clave S3 (s3_key) que devolvió ai_generate_image, no image_url.';
    }
    const generated = /^vexi-generated\/stores\/([^/]+)\//.exec(imageUrl);
    if (generated && generated[1] !== String(storeId)) {
      return 'Esa imagen generada no pertenece a esta tienda.';
    }
    if (!isStoreProductImageKey(imageUrl, storeId, organizationId)) {
      return 'Esa clave de imagen no pertenece a esta tienda: pasa una imagen generada para esta tienda (s3_key de ai_generate_image) o una clave de productos de esta tienda.';
    }
    return null;
  }

  async function resolveProductImageChange(
    args: Record<string, any>,
    storeId: number | undefined,
    organizationId?: number,
  ): Promise<WriteResolution<ProductImageChange>> {
    const label = 'Imágenes de producto';

    if (!storeId) {
      return writeFailure(
        label,
        'Sin tienda en contexto: las imágenes se gestionan siempre dentro de una tienda.',
      );
    }

    const action = String(args.action ?? '');
    if (!PRODUCT_IMAGE_ACTIONS.includes(action as ProductImageAction)) {
      return writeFailure(
        label,
        `action "${action}" inválida. Usa add (agregar), remove (borrar), set (asignar a una variante una imagen que ya tiene el producto) o clear (dejar la variante sin imagen).`,
      );
    }
    const imageAction = action as ProductImageAction;

    const hasVariant =
      args.variant_id !== undefined &&
      args.variant_id !== null &&
      args.variant_id !== '';
    if (imageAction === 'set' || imageAction === 'clear' || hasVariant) {
      if (imageAction === 'remove') {
        return writeFailure(
          label,
          'remove borra una imagen del producto y no lleva variant_id. Para quitarle la imagen solo a una variante usa clear con variant_id.',
        );
      }
      return resolveVariantImageChange(
        args,
        storeId,
        imageAction,
        organizationId,
      );
    }

    if (imageAction === 'add') {
      const productId = toWritePositiveInt(args.product_id);
      if (!productId) {
        return writeFailure(
          label,
          'product_id inválido.',
          'Usa find_products para obtener el product_id antes de agregar la imagen.',
        );
      }

      const imageUrl = cleanWriteString(args.image_url);
      if (!imageUrl) {
        return writeFailure(
          label,
          'image_url es obligatoria para agregar una imagen.',
        );
      }
      const sourceProblem = imageSourceProblem(
        imageUrl,
        storeId,
        organizationId,
      );
      if (sourceProblem) return writeFailure(label, sourceProblem);

      let product: any;
      try {
        product = await productsService.findOne(productId);
      } catch {
        return writeFailure(
          label,
          `No existe un producto con id ${productId} en esta tienda.`,
          'Usa find_products con el nombre o el SKU para obtener el product_id correcto.',
        );
      }

      const targetLabel = productTargetLabel(product);

      // Réplica de `addImage`: solo productos ACTIVOS admiten imágenes
      // nuevas; un inactivo cae al error guiado en vez de fallar al aplicar.
      if (product.state !== 'active') {
        return writeFailure(
          targetLabel,
          `El producto está en estado "${product.state}": solo los productos activos admiten imágenes nuevas.`,
        );
      }

      const dto: Record<string, unknown> = { image_url: imageUrl };
      if (typeof args.is_main === 'boolean') dto.is_main = args.is_main;
      const altText = cleanWriteString(args.alt_text);
      if (altText) dto.alt_text = altText;
      if (toNumberOrNull(args.sort_order) !== null) {
        const sortOrder = Number(args.sort_order);
        if (!Number.isInteger(sortOrder) || sortOrder < 0) {
          return writeFailure(
            targetLabel,
            'sort_order debe ser un entero mayor o igual a cero.',
          );
        }
        dto.sort_order = sortOrder;
      }

      const checked = toValidatedWriteDto(ProductImageDto, dto);
      if (!checked.ok) {
        return writeFailure(targetLabel, checked.message);
      }

      const isMain = checked.dto.is_main === true;
      return {
        ok: true,
        value: {
          action: imageAction,
          label: targetLabel,
          dto: checked.dto,
          productId,
          isMain,
          changes: [
            {
              field: 'images',
              label: 'Imagen agregada',
              from: null,
              to: imageUrl,
            },
            ...(isMain
              ? [
                  {
                    field: 'is_main',
                    label: 'Imagen principal',
                    from: false,
                    to: true,
                  },
                ]
              : []),
          ],
          status: 'ok',
        },
      };
    }

    const imageId = toWritePositiveInt(args.image_id);
    if (!imageId) {
      return writeFailure(
        label,
        'image_id inválido: para quitar se necesita el id de la imagen.',
        'Llama a get_product para ver las imágenes del producto y sus ids.',
      );
    }

    const target = await productsService.findProductImageForAgent(imageId);
    if (!target) {
      return writeFailure(
        label,
        `No existe una imagen con id ${imageId} en esta tienda.`,
        'Llama a get_product para ver las imágenes del producto y sus ids.',
      );
    }

    const targetLabel = target.product
      ? productTargetLabel(target.product)
      : `Producto ${target.product_id}`;
    return {
      ok: true,
      value: {
        action: imageAction,
        label: targetLabel,
        productId: target.product_id,
        imageId,
        imageUrl: target.image_url,
        isMain: target.is_main,
        changes: [
          {
            field: 'images',
            label: 'Imagen eliminada',
            from: target.image_url,
            to: null,
          },
        ],
        // Quitar borra el archivo en S3 además de la fila: avisar en voz
        // alta, igual que un irreversible.
        status: 'warning',
        message: target.is_main
          ? 'Es la imagen principal del producto: al quitarla el producto queda sin imagen destacada.'
          : 'Al confirmar se borra también el archivo de imagen guardado.',
      },
    };
  }

  /**
   * Imagen de UNA variante: add (imagen nueva), set (una que ya tiene el
   * producto) o clear (sin imagen propia). La variante debe ser del producto
   * y, por el scope relacional, de la tienda del contexto. Lo que pasa con la
   * imagen anterior se anuncia en el preview con la misma regla que aplica
   * `ProductsService.setVariantImage`.
   */
  async function resolveVariantImageChange(
    args: Record<string, any>,
    storeId: number,
    action: ProductImageAction,
    organizationId?: number,
  ): Promise<WriteResolution<ProductImageChange>> {
    const label = 'Imagen de variante';

    const productId = toWritePositiveInt(args.product_id);
    if (!productId) {
      return writeFailure(
        label,
        'product_id inválido: la imagen de una variante necesita el producto y la variante.',
        'Usa find_products para obtener product_id y el product_variant_id de la variante.',
      );
    }
    const variantId = toWritePositiveInt(args.variant_id);
    if (!variantId) {
      return writeFailure(
        label,
        'variant_id inválido: es el product_variant_id de la variante.',
        'Usa find_products o get_product para ver las variantes y su product_variant_id.',
      );
    }

    const imageUrl =
      action === 'add' ? cleanWriteString(args.image_url) : undefined;
    if (action === 'add') {
      if (!imageUrl) {
        return writeFailure(
          label,
          'image_url es obligatoria para agregar una imagen.',
        );
      }
      const sourceProblem = imageSourceProblem(
        imageUrl,
        storeId,
        organizationId,
      );
      if (sourceProblem) return writeFailure(label, sourceProblem);
    }
    const imageId =
      action === 'set' ? toWritePositiveInt(args.image_id) : undefined;
    if (action === 'set' && !imageId) {
      return writeFailure(
        label,
        'image_id inválido: set asigna a la variante una imagen que ya tiene el producto.',
        'Llama a get_product para ver las imágenes del producto y sus image_id.',
      );
    }
    const altText =
      action === 'add' ? cleanWriteString(args.alt_text) : undefined;
    if (altText && altText.length > 255) {
      return writeFailure(label, 'alt_text admite como máximo 255 caracteres.');
    }

    let product: any;
    try {
      product = await productsService.findOne(productId);
    } catch {
      return writeFailure(
        label,
        `No existe un producto con id ${productId} en esta tienda.`,
        'Usa find_products con el nombre o el SKU para obtener el product_id correcto.',
      );
    }
    const productLabel = productTargetLabel(product);

    if (action === 'add' && product.state !== 'active') {
      return writeFailure(
        productLabel,
        `El producto está en estado "${product.state}": solo los productos activos admiten imágenes nuevas.`,
      );
    }

    const variant = await productsService.findVariantImageTargetForAgent(
      productId,
      variantId,
    );
    if (!variant) {
      return writeFailure(
        productLabel,
        `La variante ${variantId} no es de este producto.`,
        'Llama a get_product para ver las variantes del producto y su product_variant_id.',
      );
    }
    const targetLabel = `${productLabel} · variante ${variantLabel(variant)}`;
    const current = variant.image;

    let nextUrl: string | null = null;
    if (action === 'add') nextUrl = imageUrl!;
    if (action === 'set') {
      const images = await productsService.findProductImagesForAgent(productId);
      const chosen = images.find((image) => image.id === imageId);
      if (!chosen) {
        return writeFailure(
          targetLabel,
          `La imagen ${imageId} no es de este producto.`,
          'Llama a get_product para ver las imágenes del producto y sus image_id.',
        );
      }
      nextUrl = chosen.image_url;
      if (current?.id === chosen.id) {
        return writeFailure(
          targetLabel,
          `La variante ya tiene la imagen ${imageId}: no hay nada que cambiar.`,
        );
      }
    }
    if (action === 'clear' && !current) {
      return writeFailure(
        targetLabel,
        'La variante no tiene imagen propia: no hay nada que quitar.',
      );
    }

    const keepPrevious = args.keep_previous_image === true;
    const previousDeleted =
      !!current && !keepPrevious && !current.in_use_elsewhere;
    const message = current
      ? previousDeleted
        ? 'La imagen anterior de la variante no la usa nada más: al confirmar se borra con su archivo. Si la quieren conservar en la galería, vuelve a proponer con keep_previous_image: true.'
        : 'La imagen anterior de la variante se conserva en la galería del producto.'
      : undefined;

    return {
      ok: true,
      value: {
        action,
        label: targetLabel,
        productId,
        variantId,
        ...(imageUrl ? { imageUrl } : {}),
        ...(imageId ? { imageId } : {}),
        ...(altText ? { altText } : {}),
        keepPrevious,
        changes: [
          {
            field: 'variant_image',
            label: 'Imagen de la variante',
            from: current?.image_url ?? null,
            to: nextUrl,
          },
        ],
        status: previousDeleted ? 'warning' : 'ok',
        ...(message ? { message } : {}),
      },
    };
  }

  // ─── O-7 set_product_promotions ────────────────────────────────────────

  interface ProductPromotionsChange {
    productId: number;
    label: string;
    promotionIds: number[];
    changes: ToolPreview['changes'];
  }

  async function resolveProductPromotionsChange(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<WriteResolution<ProductPromotionsChange>> {
    const label = 'Promociones de producto';

    if (!storeId) {
      return writeFailure(
        label,
        'Sin tienda en contexto: las promociones se asignan siempre dentro de una tienda.',
      );
    }

    const productId = toWritePositiveInt(args.product_id);
    if (!productId) {
      return writeFailure(
        label,
        'product_id inválido.',
        'Usa find_products para obtener el product_id antes de asignar promociones.',
      );
    }

    if (!Array.isArray(args.promotion_ids)) {
      return writeFailure(
        label,
        'promotion_ids debe ser un arreglo de ids (vacío para quitar todas las promociones).',
      );
    }
    const promotionIds: number[] = [];
    for (const raw of args.promotion_ids) {
      const parsed = toWritePositiveInt(raw);
      if (!parsed) {
        return writeFailure(
          label,
          `promotion_ids trae un id inválido (${JSON.stringify(raw)}): todos deben ser enteros mayores que cero.`,
        );
      }
      if (!promotionIds.includes(parsed)) promotionIds.push(parsed);
    }

    let product: any;
    try {
      product = await productsService.findOne(productId);
    } catch {
      return writeFailure(
        label,
        `No existe un producto con id ${productId} en esta tienda.`,
        'Usa find_products con el nombre o el SKU para obtener el product_id correcto.',
      );
    }
    const targetLabel = productTargetLabel(product);

    const checked = toValidatedWriteDto(UpdateProductPromotionsDto, {
      promotion_ids: promotionIds,
    });
    if (!checked.ok) {
      return writeFailure(targetLabel, checked.message);
    }

    // Las promociones pedidas tienen que existir: mejor decirlo en la
    // propuesta que fallar al aplicar con un error de llave foránea.
    const found =
      await productsService.findPromotionsByIdsForAgent(promotionIds);
    const foundIds = new Set((found ?? []).map((row: any) => row.id));
    const missing = promotionIds.filter((id) => !foundIds.has(id));
    if (missing.length) {
      return writeFailure(
        targetLabel,
        `No existen promociones con id ${missing.join(', ')} en esta tienda.`,
        'Consulta las promociones que existen con list_promotions y usa sus ids.',
      );
    }

    const current: any[] =
      await productsService.getProductPromotions(productId);
    const fromNames = (current ?? [])
      .map((row: any) => row?.name)
      .filter(Boolean);
    const toNames = (found ?? []).map((row: any) => String(row.name));

    return {
      ok: true,
      value: {
        productId,
        label: targetLabel,
        promotionIds,
        changes: [
          {
            field: 'promotion_ids',
            label: 'Promociones',
            from: fromNames.length ? fromNames : null,
            to: toNames.length ? toNames : null,
          },
        ],
      },
    };
  }

  // ─── O-8 generate_online_purchase_link ────────────────────────────────

  interface OnlinePurchaseLink {
    productId: number;
    label: string;
    pendingUrl: string;
    previousUrl: string | null;
    changes: ToolPreview['changes'];
  }

  async function resolveOnlinePurchaseLink(
    args: Record<string, any>,
    storeId: number | undefined,
  ): Promise<WriteResolution<OnlinePurchaseLink>> {
    const label = 'Enlace de compra en línea';

    if (!storeId) {
      return writeFailure(
        label,
        'Sin tienda en contexto: los enlaces de compra se generan siempre dentro de una tienda.',
      );
    }

    const productId = toWritePositiveInt(args.product_id);
    if (!productId) {
      return writeFailure(
        label,
        'product_id inválido.',
        'Usa find_products para obtener el product_id antes de generar el enlace.',
      );
    }

    const context =
      await productsService.findOnlinePurchaseContextForAgent(productId);
    if (!context?.product) {
      return writeFailure(
        label,
        `No existe un producto con id ${productId} en esta tienda.`,
        'Usa find_products con el nombre o el SKU para obtener el product_id correcto.',
      );
    }

    const targetLabel = productTargetLabel(context.product);

    // Réplica de `generateOnlinePurchaseLink`: sin tienda en línea activa no
    // hay enlace que generar. Se dice en la propuesta, no al aplicar.
    if (!context.ready || !context.pending_url) {
      return writeFailure(
        targetLabel,
        context.message ||
          'La tienda en línea no está lista para generar el enlace.',
        'Se activa en la configuración de la tienda en línea (dominio primario activo).',
      );
    }

    return {
      ok: true,
      value: {
        productId,
        label: targetLabel,
        pendingUrl: context.pending_url,
        previousUrl: context.product.online_purchase_url ?? null,
        changes: [
          {
            field: 'online_purchase_url',
            label: 'Enlace de compra',
            from: context.product.online_purchase_url ?? null,
            to: context.pending_url,
          },
        ],
      },
    };
  }

  return withReadMany([
    // ─── Tool 1: find_product ────────────────────────────────────────
    {
      name: 'find_product',
      version: '1',
      domain: 'products',
      readOnly: true,
      mergedInto: {
        tool: 'find_products',
        when: (args) => givenArg(args.query) && !givenArg(args.items),
      },
      description:
        'Encuentra un producto del catálogo por como lo nombraría una persona, por SKU o por código de barras. Úsala para «la coca cola de litro» y siempre como primer paso antes de cualquier acción que necesite product_id. No la uses para recorrer el catálogo con filtros (list_products) ni para la ficha completa (get_product). No tiene requisitos. Devuelve precio con impuestos, existencias y TODAS las variantes con su product_variant_id (hay que elegir una antes de operar); si hay varias coincidencias, pregunta cuál es, no elijas tú. Ejemplo: query="coca cola litro".',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Nombre, marca, SKU o código de barras tal como lo dijo el usuario. Acepta texto parcial y sin tildes.',
          },
          limit: {
            type: 'number',
            description: 'Cuántas coincidencias traer (por defecto 10, máximo 25).',
          },
          include_archived: {
            type: 'boolean',
            description:
              'Incluir productos eliminados. Por defecto false; úsalo solo si el usuario pregunta expresamente por uno eliminado.',
          },
        },
        required: ['query'],
      },
      requiredPermissions: ['store:products:read'],
      handler: async (args, context) => {
        if (!context.store_id) {
          return JSON.stringify({
            error:
              'Sin tienda en contexto: el catálogo se resuelve siempre dentro de una tienda.',
          });
        }

        const rawQuery = String(args.query ?? '').trim();
        if (rawQuery.length < 2) {
          return JSON.stringify({
            error:
              'La búsqueda necesita al menos 2 caracteres. Pide al usuario el nombre, el SKU o el código de barras del producto.',
          });
        }

        const limit = clampLimit(args.limit, 10, 25);
        const includeArchived = args.include_archived === true;
        const base: any = includeArchived ? {} : { state: { not: 'archived' } };

        const compact = rawQuery.replace(/\s+/g, '');
        const codeLike = /^[0-9A-Za-z._-]{4,}$/.test(compact);

        // Ordered strategies: an exact code beats a name guess, always.
        const attempts: Array<{ matchedBy: string; where: any }> = [];

        if (codeLike) {
          attempts.push({
            matchedBy: 'codigo_de_barras',
            where: {
              ...base,
              OR: [
                { barcode: compact },
                { product_variants: { some: { barcode: compact } } },
              ],
            },
          });
          attempts.push({
            matchedBy: 'sku',
            where: {
              ...base,
              OR: [
                { sku: { equals: compact, mode: 'insensitive' } },
                {
                  product_variants: {
                    some: { sku: { equals: compact, mode: 'insensitive' } },
                  },
                },
              ],
            },
          });
        }

        // AND of per-token ORs: "coca cola litro" demands the three words, each
        // free to land on the name, the SKU, the brand or a variant.
        const tokens = rawQuery
          .split(/\s+/)
          .map((token) => token.trim())
          .filter((token) => token.length >= 2)
          .slice(0, 6);

        const tokenConditions = (tokens.length ? tokens : [rawQuery]).map(
          (token) => {
            const variants = Array.from(new Set([token, deburr(token)]));
            return {
              OR: variants.flatMap((value) => [
                { name: { contains: value, mode: 'insensitive' } },
                { sku: { contains: value, mode: 'insensitive' } },
                { brands: { name: { contains: value, mode: 'insensitive' } } },
                {
                  product_variants: {
                    some: {
                      OR: [
                        { name: { contains: value, mode: 'insensitive' } },
                        { sku: { contains: value, mode: 'insensitive' } },
                      ],
                    },
                  },
                },
              ]),
            };
          },
        );

        attempts.push({
          matchedBy: 'nombre',
          where: { ...base, AND: tokenConditions },
        });

        let matchedBy = 'nombre';
        let matches: any[] = [];

        for (const attempt of attempts) {
          const found: any[] = await productsService.findProductIdsForAgent(
            attempt.where,
            limit + 1,
          );
          if (found.length) {
            matchedBy = attempt.matchedBy;
            matches = found;
            break;
          }
        }

        let usedFuzzyPass = false;
        let scanCapReached = false;

        if (!matches.length) {
          usedFuzzyPass = true;
          const pool: any[] =
            await productsService.findProductFuzzyPoolForAgent(
              base,
              FUZZY_SCAN_CAP,
            );
          scanCapReached = pool.length === FUZZY_SCAN_CAP;

          const normalizedTokens = normalize(rawQuery)
            .split(/\s+/)
            .filter(Boolean);

          matches = pool
            .filter((product) => {
              const haystack = normalize(
                [product.name, product.sku, product.barcode]
                  .filter(Boolean)
                  .join(' '),
              );
              return normalizedTokens.every((token) =>
                haystack.includes(token),
              );
            })
            .slice(0, limit + 1);
        }

        const truncated = matches.length > limit;
        const ids = matches.slice(0, limit).map((row) => row.id);
        const products = await hydrateProductCards(ids);

        if (!products.length) {
          return JSON.stringify({
            query: rawQuery,
            match_count: 0,
            products: [],
            scanned_cap_reached: scanCapReached || undefined,
            next_step:
              'Ningún producto coincide. Si tienes semantic_search disponible y el usuario lo describió de forma indirecta, pruébala; si no, pídele el SKU o el código de barras. No inventes un product_id.',
          });
        }

        const needsVariantPick = products.some(
          (product) => product.requires_variant_selection,
        );

        return JSON.stringify({
          query: rawQuery,
          matched_by: usedFuzzyPass ? `${matchedBy}_aproximado` : matchedBy,
          match_count: products.length,
          truncated: truncated || undefined,
          scanned_cap_reached: scanCapReached || undefined,
          ambiguous: products.length > 1,
          currency: await storeCurrency(),
          products,
          next_step:
            products.length > 1
              ? 'Hay más de un producto posible. Muéstraselos al usuario (nombre + SKU + precio + existencias) y pídele que confirme cuál antes de seguir.'
              : needsVariantPick
                ? 'El producto maneja variantes: pide al usuario cuál (presentación, talla, color…) y usa su product_variant_id en las siguientes herramientas.'
                : 'Ya tienes el product_id para encadenar get_product, get_product_pricing, get_stock_levels o adjust_stock.',
          notes: [
            'available_stock en null significa que ese producto o variante NO lleva control de inventario; no es lo mismo que cero unidades y no impide venderlo.',
          ],
        });
      },
    },

    // ─── Tool 2: get_product ─────────────────────────────────────────
    {
      name: 'get_product',
      version: '1',
      domain: 'products',
      readOnly: true,
      // Audited D2 point read: local variables, no scratch/plan/HTTP writes.
      scheduling: {
        parallelSafe: true,
        idempotent_read: true,
        resource_keys: ['product:{product_id}'],
        max_result_bytes: 65536,
      },
      description:
        'Muestra la ficha completa de UN producto ya identificado. Úsala para «muéstrame todo de este producto» o «¿qué fotos tiene?». No la uses para encontrarlo por nombre (find_products) ni para el desglose de precio y margen (get_product_pricing). Requiere el product_id (lo da find_products). Devuelve precios, impuestos, categorías, marca, existencias por bodega, variantes, imágenes (con image_id y s3_key, y la de cada variante) y configuración de inventario, seriales, reservas y unidades. Ejemplo: product_id=12.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto, obtenido con find_products.',
          },
        },
        required: ['product_id'],
      },
      requiredPermissions: ['store:products:read'],
      handler: async (args, context) => {
        if (!context.store_id) {
          return JSON.stringify({
            error:
              'Sin tienda en contexto: la ficha de producto se lee siempre dentro de una tienda.',
          });
        }

        const productId = Number(args.product_id);
        if (!Number.isInteger(productId) || productId <= 0) {
          return JSON.stringify({
            error:
              'product_id inválido. Resuelve el producto con find_products antes de pedir su ficha.',
          });
        }

        let product: any;
        try {
          product = await productsService.findOne(productId);
        } catch {
          return JSON.stringify({
            error: `No existe un producto activo con id ${productId} en esta tienda (los eliminados no se devuelven).`,
            next_step:
              'Usa find_products con el nombre o el SKU para obtener el product_id correcto.',
          });
        }

        const taxRate = productsService.getEffectiveTaxRate(product);
        const allVariants = product.product_variants ?? [];
        const hasVariants = allVariants.length > 0;

        // Raw S3 keys (findOne returns signed URLs that expire): they feed
        // vex_render_image and manage_product_images directly. An image read
        // failure must not cost the whole card.
        type AgentImage = Awaited<
          ReturnType<ProductsService['findProductImagesForAgent']>
        >[number];
        const images: AgentImage[] = await productsService
          .findProductImagesForAgent(productId)
          .catch((): AgentImage[] => []);
        const imageById = new Map<number, AgentImage>(
          images.map((image): [number, AgentImage] => [image.id, image]),
        );

        const availableByVariant = new Map<number, number>();
        for (const level of product.stock_levels ?? []) {
          if (level.product_variant_id == null) continue;
          availableByVariant.set(
            level.product_variant_id,
            (availableByVariant.get(level.product_variant_id) ?? 0) +
              (level.quantity_available ?? 0),
          );
        }

        const variants = inlineVariants(allVariants).map(
          (variant: any) => {
            const tracked = effectiveTracking(product, variant);
            const stock = availableByVariant.get(variant.id) ?? 0;
            const resolved = priceResolver.resolvePrice(
              {
                product: {
                  base_price: toNumber(product.base_price),
                  is_on_sale: product.is_on_sale === true,
                  sale_price: toNumberOrNull(product.sale_price),
                  track_inventory: product.track_inventory === true,
                  ...servicePricingFieldsOf(product),
                },
                variant: {
                  price_override: toNumberOrNull(variant.price_override),
                  is_on_sale: variant.is_on_sale === true,
                  sale_price: toNumberOrNull(variant.sale_price),
                  track_inventory_override:
                    variant.track_inventory_override ?? null,
                  ...variantServiceFieldsOf(variant),
                },
              },
              taxRate,
            );

            return {
              product_variant_id: variant.id,
              label: variantLabel(variant),
              sku: variant.sku,
              barcode: variant.barcode ?? null,
              attributes: parseAttributes(variant.attributes),
              net_price: round2(resolved.unitPrice),
              unit_price: round2(resolved.unitPriceWithTax),
              price_source: resolved.source,
              inventory_tracked: tracked,
              available_stock: tracked ? stock : null,
              is_available: !tracked || stock > 0,
              service_duration_minutes:
                variant.service_duration_minutes ?? undefined,
              buffer_minutes: variant.buffer_minutes ?? undefined,
              preparation_time_minutes:
                variant.preparation_time_minutes ?? undefined,
              image: variantImageOf(variant, imageById),
            };
          },
        );

        const isService = product.product_type === 'service';

        return JSON.stringify({
          product: {
            product_id: product.id,
            name: product.name,
            sku: product.sku ?? null,
            barcode: product.barcode ?? null,
            description: product.description ?? null,
            brand: product.brand?.name ?? null,
            categories: (product.categories ?? [])
              .map((category: any) => category?.name)
              .filter(Boolean),
            state: product.state,
            product_type: product.product_type,
            is_sellable: product.is_sellable,
            is_ingredient: product.is_ingredient,
            is_combo: product.is_combo,
            is_batch_produced: product.is_batch_produced,
            available_for_ecommerce: product.available_for_ecommerce,
            is_featured: product.is_featured,
          },
          pricing: {
            currency: await storeCurrency(),
            cost_price: toNumberOrNull(product.cost_price),
            base_price: toNumber(product.base_price),
            is_on_sale: product.is_on_sale === true,
            sale_price: toNumberOrNull(product.sale_price),
            profit_margin_pct: toNumberOrNull(product.profit_margin),
            tax_rate_pct: round2(taxRate * 100),
            taxes: taxBreakdown(product.product_tax_assignments),
            unit_price: round2(toNumber(product.final_price)),
            has_multiple_price_tiers: product.has_multiple_price_tiers === true,
            note: 'unit_price incluye impuestos. Para tarifas por volumen/empaque usa get_product_pricing.',
          },
          inventory: {
            tracked: product.track_inventory === true,
            stock_unit: product.stock_unit ?? null,
            purchase_unit: product.purchase_unit ?? null,
            purchase_to_stock_factor: product.purchase_to_stock_factor ?? null,
            available:
              product.track_inventory === true
                ? (product.total_stock_available ?? 0)
                : null,
            reserved:
              product.track_inventory === true
                ? (product.total_stock_reserved ?? 0)
                : null,
            reorder_point: product.reorder_point ?? null,
            low_stock_threshold: product.low_stock_threshold ?? null,
            requires_serial_numbers: product.requires_serial_numbers === true,
            by_location: (product.stock_by_location ?? []).map(
              (location: any) => ({
                location_id: location.location_id,
                location: location.location_name,
                type: location.location_type,
                available: location.available,
                reserved: location.reserved,
              }),
            ),
            note:
              product.track_inventory === true
                ? undefined
                : 'Este producto no lleva control de inventario: no hay existencias que consultar y se puede vender siempre.',
          },
          images: {
            count: images.length,
            truncated: images.length > MAX_IMAGES_INLINE || undefined,
            items: images.slice(0, MAX_IMAGES_INLINE).map((image) => ({
              image_id: image.id,
              s3_key: image.image_url,
              is_main: image.is_main,
              alt_text: image.alt_text,
              used_by_variant_ids: image.variant_ids.length
                ? image.variant_ids
                : undefined,
            })),
            note: 'Cada variante muestra su imagen propia en variants.items[].image (null = sin imagen propia). Para verla usa vex_render_image con s3_key; para cambiarla, manage_product_images con variant_id.',
          },
          variants: {
            has_variants: hasVariants,
            count: allVariants.length,
            truncated: allVariants.length > variants.length || undefined,
            requires_variant_selection: hasVariants,
            items: variants,
          },
          service: isService
            ? {
                requires_booking: product.requires_booking === true,
                booking_mode: product.booking_mode ?? null,
                duration_minutes: product.service_duration_minutes ?? null,
                buffer_minutes: product.buffer_minutes ?? null,
                modality: product.service_modality ?? null,
                pricing_type: product.service_pricing_type ?? null,
              }
            : undefined,
        });
      },
    },

    // ─── Tool 3: list_products ───────────────────────────────────────
    {
      name: 'list_products',
      version: '1',
      domain: 'products',
      readOnly: true,
      description:
        'Recorre el catálogo con filtros de texto, categoría, marca, tipo, estado e inventario. Úsala para «¿qué servicios ofrezco?» o «¿cuántos productos inactivos tengo?». No la uses para encontrar UN producto concreto (find_products) ni para saber qué está por agotarse (get_stock_levels). No tiene requisitos. Devuelve páginas cortas con precio y existencias, e informa el total real. Ejemplo: product_type="service", state="active".',
      parameters: {
        type: 'object',
        properties: {
          search: {
            type: 'string',
            description: 'Texto libre sobre nombre, descripción o SKU.',
          },
          category_id: {
            type: 'number',
            description: 'Filtrar por categoría.',
          },
          brand_id: { type: 'number', description: 'Filtrar por marca.' },
          product_type: {
            type: 'string',
            enum: PRODUCT_TYPES,
            description:
              'physical: producto físico. service: servicio. prepared: plato o preparación de cocina.',
          },
          state: {
            type: 'string',
            enum: PRODUCT_STATES,
            description:
              'Por defecto se excluyen los eliminados y se muestran activos e inactivos.',
          },
          track_inventory: {
            type: 'boolean',
            description: 'Solo productos que llevan (o no llevan) inventario.',
          },
          is_sellable: {
            type: 'boolean',
            description:
              'Solo vendibles (true) o solo insumos internos (false). Útil en restaurantes.',
          },
          include_variants: {
            type: 'boolean',
            description:
              'Detallar las variantes de cada producto. Por defecto false para no saturar la respuesta; el conteo de variantes siempre viene.',
          },
          page: { type: 'number', description: 'Página. Por defecto 1.' },
          limit: {
            type: 'number',
            description: 'Cuántos por página (por defecto 10, máximo 25).',
          },
        },
      },
      requiredPermissions: ['store:products:read'],
      handler: async (args, context) => {
        if (!context.store_id) {
          return JSON.stringify({
            error:
              'Sin tienda en contexto: el catálogo se lista siempre dentro de una tienda.',
          });
        }

        const limit = clampLimit(args.limit, 10, 25);
        const page = Math.max(1, Math.floor(Number(args.page) || 1));
        const includeVariantDetail = args.include_variants === true;

        const query: any = {
          page,
          limit,
          // Always requested so `has_variants` is trustworthy: a downstream
          // tool must know a variant is mandatory before it acts.
          include_variants: true,
          include_stock: true,
        };
        if (args.search) query.search = String(args.search);
        if (args.category_id) query.category_id = Number(args.category_id);
        if (args.brand_id) query.brand_id = Number(args.brand_id);
        if (args.product_type) query.product_type = args.product_type;
        if (args.state) query.state = args.state;
        if (typeof args.track_inventory === 'boolean')
          query.track_inventory = args.track_inventory;
        if (typeof args.is_sellable === 'boolean')
          query.is_sellable = args.is_sellable;

        const result = await productsService.findAll(query);

        const products = (result.data ?? []).map((product: any) => {
          const tracked = product.track_inventory === true;
          const variants = product.product_variants ?? [];
          return {
            product_id: product.id,
            name: product.name,
            sku: product.sku ?? null,
            brand: product.brand?.name ?? null,
            state: product.state,
            product_type: product.product_type,
            net_price: round2(toNumber(product.base_price)),
            unit_price: round2(toNumber(product.final_price)),
            inventory_tracked: tracked,
            available_stock: tracked ? (product.stock_quantity ?? 0) : null,
            has_variants: variants.length > 0,
            variant_count: variants.length,
            requires_variant_selection: variants.length > 0,
            variants: includeVariantDetail
              ? inlineVariants(variants).map((variant: any) => ({
                  product_variant_id: variant.id,
                  label: variantLabel(variant),
                  sku: variant.sku,
                  attributes: parseAttributes(variant.attributes),
                  net_price:
                    toNumberOrNull(variant.price_override) ??
                    round2(toNumber(product.base_price)),
                  inventory_tracked: variant.effective_track_inventory === true,
                  available_stock:
                    variant.effective_track_inventory === true
                      ? (variant.stock_quantity ?? 0)
                      : null,
                }))
              : undefined,
          };
        });

        const total = result.meta?.total ?? products.length;
        const totalPages = result.meta?.totalPages ?? 1;

        return JSON.stringify({
          currency: await storeCurrency(),
          page,
          limit,
          returned: products.length,
          total,
          total_pages: totalPages,
          has_more: page < totalPages,
          products,
          note: 'Esto es una página del catálogo, no el catálogo completo: total dice cuántos hay en realidad. available_stock en null significa que el producto no lleva control de inventario.',
        });
      },
    },

    // ─── Tool 4: get_product_pricing ─────────────────────────────────
    {
      name: 'get_product_pricing',
      version: '1',
      domain: 'products',
      readOnly: true,
      description:
        'Desglosa el precio de un producto o de una variante. Úsala para «¿a cuánto vendo esto?», «¿cuánto gano?» o «¿cuánto sale la caja?». No la uses para cambiar el precio (update_product o update_product_price) ni para la ficha completa (get_product). Requiere el product_id (find_products). Devuelve costo, precio base, oferta, margen, impuestos, precio final y el precio de cada tarifa por volumen o empaque. Ejemplo: product_id=12.',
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
              'ID de la variante cuando el producto maneja variantes. Si se omite en un producto con variantes, se devuelve el precio de cada una.',
          },
        },
        required: ['product_id'],
      },
      requiredPermissions: ['store:products:read'],
      handler: async (args, context) => {
        if (!context.store_id) {
          return JSON.stringify({
            error:
              'Sin tienda en contexto: los precios se resuelven siempre dentro de una tienda.',
          });
        }

        const productId = Number(args.product_id);
        if (!Number.isInteger(productId) || productId <= 0) {
          return JSON.stringify({
            error:
              'product_id inválido. Resuelve el producto con find_products antes de pedir sus precios.',
          });
        }

        const variantId = args.product_variant_id
          ? Number(args.product_variant_id)
          : null;

        const product: any =
          await productsService.findProductPricingForAgent(productId);

        if (!product) {
          return JSON.stringify({
            error: `No existe un producto con id ${productId} en esta tienda.`,
            next_step:
              'Usa find_products con el nombre o el SKU para obtener el product_id correcto.',
          });
        }

        const variantCount = product._count?.product_variants ?? 0;
        const selectedVariant =
          variantId != null
            ? (product.product_variants ?? []).find(
                (variant: any) => variant.id === variantId,
              )
            : undefined;

        if (variantId != null && !selectedVariant) {
          return JSON.stringify({
            error: `La variante ${variantId} no pertenece al producto ${productId} (o quedó fuera de las primeras ${MAX_VARIANTS_INLINE}).`,
            next_step:
              'Llama a get_product para ver las variantes válidas y sus product_variant_id.',
          });
        }

        const taxRate = productsService.getEffectiveTaxRate(product);
        const productInput = {
          base_price: toNumber(product.base_price),
          is_on_sale: product.is_on_sale === true,
          sale_price: toNumberOrNull(product.sale_price),
          track_inventory: product.track_inventory === true,
          has_multiple_price_tiers: product.has_multiple_price_tiers === true,
          // QUI-1090 (r3 P2-3): precio por hora × horas.
          ...servicePricingFieldsOf(product),
        };

        const toVariantInput = (variant: any) => ({
          // `id` lo usa resolveWithTier para elegir la fila de override de esta
          // variante; sin él caería a la fila base del producto.
          id: variant.id,
          price_override: toNumberOrNull(variant.price_override),
          is_on_sale: variant.is_on_sale === true,
          sale_price: toNumberOrNull(variant.sale_price),
          track_inventory_override: variant.track_inventory_override ?? null,
          ...variantServiceFieldsOf(variant),
        });

        /**
         * QUI-648 — ESCALAS. `products.cost_price` (y `product_variants.
         * cost_price`) viven en la unidad MÍNIMA de stock: los escribe
         * `CostingService` como valor / quantity_on_hand. `resolved.unitPrice`
         * sale de `base_price`, que cubre `price_unit_quantity` de esas
         * unidades. Un cable con el stock en milímetros guarda $3 el milímetro
         * y $5.000 el metro: restarlos tal cual le hacía reportar a Vexi un
         * margen del 166.566% sobre un negocio que gana 40%, y el comerciante
         * recibía ese número por chat como si fuera un dato.
         *
         * Se sube el COSTO a la escala del precio —el mismo criterio y el mismo
         * resolutor (`resolvePricedUnits`) que usan el editor de producto y la
         * analítica—, así `cost_price`, `margin_amount` y `net_price` quedan
         * los tres expresados en la unidad en la que se publica el precio.
         *
         * `packSize` va en `null`: las presentaciones tienen su propio precio
         * en `price_tiers` y este bloque no reporta su margen.
         *
         * Con `price_unit_quantity` ausente, nulo o 1 devuelve 1 y el costo sale
         * intacto: cero cambio para el catálogo histórico.
         */
        const pricedUnits = resolvePricedUnits(
          null,
          product.price_unit_quantity,
        );

        const describe = (
          resolved: {
            unitPrice: number;
            unitPriceWithTax: number;
            compareAtPrice: number | null;
            isOnSale: boolean;
            source: string;
            reason: string;
          },
          unitCost: number | null,
        ) => {
          // Con escala 1 el costo sale por identidad (sin redondear), que es
          // exactamente lo que devolvía antes; solo el camino escalado redondea
          // para no arrastrar ruido de coma flotante al multiplicar por N.
          const cost =
            unitCost == null
              ? null
              : pricedUnits > 1
                ? round2(unitCost * pricedUnits)
                : unitCost;
          return {
            net_price: round2(resolved.unitPrice),
            unit_price: round2(resolved.unitPriceWithTax),
            compare_at_price:
              resolved.compareAtPrice != null
                ? round2(resolved.compareAtPrice)
                : null,
            is_on_sale: resolved.isOnSale,
            price_source: resolved.source,
            reason: resolved.reason,
            cost_price: cost,
            // Solo viaja cuando hay escala, para no ensuciar la respuesta del
            // 99% del catálogo. Le dice al modelo en qué unidad está leyendo el
            // precio y el costo, que si no los narra como si fueran por unidad.
            price_unit_quantity: pricedUnits > 1 ? pricedUnits : undefined,
            margin_amount:
              cost != null ? round2(resolved.unitPrice - cost) : null,
            margin_pct:
              cost != null && cost > 0
                ? round2(((resolved.unitPrice - cost) / cost) * 100)
                : null,
          };
        };

        // ── Price tiers (multi-tarifa / venta por empaque) ────────────
        let tiers: any[] | undefined;
        if (product.has_multiple_price_tiers) {
          const { tiers: tierRows, overrides: overrideRows } =
            await productsService.findProductPriceTiersForAgent(productId);

          if (tierRows.length) {
            tiers = tierRows.map((tier) => {
              // Filtrado por tarifa. `resolveWithTier` ya compara el
              // `variant_id` real contra `variant.id`, así que el pre-filtro por
              // variante dejó de ser obligatorio; se mantiene por eficiencia
              // (menos filas que recorrer por tarifa).
              const relevantOverrides = overrideRows
                .filter(
                  (row) =>
                    row.price_tier_id === tier.id &&
                    (row.variant_id === null ||
                      (selectedVariant != null &&
                        row.variant_id === selectedVariant.id)),
                )
                .map((row) => ({
                  variant_id: row.variant_id,
                  override_price: toNumberOrNull(row.override_price),
                  override_units_per_package:
                    row.override_units_per_package ?? null,
                }));

              const resolved = priceResolver.resolveWithTier({
                product: productInput,
                variant: selectedVariant
                  ? toVariantInput(selectedVariant)
                  : undefined,
                priceTier: {
                  id: tier.id,
                  name: tier.name,
                  discount_percentage: toNumber(tier.discount_percentage),
                  adjustment_type: tier.adjustment_type,
                  adjustment_value: toNumberOrNull(tier.adjustment_value),
                  amount_scope: tier.amount_scope,
                  is_package_unit: tier.is_package_unit === true,
                  units_per_package: tier.units_per_package ?? null,
                },
                tierOverrides: relevantOverrides,
                taxRate,
              });

              return {
                price_tier_id: tier.id,
                name: tier.name,
                discount_pct: toNumber(tier.discount_percentage),
                adjustment_type: tier.adjustment_type ?? 'percent_discount',
                adjustment_value: toNumberOrNull(tier.adjustment_value),
                amount_scope: tier.amount_scope ?? 'per_unit',
                sells_by_package: resolved.isPackageUnit === true,
                units_per_package: resolved.unitsPerPackage ?? null,
                net_price: round2(resolved.unitPrice),
                price_with_tax: round2(resolved.unitPriceWithTax),
                price_source: resolved.source,
                reason: resolved.reason,
              };
            });
          }
        }

        const baseCost = toNumberOrNull(product.cost_price);

        // Explicit variant asked for → answer for that one only.
        if (selectedVariant) {
          const resolved = priceResolver.resolvePrice(
            { product: productInput, variant: toVariantInput(selectedVariant) },
            taxRate,
          );
          return JSON.stringify({
            product: {
              product_id: product.id,
              name: product.name,
              sku: product.sku ?? null,
              state: product.state,
            },
            variant: {
              product_variant_id: selectedVariant.id,
              label: variantLabel(selectedVariant),
              sku: selectedVariant.sku,
              attributes: parseAttributes(selectedVariant.attributes),
            },
            currency: await storeCurrency(),
            tax_rate_pct: round2(taxRate * 100),
            taxes: taxBreakdown(product.product_tax_assignments),
            price: describe(
              resolved,
              toNumberOrNull(selectedVariant.cost_price) ?? baseCost,
            ),
            price_tiers: tiers,
            note: 'unit_price es el precio final al público (impuestos incluidos); net_price es sin impuestos.',
          });
        }

        const baseResolved = priceResolver.resolvePrice(
          { product: productInput },
          taxRate,
        );

        const variantPrices =
          variantCount > 0
            ? (product.product_variants ?? []).map((variant: any) => {
                const resolved = priceResolver.resolvePrice(
                  { product: productInput, variant: toVariantInput(variant) },
                  taxRate,
                );
                return {
                  product_variant_id: variant.id,
                  label: variantLabel(variant),
                  sku: variant.sku,
                  attributes: parseAttributes(variant.attributes),
                  ...describe(
                    resolved,
                    toNumberOrNull(variant.cost_price) ?? baseCost,
                  ),
                };
              })
            : undefined;

        return JSON.stringify({
          product: {
            product_id: product.id,
            name: product.name,
            sku: product.sku ?? null,
            state: product.state,
          },
          currency: await storeCurrency(),
          tax_rate_pct: round2(taxRate * 100),
          taxes: taxBreakdown(product.product_tax_assignments),
          price: describe(baseResolved, baseCost),
          has_variants: variantCount > 0,
          variant_count: variantCount,
          variants_truncated:
            variantCount > (variantPrices?.length ?? 0) || undefined,
          variant_prices: variantPrices,
          price_tiers: tiers,
          note:
            variantCount > 0
              ? 'Un producto con variantes no tiene un precio único: price es el del producto base y variant_prices trae el de cada variante. Al vender hay que elegir variante.'
              : 'unit_price es el precio final al público (impuestos incluidos); net_price es sin impuestos.',
        });
      },
    },

    // ─── Tool 5: update_product (O-1, write) ────────────────────────────
    {
      name: 'update_product',
      version: '1',
      domain: 'products',
      requiresConfirmation: true,
      description:
        'Edita datos de un producto: nombre, descripción, SKU, código de barras, precio base, costo, margen, oferta, control de inventario y opciones de venta. Úsala para «ponlo en oferta a 8000» o «déjalo sin control de inventario»; solo cambia lo que envíes. No la uses para mover existencias (adjust_stock), variantes (update_variant), solo el precio (update_product_price) ni eliminarlo (archive_product). Requiere product_id (find_products) y un producto no eliminado. Nunca acepta final_price: edita base_price o sale_price. Devuelve los campos actualizados. Ejemplo: product_id=12, sale_price=8000, is_on_sale=true.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto, obtenido con find_products.',
          },
          name: {
            type: 'string',
            description: 'Nuevo nombre comercial (2 a 255 caracteres).',
          },
          description: { type: 'string', description: 'Nueva descripción.' },
          sku: {
            type: 'string',
            description: 'Nuevo SKU. Debe seguir siendo único en la tienda.',
          },
          barcode: { type: 'string', description: 'Nuevo código de barras.' },
          base_price: {
            type: 'number',
            description: 'Nuevo precio de venta SIN impuestos.',
          },
          cost_price: {
            type: 'number',
            description: 'Nuevo costo unitario.',
          },
          profit_margin: {
            type: 'number',
            description:
              'Nuevo margen de ganancia en porcentaje sobre el costo.',
          },
          is_on_sale: {
            type: 'boolean',
            description: 'Si el producto queda en promoción.',
          },
          sale_price: {
            type: 'number',
            description:
              'Nuevo precio de oferta SIN impuestos. Debe ser menor que el precio normal.',
          },
          track_inventory: {
            type: 'boolean',
            description: 'Si el producto lleva control de existencias.',
          },
          is_sellable: {
            type: 'boolean',
            description: 'Si se puede vender directamente.',
          },
          available_for_ecommerce: {
            type: 'boolean',
            description: 'Si se publica en la tienda en línea.',
          },
          is_featured: {
            type: 'boolean',
            description: 'Si se marca como destacado.',
          },
          allow_pos_price_override: {
            type: 'boolean',
            description:
              'Si el cajero puede cambiarle el precio a mano en el POS.',
          },
          brand_id: { type: 'number', description: 'Nueva marca.' },
        },
        required: ['product_id'],
      },
      requiredPermissions: ['store:products:update'],
      preview: async (args, context) => {
        const resolved = await resolveProductEdit(args, context.store_id);
        if (!resolved.ok) {
          return writePreviewError(
            resolved.label,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            'products',
          );
        }

        return {
          status: 'ok',
          target: resolved.value.label,
          changes: resolved.value.changes,
          domain: 'products',
        };
      },
      handler: async (args, context) => {
        try {
          // Re-verificación: el producto pudo cambiar (u otro usuario pudo
          // tomar el mismo SKU) entre la propuesta y la confirmación.
          const resolved = await resolveProductEdit(args, context.store_id);
          if (!resolved.ok) {
            return writeToolError(resolved.message, resolved.nextStep);
          }

          await productsService.update(
            resolved.value.productId,
            resolved.value.dto,
            { lean: true },
          );

          return JSON.stringify({
            summary: `${resolved.value.label}: ${resolved.value.changes.length} campo(s) actualizado(s).`,
            data: {
              product_id: resolved.value.productId,
              updated_fields: resolved.value.changes.map(
                (change) => change.field,
              ),
            },
            ...(await readBack(
              () => productsService.findOne(resolved.value.productId),
              (fresh: any) =>
                updatedProductView(fresh, Object.keys(resolved.value.dto)),
              'get_product',
            )),
          });
        } catch (error) {
          const { message } = describeWriteError(error);
          return writeToolError(
            `No se pudo editar el producto: ${message}`,
          );
        }
      },
    },

    // ─── Tool 6: deactivate_product (O-2, write) ─────────────────────────
    {
      name: 'deactivate_product',
      version: '1',
      domain: 'products',
      requiresConfirmation: true,
      description:
        'Deja de vender un producto sin borrarlo; se puede reactivar desde el módulo de productos. Úsala para «ya no vendas este producto». No la uses para eliminarlo del todo (archive_product) ni para cambiar sus datos (update_product). Requiere product_id (find_products), que no esté ya inactivo ni eliminado. Devuelve el nuevo estado.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto, obtenido con find_products.',
          },
        },
        required: ['product_id'],
      },
      requiredPermissions: ['store:products:delete'],
      preview: async (args, context) => {
        const resolved = await resolveProductDeactivation(
          args,
          context.store_id,
        );
        if (!resolved.ok) {
          return writePreviewError(
            resolved.label,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            'products',
          );
        }

        return {
          status: 'ok',
          target: resolved.value.label,
          changes: [
            {
              field: 'state',
              label: 'Estado',
              from: resolved.value.fromState,
              to: 'inactive',
            },
          ],
          message:
            'El producto deja de venderse pero conserva su ficha, su stock y su historial.',
          domain: 'products',
        };
      },
      handler: async (args, context) => {
        try {
          // Re-verificación: el producto pudo cambiar de estado (u otro
          // usuario pudo archivarlo) entre la propuesta y la confirmación.
          const resolved = await resolveProductDeactivation(
            args,
            context.store_id,
          );
          if (!resolved.ok) {
            return writeToolError(resolved.message, resolved.nextStep);
          }

          await productsService.deactivate(resolved.value.productId);

          return JSON.stringify({
            summary: `${resolved.value.label}: desactivado, ya no se vende.`,
            data: {
              product_id: resolved.value.productId,
              state: 'inactive',
            },
            ...(await readBack(
              () => productsService.findOne(resolved.value.productId),
              (fresh: any) => ({
                product_id: fresh.id,
                nombre: fresh.name,
                estado: fresh.state,
              }),
              'get_product',
            )),
          });
        } catch (error) {
          const { message } = describeWriteError(error);
          return writeToolError(
            `No se pudo desactivar el producto: ${message}`,
          );
        }
      },
    },

    // ─── Tool 7: preview_archive_product (O-3, read) ─────────────────────
    {
      name: 'preview_archive_product',
      version: '1',
      domain: 'products',
      readOnly: true,
      description:
        'Calcula, sin escribir nada, qué existencias salen del inventario si se elimina un producto. Úsala para «¿qué pasa si elimino esto?»; es OBLIGATORIA antes de archive_product. No la uses para eliminar (archive_product) ni solo para dejar de venderlo (deactivate_product). Requiere product_id, o product_ids con hasta 100 en UNA sola llamada (find_products). Devuelve unidades y valor por bodega y variante, unidades sin costo, existencias fuera de la tienda que bloquearían, las cifras confirmed_total_units y confirmed_total_value y los items listos.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto, obtenido con find_products.',
          },
          product_ids: {
            type: 'array',
            items: { type: 'number' },
            minItems: 1,
            maxItems: MAX_PRODUCTS_PER_DELETION,
            description:
              'Para eliminar varios productos (1 a 100): sus IDs, en lugar de product_id. Una sola llamada para todo el lote.',
          },
        },
        required: [],
      },
      // `admin_delete` y no `read`, igual que el endpoint: es el ensayo de
      // una operación irreversible y enumera existencias con su valoración.
      // Quien no puede archivar no necesita saber cuánto se destruiría.
      requiredPermissions: ['store:products:admin_delete'],
      handler: async (args, context) => {
        if (args.product_ids !== undefined && args.product_ids !== null) {
          const ids = deletionIdList(args.product_ids, 'product_ids');
          if (!ids.ok) return writeToolError(ids.message, ids.nextStep);
          const products: ArchivePreviewRow[] = [];
          for (const id of [...new Set(ids.value)])
            products.push(await previewArchiveRow(id, context.store_id));
          const archivable = products.filter((p) => p.archivable);
          const blocked = products
            .filter((p) => !p.archivable)
            .map((p) => ({
              product_id: p.product_id,
              name: p.name,
              reason: p.blocked_reason,
            }));
          return JSON.stringify({
            products,
            confirmed_total_units: archivable.reduce(
              (sum, p) => sum + p.total_units,
              0,
            ),
            confirmed_total_value: round2(
              archivable.reduce((sum, p) => sum + p.total_value, 0),
            ),
            blocked,
            items: archivable.map((p) => ({
              product_id: p.product_id,
              confirmed_total_units: p.total_units,
              confirmed_total_value: p.total_value,
            })),
            next_step:
              archivable.length === 0
                ? 'Ningún producto de la lista se puede eliminar: explica a la persona por qué (blocked) y no propongas archive_product.'
                : 'Esta vista previa no es la propuesta y no requiere aprobación: llama ahora UNA sola vez archive_product con items tal cual (todos los eliminables); esa llamada deja UNA tarjeta con todos los productos para una sola aprobación.' +
                  (blocked.length > 0
                    ? ' Los bloqueados no van en items: dile a la persona cuáles quedan fuera y por qué.'
                    : ''),
          });
        }
        const resolved = await resolveArchiveContext(args, context.store_id);
        if (!resolved.ok) {
          return JSON.stringify({
            error: resolved.message,
            ...(resolved.nextStep && { next_step: resolved.nextStep }),
          });
        }
        const { productId, label, state, plan, hasActiveReservations } =
          resolved.value;

        const blocked = hasActiveReservations || plan.out_of_scope_units > 0;
        return JSON.stringify({
          product: { product_id: productId, name: label, state },
          // Not `requires_confirmation`: this is a read. That key is the
          // write-proposal protocol flag, and on a read it made the agent loop
          // halt as if a card existed when none did (conversation 314).
          stock_write_off_required: plan.requires_confirmation,
          confirmed_total_units: plan.total_units,
          confirmed_total_value: round2(plan.total_value),
          total_units: plan.total_units,
          total_value: round2(plan.total_value),
          zero_cost_units: plan.zero_cost_units,
          lines: plan.lines.map((line) => ({
            location_id: line.location_id,
            location: line.location_name,
            product_variant_id: line.product_variant_id,
            variant_sku: line.variant_sku,
            quantity_on_hand: line.quantity_on_hand,
            unit_cost: round2(line.unit_cost),
            value: round2(line.value),
            has_known_cost: line.has_known_cost,
          })),
          out_of_scope_units: plan.out_of_scope_units,
          out_of_scope: plan.out_of_scope,
          has_active_reservations: hasActiveReservations,
          archivable: !blocked,
          next_step: blocked
            ? hasActiveReservations
              ? 'La eliminación está bloqueada por reservas activas: despacha o cancela esos pedidos antes de proponer archive_product.'
              : 'La eliminación está bloqueada por existencias fuera de la tienda: transfiérelas o ajústalas desde Inventario antes de proponer archive_product.'
            : 'Esta vista previa no es la propuesta y no requiere aprobación: llama ahora archive_product con confirmed_total_units y confirmed_total_value tal cual; esa llamada deja la tarjeta para que la persona apruebe la eliminación. Si el inventario se mueve, repite este preview.',
        });
      },
    },

    // ─── Tool 8: archive_product (O-4, write) ────────────────────────────
    // Internal name stays `archive_product`; everything the person reads says
    // «eliminar» (Rafael, conversation 314). F5: `items` deletes up to 100
    // products in ONE proposal → one card, one approval, N deletions.
    {
      name: 'archive_product',
      version: '1',
      domain: 'products',
      requiresConfirmation: true,
      irreversible: true,
      description:
        'Elimina productos DEFINITIVAMENTE (irreversible): saca sus existencias del inventario con un ajuste de pérdida y deja auditoría. Úsala para «elimina este producto». No la uses para solo dejar de venderlo (deactivate_product) ni sin mirar antes las cifras (preview_archive_product). Requiere haber llamado preview_archive_product y pasar sus cifras tal cual: product_id + confirmed_total_units + confirmed_total_value, o items con hasta 100 en UNA sola llamada, que deja UNA tarjeta para una sola aprobación; nunca una llamada por producto. Se revisa de nuevo y si algo cambió no se elimina ninguno. Se bloquea con reservas activas o existencias fuera de la tienda. Devuelve lo eliminado. Ejemplo: product_id=12, confirmed_total_units=5, confirmed_total_value=15000.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto, obtenido con find_products.',
          },
          confirmed_total_units: {
            type: 'number',
            description:
              'Las unidades que devolvió preview_archive_product para este producto. Sin haber llamado ese preview, la eliminación no procede.',
          },
          confirmed_total_value: {
            type: 'number',
            description:
              'El valor que devolvió preview_archive_product para este producto. Sin haber llamado ese preview, la eliminación no procede.',
          },
          items: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_PRODUCTS_PER_DELETION,
            description:
              'Para eliminar varios productos (1 a 100) en una sola tarjeta, en lugar de product_id: los items que devolvió preview_archive_product con product_ids, tal cual.',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'number' },
                confirmed_total_units: { type: 'number' },
                confirmed_total_value: { type: 'number' },
              },
              required: [
                'product_id',
                'confirmed_total_units',
                'confirmed_total_value',
              ],
            },
          },
        },
        required: [],
      },
      requiredPermissions: ['store:products:admin_delete'],
      preview: async (args, context) => {
        if (args.items !== undefined && args.items !== null) {
          const batch = await resolveProductArchiveBatch(
            args,
            context.store_id,
          );
          if (!batch.ok) {
            return writePreviewError(
              batch.label,
              [batch.message, batch.nextStep].filter(Boolean).join(' '),
              'products',
            );
          }
          const archives = batch.value;
          const units = archives.reduce((sum, a) => sum + a.plan.total_units, 0);
          const value = round2(
            archives.reduce((sum, a) => sum + a.plan.total_value, 0),
          );
          const count = archives.length;
          const noun = count === 1 ? 'producto' : 'productos';
          return {
            status: 'warning',
            label: `Eliminar ${count} ${noun}`,
            target: `Eliminar ${count} ${noun}`,
            changes: [
              ...archives.map((a) => ({
                field: `product_${a.productId}`,
                label: a.label,
                from: `${a.plan.total_units} unidades · ${round2(a.plan.total_value)}`,
                to: 'Eliminado',
              })),
              {
                field: 'total',
                label: `Total (${count} ${noun})`,
                from: `${units} unidades · ${value}`,
                to: 'Eliminado',
              },
            ],
            message:
              `Se eliminan ${count} ${noun} y salen del inventario ${units} ` +
              `unidades por ${value}. ${DELETION_IS_FINAL}`,
            domain: 'products',
          };
        }
        const resolved = await resolveProductArchive(args, context.store_id);
        if (!resolved.ok) {
          return writePreviewError(
            resolved.label,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            'products',
          );
        }
        const archive = resolved.value;

        return {
          status: 'warning',
          label: `Eliminar ${archive.label}`,
          target: archive.label,
          changes: [
            {
              field: 'state',
              label: 'Estado',
              from: PRODUCT_STATE_LABELS[archive.state] ?? archive.state,
              to: 'Eliminado',
            },
            {
              field: 'stock_write_off_units',
              label: 'Unidades que salen del inventario',
              from: archive.plan.total_units,
              to: 0,
            },
            {
              field: 'stock_write_off_value',
              label: 'Valor que sale del inventario',
              from: round2(archive.plan.total_value),
              to: 0,
            },
          ],
          message:
            `Eliminación: salen del inventario ${archive.plan.total_units} ` +
            `unidades por ${round2(archive.plan.total_value)} en ` +
            `${archive.plan.lines.length} ubicación(es)` +
            (archive.plan.zero_cost_units > 0
              ? ` (${archive.plan.zero_cost_units} sin costo conocido, no producen asiento)`
              : '') +
            `. ${DELETION_IS_FINAL}`,
          domain: 'products',
        };
      },
      handler: async (args, context) => {
        if (args.items !== undefined && args.items !== null) {
          // Re-verify EVERY item before deleting any: one moved figure aborts
          // the whole batch (no half batches).
          const batch = await resolveProductArchiveBatch(
            args,
            context.store_id,
          );
          if (!batch.ok) return writeToolError(batch.message, batch.nextStep);
          const deleted: Array<{
            product_id: number;
            name: string;
            write_off_units: number;
            write_off_value: number;
          }> = [];
          for (const archive of batch.value) {
            try {
              await productsService.remove(archive.productId, {
                confirm_stock_write_off: true,
              });
            } catch (error) {
              const { message } = describeWriteError(error);
              const pending = batch.value.length - deleted.length - 1;
              return JSON.stringify({
                error:
                  `Se eliminaron ${deleted.length} de ${batch.value.length} productos; ` +
                  `falló ${archive.label}: ${message}. ` +
                  `Los ${pending} restantes no se tocaron.`,
                next_step:
                  'Cuéntale a la persona exactamente cuáles se eliminaron y cuál falló; para los restantes repite preview_archive_product con product_ids.',
                data: { deleted },
                ...(deleted.length > 0 &&
                  (await readArchived(deleted.map((d) => d.product_id)))),
              });
            }
            deleted.push({
              product_id: archive.productId,
              name: archive.label,
              write_off_units: archive.plan.total_units,
              write_off_value: round2(archive.plan.total_value),
            });
          }
          const units = deleted.reduce((sum, d) => sum + d.write_off_units, 0);
          const value = round2(
            deleted.reduce((sum, d) => sum + d.write_off_value, 0),
          );
          return JSON.stringify({
            summary: `Se eliminaron ${deleted.length} productos; salieron del inventario ${units} unidades por ${value}.`,
            data: {
              deleted,
              state: 'archived',
              write_off_units: units,
              write_off_value: value,
            },
            ...(await readArchived(deleted.map((d) => d.product_id))),
          });
        }
        try {
          // Re-verificación completa: el plan pudo moverse (o aparecer
          // reservas) entre la propuesta y la confirmación. El token de
          // confirmación de Vexi ES la confirmación del castigo: se pasa
          // `confirm_stock_write_off: true` al servicio.
          const resolved = await resolveProductArchive(args, context.store_id);
          if (!resolved.ok) {
            return writeToolError(resolved.message, resolved.nextStep);
          }

          await productsService.remove(resolved.value.productId, {
            confirm_stock_write_off: true,
          });

          return JSON.stringify({
            summary:
              `${resolved.value.label}: eliminado; salieron del inventario ` +
              `${resolved.value.plan.total_units} unidades por ` +
              `${round2(resolved.value.plan.total_value)}.`,
            data: {
              product_id: resolved.value.productId,
              state: 'archived',
              write_off_units: resolved.value.plan.total_units,
              write_off_value: round2(resolved.value.plan.total_value),
            },
            ...(await readArchived([resolved.value.productId])),
          });
        } catch (error) {
          const { message } = describeWriteError(error);
          return writeToolError(
            `No se pudo eliminar el producto: ${message}`,
          );
        }
      },
    },

    // ─── Tool 9: manage_product_images (O-5, write) ──────────────────────
    {
      name: 'manage_product_images',
      version: '1',
      domain: 'products',
      requiresConfirmation: true,
      description:
        'Agrega, quita o asigna las fotos de un producto y de sus variantes. Úsala para «ponle esta foto» o «cambia la foto de la talla M». No la uses para crear la imagen (ai_generate_image) ni para ver las que tiene (get_product). Requiere product_id y la acción. Sin variant_id: add agrega a la galería (image_url, solo productos activos; is_main la deja principal y, si no hay principal, lo es igual) y remove borra por image_id con su archivo (la variante que la usaba queda sin foto). Con variant_id la foto es de ESA variante, nunca del producto base: add pone una nueva, set asigna una que el producto ya tiene (image_id) y clear la deja sin propia; tiene una sola, add o set la reemplazan. Si piden «la foto del color rojo», usa variant_id. De ai_generate_image pasa la s3_key en image_url, nunca la URL firmada. Devuelve el resultado.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: PRODUCT_IMAGE_ACTIONS,
            description:
              'add: agregar una imagen nueva (con variant_id, ponerla a esa variante). remove: borrar una imagen del producto por image_id. set: asignar a la variante una imagen existente del producto (variant_id + image_id). clear: dejar la variante sin imagen propia (variant_id).',
          },
          product_id: {
            type: 'number',
            description:
              'ID del producto, obtenido con find_products. Obligatorio para add, set y clear.',
          },
          variant_id: {
            type: 'number',
            description:
              'product_variant_id de la variante (find_products o get_product). Obligatorio para set y clear; con add, la imagen va a esa variante y no al producto base.',
          },
          image_url: {
            type: 'string',
            description:
              'Clave S3 de esta tienda (la s3_key de ai_generate_image o una clave de productos de esta tienda). Obligatoria para add. Nunca una URL firmada: vence.',
          },
          image_id: {
            type: 'number',
            description:
              'ID de una imagen del producto (míralo en get_product). Obligatorio para remove (la borra) y para set (la asigna a la variante).',
          },
          keep_previous_image: {
            type: 'boolean',
            description:
              'Con variant_id: conservar en la galería la imagen anterior de la variante. Por defecto se borra si nada más la usa (el preview lo avisa).',
          },
          is_main: {
            type: 'boolean',
            description:
              'Si la imagen agregada queda como principal del producto (add sin variant_id).',
          },
          alt_text: {
            type: 'string',
            description: 'Texto alternativo de la imagen (add).',
          },
          sort_order: {
            type: 'number',
            description:
              'Orden de aparición de la imagen en la galería (add sin variant_id).',
          },
        },
        required: ['action'],
      },
      requiredPermissions: ['store:products:update'],
      preview: async (args, context) => {
        const resolved = await resolveProductImageChange(
          args,
          context.store_id,
          context.organization_id,
        );
        if (!resolved.ok) {
          return writePreviewError(
            resolved.label,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            'products',
          );
        }

        return {
          status: resolved.value.status,
          target: resolved.value.label,
          changes: resolved.value.changes,
          ...(resolved.value.message && { message: resolved.value.message }),
          domain: 'products',
        };
      },
      handler: async (args, context) => {
        try {
          // Re-verificación: el producto pudo desactivarse (add) o la
          // imagen pudo borrarse (remove) entre la propuesta y la
          // confirmación.
          const resolved = await resolveProductImageChange(
            args,
            context.store_id,
            context.organization_id,
          );
          if (!resolved.ok) {
            return writeToolError(resolved.message, resolved.nextStep);
          }
          const change = resolved.value;

          if (change.variantId) {
            const saved = await productsService.setVariantImage({
              productId: change.productId!,
              variantId: change.variantId,
              ...(change.action === 'add'
                ? { imageUrl: change.imageUrl!, altText: change.altText }
                : {}),
              ...(change.action === 'set' ? { imageId: change.imageId! } : {}),
              ...(change.action === 'clear' ? { clear: true } : {}),
              keepPrevious: change.keepPrevious === true,
            });
            const verb =
              change.action === 'clear'
                ? 'imagen quitada'
                : change.action === 'set'
                  ? 'imagen asignada'
                  : 'imagen nueva asignada';
            return JSON.stringify({
              summary: `${change.label}: ${verb}.`,
              data: {
                product_id: change.productId,
                product_variant_id: saved.variant_id,
                image_id: saved.image_id,
                previous_image_id: saved.previous_image_id,
                previous_image_deleted: saved.previous_image_deleted,
              },
              ...(await readImages(change.productId!, {
                variantId: change.variantId,
              })),
              ...(change.imageUrl && {
                next_step:
                  'En turnos Vex puedes mostrarla con vex_render_image pasando la misma clave S3.',
              }),
            });
          }

          if (change.action === 'add') {
            const created = await productsService.addImage(
              change.productId!,
              change.dto!,
            );
            return JSON.stringify({
              summary: `${change.label}: imagen agregada.`,
              data: {
                product_id: change.productId,
                image_id: (created as any)?.id ?? null,
                // addImage promotes the image to main when the product had
                // none, so report what was saved, not only what was asked.
                is_main:
                  typeof (created as any)?.is_main === 'boolean'
                    ? (created as any).is_main
                    : change.isMain === true,
              },
              ...(await readImages(change.productId!, {
                imageId: (created as any)?.id,
              })),
            });
          }

          await productsService.removeImage(change.imageId!);
          return JSON.stringify({
            summary: `${change.label}: imagen ${change.imageId} eliminada.`,
            data: {
              image_id: change.imageId,
              deleted: true,
            },
            ...confirmGone(await readImages(change.productId!, {
              imageId: change.imageId,
            })),
          });
        } catch (error) {
          const { message } = describeWriteError(error);
          return writeToolError(
            `No se pudo gestionar la imagen: ${message}`,
          );
        }
      },
    },

    // ─── Tool 10: get_product_promotions (O-6, read) ─────────────────────
    {
      name: 'get_product_promotions',
      version: '1',
      domain: 'products',
      readOnly: true,
      description:
        'Muestra las promociones que tiene un producto. Úsala para «¿qué descuento tiene esto?» y antes de cambiarlas. No la uses para ver todas las promociones de la tienda (list_promotions) ni para cambiarlas (set_product_promotions). Requiere product_id (find_products). Devuelve nombre, tipo, estado y vigencia de cada una.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto, obtenido con find_products.',
          },
        },
        required: ['product_id'],
      },
      requiredPermissions: ['store:products:read'],
      handler: async (args, context) => {
        if (!context.store_id) {
          return JSON.stringify({
            error:
              'Sin tienda en contexto: las promociones se leen siempre dentro de una tienda.',
          });
        }

        const productId = toWritePositiveInt(args.product_id);
        if (!productId) {
          return JSON.stringify({
            error:
              'product_id inválido. Resuelve el producto con find_products antes de pedir sus promociones.',
          });
        }

        let product: any;
        try {
          product = await productsService.findOne(productId);
        } catch {
          return JSON.stringify({
            error: `No existe un producto con id ${productId} en esta tienda.`,
            next_step:
              'Usa find_products con el nombre o el SKU para obtener el product_id correcto.',
          });
        }

        const promotions: any[] =
          await productsService.getProductPromotions(productId);

        return JSON.stringify({
          product: {
            product_id: product.id,
            name: product.name,
            sku: product.sku ?? null,
            state: product.state,
          },
          promotion_count: (promotions ?? []).length,
          promotions: (promotions ?? []).map((promotion: any) => ({
            promotion_id: promotion.id,
            name: promotion.name,
            type: promotion.type ?? null,
            value: promotion.value ?? null,
            state: promotion.state ?? null,
            start_date: promotion.start_date ?? null,
            end_date: promotion.end_date ?? null,
          })),
          next_step:
            'Para cambiar a qué promociones pertenece usa set_product_promotions con la lista completa de promotion_ids (la asignación reemplaza, no suma).',
        });
      },
    },

    // ─── Tool 11: set_product_promotions (O-7, write) ────────────────────
    {
      name: 'set_product_promotions',
      version: '1',
      domain: 'products',
      requiresConfirmation: true,
      description:
        'Define a qué promociones pertenece un producto; la lista REEMPLAZA la actual (manda la lista completa, vacía para quitar todas). Úsala para «mete este producto en la promo 2x1». No la uses para crear una promoción (create_promotion) ni para verlas (get_product_promotions). Requiere product_id (find_products), ids de promociones que existan (list_promotions); mira antes las vigentes con get_product_promotions. Devuelve cuántas quedaron.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto, obtenido con find_products.',
          },
          promotion_ids: {
            type: 'array',
            items: { type: 'number' },
            description:
              'Lista COMPLETA de ids de promoción que quedan asignados. Vacía para quitar todas.',
          },
        },
        required: ['product_id', 'promotion_ids'],
      },
      requiredPermissions: ['store:products:update'],
      preview: async (args, context) => {
        const resolved = await resolveProductPromotionsChange(
          args,
          context.store_id,
        );
        if (!resolved.ok) {
          return writePreviewError(
            resolved.label,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            'products',
          );
        }

        return {
          status: 'ok',
          target: resolved.value.label,
          changes: resolved.value.changes,
          domain: 'products',
        };
      },
      handler: async (args, context) => {
        try {
          // Re-verificación: el producto o las promociones pudieron cambiar
          // entre la propuesta y la confirmación.
          const resolved = await resolveProductPromotionsChange(
            args,
            context.store_id,
          );
          if (!resolved.ok) {
            return writeToolError(resolved.message, resolved.nextStep);
          }

          const updated = await productsService.updateProductPromotions(
            resolved.value.productId,
            resolved.value.promotionIds,
          );

          return JSON.stringify({
            summary:
              `${resolved.value.label}: ahora pertenece a ` +
              `${(updated ?? []).length} promoción(es).`,
            data: {
              product_id: resolved.value.productId,
              promotion_ids: resolved.value.promotionIds,
            },
            // El `updated` de arriba se lee antes de confirmar la transacción.
            ...(await readBack(
              () =>
                productsService.getProductPromotions(resolved.value.productId),
              (rows: any[]) => ({
                product_id: resolved.value.productId,
                total: rows.length,
                promociones: rows.slice(0, 25).map((row) => ({
                  id: row.id,
                  nombre: row.name,
                  estado: row.state,
                })),
              }),
              'get_product_promotions',
            )),
          });
        } catch (error) {
          const { message } = describeWriteError(error);
          return writeToolError(
            `No se pudieron asignar las promociones: ${message}`,
            'Revisa cómo quedaron con get_product_promotions antes de proponer otro cambio.',
          );
        }
      },
    },

    // ─── Tool 12: generate_online_purchase_link (O-8, write) ─────────────
    {
      name: 'generate_online_purchase_link',
      version: '1',
      domain: 'products',
      requiresConfirmation: true,
      description:
        'Genera o regenera el enlace de compra directa de un producto en la tienda en línea, con código QR. Úsala para «dame el link para vender este producto». No la uses para publicarlo en la tienda (update_product) ni para sus fotos (manage_product_images). Requiere product_id (find_products) y la tienda en línea configurada con dominio primario activo. Escribe en la ficha del producto, por eso pide confirmación. Devuelve el enlace, el dominio y la fecha; el QR queda guardado en el producto.',
      parameters: {
        type: 'object',
        properties: {
          product_id: {
            type: 'number',
            description: 'ID del producto, obtenido con find_products.',
          },
        },
        required: ['product_id'],
      },
      requiredPermissions: ['store:products:update'],
      preview: async (args, context) => {
        const resolved = await resolveOnlinePurchaseLink(
          args,
          context.store_id,
        );
        if (!resolved.ok) {
          return writePreviewError(
            resolved.label,
            [resolved.message, resolved.nextStep].filter(Boolean).join(' '),
            'products',
          );
        }

        return {
          status: 'ok',
          target: resolved.value.label,
          changes: resolved.value.changes,
          message: resolved.value.previousUrl
            ? 'Ya existía un enlace: al confirmar se reemplaza junto con su QR.'
            : 'El QR se genera junto con el enlace y queda en la ficha del producto.',
          domain: 'products',
        };
      },
      handler: async (args, context) => {
        try {
          // Re-verificación: la tienda en línea pudo desactivarse entre la
          // propuesta y la confirmación.
          const resolved = await resolveOnlinePurchaseLink(
            args,
            context.store_id,
          );
          if (!resolved.ok) {
            return writeToolError(resolved.message, resolved.nextStep);
          }

          const generated = await productsService.generateOnlinePurchaseLink(
            resolved.value.productId,
          );

          // La respuesta porta solo lo público: la URL, el dominio visible y
          // la fecha. Ni el `online_purchase_domain_id` interno ni el QR en
          // base64 (multitud de KB que saturan el contexto y ya queda en la
          // ficha) viajan al modelo.
          return JSON.stringify({
            summary: `${resolved.value.label}: enlace de compra generado.`,
            data: {
              product_id: resolved.value.productId,
              online_purchase_url:
                (generated as any)?.online_purchase_url ??
                resolved.value.pendingUrl,
              domain_hostname: (generated as any)?.domain_hostname ?? null,
              online_purchase_generated_at:
                (generated as any)?.online_purchase_generated_at ?? null,
              qr_available: true,
            },
            ...(await readBack(
              async () =>
                (
                  await productsService.findOnlinePurchaseContextForAgent(
                    resolved.value.productId,
                  )
                )?.product,
              (fresh: any) => ({
                product_id: fresh.id,
                nombre: fresh.name,
                enlace_de_compra: fresh.online_purchase_url ?? null,
                generado: fresh.online_purchase_generated_at ?? null,
              }),
              'get_product',
            )),
            next_step:
              'El QR quedó guardado en la ficha del producto, listo para mostrar o imprimir.',
          });
        } catch (error) {
          const { message } = describeWriteError(error);
          return writeToolError(
            `No se pudo generar el enlace de compra: ${message}`,
            'Revisa el producto con get_product y la configuración de la tienda en línea.',
          );
        }
      },
    },
  ]);
}
