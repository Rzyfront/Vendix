/**
 * QUI-1196 · «Enviar prueba» of the e-mail (ticket §4.4). Pure function: the
 * detail shows why a notice has no e-mail test instead of hiding the button.
 */
import { NotificationFlow } from './notification-flows.interface';

export const EMAIL_TEST_EMITTER_HINT =
  'Este correo lo arma el módulo con los datos reales de cada aviso, por eso no tiene prueba con datos de ejemplo.';

export const EMAIL_TEST_DEFAULT_CUSTOMER_HINT =
  'El correo por defecto de Vendix se arma con los datos reales de cada caso. Para enviarte una prueba, elige una de tus plantillas.';

/**
 * Why the e-mail of the notice cannot be tested right now, or `null` when it
 * can (or the notice has no e-mail).
 */
export function emailTestUnavailableReason(
  flow: Pick<NotificationFlow, 'audience' | 'channels' | 'templates'>,
  usesDefaultEmail: boolean,
): string | null {
  if (!flow.channels.email) return null;
  if (!flow.templates) return EMAIL_TEST_EMITTER_HINT;
  if (flow.audience === 'customer' && usesDefaultEmail) return EMAIL_TEST_DEFAULT_CUSTOMER_HINT;
  return null;
}
