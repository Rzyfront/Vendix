import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  FISCAL_ONBOARDING_STATES,
  FiscalOnboardingState,
} from '../fiscal-onboarding.derivation';

const toBoolean = ({ value }: { value: unknown }) => {
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return value;
};

/** QUI-1082 — filters of `GET /superadmin/fiscal-onboarding`. */
export class FiscalOnboardingQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  /** Organization or store name. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  /** Derived onboarding state. */
  @IsOptional()
  @IsIn(FISCAL_ONBOARDING_STATES)
  state?: FiscalOnboardingState;

  /** Code of the plan in force (`subscription_plans.code`). */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  plan?: string;

  /** DIAN environment of the tenant's leading configuration. */
  @IsOptional()
  @IsIn(['test', 'production'])
  environment?: 'test' | 'production';

  /** Fiscal scope of the row: one store, or the whole organization. */
  @IsOptional()
  @IsIn(['STORE', 'ORGANIZATION'])
  scope?: 'STORE' | 'ORGANIZATION';

  /** Age of the onboarding (days since it started), lower bound. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  min_days?: number;

  /** Age of the onboarding (days since it started), upper bound. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  max_days?: number;

  /** Only tenants that configured invoicing but whose plan does not emit. */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  upgrade_opportunity?: boolean;

  /** Include demo/test organizations (excluded by default, like Tiendas). */
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  include_non_production?: boolean;
}
