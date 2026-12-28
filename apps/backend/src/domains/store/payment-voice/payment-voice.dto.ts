import { IsIn, IsString, Matches, MaxLength } from 'class-validator';
import { PAYMENT_VOICE_CLAIM_ROLES, PaymentVoiceClaim, PaymentVoiceClaimRole } from './payment-voice.contract';

/** Body de `POST /store/payment-voice/claim`. La tienda y la persona salen de la sesión. */
export class ClaimPaymentVoiceDto implements PaymentVoiceClaim {
  @IsString()
  @MaxLength(120)
  @Matches(/^[\w:.-]+$/)
  event_id!: string;

  @IsString()
  @Matches(/^[\w-]{8,64}$/)
  device_id!: string;

  @IsIn(PAYMENT_VOICE_CLAIM_ROLES)
  as!: PaymentVoiceClaimRole;
}
