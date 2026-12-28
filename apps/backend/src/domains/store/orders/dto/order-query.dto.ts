import {
  IsIn,
  IsOptional,
  IsString,
  IsInt,
  Min,
  IsEnum,
  IsDateString,
  IsBoolean,
  IsNumber,
  ArrayMaxSize,
  MaxLength,
} from 'class-validator';
import {
  order_delivery_type_enum,
  order_state_enum,
  payments_state_enum,
  order_channel_enum,
} from '@prisma/client';
import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';

export const ORDER_INVOICE_STATUS_FILTERS = ['none', 'invoiced', 'rejected'] as const;
export type OrderInvoiceStatusFilter = (typeof ORDER_INVOICE_STATUS_FILTERS)[number];

/**
 * Columnas por las que `OrdersService.findAll` puede ordenar sin romper
 * Prisma. Las tools de Vexi (`orders.tools.ts`) la importan para validar
 * `sort_by` en vez de mantener su propia copia.
 */
export const SORTABLE_COLUMNS = [
  'created_at',
  'updated_at',
  'order_number',
  'grand_total',
  'state',
] as const;

export type SortableOrderColumn = (typeof SORTABLE_COLUMNS)[number];

/** Las del listado de Órdenes: las anteriores y «Canal». */
export const ORDER_LIST_SORT_COLUMNS = [...SORTABLE_COLUMNS, 'channel'] as const;

/**
 * Normaliza un filtro que acepta uno o varios valores (paso 3 del plan
 * dashboard-sales-filters-pin-multiselect-sse): params repetidos
 * (`?status=a&status=b`) llegan como array, la URL del frontend serializa
 * con coma (`?status=a,b`) y el valor único sigue siendo un string.
 * undefined→undefined, array→tal cual, string con coma→split+trim sin
 * vacíos, string único→array de uno, string vacío→undefined.
 */
function normalizeMultiValue({ value }: { value: unknown }): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value as string[];
  if (typeof value !== 'string') return value as unknown as string[];
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!trimmed.includes(',')) return [trimmed];
  const parts = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : undefined;
}

/** Máximo de valores por filtro de lista: más que eso se rechaza, no se recorta. */
export const MAX_ORDER_FILTER_VALUES = 50;

/** Ids repetidos o separados por coma → números. Lo no numérico lo rechaza `@IsInt`. */
function normalizeIdList(params: { value: unknown }): number[] | undefined {
  return normalizeMultiValue(params)?.map(Number);
}

/** Textos libres (zonas de mesa): no se parten por coma, el nombre puede traerla. */
function normalizeTextList({ value }: { value: unknown }): string[] | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return Array.isArray(value) ? value : [value as string];
}

/** Lista de ids en la URL: `?x=1&x=2` o `?x=1,2`. */
function IdListFilter(): PropertyDecorator {
  return applyDecorators(
    IsOptional(),
    Transform(normalizeIdList),
    ArrayMaxSize(MAX_ORDER_FILTER_VALUES),
    IsInt({ each: true }),
    Min(1, { each: true }),
  );
}

export class OrderQueryDto {
  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(1)
  limit?: number = 10;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsEnum(order_state_enum, { each: true })
  status?: order_state_enum | order_state_enum[];

  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsEnum(payments_state_enum, { each: true })
  payment_status?: payments_state_enum | payments_state_enum[];

  /** Matches any settled payment leg using this store payment method. */
  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(1)
  payment_method_id?: number;

  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(1)
  customer_id?: number;

  // Carril B — B2: filtro por mesa en el listado de órdenes. Coincide con
  // cualquier table_session asociada a la orden (incluye sesiones ya cerradas,
  // porque la orden pudo migrar entre mesas). El frontend arma el dropdown
  // contra /store/tables.
  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(1)
  table_id?: number;

  // store_id deprecated (phase3-round2): scope is derived from RequestContextService
  // for /store/* endpoints. Use /organization/* with breakdown for cross-store views.

  // `sort_by` viaja tal cual al `orderBy` de Prisma: lo que no es columna se
  // rechaza con 400 en vez de romper la consulta.
  @IsOptional()
  @IsIn(ORDER_LIST_SORT_COLUMNS, {
    message: `sort_by debe ser una de las columnas ordenables: ${ORDER_LIST_SORT_COLUMNS.join(', ')}.`,
  })
  sort_by?: string;

  @IsOptional()
  @IsString()
  sort_order?: 'asc' | 'desc';

  @IsOptional()
  @IsDateString()
  date_from?: string;

  @IsOptional()
  @IsDateString()
  date_to?: string;

  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsEnum(order_channel_enum, { each: true })
  channel?: order_channel_enum | order_channel_enum[];

  /**
   * Bulk-operations invoice filter: `none` = no current sale document
   * (validated|sent|accepted|rejected), `invoiced` = validated|sent|accepted,
   * `rejected` = rejected and not superseded by a current one. Several values
   * are joined: the order only has to match one of them.
   */
  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsIn(ORDER_INVOICE_STATUS_FILTERS, { each: true })
  invoice_status?: OrderInvoiceStatusFilter | OrderInvoiceStatusFilter[];

  /** `true`: orders with a customer; `false`: orders without one. */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  has_customer?: boolean;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  missing_shipping_method?: boolean;

  /**
   * "Despachable" / "Por enviar" — ref 2026-06-25.
   * Filtra órdenes pendientes de despacho: state ∈ {processing,
   * pending_payment} + delivery_type ≠ direct_delivery (incluye
   * home_delivery, pickup, other). pending_payment cubre el contraentrega
   * (COD): se despacha antes de cobrar.
   * Single source of truth compartido con orders.service.ts findAll()
   * y stores.service.ts dispatchWhere. Usado por el botón "Por enviar"
   * de la lista y por el contador del dashboard.
   * La exclusión exacta de órdenes parcialmente remisionadas se mitiga
   * en frontend vía getByOrder(orderId) hasta una V2 con subquery SQL.
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  dispatchable?: boolean;

  /**
   * QUI-1314 — «Sin pagar»: `true` deja solo las órdenes con saldo por cobrar
   * (sin pagar o pagadas en parte; nunca canceladas ni reembolsadas). Misma
   * regla que las pendientes por saldo del cierre de caja
   * (`pendingBalanceOrderWhere`). `false` u omitido no filtra.
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  pending_balance?: boolean;

  // ─── QUI-1412: filtros de la edición masiva ───────────────────────────────
  // Los aplica `listWhere`, así que el listado, «Seleccionar todas las del
  // filtro» y el Excel siempre hablan de las mismas órdenes. Varios valores de
  // un filtro se suman (basta uno); filtros distintos se cruzan.

  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsEnum(order_delivery_type_enum, { each: true })
  delivery_type?: order_delivery_type_enum | order_delivery_type_enum[];

  /** Pagadas (al menos en parte) con alguno de estos métodos. */
  @IdListFilter()
  payment_method_ids?: number[];

  /** Las que vendió o cobró alguna de estas personas. */
  @IdListFilter()
  staff_ids?: number[];

  @IdListFilter()
  table_ids?: number[];

  @IsOptional()
  @Transform(normalizeTextList)
  @ArrayMaxSize(MAX_ORDER_FILTER_VALUES)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  table_zones?: string[];

  /** Nombre o SKU de un producto que contiene. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  product?: string;

  @IdListFilter()
  category_ids?: number[];

  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : Number(value)))
  @IsNumber()
  @Min(0)
  min_total?: number;

  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : Number(value)))
  @IsNumber()
  @Min(0)
  max_total?: number;

  @IdListFilter()
  route_ids?: number[];

  @IdListFilter()
  shipping_zone_ids?: number[];

  /** `true`: ventas a crédito que todavía deben. */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  credit_balance?: boolean;

  @IdListFilter()
  customer_segment_ids?: number[];

  @IdListFilter()
  customer_tag_ids?: number[];
}
