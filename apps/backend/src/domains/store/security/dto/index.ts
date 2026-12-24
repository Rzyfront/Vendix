import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { IsNotAfterDate } from '@common/validators/date-range-order.validator';
import { STORE_AUDIT_ACTIONS } from '../store-security.constants';

/**
 * Ningún DTO de este módulo acepta `store_id`: la tienda sale SIEMPRE del
 * token. La whitelist global rechaza el campo si llega.
 */
export class SecurityPageDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

export class QueryStoreAuditDto extends SecurityPageDto {
  @ApiPropertyOptional({ description: 'Persona que hizo el cambio' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  user_id?: number;

  @ApiPropertyOptional({ enum: STORE_AUDIT_ACTIONS })
  @IsOptional()
  @IsIn(STORE_AUDIT_ACTIONS)
  action?: string;

  @ApiPropertyOptional({ description: 'Fecha local de la tienda (YYYY-MM-DD)' })
  @IsOptional()
  @IsDateString()
  @IsNotAfterDate('date_to')
  date_from?: string;

  @ApiPropertyOptional({ description: 'Fecha local de la tienda (YYYY-MM-DD)' })
  @IsOptional()
  @IsDateString()
  date_to?: string;
}
