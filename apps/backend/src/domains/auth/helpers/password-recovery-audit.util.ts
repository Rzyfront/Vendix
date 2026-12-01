/**
 * QUI-943 — auditoría de la recuperación de contraseña.
 *
 * El motivo de un envío fallido se guarda en `audit_logs.metadata`, que lee el
 * dueño de la organización. El mensaje crudo del proveedor (SES vía SMTP,
 * Resend, SendGrid) puede traer el correo del destinatario o un token largo,
 * así que solo se conserva una categoría fija más el mensaje sin esos datos.
 */

/** Cuenta de staff/propietario resuelta para recuperar la contraseña. */
export interface PasswordRecoveryAccount {
  id: number;
  email: string | null;
  first_name: string;
  state: string;
  organization_id: number | null;
  main_store_id: number | null;
}

export type EmailFailureCategory = 'provider_rejected' | 'provider_error';

const EMAIL_PATTERN = /[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g;
/** Secuencias largas sin espacios: tokens, claves o ids que no aportan al diagnóstico. */
const LONG_TOKEN_PATTERN = /[A-Za-z0-9+/=_-]{32,}/g;
const MAX_DETAIL_LENGTH = 160;

/**
 * `"<categoría>: <detalle>"` sin correos ni tokens, de largo acotado.
 * Sin detalle útil devuelve solo la categoría.
 */
export function sanitizeEmailFailureReason(
  category: EmailFailureCategory,
  rawMessage?: string | null,
): string {
  const detail = (rawMessage ?? '')
    .replace(EMAIL_PATTERN, '[email]')
    .replace(LONG_TOKEN_PATTERN, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DETAIL_LENGTH);

  return detail ? `${category}: ${detail}` : category;
}
