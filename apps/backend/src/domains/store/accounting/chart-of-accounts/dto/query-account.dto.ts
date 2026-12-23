import {
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  MaxLength,
  Min,
  Max,
  IsDateString,
  IsInt,
  ArrayMaxSize,
  Matches,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';

export class QueryAccountDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  /**
   * Hydration filter for server-search selectors.
   *
   * A selector that only loads the first N accounts still has to render the
   * account already stored in the form (edit mode). Resolving it through
   * `GET /chart-of-accounts/:id` is not viable during the fiscal wizard —
   * that route is behind `ModuleFlowGuard` while the accounting module is
   * still WIP, whereas `GET /chart-of-accounts` is `@SkipModuleFlowGuard()`.
   * So the list endpoint accepts `?ids=1,2,3` and resolves the whole batch of
   * preselected accounts in a single request instead of N per-id calls.
   */
  @IsOptional()
  @Transform(({ value }) =>
    (Array.isArray(value) ? value : String(value ?? '').split(','))
      .map((v) => Number(String(v).trim()))
      .filter((v) => Number.isInteger(v) && v > 0),
  )
  @IsInt({ each: true })
  @ArrayMaxSize(500)
  ids?: number[];

  /**
   * Code-prefix filter (`?code_prefixes=5,6,7`): only accounts whose code
   * starts with one of them. `!NN` excludes a branch (`5,6,7,!54,!59`). Selectors restricted to some PUC classes send it
   * so the first page and `total` are those of the allowed accounts. Ignored
   * when `ids` is present (hydration of a stored value).
   */
  @IsOptional()
  @Transform(({ value }) =>
    (Array.isArray(value) ? value : String(value ?? '').split(','))
      .map((v) => String(v).trim())
      .filter((v) => v.length > 0),
  )
  @IsString({ each: true })
  @Matches(/^!?\d{1,10}$/, { each: true })
  @ArrayMaxSize(20)
  code_prefixes?: string[];

  /**
   * Narrows an organization-level read to one store.
   *
   * Only `OrgChartOfAccountsController` acts on it (via its own
   * `@Query('store_id')` param) — the store controller ignores it, because
   * `StorePrismaService` already scopes to the active store. It is declared
   * here because the global `ValidationPipe` runs with
   * `forbidNonWhitelisted: true`: without the property, every
   * `GET /organization/accounting/chart-of-accounts?store_id=N` the fiscal
   * wizard issues is rejected with 400 before reaching the handler.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  store_id?: number;

  @IsOptional()
  @IsDateString()
  date_from?: string;

  @IsOptional()
  @IsDateString()
  date_to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  account_type?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  parent_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  level?: number;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  accepts_entries?: boolean;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  tree?: boolean;

  /**
   * Opt-in: tag each returned row with `has_movements` (it has at least one
   * posted journal line). Only the chart-of-accounts screen asks for it, so
   * the account selectors keep their single query.
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  with_movements?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(1000)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  offset?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number;
}
