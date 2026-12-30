import { IsInt, IsPositive } from 'class-validator';

export class PrepareLoyaltyRewardDto {
  /** La sede donde se va a usar: la misma en que trabaja quien lo pide. */
  @IsInt()
  @IsPositive()
  store_id: number;
}
