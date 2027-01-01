import { IsInt, IsOptional, IsPositive, IsString, MaxLength } from 'class-validator';

export class PrepareLoyaltyRewardDto {
  /** La sede donde se va a usar: la misma en que trabaja quien lo pide. */
  @IsInt()
  @IsPositive()
  store_id: number;

  /** El código escaneado, si la tienda exige mostrar la tarjeta. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  card_code?: string;
}
