/**
 * QUI-1131 · Base templates of the visual email designer.
 *
 * Every template is a complete MJML document written for Vendix (no third
 * party template code). They only use catalog tokens (`{{group.key}}`) and
 * close with the business footer, so any store can send them as they are.
 * MJML compiles them to tables with inline styles for Outlook, Gmail and
 * mobile clients. Elements use explicit closing tags so the designer parser
 * reads them the same way MJML does.
 *
 * QUI-1199 (D94): the buttons, prices and coupon use the store's primary color
 * and, when the store has one, its font family (`buildEmailBaseTemplates`);
 * the fixed green is only the fallback of a store without that setting.
 */

// QUI-1199 · Three byte-identical copies (libs/shared-types, backend and
// frontend shared/constants): the backend spec walks every starting point
// through the real library service without importing the Angular tree. Keep
// this file free of imports; the frontend checks the icons against its
// registry where it re-exports them.

/** Icons of the starting points; all of them exist in the Vendix registry. */
export type EmailBaseTemplateIcon =
  | 'file-text'
  | 'tag'
  | 'users'
  | 'columns-2'
  | 'shopping-cart'
  | 'receipt'
  | 'calendar';

export interface EmailBaseTemplate {
  id: string;
  name: string;
  description: string;
  icon: EmailBaseTemplateIcon;
  subject: string;
  mjml: string;
}

/** Fallback of a store without a primary color in its appearance settings. */
export const DEFAULT_EMAIL_BRAND_COLOR = '#1e8e4e';

/** Branding of the store that the bases take: both optional. */
export interface EmailBrand {
  /** Primary color of the store (`#rrggbb` or `#rgb`). */
  color?: string | null;
  /** Font family of the store; the first family is used with email-safe fallbacks. */
  fontFamily?: string | null;
}

const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const SAFE_FONT_NAME = /^[A-Za-z0-9][A-Za-z0-9 \-]{0,40}$/;
const SAFE_FALLBACK_FONTS = 'Arial, Helvetica, sans-serif';

/** `#rrggbb` in lowercase, or null when it is not a color. */
export function normalizeEmailColor(value: string | null | undefined): string | null {
  const color = value?.trim() ?? '';
  if (!HEX_COLOR.test(color)) return null;
  const hex = color.slice(1).toLowerCase();
  return `#${hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex}`;
}

function channels(hex: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

/** Mixes `hex` with white: `amount` 0 = the color, 1 = white. */
export function tint(hex: string, amount: number): string {
  const mixed = channels(hex).map((c) => Math.round(c + (255 - c) * amount));
  return `#${mixed.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}

/** Text color that reads on `hex` (WCAG relative luminance). */
export function readableOn(hex: string): string {
  const [r, g, b] = channels(hex).map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.4 ? '#111827' : '#ffffff';
}

/** First family of a CSS font stack when it is a plain name (`Open Sans, sans-serif` → `Open Sans`). */
function emailFontName(value: string | null | undefined): string | null {
  const first = value?.split(',')[0]?.replace(/["']/g, '').trim() ?? '';
  return SAFE_FONT_NAME.test(first) ? first : null;
}

const header = `
    <mj-section background-color="#ffffff" padding="24px 24px 8px">
      <mj-column>
        <mj-image src="{{store.logo_url}}" alt="{{store.name}}" width="160px" align="center" padding="0"></mj-image>
      </mj-column>
    </mj-section>`;

const footer = `
    <mj-section background-color="#f4f4f5" padding="24px">
      <mj-column>
        <mj-text align="center" font-size="12px" line-height="20px" color="#6b7280">
          <strong>{{store.name}}</strong><br>{{store.address}}<br>{{store.phone}} · {{store.email}}<br><a href="{{store.url}}" style="color:#6b7280;">{{store.url}}</a>
        </mj-text>
      </mj-column>
    </mj-section>`;

const text = (content: string, extra = '') =>
  `<mj-text font-size="15px" line-height="24px" color="#333333" padding="8px 24px" ${extra}>${content}</mj-text>`;

/**
 * The base templates with the store's branding. Without a valid color they
 * use the fallback green; without a font they keep the designer's default.
 */
export function buildEmailBaseTemplates(brand: EmailBrand = {}): readonly EmailBaseTemplate[] {
  const BRAND = normalizeEmailColor(brand.color) ?? DEFAULT_EMAIL_BRAND_COLOR;
  const BRAND_TINT = tint(BRAND, 0.9);
  const BRAND_TEXT = readableOn(BRAND);
  const fontName = emailFontName(brand.fontFamily);
  const fontFamily = fontName ? `${fontName}, ${SAFE_FALLBACK_FONTS}` : null;

  const button = (label: string, href: string) => `
    <mj-button href="${href}" background-color="${BRAND}" color="${BRAND_TEXT}" border-radius="6px" font-size="15px" font-weight="bold" padding="16px 24px">${label}</mj-button>`;

  /** Puts the store's font on every text and button of the document. */
  const withFont = (mjml: string) =>
    fontFamily ? mjml.replace(/<mj-(text|button)(\s)/g, `<mj-$1 font-family="${fontFamily}"$2`) : mjml;

  function document(body: string): string {
    return withFont(`<mjml>
  <mj-body background-color="#f4f4f5" width="600px">${header}${body}${footer}
  </mj-body>
</mjml>`);
  }

  return [
    {
      id: 'blank',
      name: 'En blanco',
      description: 'Encabezado con logo, un texto y el pie con los datos del negocio.',
      icon: 'file-text',
      subject: '{{customer.first_name|Hola}}, tenemos algo para ti',
      mjml: document(`
      <mj-section background-color="#ffffff" padding="8px 0 24px">
        <mj-column>
          ${text('Hola {{customer.first_name|amigo}},')}
          ${text('Escribe aquí tu mensaje. Arrastra bloques desde el panel para agregar imágenes, botones y columnas.')}
        </mj-column>
      </mj-section>`),
    },
    {
      id: 'promotion',
      name: 'Promoción con cupón',
      description: 'Anuncia un descuento con su código, vigencia y botón de compra.',
      icon: 'tag',
      subject: '{{customer.first_name|Hola}}, {{promotion.discount}} de descuento para ti',
      mjml: document(`
      <mj-section background-color="#ffffff" padding="16px 0">
        <mj-column>
          <mj-text align="center" font-size="26px" line-height="34px" font-weight="bold" color="#111827" padding="8px 24px">{{promotion.name}}</mj-text>
          ${text('Hola {{customer.first_name|amigo}}, disfruta {{promotion.discount}} de descuento en tu próxima compra.', 'align="center"')}
          <mj-text align="center" font-size="28px" line-height="36px" font-weight="bold" letter-spacing="4px" color="${BRAND}" background-color="${BRAND_TINT}" padding="16px 24px" container-background-color="#ffffff">{{promotion.code}}</mj-text>
          ${text('Válido hasta el {{promotion.valid_until}}.', 'align="center" color="#6b7280" font-size="13px"')}
          ${button('Usar mi cupón', '{{promotion.url}}')}
        </mj-column>
      </mj-section>`),
    },
    {
      id: 'welcome',
      name: 'Bienvenida',
      description: 'Saluda a un cliente nuevo e invítalo a conocer la tienda.',
      icon: 'users',
      subject: 'Te damos la bienvenida a {{store.name}}',
      mjml: document(`
      <mj-section background-color="#ffffff" padding="16px 0 24px">
        <mj-column>
          <mj-text align="center" font-size="26px" line-height="34px" font-weight="bold" color="#111827" padding="8px 24px">¡Bienvenido, {{customer.first_name|amigo}}!</mj-text>
          ${text('Gracias por unirte a {{store.name}}. Aquí encontrarás nuestros productos, promociones y novedades.', 'align="center"')}
          ${text('Si necesitas ayuda, escríbenos a {{store.email}} o llámanos al {{store.phone}}.', 'align="center" color="#6b7280" font-size="14px"')}
          ${button('Conocer la tienda', '{{store.url}}')}
        </mj-column>
      </mj-section>`),
    },
    {
      id: 'newsletter',
      name: 'Novedades con dos columnas',
      description: 'Boletín con dos columnas de productos con imagen, nombre y precio.',
      icon: 'columns-2',
      subject: 'Novedades de {{store.name}} para ti',
      mjml: document(`
      <mj-section background-color="#ffffff" padding="8px 0 0">
        <mj-column>
          <mj-text align="center" font-size="24px" line-height="32px" font-weight="bold" color="#111827" padding="8px 24px">Novedades de este mes</mj-text>
          ${text('Hola {{customer.first_name|amigo}}, mira lo último que preparamos para ti.', 'align="center"')}
        </mj-column>
      </mj-section>
      <mj-section background-color="#ffffff" padding="8px 16px">
        <mj-column>
          <mj-image src="{{product.image_url}}" alt="{{product.name}}" padding="8px"></mj-image>
          <mj-text align="center" font-size="15px" font-weight="bold" color="#111827" padding="4px 8px">{{product.name}}</mj-text>
          <mj-text align="center" font-size="14px" color="${BRAND}" padding="0 8px 8px">{{product.price}}</mj-text>
          <mj-button href="{{product.url}}" background-color="${BRAND}" color="#ffffff" border-radius="6px" font-size="14px" padding="4px 8px 16px">Ver producto</mj-button>
        </mj-column>
        <mj-column>
          <mj-image src="{{product.image_url}}" alt="{{product.name}}" padding="8px"></mj-image>
          <mj-text align="center" font-size="15px" font-weight="bold" color="#111827" padding="4px 8px">{{product.name}}</mj-text>
          <mj-text align="center" font-size="14px" color="${BRAND}" padding="0 8px 8px">{{product.price}}</mj-text>
          <mj-button href="{{product.url}}" background-color="${BRAND}" color="#ffffff" border-radius="6px" font-size="14px" padding="4px 8px 16px">Ver producto</mj-button>
        </mj-column>
      </mj-section>
      <mj-section background-color="#ffffff" padding="0 0 16px">
        <mj-column>${button('Ver toda la tienda', '{{store.url}}')}
        </mj-column>
      </mj-section>`),
    },
    {
      id: 'order-confirmation',
      name: 'Confirmación de compra',
      description: 'Resumen de la orden con número, fecha, productos y total.',
      icon: 'shopping-cart',
      subject: 'Recibimos tu orden {{order.number}}',
      mjml: document(`
      <mj-section background-color="#ffffff" padding="16px 0">
        <mj-column>
          <mj-text align="center" font-size="24px" line-height="32px" font-weight="bold" color="#111827" padding="8px 24px">¡Gracias por tu compra, {{customer.first_name|amigo}}!</mj-text>
          ${text('Recibimos tu orden y la estamos preparando.', 'align="center"')}
          <mj-divider border-width="1px" border-color="#e5e7eb" padding="8px 24px"></mj-divider>
          <mj-text font-size="14px" line-height="24px" color="#333333" padding="8px 24px"><strong>Orden:</strong> {{order.number}}<br><strong>Fecha:</strong> {{order.date}}<br><strong>Estado:</strong> {{order.status}}<br><strong>Productos ({{order.items_count}}):</strong> {{order.items_summary}}</mj-text>
          <mj-divider border-width="1px" border-color="#e5e7eb" padding="8px 24px"></mj-divider>
          <mj-text align="right" font-size="18px" font-weight="bold" color="#111827" padding="8px 24px">Total: {{order.total}}</mj-text>
          ${button('Ver mi orden', '{{order.url}}')}
        </mj-column>
      </mj-section>`),
    },
    {
      id: 'invoice',
      name: 'Comprobante de compra',
      description: 'Comprobante de la compra con número, fecha, productos, forma de pago, saldo y total.',
      icon: 'receipt',
      subject: 'Tu comprobante de la orden {{order.number}}',
      mjml: document(`
      <mj-section background-color="#ffffff" padding="16px 0">
        <mj-column>
          <mj-text font-size="22px" line-height="30px" font-weight="bold" color="#111827" padding="8px 24px">Comprobante de tu compra</mj-text>
          ${text('Hola {{customer.full_name|cliente}}, este es el comprobante de tu compra en {{store.name}}.')}
          <mj-divider border-width="1px" border-color="#e5e7eb" padding="8px 24px"></mj-divider>
          <mj-text font-size="14px" line-height="24px" color="#333333" padding="8px 24px"><strong>Orden:</strong> {{order.number}}<br><strong>Fecha:</strong> {{order.date}}<br><strong>Cliente:</strong> {{customer.full_name}} · {{customer.document_number}}<br><strong>Productos ({{order.items_count}}):</strong> {{order.items_summary}}<br><strong>Forma de pago:</strong> {{order.payment_method}}<br><strong>Saldo pendiente:</strong> {{order.balance_due}}</mj-text>
          <mj-divider border-width="1px" border-color="#e5e7eb" padding="8px 24px"></mj-divider>
          <mj-text align="right" font-size="18px" font-weight="bold" color="#111827" padding="8px 24px">Total: {{order.total}}</mj-text>
          ${button('Ver mi orden', '{{order.url}}')}
        </mj-column>
      </mj-section>`),
    },
    {
      id: 'booking-reminder',
      name: 'Recordatorio de reserva',
      description: 'Recuerda al cliente el servicio, la fecha, la hora, la duración y el lugar de su reserva.',
      icon: 'calendar',
      subject: 'Recordatorio: {{booking.service}} el {{booking.date}}',
      mjml: document(`
      <mj-section background-color="#ffffff" padding="16px 0">
        <mj-column>
          <mj-text align="center" font-size="24px" line-height="32px" font-weight="bold" color="#111827" padding="8px 24px">Te esperamos, {{customer.first_name|amigo}}</mj-text>
          ${text('Este es un recordatorio de tu reserva.', 'align="center"')}
          <mj-text font-size="15px" line-height="26px" color="#333333" background-color="#f9fafb" padding="16px 24px" container-background-color="#ffffff"><strong>Servicio:</strong> {{booking.service}}<br><strong>Fecha:</strong> {{booking.date}}<br><strong>Hora:</strong> {{booking.time}}<br><strong>Duración:</strong> {{booking.duration}}<br><strong>Lugar:</strong> {{booking.location}}<br><strong>Atiende:</strong> {{booking.provider}}<br><strong>Reserva:</strong> {{booking.number}}</mj-text>
          ${button('Reprogramar o cancelar', '{{booking.manage_url}}')}
          ${text('Si no puedes asistir, avísanos al {{store.phone}} para reprogramar.', 'align="center" color="#6b7280" font-size="14px"')}
        </mj-column>
      </mj-section>`),
    },
  ];
}

/** The bases with the fallback branding (stores without appearance settings and the specs). */
export const EMAIL_BASE_TEMPLATES: readonly EmailBaseTemplate[] = buildEmailBaseTemplates();


