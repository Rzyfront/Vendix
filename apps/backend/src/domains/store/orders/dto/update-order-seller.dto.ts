import { Type } from 'class-transformer';
import { IsInt, IsPositive } from 'class-validator';

/** QUI-1284 · Corrección del vendedor. El servidor valida que sea de la tienda. */
export class UpdateOrderSellerDto {
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  seller_user_id: number;
}
