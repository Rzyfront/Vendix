import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

export const ORDER_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type OrderPriority = (typeof ORDER_PRIORITIES)[number];

export const ORDER_STATUSES = [
  'draft',
  'released',
  'in_progress',
  'partially_completed',
  'completed',
  'cancelled',
] as const;
export type ManufacturingOrderStatus = (typeof ORDER_STATUSES)[number];

export class CreateManufacturingOrderDto {
  @IsInt()
  @IsPositive()
  @Type(() => Number)
  recipe_id!: number;

  @IsInt({ message: 'La cantidad debe ser un número entero (unidad mínima de stock)' })
  @Min(1)
  @Type(() => Number)
  planned_qty!: number;

  @IsOptional()
  @IsDateString()
  due_date?: string;

  @IsOptional()
  @IsInt()
  @IsPositive()
  @Type(() => Number)
  location_id?: number;

  /**
   * QUI-1013 — plant where the order is made. Optional: with a single active
   * plant it is assigned automatically; with several it is required.
   */
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Type(() => Number)
  plant_id?: number;

  @IsOptional()
  @IsIn(ORDER_PRIORITIES as unknown as string[])
  priority?: OrderPriority;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class UpdateManufacturingOrderDto {
  @IsOptional()
  @IsInt({ message: 'La cantidad debe ser un número entero (unidad mínima de stock)' })
  @Min(1)
  @Type(() => Number)
  planned_qty?: number;

  @IsOptional()
  @IsDateString()
  due_date?: string;

  @IsOptional()
  @IsInt()
  @IsPositive()
  @Type(() => Number)
  location_id?: number;

  /**
   * QUI-1013 — plant where the order is made. Optional: with a single active
   * plant it is assigned automatically; with several it is required.
   */
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Type(() => Number)
  plant_id?: number;

  @IsOptional()
  @IsIn(ORDER_PRIORITIES as unknown as string[])
  priority?: OrderPriority;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

export class CompleteBatchDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  batch_number?: string;

  @IsOptional()
  @IsDateString()
  manufacturing_date?: string;

  @IsOptional()
  @IsDateString()
  expiration_date?: string;
}

export class CompleteManufacturingOrderDto {
  /** Por defecto, lo que falta por producir. */
  @IsOptional()
  @IsInt({ message: 'La cantidad debe ser un número entero (unidad mínima de stock)' })
  @Min(1)
  @Type(() => Number)
  produced_qty?: number;

  @IsOptional()
  @IsInt()
  @IsPositive()
  @Type(() => Number)
  location_id?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => CompleteBatchDto)
  batch?: CompleteBatchDto;
}

/** Where an order comes from: a sale (`order`) or a manual / stock one (`stock`). */
export const PRODUCTION_ORDER_ORIGINS = ['order', 'stock'] as const;
export type ProductionOrderOrigin = (typeof PRODUCTION_ORDER_ORIGINS)[number];

export class ManufacturingOrderQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number = 25;

  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  )
  @IsIn(ORDER_STATUSES as unknown as string[])
  status?: ManufacturingOrderStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  product_id?: number;

  /** QUI-1013 — only the orders of this plant. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  plant_id?: number;

  @IsOptional()
  @IsDateString()
  date_from?: string;

  @IsOptional()
  @IsDateString()
  date_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  search?: string;
}

/** QUI-1532 — filters of the single production list (kitchen + plant orders). */
export class ProductionOrdersListQueryDto extends ManufacturingOrderQueryDto {
  @IsOptional()
  @IsIn(PRODUCTION_ORDER_ORIGINS as unknown as string[])
  origin?: ProductionOrderOrigin;
}
