/**
 * QUI-1196 · «Enviar prueba» of the e-mail (ticket §4.4). Pure function: every
 * notice with e-mail can be tested; the detail tells when the test is
 * a sample of the default e-mail instead of the e-mail itself.
 */
import { NotificationFlow } from './notification-flows.interface';

export const EMAIL_TEST_DEFAULT_SAMPLE_NOTE =
  'La prueba del correo por defecto usa el diseño de Vendix con datos de ejemplo. El aviso real lleva los datos de cada caso.';

export const EMAIL_TEST_NO_DEFAULT_NOTE =
  'Este aviso no tiene correo por defecto: sin plantilla no se envía correo. Elige una plantilla para probarlo.';

/**
 * What the e-mail test sends when it is not the e-mail itself: the default
 * e-mail of a customer notice and the e-mail its module writes are built with
 * the real data of each case, so the test is a sample with example data.
 * `null` when the test is the real e-mail (or the notice has no e-mail).
 */
export function emailTestNote(
  flow: Pick<NotificationFlow, 'audience' | 'channels' | 'templates'> & Partial<Pick<NotificationFlow, 'default_email'>>,
  usesDefaultEmail: boolean,
): string | null {
  if (!flow.channels.email) return null;
  if (!flow.templates) return EMAIL_TEST_DEFAULT_SAMPLE_NOTE;
  if (flow.audience === 'customer' && usesDefaultEmail) {
    return flow.default_email === false ? EMAIL_TEST_NO_DEFAULT_NOTE : EMAIL_TEST_DEFAULT_SAMPLE_NOTE;
  }
  return null;
}
