import { IsBoolean, IsIn, IsOptional, IsString } from 'class-validator';
import { BaseReportQueryDto } from '@common/reports/base-report-query.dto';
import { AnalyticsQueryDto } from './analytics-query.dto';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';

/**
 * Query DTOs for the dispatch (`despachos`) analytics reports
 * (CP-despachos-reportes, steps B.1 + B.2).
 *
 * All three extend {@link BaseReportQueryDto}, which owns `date_from` /
 * `date_to` (`YYYY-MM-DD` calendar dates interpreted in the STORE timezone)
 * and `page` / `limit`. Range resolution (pushing `date_to` to end-of-day in
 * the store TZ) is owned by `parseDateRange(query, tz)` — this file only
 * declares/validates raw inputs, never parses ranges.
 *
 * The store itself NEVER travels in the query: it always comes from the JWT
 * request context (`RequestContextService`), so a foreign-store token cannot
 * spoof another store's data (ERR-01 is enforced by scope, not by params).
 */
export class DispatchRemisionesQueryDto extends BaseReportQueryDto {
  /** `dispatch_note_status_enum`: draft | confirmed | delivered | received | invoiced | voided. */
  @IsOptional()
  @IsIn(['draft', 'confirmed', 'delivered', 'received', 'invoiced', 'voided'])
  status?: string;

  /** `dispatch_note_subtype_enum`. */
  @IsOptional()
  @IsIn([
    'customer_delivery',
    'customer_return',
    'transfer_out',
    'transfer_in',
    'purchase_receipt',
  ])
  subtype?: string;

  /** Free text matched against `dispatch_number` / `customer_name`. */
  @IsOptional()
  @IsString()
  search?: string;
}

export class DispatchPlanillasQueryDto extends BaseReportQueryDto {
  /** `dispatch_route_status_enum`: draft | dispatched | in_transit | closed | voided. */
  @IsOptional()
  @IsIn(['draft', 'dispatched', 'in_transit', 'closed', 'voided'])
  status?: string;

  /** Free text matched against `route_number` / `route_code`. */
  @IsOptional()
  @IsString()
  search?: string;
}

export class DispatchVehiculosQueryDto extends BaseReportQueryDto {
  /**
   * Roster filter. Vehicles are a CURRENT snapshot (lifetime aggregates), NOT
   * a time series: `date_from` / `date_to` are accepted (base DTO) but do NOT
   * filter the roster — documented, by design.
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_active?: boolean;

  /** Free text matched against `plate` / `brand` / `model_name`. */
  @IsOptional()
  @IsString()
  search?: string;
}

/** `route_type` segmentation shared by the 4 dispatch-analytics aggregates. */
export type DispatchRouteTypeFilter = 'all' | 'dsd' | 'carrier';

/**
 * Query DTO for the 4 dispatch-analytics aggregates (`summary`, `trends`,
 * `fulfillment`, `collections` — PLAN-analytics-despachos-2026-09-12 Paso 3).
 *
 * Extends {@link AnalyticsQueryDto} (not the bare `BaseReportQueryDto` the
 * three report DTOs above extend): these are KPI/trend endpoints, so they
 * need `date_preset` and `granularity` exactly like every other
 * summary + trends pair in this controller (sales, products, inventory,
 * ...). `route_type` is the only net-new field.
 *
 * The range cap stays `DISPATCH_RANGE_MAX_DAYS = 366` (enforced in
 * `DispatchAnalyticsService.validateRange`, reused as-is — no new constant).
 */
export class DispatchAnalyticsQueryDto extends AnalyticsQueryDto {
  /**
   * Segments every aggregate by `dispatch_routes.is_carrier_route`:
   * `dsd` = false, `carrier` = true, `all` = no filter (default). Defaulting
   * to `all` keeps a caller that never sends the param seeing the same
   * numbers as before this field existed — never a silent narrower slice.
   */
  @IsOptional()
  @IsIn(['all', 'dsd', 'carrier'])
  route_type?: DispatchRouteTypeFilter = 'all';
}
