import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';

export const ORG_STOCK_LEVEL_SORT_FIELDS = [
  'product_name',
  'store_name',
] as const;
export type OrgStockLevelSortField =
  (typeof ORG_STOCK_LEVEL_SORT_FIELDS)[number];

/**
 * Query DTO for org-wide stock level reads.
 *
 * - `store_id` is OPTIONAL when operating_scope=ORGANIZATION (acts as a
 *   breakdown filter). It is REQUIRED when operating_scope=STORE — the service
 *   asks `OrganizationPrismaService.getScopedWhere` to enforce that contract.
 * - `product_id`, `product_variant_id`, `location_id` are pure filters.
 * - `search`, `only_out_of_stock`, `sort_by` and `sort_order` are optional;
 *   without them the list behaves exactly as before.
 */
export class OrgStockLevelQueryDto {
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  store_id?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  product_id?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  product_variant_id?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  location_id?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  page?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  limit?: number;

  /** Matches product, variant, store or location name. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  /** Only rows with `quantity_available <= 0`. */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  only_out_of_stock?: boolean;

  @IsOptional()
  @IsIn(ORG_STOCK_LEVEL_SORT_FIELDS)
  sort_by?: OrgStockLevelSortField;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort_order?: 'asc' | 'desc';
}
