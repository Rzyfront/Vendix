import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsUrl, Max, Min } from 'class-validator';

/** QUI-1475 — query of `GET store/subscriptions/ai-topups/history`. */
export class AiTopupHistoryQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

/** QUI-1475 — body of `POST store/subscriptions/ai-topups/:id/confirm`. */
export class AiTopupConfirmDto {
  /** Page of the panel the bank sends the person back to (PSE). */
  @IsOptional()
  @IsUrl({ require_tld: false, protocols: ['http', 'https'], require_protocol: true })
  return_url?: string;
}

/** Body of `POST store/subscriptions/ai-topups/:id/abandon`. */
export class AiTopupAbandonDto {
  /** The person was told the bank may still approve the payment being left. */
  @IsOptional()
  @IsBoolean()
  accept_double_charge?: boolean;
}
