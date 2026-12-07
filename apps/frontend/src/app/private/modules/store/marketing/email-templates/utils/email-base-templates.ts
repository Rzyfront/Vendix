/**
 * QUI-1131 · Base templates of the visual email designer.
 *
 * Every template is a complete MJML document written for Vendix (no third
 * party template code). They only use catalog tokens (`{{group.key}}`) and
 * close with the business footer, so any store can send them as they are.
 * MJML compiles them to tables with inline styles for Outlook, Gmail and
 * mobile clients. Elements use explicit closing tags so the designer parser
 * reads them the same way MJML does.
 */

import type { IconName } from '../../../../../../shared/components/icon/icons.registry';

export interface EmailBaseTemplate {
  id: string;
  name: string;
  description: string;
  icon: IconName;
  subject: string;
  mjml: string;
}

const BRAND = '#1e8e4e';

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

const button = (label: string, href: string) => `
    <mj-button href="${href}" background-color="${BRAND}" color="#ffffff" border-radius="6px" font-size="15px" font-weight="bold" padding="16px 24px">${label}</mj-button>`;

function document(body: string): string {
  return `<mjml>
  <mj-body background-color="#f4f4f5" width="600px">${header}${body}${footer}
  </mj-body>
</mjml>`;
}

const text = (content: string, extra = '') =>
  `<mj-text font-size="15px" line-height="24px" color="#333333" padding="8px 24px" ${extra}>${content}</mj-text>`;

export const EMAIL_BASE_TEMPLATES: readonly EmailBaseTemplate[] = [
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
        <mj-text align="center" font-size="28px" line-height="36px" font-weight="bold" letter-spacing="4px" color="${BRAND}" background-color="#ecfdf5" padding="16px 24px" container-background-color="#ffffff">{{promotion.code}}</mj-text>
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

/** Tokens (`{{group.key}}` or `{{group.key|fallback}}`) used by a template. */
export function tokensOf(source: string): string[] {
  const keys = new Set<string>();
  for (const match of source.matchAll(/\{\{\s*([a-z_]+\.[a-z_]+)\s*(?:\|[^}]*)?\}\}/gi)) {
    keys.add(match[1].toLowerCase());
  }
  return [...keys];
}
