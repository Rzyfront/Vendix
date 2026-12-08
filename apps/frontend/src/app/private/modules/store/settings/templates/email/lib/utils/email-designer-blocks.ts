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

export interface DesignerBlock {
  id: string;
  label: string;
  icon: string;
  category: string;
  content: string;
}

const COLUMN_TEXT = (text: string) =>
  `<mj-text font-size="15px" line-height="24px" color="#333333">${text}</mj-text>`;

/**
 * Palette of the designer: MJML components labelled in Spanish. As the base
 * templates (`buildEmailBaseTemplates`), the button, the divider and the
 * footer take the store's primary color (r5 H18); without a valid one they
 * use the fallback green.
 */
export function buildDesignerBlocks(brandColor?: string | null): readonly DesignerBlock[] {
  const brand = normalizeEmailColor(brandColor) ?? DEFAULT_EMAIL_BRAND_COLOR;
  const brandText = readableOn(brand);
  const brandSoft = tint(brand, 0.9);
  const brandLine = tint(brand, 0.6);

  return [
    {
      id: 'vx-section',
      label: 'Sección',
      icon: 'layout-template',
      category: 'Estructura',
      content:
        '<mj-section background-color="#ffffff" padding="16px 24px"><mj-column></mj-column></mj-section>',
    },
    {
      id: 'vx-1-column',
      label: '1 columna',
      icon: 'square',
      category: 'Estructura',
      content: `<mj-section background-color="#ffffff" padding="16px 24px"><mj-column>${COLUMN_TEXT('Escribe aquí tu texto.')}</mj-column></mj-section>`,
    },
    {
      id: 'vx-2-columns',
      label: '2 columnas',
      icon: 'columns-2',
      category: 'Estructura',
      content: `<mj-section background-color="#ffffff" padding="16px 24px"><mj-column>${COLUMN_TEXT('Columna 1')}</mj-column><mj-column>${COLUMN_TEXT('Columna 2')}</mj-column></mj-section>`,
    },
    {
      id: 'vx-3-columns',
      label: '3 columnas',
      icon: 'columns',
      category: 'Estructura',
      content: `<mj-section background-color="#ffffff" padding="16px 24px"><mj-column>${COLUMN_TEXT('Columna 1')}</mj-column><mj-column>${COLUMN_TEXT('Columna 2')}</mj-column><mj-column>${COLUMN_TEXT('Columna 3')}</mj-column></mj-section>`,
    },
    {
      id: 'vx-text',
      label: 'Texto',
      icon: 'type',
      category: 'Contenido',
      content:
        '<mj-text font-size="15px" line-height="24px" color="#333333">Escribe aquí tu mensaje, {{customer.first_name|amigo}}.</mj-text>',
    },
    {
      id: 'vx-image',
      label: 'Imagen',
      icon: 'image',
      category: 'Contenido',
      content: `<mj-image src="${IMAGE_PLACEHOLDER}" alt="Imagen" padding="8px 24px"></mj-image>`,
    },
    {
      id: 'vx-button',
      label: 'Botón',
      icon: 'mouse-pointer-click',
      category: 'Contenido',
      content: `<mj-button href="{{store.url}}" background-color="${brand}" color="${brandText}" border-radius="6px" font-size="15px" font-weight="bold">Ver más</mj-button>`,
    },
    {
      id: 'vx-divider',
      label: 'Divisor',
      icon: 'minus',
      category: 'Contenido',
      content: `<mj-divider border-width="1px" border-color="${brandLine}" padding="8px 24px"></mj-divider>`,
    },
    {
      id: 'vx-spacer',
      label: 'Espaciador',
      icon: 'move-vertical',
      category: 'Contenido',
      content: '<mj-spacer height="24px"></mj-spacer>',
    },
    {
      id: 'vx-social',
      label: 'Redes sociales',
      icon: 'share-2',
      category: 'Contenido',
      content:
        '<mj-social font-size="13px" icon-size="28px" mode="horizontal" padding="8px 24px"><mj-social-element name="facebook" href="{{store.facebook}}"></mj-social-element><mj-social-element name="instagram" href="{{store.instagram}}"></mj-social-element></mj-social>',
    },
    {
      id: 'vx-header',
      label: 'Encabezado con logo',
      icon: 'panel-top',
      category: 'Negocio',
      content:
        '<mj-section background-color="#ffffff" padding="24px 24px 8px"><mj-column><mj-image src="{{store.logo_url}}" alt="{{store.name}}" width="160px" align="center" padding="0"></mj-image></mj-column></mj-section>',
    },
    {
      id: 'vx-footer',
      label: 'Pie con datos del negocio',
      icon: 'panel-bottom',
      category: 'Negocio',
      content: `<mj-section background-color="${brandSoft}" padding="24px"><mj-column><mj-text align="center" font-size="12px" line-height="20px" color="#4b5563"><strong>{{store.name}}</strong><br>{{store.address}}<br>{{store.phone}} · {{store.email}}<br><a href="{{store.url}}" style="color:#4b5563;">{{store.url}}</a></mj-text></mj-column></mj-section>`,
    },
  ];
}
