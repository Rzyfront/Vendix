import {
  IsOptional,
  IsString,
  IsNumber,
  IsDateString,
  Min,
  Max,
  IsEnum,
  IsIn,
} from 'class-validator';
import { Type } from 'class-transformer';

/**
 * FQ1 · TQ1.5 (K-25): columnas por las que se pueden ordenar las cuentas por pagar. Antes
 * `sort_by` iba directo a `orderBy` de Prisma: un valor fuera del modelo
 * daba 500 o permitía ordenar por campos no pensados para eso.
 */
export const AP_SORTABLE_FIELDS = [
  'id',
  'document_number',
  'original_amount',
  'paid_amount',
  'balance',
  'issue_date',
  'due_date',
  'status',
  'days_overdue',
  'created_at',
  'updated_at',
  'priority',
] as const;

export const SORT_BY_INVALID_MESSAGE =
  'No se puede ordenar la lista por ese campo. Elige una de las columnas ordenables de la tabla.';
export const SORT_ORDER_INVALID_MESSAGE =
  'El orden debe ser ascendente (asc) o descendente (desc).';

export enum ApStatusFilter {
  OPEN = 'open',
  PARTIAL = 'partial',
  OVERDUE = 'overdue',
  PAID = 'paid',
  WRITTEN_OFF = 'written_off',
  CANCELLED = 'cancelled',
}

export enum ApPriorityFilter {
  LOW = 'low',
  NORMAL = 'normal',
  HIGH = 'high',
  URGENT = 'urgent',
}

export class ApQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @IsOptional()
  @IsEnum(ApStatusFilter)
  status?: ApStatusFilter;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  supplier_id?: number;

  @IsOptional()
  @IsEnum(ApPriorityFilter)
  priority?: ApPriorityFilter;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsDateString()
  date_from?: string;

  @IsOptional()
  @IsDateString()
  date_to?: string;

  @IsOptional()
  @IsString()
  @IsIn(AP_SORTABLE_FIELDS, { message: SORT_BY_INVALID_MESSAGE })
  sort_by?: string = 'due_date';

  @IsOptional()
  @IsString()
  @IsIn(['asc', 'desc'], { message: SORT_ORDER_INVALID_MESSAGE })
  sort_order?: 'asc' | 'desc' = 'asc';
}
