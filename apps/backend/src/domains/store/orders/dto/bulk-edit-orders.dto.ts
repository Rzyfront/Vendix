import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import type { order_state_enum } from '@prisma/client';
import { MAX_BULK_ORDERS_IDS } from './bulk-orders.dto';

/**
 * QUI-1412 — tope de una selección completa («Seleccionar todas las del
 * filtro» y su Excel). Las escrituras siguen de a {@link MAX_BULK_ORDERS_IDS}
 * por petición: el cliente las parte. Espejo en `orders-bulk.interface.ts`.
 */
export const MAX_BULK_ORDERS_SELECTION = 1000;

export const BULK_ORDER_EDIT_ACTIONS = [
  'seller',
  'carrier',
  'schedule',
  'note',
] as const;
export type BulkOrderEditAction = (typeof BULK_ORDER_EDIT_ACTIONS)[number];

const forAction = (action: BulkOrderEditAction) =>
  ValidateIf((dto: BulkEditOrdersDto) => dto.action === action);

/** El cambio, sin las órdenes. */
abstract class BulkOrderChangeDto {
  @IsIn(BULK_ORDER_EDIT_ACTIONS)
  action: BulkOrderEditAction;

  @forAction('seller')
  @IsInt()
  @Min(1)
  seller_user_id?: number;

  @forAction('carrier')
  @IsInt()
  @Min(1)
  carrier_user_id?: number;

  /** Día de la ruta que se crea para el mensajero. */
  @forAction('carrier')
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha de la ruta debe ser AAAA-MM-DD',
  })
  @IsDateString()
  planned_date?: string;

  /** Franja de la agenda (instantes ISO que da la disponibilidad). */
  @forAction('schedule')
  @IsDateString()
  start?: string;

  @forAction('schedule')
  @IsDateString()
  end?: string;

  @forAction('note')
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'Escribe la nota' })
  @MaxLength(1000)
  note?: string;
}

/** Cuerpo de `POST store/orders/bulk/edit`. */
export class BulkEditOrdersDto extends BulkOrderChangeDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_BULK_ORDERS_IDS)
  @IsInt({ each: true })
  @Type(() => Number)
  ids: number[];
}

/**
 * Cuerpo de `POST store/orders/bulk/edit/preview`. Admite la selección completa:
 * el cupo de una franja solo se cuenta bien con todas las órdenes juntas.
 */
export class BulkEditOrdersPreviewDto extends BulkOrderChangeDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_BULK_ORDERS_SELECTION)
  @IsInt({ each: true })
  @Type(() => Number)
  ids: number[];
}

/** Cuerpo de `POST store/orders/bulk/export`. */
export class BulkExportOrdersDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_BULK_ORDERS_SELECTION)
  @IsInt({ each: true })
  @Type(() => Number)
  ids: number[];
}

export const BULK_ORDER_DOCUMENTS = [
  'dispatch_note',
  'dispatch_ticket',
  'kitchen_ticket',
] as const;
export type BulkOrderDocument = (typeof BULK_ORDER_DOCUMENTS)[number];

/** Cuerpo de `POST store/orders/bulk/documents`. */
export class BulkOrderDocumentsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_BULK_ORDERS_IDS)
  @IsInt({ each: true })
  @Type(() => Number)
  ids: number[];

  @IsIn(BULK_ORDER_DOCUMENTS)
  document: BulkOrderDocument;
}

export interface BulkOrderDocumentsResultDto {
  documents: Array<{
    id: number;
    order_id: number;
    number: string;
    status: string;
  }>;
  skipped: Array<{ id: number; order_number: string; message: string }>;
}

/** Fila de «Seleccionar todas las del filtro». */
export interface OrderSelectionRow {
  id: number;
  order_number: string;
  state: order_state_enum;
  customer_id: number | null;
  customer_name: string;
  grand_total: number;
}

export interface BulkOrderOption {
  id: number;
  name: string;
}

export interface BulkOrderOptionsDto {
  payment_methods: BulkOrderOption[];
  /** Personal de la tienda, activo o no: las ventas viejas también se buscan. */
  staff: Array<BulkOrderOption & { active: boolean }>;
  carriers: BulkOrderOption[];
  tables: BulkOrderOption[];
  table_zones: string[];
  categories: BulkOrderOption[];
  routes: BulkOrderOption[];
  shipping_zones: BulkOrderOption[];
  customer_segments: BulkOrderOption[];
  customer_tags: BulkOrderOption[];
  /** «Registrar ventas con código de vendedor» encendido. */
  can_set_seller: boolean;
  /** Pedidos programados encendidos. */
  can_schedule: boolean;
}
