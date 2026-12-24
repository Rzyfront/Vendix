import { EmailBranding } from '../interfaces/branding.interface';

/**
 * QUI-1264 — correo que sale cuando una cuenta se bloquea por intentos
 * fallidos. Dice qué pasó, de dónde vinieron los intentos y ofrece un solo
 * paso para recuperar el acceso. Todo valor variable se escapa.
 */
export interface AccountLockedEmailData {
  firstName: string | null;
  /** Dónde ocurrió: «la tienda X» o «la organización X». */
  placeLabel: string;
  /** Marca del encabezado: la tienda para sus clientes, Vendix para el panel. */
  brandName: string;
  branding?: EmailBranding;
  resetUrl: string;
  lockedUntil: Date;
  timezone: string;
  /** Total de intentos. Puede ser mayor que los que se conocen en detalle. */
  attemptCount: number;
  attempts: ReadonlyArray<{
    at: Date;
    ip: string | null;
    device: string | null;
    /** «Ciudad, Región, País (aproximada)». */
    location?: string | null;
  }>;
  /** Fuente de la ubicación, con la atribución que pide su licencia. */
  locationSource?: { label: string; url: string } | null;
}

export const UNKNOWN_VALUE = 'No disponible';

const DEFAULT_PRIMARY = '#7ED7A5';
const DEFAULT_SECONDARY = '#2F6F4E';
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const hexOr = (value: string | undefined, fallback: string) =>
  value && HEX_COLOR.test(value) ? value : fallback;

/** Texto legible (blanco u oscuro) sobre un color de marca. */
function textOn(hex: string): string {
  const full =
    hex.length === 4 ? hex.replace(/[0-9a-f]/gi, (digit) => digit + digit) : hex;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(full.slice(i, i + 2), 16));
  return r * 0.299 + g * 0.587 + b * 0.114 > 150 ? '#1F2937' : '#FFFFFF';
}

/** Fecha y hora local con su zona: «17 dic 2026, 3:05 p. m. (GMT-5)». */
function formatDateTime(date: Date, timezone: string): string {
  const format = (timeZone: string) =>
    new Intl.DateTimeFormat('es-CO', {
      timeZone,
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(date);
  try {
    return format(timezone);
  } catch {
    return format('America/Bogota');
  }
}

export function accountLockedEmail(data: AccountLockedEmailData): {
  subject: string;
  html: string;
  text: string;
} {
  const primary = hexOr(data.branding?.primary_color, DEFAULT_PRIMARY);
  const secondary = hexOr(data.branding?.secondary_color, DEFAULT_SECONDARY);
  const logo = data.branding?.logo_url;
  const logoUrl = logo && /^https?:\/\//.test(logo) ? logo : null;
  const until = formatDateTime(data.lockedUntil, data.timezone);
  const greeting = data.firstName ? `Hola ${data.firstName},` : 'Hola,';
  const reason = `Bloqueamos el ingreso a tu cuenta en ${data.placeLabel} porque hubo ${data.attemptCount} intentos con una contraseña incorrecta. El bloqueo dura hasta el ${until}.`;
  const rows = data.attempts.map((attempt) => ({
    when: formatDateTime(attempt.at, data.timezone),
    ip: attempt.ip || UNKNOWN_VALUE,
    device: attempt.device || UNKNOWN_VALUE,
    location: attempt.location || UNKNOWN_VALUE,
  }));
  const unknownCount = Math.max(0, data.attemptCount - rows.length);
  const unknownNote = unknownCount
    ? `Detalle de los otros intentos (${unknownCount}): ${UNKNOWN_VALUE}.`
    : '';
  const located = data.attempts.some((attempt) => attempt.location);
  const locationNote = located
    ? 'La ubicación se calcula a partir de la dirección IP y es aproximada.'
    : '';
  const source = located ? data.locationSource : null;
  const sourceUrl = source && /^https:\/\//.test(source.url) ? source.url : null;

  const attemptsHtml = rows
    .map(
      (row) => `
                <tr><td style="padding:12px 0;border-top:1px solid #E5E7EB;font-size:14px;line-height:1.6;color:#374151;">
                  <strong style="color:#1F2937;">${escapeHtml(row.when)}</strong><br>
                  Dirección IP: ${escapeHtml(row.ip)}<br>
                  Dispositivo: ${escapeHtml(row.device)}<br>
                  Ubicación: ${escapeHtml(row.location)}
                </td></tr>`,
    )
    .join('');

  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Bloqueamos el ingreso a tu cuenta</title>
</head>
<body style="margin:0;padding:0;background-color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#F8FAFC;">
    <tr><td align="center" style="padding:24px 12px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background-color:#FFFFFF;border-radius:12px;overflow:hidden;">
        <tr><td align="center" style="padding:28px 24px;background-color:${primary};color:${textOn(primary)};font-size:22px;font-weight:700;">
          ${logoUrl ? `<img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(data.brandName)}" style="max-height:56px;max-width:220px;">` : escapeHtml(data.brandName)}
        </td></tr>
        <tr><td style="padding:28px 24px;">
          <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#1F2937;">Bloqueamos el ingreso a tu cuenta</h1>
          <p style="margin:0 0 12px;font-size:16px;line-height:1.6;color:#374151;">${escapeHtml(greeting)}</p>
          <p style="margin:0 0 24px;font-size:16px;line-height:1.6;color:#374151;">${escapeHtml(reason)}</p>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
            <a href="${escapeHtml(data.resetUrl)}" style="display:inline-block;padding:14px 24px;border-radius:8px;background-color:${secondary};color:${textOn(secondary)};font-size:16px;font-weight:600;text-decoration:none;">Cambiar contraseña y desbloquear</a>
          </td></tr></table>
          <p style="margin:16px 0 28px;font-size:14px;line-height:1.6;color:#6B7280;text-align:center;">El enlace sirve una sola vez y vence en 1 hora.</p>
          <h2 style="margin:0 0 8px;font-size:17px;color:#1F2937;">De dónde vinieron los intentos</h2>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${attemptsHtml}
          </table>
          ${unknownNote ? `<p style="margin:8px 0 0;font-size:14px;color:#374151;">${unknownNote}</p>` : ''}
          ${locationNote ? `<p style="margin:8px 0 0;font-size:13px;line-height:1.6;color:#6B7280;">${locationNote}</p>` : ''}
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:24px;"><tr><td style="padding:16px;border-radius:8px;background-color:#FEF2F2;color:#7F1D1D;font-size:14px;line-height:1.6;">
            <strong>¿No fuiste tú?</strong> Cambia tu contraseña ahora con el botón de arriba. Vendix nunca te pide la contraseña por correo ni por teléfono.
          </td></tr></table>
          <p style="margin:24px 0 0;font-size:13px;line-height:1.6;color:#6B7280;">Si el botón no funciona, copia este enlace en tu navegador:<br><span style="word-break:break-all;">${escapeHtml(data.resetUrl)}</span></p>
          ${source ? `<p style="margin:16px 0 0;font-size:11px;line-height:1.5;color:#9CA3AF;">${sourceUrl ? `<a href="${escapeHtml(sourceUrl)}" style="color:#9CA3AF;">${escapeHtml(source.label)}</a>` : escapeHtml(source.label)}</p>` : ''}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  const text = [
    'Bloqueamos el ingreso a tu cuenta',
    '',
    greeting,
    '',
    reason,
    '',
    'Cambiar contraseña y desbloquear (sirve una sola vez y vence en 1 hora):',
    data.resetUrl,
    '',
    'De dónde vinieron los intentos:',
    ...rows.map(
      (row) =>
        `- ${row.when} · IP: ${row.ip} · Dispositivo: ${row.device} · Ubicación: ${row.location}`,
    ),
    ...(unknownNote ? [unknownNote] : []),
    ...(locationNote ? [locationNote] : []),
    '',
    '¿No fuiste tú? Cambia tu contraseña ahora con el enlace de arriba. Vendix nunca te pide la contraseña por correo ni por teléfono.',
    ...(source
      ? ['', sourceUrl ? `${source.label} (${sourceUrl})` : source.label]
      : []),
  ].join('\n');

  return {
    subject: 'Bloqueamos el ingreso a tu cuenta por intentos fallidos',
    html,
    text,
  };
}
