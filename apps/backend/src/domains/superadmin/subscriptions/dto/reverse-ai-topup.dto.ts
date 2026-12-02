import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  AI_TOPUP_REVERSAL_REASONS,
  AiTopupReversalReason,
} from '../../../store/subscriptions/config/ai-topup.config';

/**
 * Cuotas de IA T7 (review r1, P2-2) — body of
 * `POST superadmin/subscriptions/ai-topups/:id/reverse`. Support records a
 * refund or chargeback done outside Vendix (Wompi does not notify those as a
 * transaction status); a VOIDED charge is also picked up by the webhook.
 */
export class ReverseAiTopupDto {
  @IsIn(AI_TOPUP_REVERSAL_REASONS as unknown as string[])
  reason!: AiTopupReversalReason;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
