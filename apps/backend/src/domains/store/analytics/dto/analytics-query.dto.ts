import {
  IsBoolean,
  IsOptional,
  IsString,
  IsNumber,
  IsEnum,
  IsDateString,
  IsIn,
  IsInt,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { order_channel_enum } from '@prisma/client';
import { BaseReportQueryDto } from '@common/reports/base-report-query.dto';
import { normalizeIntMultiValue } from './multi-value.util';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';

export enum DatePreset {
  TODAY = 'today',
  YESTERDAY = 'yesterday',
  DAY = 'day',
  THIS_WEEK = 'thisWeek',
  LAST_WEEK = 'lastWeek',
  THIS_MONTH = 'thisMonth',
  LAST_MONTH = 'lastMonth',
  THIS_YEAR = 'thisYear',
  LAST_YEAR = 'lastYear',
  CUSTOM = 'custom',
}

export enum Granularity {
  HOUR = 'hour',
  DAY = 'day',
  WEEK = 'week',
  MONTH = 'month',
  YEAR = 'year',
}

/**
 * Full analytics filter DTO. Extends {@link BaseReportQueryDto} (which owns the
 * shared `date_from` / `date_to` / `page` / `limit` fields with identical
 * validation) and adds the analytics-only fields: date preset, granularity, and
 * sorting. Field semantics for the inherited fields are unchanged.
 */
export class AnalyticsQueryDto extends BaseReportQueryDto {
  @IsOptional()
  @IsEnum(DatePreset)
  date_preset?: DatePreset;

  @IsOptional()
  @IsEnum(Granularity)
  granularity?: Granularity;

  @IsOptional()
  @IsString()
  sort_by?: string;

  @IsOptional()
  @IsString()
  sort_order?: 'asc' | 'desc' = 'desc';
}

export class SalesAnalyticsQueryDto extends AnalyticsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  category_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  brand_id?: number;

  @IsOptional()
  @IsString()
  payment_method?: string;

  @IsOptional()
  @IsEnum(order_channel_enum)
  channel?: order_channel_enum;

  /** QUI-1284 · Vendedor de la orden (solo «Ventas por vendedor»). */
  @IsOptional()
  @Transform(normalizeIntMultiValue)
  @IsInt({ each: true })
  seller_user_id?: number[];

  /** QUI-1284 · Órdenes con algún pago recibido por estas personas. */
  @IsOptional()
  @Transform(normalizeIntMultiValue)
  @IsInt({ each: true })
  collected_by_user_id?: number[];

  /** QUI-1288 · «Por Producto»: sesiones de esta caja abiertas en el período. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  cash_register_id?: number;

  /** QUI-1288 · «Por Producto»: una sesión de caja (el período no la recorta). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  cash_session_id?: number;
}

export class ProductsAnalyticsQueryDto extends AnalyticsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  category_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  brand_id?: number;

  @IsOptional()
  @IsString()
  search?: string;

  /**
   * QUI-622: Top Sellers ranking criterion. The two rankings (units sold vs
   * revenue generated) are distinct and almost never coincide — products with
   * high unit volume and low price, and vice versa.
   *
   * Applied in DB via the `orderBy` on the groupBy so the LIMIT caps the right
   * ranking. Defaults to `units_sold` for backwards compatibility with the
   * previous behaviour.
   */
  @IsOptional()
  @IsIn(['units_sold', 'revenue'])
  top_sellers_sort_by?: 'units_sold' | 'revenue';
}

export class PurchasesBySupplierQueryDto extends AnalyticsQueryDto {
  /**
   * Include suppliers with ZERO purchases in the window.
   *
   * Defaults to `false`: a ranking of purchase volume is polluted by every
   * supplier the store ever registered but did not buy from this period. Set to
   * `true` only when the caller genuinely wants the full supplier roster.
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  include_zero?: boolean;
}

export class InventoryAnalyticsQueryDto extends AnalyticsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  location_id?: number;

  @IsOptional()
  @IsDateString()
  as_of?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  category_id?: number;

  @IsOptional()
  @IsString()
  status?: 'in_stock' | 'low_stock' | 'out_of_stock' | 'overstock';

  @IsOptional()
  @IsString()
  movement_type?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  days_threshold?: number;

  @IsOptional()
  @IsIn(['ingredient', 'dish'])
  group_by?: 'ingredient' | 'dish' = 'ingredient';

  @IsOptional()
  @IsIn(['name', 'stock'])
  sort_by?: 'name' | 'stock';

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort_direction?: 'asc' | 'desc';
}
