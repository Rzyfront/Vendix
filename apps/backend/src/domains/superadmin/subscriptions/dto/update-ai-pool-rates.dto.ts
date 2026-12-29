import { IsInt, IsOptional, Max, Min } from 'class-validator';
import {
  AI_POOL_RATE_MAX,
  type AiPoolRates,
} from '../../../store/subscriptions/types/ai-pool-rates';

/** QUI-1477 — tokens each use takes from the AI balance. Absent = unchanged. */
export class UpdateAiPoolRatesDto implements Partial<AiPoolRates> {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(AI_POOL_RATE_MAX)
  image?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(AI_POOL_RATE_MAX)
  voice_minute?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(AI_POOL_RATE_MAX)
  dictation_minute?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(AI_POOL_RATE_MAX)
  classification?: number;
}
