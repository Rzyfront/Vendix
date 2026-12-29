import { IsBoolean, IsInt, Max, Min } from 'class-validator';
import { AI_TOPUP_OFFER_LIMITS as LIMITS } from '../../../store/subscriptions/config/ai-topup.config';

/** QUI-1475 — body of `PATCH superadmin/subscriptions/ai-topups/offers/:id`. */
export class UpdateAiTopupOfferDto {
  @IsInt({ message: 'Los tokens deben ser un número entero.' })
  @Min(LIMITS.min_tokens, { message: 'La recarga debe tener al menos 1 millón de tokens.' })
  @Max(LIMITS.max_tokens, { message: 'La recarga puede tener hasta 2.000 millones de tokens.' })
  tokens!: number;

  @IsInt({ message: 'El precio va en pesos, sin centavos.' })
  @Min(LIMITS.min_price, { message: 'El precio mínimo es $1.500.' })
  @Max(LIMITS.max_price, { message: 'El precio máximo es $10.000.000.' })
  price!: number;

  @IsInt({ message: 'La vigencia va en días completos.' })
  @Min(1, { message: 'La vigencia mínima es 1 día.' })
  @Max(LIMITS.max_validity_days, { message: 'La vigencia máxima es 365 días.' })
  validity_days!: number;

  @IsBoolean()
  is_active!: boolean;

  /** Version being edited: a change made meanwhile by someone else is not lost. */
  @IsInt()
  @Min(1)
  version!: number;
}
