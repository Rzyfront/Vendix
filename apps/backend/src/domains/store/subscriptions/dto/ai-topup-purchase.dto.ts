import { IsString, Matches } from 'class-validator';

/**
 * Cuotas de IA T7 — body of `POST store/subscriptions/ai-topups`.
 *
 * The panel generates one key per purchase intent (opening the modal) and
 * resends the same key on retries, so a double click or a network retry can
 * never charge twice. Price and size are NOT accepted from the client: they
 * come from `AI_TOPUP_OFFER` on the server.
 */
export class AiTopupPurchaseDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,128}$/, {
    message: 'idempotency_key must be 8-128 chars of [A-Za-z0-9_-]',
  })
  idempotency_key!: string;
}
