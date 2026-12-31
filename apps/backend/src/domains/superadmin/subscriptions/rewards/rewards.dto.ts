import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { REWARD_DAYS, REWARD_KINDS, RewardKind } from './rewards.types';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class RewardsQueryDto {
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
  limit?: number = 10;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

export class RewardStoresQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

export class GrantRewardDto {
  @IsInt()
  @Min(1)
  store_id!: number;

  @IsIn(REWARD_KINDS)
  kind!: RewardKind;

  /** `ai_topup`: size given. */
  @ValidateIf((dto: GrantRewardDto) => dto.kind === 'ai_topup')
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  offer_code?: string;

  /** `plan_days` and `plan_upgrade`. */
  @ValidateIf((dto: GrantRewardDto) => dto.kind !== 'ai_topup')
  @IsIn(REWARD_DAYS)
  days?: number;

  /** `plan_upgrade`: better plan given. */
  @ValidateIf((dto: GrantRewardDto) => dto.kind === 'plan_upgrade')
  @IsInt()
  @Min(1)
  plan_id?: number;

  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Escribe el motivo de la recompensa' })
  @MaxLength(300)
  reason!: string;

  /** One per opened window: a double click gives one reward. */
  @IsUUID()
  idempotency_key!: string;
}

export class StoreCouponDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Escribe el código del cupón' })
  @MaxLength(64)
  code!: string;
}
