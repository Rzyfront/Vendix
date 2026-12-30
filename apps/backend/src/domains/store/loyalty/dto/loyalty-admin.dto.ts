import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** El valor tal como llegó: la conversión implícita volvería `true` a "false". */
export const Raw = (key: string) =>
  Transform(({ obj }: { obj: Record<string, unknown> }) => obj[key]);

export class UpdateLoyaltyPlatformDto {
  @Raw('enabled')
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @Raw('all_stores')
  @IsOptional()
  @IsBoolean()
  all_stores?: boolean;

  @Raw('google')
  @IsOptional()
  @IsBoolean()
  google?: boolean;

  @Raw('mute_reward_ready')
  @IsOptional()
  @IsBoolean()
  mute_reward_ready?: boolean;

  @Raw('mute_reward_expiring')
  @IsOptional()
  @IsBoolean()
  mute_reward_expiring?: boolean;
}

export class UpdateLoyaltyStoreDto {
  @Raw('allowed')
  @IsBoolean()
  allowed!: boolean;
}

export class LoyaltyStoresQueryDto {
  @IsInt()
  @Min(1)
  page: number = 1;

  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}
