import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { order_channel_enum, payment_methods_type_enum } from '@prisma/client';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';
import { type PaymentListSource, VALIDATABLE_SOURCES } from '../payment-validation.types';
import { normalizeMultiValue } from '../../analytics/dto/payments-analytics-query.dto';

/** Estados normalizados del listado unificado (todos los orígenes). */
export const PAYMENT_CENTER_STATES = [
  'pending',
  'authorized',
  'succeeded',
  'captured',
  'failed',
  'cancelled',
  'refunded',
  'partially_refunded',
] as const;
export const PAYMENT_CENTER_VALIDATION_STATES = [
  'not_required',
  'pending',
  'validated',
  'rejected',
] as const;
/** Quién validó: una persona o el asistente (QUI-1449). */
export const PAYMENT_CENTER_VALIDATORS = ['manual', 'assistant'] as const;
export const PAYMENT_CENTER_SOURCES = VALIDATABLE_SOURCES;
export const PAYMENT_CENTER_SORT_FIELDS = ['created_at', 'amount'] as const;

const toIntList = ({ value }: { value: unknown }): number[] | undefined => {
  const parts = normalizeMultiValue({ value });
  // NaN se conserva a propósito: @IsInt({ each }) lo rechaza con 400.
  return parts ? parts.map((part) => Number(part)) : undefined;
};

const toNumber = ({ value }: { value: unknown }): number | undefined =>
  value === undefined || value === null || value === '' ? undefined : Number(value);

/** Paginación y rango de fechas comunes (YYYY-MM-DD en la zona de la tienda). */
export class PaymentCenterPageDto {
  @IsOptional()
  @IsDateString()
  date_from?: string;

  @IsOptional()
  @IsDateString()
  date_to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** Filtros del listado unificado, el resumen y la cola «Por validar» (S5, ticket 6). */
export class PaymentCenterQueryDto extends PaymentCenterPageDto {
  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsIn(PAYMENT_CENTER_STATES as unknown as string[], { each: true })
  state?: string[];

  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsIn(PAYMENT_CENTER_VALIDATION_STATES as unknown as string[], { each: true })
  validation_state?: string[];

  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsIn(PAYMENT_CENTER_VALIDATORS as unknown as string[], { each: true })
  validation_source?: string[];

  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  method_type?: string[];

  @IsOptional()
  @Transform(toIntList)
  @IsInt({ each: true })
  bank_account_id?: number[];

  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsIn(PAYMENT_CENTER_SOURCES as unknown as string[], { each: true })
  source?: string[];

  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsEnum(order_channel_enum, { each: true })
  channel?: string[];

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  has_receipt?: boolean;

  /** `false` skips the assistant suggestion of each row (the Excel export does not use it). */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  include_match?: boolean;

  @IsOptional()
  @Transform(toNumber)
  @IsNumber()
  @Min(0)
  amount_min?: number;

  @IsOptional()
  @Transform(toNumber)
  @IsNumber()
  @Min(0)
  amount_max?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @IsIn(PAYMENT_CENTER_SORT_FIELDS as unknown as string[])
  sort_by?: (typeof PAYMENT_CENTER_SORT_FIELDS)[number];

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort_order?: 'asc' | 'desc';
}

export const NOTICE_STATUSES = ['unassigned', 'assigned', 'untrusted', 'discarded'] as const;

/** Filtros de la bandeja de avisos del banco. */
export class PaymentNoticesQueryDto extends PaymentCenterPageDto {
  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsIn(NOTICE_STATUSES as unknown as string[], { each: true })
  status?: string[];

  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  bank?: string[];

  @IsOptional()
  @Transform(toNumber)
  @IsNumber()
  @Min(0)
  amount_min?: number;

  @IsOptional()
  @Transform(toNumber)
  @IsNumber()
  @Min(0)
  amount_max?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  /** D18: solo avisos «Sin leer / revisar» (lectura incompleta, no descartados). */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  needs_review?: boolean;
}

export type PaymentMethodTypeFilter = payment_methods_type_enum;

/** QUI-1520: órdenes de una página del listado (`ids=1,2,3`). */
export class OrderSealsQueryDto {
  @Transform(toIntList)
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(2147483647, { each: true })
  ids: number[];
}
