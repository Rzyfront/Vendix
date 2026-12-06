import {
  IsString,
  IsEmail,
  IsOptional,
  IsEnum,
  MaxLength,
  MinLength,
  IsInt,
  Min,
  IsBoolean,
  IsObject,
  IsIn,
  IsDecimal,
  IsArray,
  ArrayMinSize,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { StoreIndustry } from '../../../store/stores/dto';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';

export enum StoreType {
  PHYSICAL = 'physical',
  ONLINE = 'online',
  HYBRID = 'hybrid',
  POPUP = 'popup',
  KIOSKO = 'kiosko',
}

export enum StoreState {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  SUSPENDED = 'suspended',
  ARCHIVED = 'archived',
}

export class CreateStoreDto {
  @IsOptional()
  @IsInt()
  organization_id?: number;

  @IsString()
  @MinLength(2)
  @MaxLength(255)
  name: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  slug?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  store_code?: string;

  @IsOptional()
  @IsString()
  logo_url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  domain?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  timezone?: string;

  @IsOptional()
  @IsObject()
  operating_hours?: any;

  @IsOptional()
  @IsEnum(StoreType)
  store_type?: StoreType = StoreType.PHYSICAL;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean = true;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsEnum(StoreIndustry, { each: true })
  industries?: StoreIndustry[];

  @IsOptional()
  @IsInt()
  manager_user_id?: number;

  @IsOptional()
  @IsObject()
  settings?: {
    currency_code?: string;
    color_primary?: string;
    color_secondary?: string;
    tax_included?: boolean;
    fiscal_regime?: string;
    tax_id?: string;
    [key: string]: any;
  };

  @IsOptional()
  @IsObject()
  address?: {
    address_line1: string;
    address_line2?: string | null;
    city: string;
    state_province?: string | null;
    postal_code?: string | null;
    country_code: string;
    phone_number?: string | null;
  };
}

export class UpdateStoreDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  slug?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  store_code?: string;

  @IsOptional()
  @IsString()
  logo_url?: string;

  // QUI-577: no `domain` here. It is not a `stores` column (domains live in
  // `domain_settings`, managed from Ajustes → Dominios) and the service spread
  // it into `stores.update`, so Prisma failed. The edit modal never sends it;
  // the global ValidationPipe now answers 400.

  @IsOptional()
  @IsString()
  @MaxLength(50)
  timezone?: string;

  @IsOptional()
  @IsObject()
  operating_hours?: any;

  @IsOptional()
  @IsEnum(StoreType)
  store_type?: StoreType;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsEnum(StoreIndustry, { each: true })
  industries?: StoreIndustry[];

  @IsOptional()
  @IsInt()
  manager_user_id?: number;

  @IsOptional()
  @IsObject()
  settings?: {
    currency_code?: string;
    color_primary?: string;
    color_secondary?: string;
    tax_included?: boolean;
    fiscal_regime?: string;
    tax_id?: string;
    [key: string]: any;
  };

  @IsOptional()
  @IsObject()
  address?: {
    address_line1: string;
    address_line2?: string | null;
    city: string;
    state_province?: string | null;
    postal_code?: string | null;
    country_code: string;
    phone_number?: string | null;
  };
}

export class StoreQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  // No upper bound on purpose: the frontend requests limit=200 and pages
  // through all stores (QUI-1075).
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number = 10;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsEnum(StoreType)
  store_type?: StoreType;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_active?: boolean;
}

export class AddStaffToStoreDto {
  @IsInt()
  user_id: number;

  @IsInt()
  role_id: number;

  @IsOptional()
  @IsObject()
  permissions?: any;

  @IsOptional()
  @IsString()
  hire_date?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean = true;
}

export class UpdateStoreSettingsDto {
  @IsObject()
  settings: any;
}

export class StoreDashboardDto {
  @IsOptional()
  @Type(() => Date)
  start_date?: Date;

  @IsOptional()
  @Type(() => Date)
  end_date?: Date;
}

export class AdminStoreQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  limit?: number = 10;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsEnum(StoreType)
  store_type?: StoreType;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  organization_id?: number;
}
