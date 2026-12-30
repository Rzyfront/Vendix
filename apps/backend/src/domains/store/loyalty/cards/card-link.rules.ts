import type {
  ConsentChanges,
  ConsentValue,
} from '../../customers/consent/customer-consent';

/**
 * QUI-1492 §13.2 — nadie verifica el celular al activar, así que el enlace dice
 * cuánto se sabe de quien lo tiene:
 * - `new`: el celular no era de ningún cliente.
 * - `unconfirmed`: ya era de un cliente y no se sabe si es la misma persona.
 * - `confirmed`: lo confirmó la caja, o entró con su cuenta.
 */
export const LINK_STATUSES = ['new', 'unconfirmed', 'confirmed', 'revoked'] as const;
export type LinkStatus = (typeof LINK_STATUSES)[number];

/** Por dónde se activó (`loyalty_cards.created_via`). */
export const CARD_SOURCES = ['store_qr', 'table_qr', 'own_qr', 'checkout', 'pos'] as const;
export type CardSource = (typeof CARD_SOURCES)[number];

/** Avance completo y premios. Un enlace sin confirmar solo ve lo de ese teléfono. */
export const seesWholeCard = (status: string): boolean =>
  status === 'new' || status === 'confirmed';

/** Fecha y sede de cada compra. */
export const seesMovements = (status: string): boolean => status === 'confirmed';

/** Usar un premio en línea: solo con el enlace confirmado. */
export const canRedeemOnline = (status: string): boolean => status === 'confirmed';

/** Los canales de publicidad que cubre la casilla de promociones. */
export const PROMOTION_CHANNELS = ['whatsapp', 'sms', 'email'] as const;
export type PromotionConsent = Record<(typeof PROMOTION_CHANNELS)[number], ConsentValue>;

const every = (value: ConsentValue): ConsentChanges =>
  Object.fromEntries(PROMOTION_CHANNELS.map((channel) => [channel, value]));

/** Aún sin respuesta quedan de baja; un permiso ya respondido no cambia. */
const declineUnanswered = (current: PromotionConsent): ConsentChanges =>
  Object.fromEntries(
    PROMOTION_CHANNELS.filter((channel) => current[channel] === 'unknown').map((channel) => [
      channel,
      'opted_out' as const,
    ]),
  );

/** Tabla de §11.3: qué cambia al activar la tarjeta. */
export function consentAtSignup(
  accepted: boolean,
  status: LinkStatus,
  current: PromotionConsent,
): ConsentChanges {
  if (!accepted) return declineUnanswered(current);
  // El celular ya era de otro cliente: su «sí» espera a que la caja lo confirme.
  return status === 'unconfirmed' ? {} : every('opted_in');
}

/** Lo que la persona cambia después, en «Mis datos». */
export function consentFromCard(
  accepted: boolean,
  status: string,
  current: PromotionConsent,
): ConsentChanges {
  if (seesWholeCard(status)) return every(accepted ? 'opted_in' : 'opted_out');
  return accepted ? {} : declineUnanswered(current);
}

/** La respuesta que esperaba en el enlace, al confirmarlo. */
export function consentAtConfirmation(
  link: { marketing_opt_in: boolean | null; marketing_answered_at: Date | null; created_at: Date },
  consent_updated_at: Date | null,
): ConsentChanges {
  if (link.marketing_opt_in === null) return {};
  if (!link.marketing_opt_in) return every('opted_out');
  // Respondió algo más reciente por otro lado: manda lo último.
  const answered_at = link.marketing_answered_at ?? link.created_at;
  return consent_updated_at && consent_updated_at > answered_at ? {} : every('opted_in');
}
