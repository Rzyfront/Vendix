import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import type { SessionProductSort } from '../../analytics/services/session-product-sales.calculator';

/** QUI-1288 — búsqueda y orden de «Productos vendidos» (pantalla y Excel). */
export class SessionProductsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsIn(['quantity_desc', 'quantity_asc', 'amount_desc', 'amount_asc'])
  sort?: SessionProductSort;
}
