import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Min,
  ValidateNested,
} from 'class-validator';
import { BillingProfileDto } from './billing-profile.dto';
import { AI_TOPUP_PAYMENT_METHODS, AiTopupPaymentMethod } from '../config/ai-topup.config';

/**
 * Cuotas de IA T7 / QUI-1475 — body of `POST store/subscriptions/ai-topups`.
 *
 * The panel generates one key per purchase intent (a size and a way to pay)
 * and resends it on retries, so a double click or a network retry can never
 * charge twice. Price, size and validity are NOT accepted from the client: the
 * server reads them from the chosen offer. `offer_version` only proves which
 * price the person saw; if it changed since, nothing is charged.
 */
export class AiTopupPurchaseDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,128}$/, {
    message: 'idempotency_key must be 8-128 chars of [A-Za-z0-9_-]',
  })
  idempotency_key!: string;

  @IsString({ message: 'Escoge una recarga. Si no ves los tamaños, recarga la página.' })
  @Matches(/^[a-z0-9_-]{1,32}$/, { message: 'Escoge una recarga válida.' })
  offer_code!: string;

  @IsInt()
  @Min(1)
  offer_version!: number;

  @IsIn(AI_TOPUP_PAYMENT_METHODS as unknown as string[], {
    message: 'Escoge cómo quieres pagar.',
  })
  payment_method!: AiTopupPaymentMethod;

  /** Page of the panel the bank sends the person back to (PSE). */
  @IsOptional()
  @IsUrl({ require_tld: false, protocols: ['http', 'https'], require_protocol: true })
  return_url?: string;

  /** Asked only when the invoice of the top-up lacks data (QUI-1502). */
  @IsOptional()
  @ValidateNested()
  @Type(() => BillingProfileDto)
  billing_profile?: BillingProfileDto;
}
