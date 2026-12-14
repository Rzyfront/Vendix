import {
  DEFAULT_EMAIL_BRAND_COLOR,
  normalizeEmailColor,
  readableOn,
  tint,
} from './email-base-templates';

/** Neutral placeholder for new images (replaced on double click). */
export const IMAGE_PLACEHOLDER =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="552" height="240"><rect width="552" height="240" fill="#e5e7eb"/><text x="276" y="125" font-family="Arial" font-size="16" fill="#6b7280" text-anchor="middle">Doble clic para elegir una imagen</text></svg>',
  );

/** Canvas-only picture of an image whose source is a variable: `{{…}}` is filled when the email is sent. */
function variableImagePlaceholder(label: string): string {
  return (
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="552" height="240"><rect width="552" height="240" fill="#e5e7eb"/><text x="276" y="118" font-family="Arial" font-size="16" fill="#6b7280" text-anchor="middle">${label}</text><text x="276" y="142" font-family="Arial" font-size="13" fill="#6b7280" text-anchor="middle">Se completa al enviar el correo</text></svg>`,
    )
  );
}

/** Placeholder of the store logo in the canvas when the store has none yet. */
export const LOGO_VARIABLE_PLACEHOLDER = variableImagePlaceholder('Logo de tu tienda');
/** Placeholder of any other variable image (e.g. `{{product.image_url}}`). */
export const VARIABLE_IMAGE_PLACEHOLDER = variableImagePlaceholder('Imagen de la variable');

const SAFE_IMAGE_URL = /^(https?:\/\/|data:image\/)/i;

/**
 * What the canvas shows for an image source (r2 H3): `null` when the source
 * is a real image; for `{{store.logo_url}}` the store logo (or its
 * placeholder), for any other variable a placeholder. Only the canvas changes:
 * the MJML keeps the variable, which the backend fills on send.
 */
export function canvasImageSrc(src: string | null | undefined, logoUrl?: string | null): string | null {
  if (!src?.includes('{{')) return null;
  if (/\{\{\s*store\.logo_url\s*\}\}/.test(src)) {
    return logoUrl && SAFE_IMAGE_URL.test(logoUrl) ? logoUrl : LOGO_VARIABLE_PLACEHOLDER;
  }
  return VARIABLE_IMAGE_PLACEHOLDER;
}

/**
 * Where a block can go: `section` blocks are whole rows of the email
 * (`<mj-section>`), `content` blocks live inside a column. Added from the
 * «Agregar bloque» menu at the level of the email, a content block is
 * wrapped in its own row (`wrapDesignerBlock`).
 */
export type DesignerBlockLevel = 'section' | 'content';

export interface DesignerBlock {
  id: string;
  label: string;
  /** One line for the «Agregar bloque» menu and the tooltip of the palette. */
  description: string;
  icon: string;
  category: string;
  level: DesignerBlockLevel;
  content: string;
}

/** Store branding the palette takes: both optional (D94, QUI-1222 S9). */
export interface DesignerBrand {
  color?: string | null;
  fontFamily?: string | null;
}

const SAFE_FONT_NAME = /^[A-Za-z0-9][A-Za-z0-9 \-]{0,40}$/;
const SAFE_FALLBACK_FONTS = 'Arial, Helvetica, sans-serif';

/** `Open Sans, sans-serif` → `Open Sans, Arial, Helvetica, sans-serif`; null for anything else. */
export function designerFontStack(value: string | null | undefined): string | null {
  const first = value?.split(',')[0]?.replace(/["']/g, '').trim() ?? '';
  return SAFE_FONT_NAME.test(first) ? `${first}, ${SAFE_FALLBACK_FONTS}` : null;
}

/** A content block added at the level of the email gets its own white row. */
export function wrapDesignerBlock(block: Pick<DesignerBlock, 'level' | 'content'>): string {
  return block.level === 'section'
    ? block.content
    : `<mj-section background-color="#ffffff" padding="8px 24px"><mj-column>${block.content}</mj-column></mj-section>`;
}

type MjAttributes = Record<string, string>;

/**
 * A text of the palette (`vx-text`): store font, 15/24 px, dark grey. Shared
 * by the palette and the text the variable menu creates without a selected
 * block (r2 H4).
 */
export function designerText(content: string, fontFamily?: string | null, overrides: MjAttributes = {}): string {
  const font = designerFontStack(fontFamily);
  return `<mj-text${attrs({
    ...(font ? { 'font-family': font } : {}),
    'font-size': '15px',
    'line-height': '24px',
    color: '#333333',
    ...overrides,
  })}>${content}</mj-text>`;
}

/** `{ align: 'center' }` → ` align="center"`, one entry per name. */
function attrs(values: MjAttributes): string {
  return Object.entries(values)
    .map(([name, value]) => ` ${name}="${value}"`)
    .join('');
}

/**
 * Palette of the designer (QUI-1131, QUI-1222 S5): MJML blocks labelled in
 * plain Spanish. As the base templates (`buildEmailBaseTemplates`), the
 * button, the separator, the product, the coupon and the footer take the
 * store's primary color, and every text and button its font; without a
 * valid color they use the fallback green.
 */
export function buildDesignerBlocks(brandInput?: string | null | DesignerBrand): readonly DesignerBlock[] {
  const brandOptions: DesignerBrand =
    typeof brandInput === 'object' && brandInput !== null ? brandInput : { color: brandInput };
  const brand = normalizeEmailColor(brandOptions.color) ?? DEFAULT_EMAIL_BRAND_COLOR;
  const brandText = readableOn(brand);
  const brandSoft = tint(brand, 0.9);
  const brandLine = tint(brand, 0.6);
  const font = designerFontStack(brandOptions.fontFamily);
  const fontAttrs: MjAttributes = font ? { 'font-family': font } : {};
  const fontAttr = attrs(fontAttrs);

  // Defaults and overrides are merged by name and written once: with a
  // repeated attribute the HTML parser of GrapesJS keeps the first one, so the
  // block's own color or size would be lost (r1 H2).
  const text = (content: string, overrides: MjAttributes = {}) =>
    designerText(content, brandOptions.fontFamily, overrides);
  const button = (label: string, href: string, overrides: MjAttributes = {}) =>
    `<mj-button${attrs({
      ...fontAttrs,
      href,
      'background-color': brand,
      color: brandText,
      'border-radius': '6px',
      'font-size': '15px',
      'font-weight': 'bold',
      ...overrides,
    })}>${label}</mj-button>`;

  return [
    {
      id: 'vx-header',
      label: 'Encabezado con logo',
      description: 'El logo de tu tienda centrado, arriba del correo.',
      icon: 'panel-top',
      category: 'Tienda',
      level: 'section',
      content:
        '<mj-section background-color="#ffffff" padding="24px 24px 8px"><mj-column><mj-image src="{{store.logo_url}}" alt="Logo de {{store.name}}" width="160px" align="center" padding="0"></mj-image></mj-column></mj-section>',
    },
    {
      id: 'vx-text',
      label: 'Texto',
      description: 'Un párrafo para escribir tu mensaje.',
      icon: 'type',
      category: 'Contenido',
      level: 'content',
      content: text('Escribe aquí tu mensaje, {{customer.first_name|amigo}}.'),
    },
    {
      id: 'vx-image',
      label: 'Imagen',
      description: 'Una foto o un banner; doble clic para elegirla.',
      icon: 'image',
      category: 'Contenido',
      level: 'content',
      content: `<mj-image src="${IMAGE_PLACEHOLDER}" alt="Describe la imagen" padding="8px 24px"></mj-image>`,
    },
    {
      id: 'vx-button',
      label: 'Botón',
      description: 'Un botón con enlace, con el color de tu marca.',
      icon: 'mouse-pointer-click',
      category: 'Contenido',
      level: 'content',
      content: button('Ver más', '{{store.url}}'),
    },
    {
      id: 'vx-divider',
      label: 'Separador',
      description: 'Una línea para separar partes del correo.',
      icon: 'minus',
      category: 'Contenido',
      level: 'content',
      content: `<mj-divider border-width="1px" border-color="${brandLine}" padding="8px 24px"></mj-divider>`,
    },
    {
      id: 'vx-spacer',
      label: 'Espacio',
      description: 'Espacio en blanco entre dos bloques.',
      icon: 'move-vertical',
      category: 'Contenido',
      level: 'content',
      content: '<mj-spacer height="24px"></mj-spacer>',
    },
    {
      id: 'vx-2-columns',
      label: '2 columnas',
      description: 'Dos columnas de texto lado a lado.',
      icon: 'columns-2',
      category: 'Columnas',
      level: 'section',
      content: `<mj-section background-color="#ffffff" padding="16px 24px"><mj-column>${text('Columna 1')}</mj-column><mj-column>${text('Columna 2')}</mj-column></mj-section>`,
    },
    {
      id: 'vx-3-columns',
      label: '3 columnas',
      description: 'Tres columnas de texto lado a lado.',
      icon: 'columns',
      category: 'Columnas',
      level: 'section',
      content: `<mj-section background-color="#ffffff" padding="16px 24px"><mj-column>${text('Columna 1')}</mj-column><mj-column>${text('Columna 2')}</mj-column><mj-column>${text('Columna 3')}</mj-column></mj-section>`,
    },
    {
      id: 'vx-product',
      label: 'Producto',
      description: 'Foto, nombre, precio y botón de un producto.',
      icon: 'package',
      category: 'Tienda',
      level: 'section',
      content: `<mj-section background-color="#ffffff" padding="16px 24px"><mj-column><mj-image src="{{product.image_url}}" alt="{{product.name}}" width="280px" padding="8px 0"></mj-image>${text('<strong>{{product.name}}</strong>', { align: 'center', padding: '4px 0' })}${text('{{product.price}}', { align: 'center', color: brand, padding: '0 0 8px' })}${button('Ver producto', '{{product.url}}', { padding: '4px 0 8px' })}</mj-column></mj-section>`,
    },
    {
      id: 'vx-coupon',
      label: 'Cupón',
      description: 'El código del cupón destacado, su descuento y vigencia.',
      icon: 'ticket',
      category: 'Tienda',
      level: 'section',
      content: `<mj-section background-color="#ffffff" padding="16px 24px"><mj-column>${text('{{promotion.discount}} de descuento con el código', { align: 'center' })}<mj-text${fontAttr} align="center" font-size="28px" line-height="36px" font-weight="bold" letter-spacing="4px" color="${brand}" container-background-color="${brandSoft}" padding="16px 24px">{{promotion.code}}</mj-text>${text('Válido hasta el {{promotion.valid_until}}.', { align: 'center', color: '#4b5563', 'font-size': '13px' })}${button('Usar mi cupón', '{{promotion.url}}', { padding: '8px 0' })}</mj-column></mj-section>`,
    },
    {
      id: 'vx-footer',
      label: 'Pie con datos de la tienda',
      description: 'Nombre, dirección, contacto y enlace de tu tienda. En campañas se agrega el enlace para darse de baja.',
      icon: 'panel-bottom',
      category: 'Tienda',
      level: 'section',
      content: `<mj-section background-color="${brandSoft}" padding="24px"><mj-column>${text('<strong>{{store.name}}</strong><br>{{store.address}}<br>{{store.phone}} · {{store.email}}<br><a href="{{store.url}}" style="color:#374151;">{{store.url}}</a>', { align: 'center', 'font-size': '12px', 'line-height': '20px', color: '#374151' })}${text('Recibes este correo porque eres cliente de {{store.name}}.', { align: 'center', 'font-size': '11px', 'line-height': '18px', color: '#4b5563', padding: '8px 0 0' })}</mj-column></mj-section>`,
    },
    {
      id: 'vx-social',
      label: 'Redes sociales',
      description: 'Íconos con enlace a tu Facebook e Instagram.',
      icon: 'share-2',
      category: 'Tienda',
      level: 'content',
      content:
        '<mj-social font-size="13px" icon-size="28px" mode="horizontal" padding="8px 24px"><mj-social-element name="facebook" href="{{store.facebook}}"></mj-social-element><mj-social-element name="instagram" href="{{store.instagram}}"></mj-social-element></mj-social>',
    },
  ];
}
