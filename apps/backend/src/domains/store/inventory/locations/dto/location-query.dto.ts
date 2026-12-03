import {
  IsOptional,
  IsInt,
  IsEnum,
  IsBoolean,
  IsString,
} from 'class-validator';
import { Type } from 'class-transformer';
import { location_type_enum } from '@prisma/client';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';

export class LocationQueryDto {
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  organization_id?: number;

  // store_id deprecated (phase3-round2): scope is derived from RequestContextService
  // for /store/* endpoints.

  @IsOptional()
  @IsEnum(location_type_enum)
  type?: location_type_enum;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  page?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  limit?: number;

  @IsOptional()
  @IsString()
  search?: string;
}
