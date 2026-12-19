import {
  appHeroFieldsFor,
  APP_PAGE_BLOCKS,
  APP_THEME_FIELDS,
  AppPageDocument,
  FieldSpec,
  FieldsSpec,
  MAX_APP_PAGE_BLOCKS,
  SINGLE_APP_PAGE_BLOCKS,
} from '../shared/app-page.contract';
import { appSections } from '../shared/app-sections.registry';
import type { CrmLandingDocument } from '../../crm/crm-blocks.contract';
import {
  LANDING_BLOCK_FIELDS,
  LANDING_LINK_PROPS,
  LANDING_STEP_PROPS,
  LANDING_THEME_FIELDS,
} from './vex-design.landing';
import { listPresetsForApp } from './vex-design.presets';
import type {
  DesignChatAppKind,
  VexDesignCatalogItem,
  VexDesignGalleryMediaSummary,
  VexDesignStoreContext,
  VexDesignUploadedMedia,
} from './vex-design.types';

/** Etiquetas legibles en español para los tipos de bloque del catálogo. */
export const BLOCK_TYPE_LABELS: Readonly<Record<string, string>> = {
  hero: 'Portada',
  benefits: 'Beneficios',
  highlights: 'Destacados',
  how_it_works: 'Cómo funciona',
  specifications: 'Ficha técnica',
  gallery: 'Galería',
  testimonials: 'Testimonios',
  complements: 'Complementos',
  products: 'Productos',
  shipping_warranty: 'Envío y garantía',
  faq: 'Preguntas frecuentes',
  cta: 'Llamado a la acción',
  services: 'Servicios',
  team: 'Equipo',
  policies: 'Políticas',
  search: 'Buscador',
  stay_detail: 'Detalle de estadía',
  amenities: 'Comodidades',
  location: 'Ubicación',
  checkin_info: 'Check-in en línea',
  video: 'Video',
  apps: 'Apps publicadas',
  // `contact` is the store contact card in store_home; the landing names it
  // «Formulario de contacto» through `LANDING_BLOCK_LABELS`.
  contact: 'Contacto',
  // Landing (QUI-1091 Fase B): `hero`, `testimonials` y `faq` ya existen arriba.
  about: 'Sobre el negocio',
  features: 'Beneficios del negocio',
  store_gallery: 'Galería del local',
  products_grid: 'Productos destacados',
  promo_banner: 'Banner promocional',
  location_hours: 'Ubicación y horarios',
  footer_cta: 'Llamado final',
};

export const APP_KIND_LABELS: Readonly<Record<DesignChatAppKind, string>> = {
  product_page: 'Product page',
  service_page: 'Service page',
  booking: 'Booking (Reservas)',
  store_home: 'Store home (Tienda en línea)',
  landing: 'Landing page',
};

export const THEME_TOKEN_LABELS: Readonly<Record<string, string>> = {
  primary_color: 'color principal',
  secondary_color: 'color secundario',
  surface_color: 'color de fondo',
  text_color: 'color de texto',
  accent_color: 'color de acento',
  border_color: 'color de bordes',
  heading_font: 'tipografía de títulos',
  body_font: 'tipografía de texto',
  radius: 'bordes redondeados',
  density: 'densidad',
  button_style: 'estilo de botones',
  image_style: 'estilo de imágenes',
  content_width: 'ancho del contenido',
  base_font_size: 'tamaño de letra',
  heading_scale: 'escala de títulos',
  section_gap: 'espacio entre secciones',
  card_style: 'estilo de tarjetas',
  shadow: 'sombra',
  image_ratio: 'proporción de imágenes',
  image_overlay: 'velo de imágenes',
  hero_height: 'altura de portada',
};

/** Describe brevemente un campo del contrato para el contexto del modelo. */
function describeField(name: string, spec: FieldSpec): string {
  switch (spec.kind) {
    case 'enum':
      return `${name}(${spec.values.join('|')})`;
    case 'color':
      return `${name}(#RRGGBB)`;
    case 'bool':
      return `${name}(bool)`;
    case 'int':
      return LANDING_STEP_PROPS[name]
        ? `${name}(${spec.min}..${spec.max} de ${LANDING_STEP_PROPS[name]} en ${LANDING_STEP_PROPS[name]})`
        : `${name}(${spec.min}..${spec.max})`;
    case 'url':
      // Enlaces (no imágenes): se escriben con set_block_prop.
      if (
        name === 'video_url' ||
        name === 'link_url' ||
        LANDING_LINK_PROPS.has(name)
      ) {
        return `${name}(enlace https)`;
      }
      return `${name}(media_via_set_block_media)`;
    case 'url_list':
      return `${name}(media_list_via_set_block_media,max:${spec.max})`;
    case 'text':
      return `${name}(texto<= ${spec.max})`;
    case 'text_list':
      return `${name}(lista_texto,max:${spec.max})`;
    case 'id_list':
      return `${name}(lista_ids,max:${spec.max})`;
    case 'conditions':
      return `${name}(${spec.keys.join(',')})`;
    case 'list':
      return `${name}(lista[${Object.keys(spec.item).join(',')}],max:${spec.max})`;
  }
}

function summarizeFieldsSpec(spec: FieldsSpec): string {
  return Object.entries(spec)
    .map(([key, field]) => describeField(key, field))
    .join(', ');
}

/**
 * Construye el contexto estructurado que el servidor inyecta en los turnos del
 * chat de diseño de apps: app abierta, borrador actual, catálogo cerrado de
 * bloques/props, tokens de tema, presets por industria y fotos de la galería.
 */
export function buildDesignChatPromptContext(params: {
  appKind: DesignChatAppKind;
  draft: AppPageDocument;
  galleryImages: VexDesignGalleryMediaSummary[];
  storeContext?: VexDesignStoreContext | null;
  uploadedMedia?: VexDesignUploadedMedia[];
}): string {
  const { appKind, draft, galleryImages, storeContext, uploadedMedia } = params;
  if (appKind === 'landing') {
    return buildLandingPromptContext({
      // La landing viaja tipada como `AppPageDocument` (ver `vex-design.types.ts`).
      draft: draft as unknown as CrmLandingDocument,
      galleryImages,
      storeContext,
      uploadedMedia,
    });
  }
  const catalog = APP_PAGE_BLOCKS[appKind];
  const singleBlocks = SINGLE_APP_PAGE_BLOCKS[appKind];
  const presets = listPresetsForApp(appKind);

  const blockCatalogLines = Object.entries(catalog).map(([type, spec]) => {
    const label = BLOCK_TYPE_LABELS[type] ?? type;
    const singleTag = singleBlocks.includes(type) ? ' [único]' : '';
    return `- ${type} (${label}${singleTag}): ${summarizeFieldsSpec(spec)}`;
  });

  const themeLine = summarizeFieldsSpec(APP_THEME_FIELDS);
  const heroLine = summarizeFieldsSpec(appHeroFieldsFor(appKind));

  const presetLines = presets.map(
    (p) => `- ${p.id}: ${p.name} (${p.industry}) — ${p.description}`,
  );

  const galleryLines =
    galleryImages.length > 0
      ? galleryImages.map(
          (img) =>
            `- media_id=${img.id}${img.alt ? ` ("${img.alt}")` : ''}${img.app_kind ? ` [${img.app_kind}]` : ''}`,
        )
      : ['- (sin fotos en la galería todavía)'];

  const draftSummary = {
    theme: draft.theme ?? {},
    hero: draft.hero ?? {},
    blocks: draft.blocks.map((b) => ({
      id: b.id,
      type: b.type,
      enabled: b.enabled,
      props: b.props,
    })),
  };

  return [
    `[CONTEXTO DEL EDITOR DE APPS — ${APP_KIND_LABELS[appKind]} (${appKind})]`,
    'REGLAS ESTRICTAS:',
    '1. NUNCA generes HTML ni CSS libre. Solo puedes modificar el borrador usando las herramientas acotadas `vex_design_read`, `vex_design_patch` y `vex_design_discard`.',
    '2. Aplica UNA operación por llamada a `vex_design_patch`. Si la persona pide varios cambios (ej. foto de galería + fondo oscuro), haz llamadas sucesivas de una operación cada una.',
    '3. Nunca inventes props ni tipos de bloque que no estén en el catálogo de abajo.',
    '4. Para poner imágenes usa SIEMPRE `set_block_media` con un `media_id` real de la galería de la tienda. NUNCA inventes ni pegues URLs externas.',
    '4b. Video: bloque `video` con `video_url` = enlace https de YouTube o Vimeo (se escribe con set_block_prop; no es una imagen). Carrusel: bloque `gallery` con `variant: "carousel"`. Referencias con enlace a una publicación: items de `testimonials` con `link_url` (enlace https, "Ver publicación"; se escribe con set_block_prop sobre `items`). Disponibilidad de `video` solo en las apps cuyo catálogo lo lista abajo.',
    '4c. Logo/marca de la PÁGINA pública: op="set_brand" con `logo_media_id` (media_id de la galería), `primary_color` y/o `secondary_color` (#RRGGBB). Cambia el logo de la página pública, NO el del panel ni los Ajustes de la tienda.',
    '4d. Logo de la TIENDA EN LÍNEA (el que ven los visitantes en el inicio de la tienda): herramienta `vex_design_propose_store_logo` con `media_id` de la galería. Es un cambio sensible: solo PROPONE y el dueño lo confirma con el botón «Confirmar» del chat; dile que lo confirme y no lo des por hecho. Úsala solo si la persona pide cambiar el logo de su tienda (no el de una página).',
    '5. Tus cambios modifican SOLO el borrador de esta conversación (nunca guardan ni publican la app). Al terminar, responde en español conciso resumiendo los cambios aplicados para que el dueño los revise en la vista previa y pulse «Aplicar» o «Guardar».',
    `6. Máximo ${MAX_APP_PAGE_BLOCKS} bloques en la página. Para editar la portada usa block_id="hero".`,
    '',
    ...formatStoreContext(storeContext),
    '',
    ...(uploadedMedia && uploadedMedia.length > 0
      ? [
          `Fotos que el usuario acaba de subir a la galería en este mensaje: ${uploadedMedia.map((m) => `media_id=${m.id}${m.alt ? ` (${clip(m.alt, 80)})` : ''}`).join(', ')}. Úsalas con set_block_media en la sección que pidió (o set_brand si pidió el logo).`,
          '',
        ]
      : []),
    'PORTADA (block_id="hero") — campos permitidos:',
    heroLine,
    '',
    'TOKENS DE TEMA (op="set_theme") — catálogo cerrado:',
    themeLine,
    '',
    'BLOQUES PERMITIDOS EN ESTA APP:',
    ...blockCatalogLines,
    '',
    'PRESETS POR INDUSTRIA (op="apply_preset"):',
    ...presetLines,
    '',
    'IMÁGENES DISPONIBLES EN LA GALERÍA DE LA TIENDA (para op="set_block_media"):',
    ...galleryLines,
    '',
    'BORRADOR ACTUAL:',
    JSON.stringify(draftSummary),
  ].join('\n');
}

/**
 * Contexto del turno de diseño de la LANDING: secciones (con etiqueta y props
 * editables, incluida la apariencia compartida), tema, fotos de la galería y
 * borrador. Los límites salen del registro de secciones y del catálogo cerrado
 * de `vex-design.landing.ts`, que refleja los campos del editor de la landing.
 */
function buildLandingPromptContext(params: {
  draft: CrmLandingDocument;
  galleryImages: VexDesignGalleryMediaSummary[];
  storeContext?: VexDesignStoreContext | null;
  uploadedMedia?: VexDesignUploadedMedia[];
}): string {
  const { draft, galleryImages, storeContext, uploadedMedia } = params;
  const registry = appSections('landing');

  const blockLines = registry.sections.map((type) => {
    const label = landingBlockLabel(type);
    const single = registry.singleSections.includes(type) ? ' [único]' : '';
    return `- ${type} (${label}${single}): ${summarizeFieldsSpec(LANDING_BLOCK_FIELDS[type] ?? {})}`;
  });
  const galleryLines =
    galleryImages.length > 0
      ? galleryImages.map(
          (img) =>
            `- media_id=${img.id}${img.alt ? ` ("${img.alt}")` : ''}${img.app_kind ? ` [${img.app_kind}]` : ''}`,
        )
      : ['- (sin fotos en la galería todavía)'];
  const draftSummary = {
    theme: draft.theme ?? {},
    blocks: draft.blocks.map((b) => ({
      id: b.id,
      type: b.type,
      hidden: b.hidden === true,
      props: b.props,
    })),
  };

  return [
    `[CONTEXTO DEL EDITOR DE APPS — ${APP_KIND_LABELS.landing} (landing)]`,
    'REGLAS ESTRICTAS:',
    '1. NUNCA generes HTML ni CSS libre. Solo puedes modificar el borrador usando las herramientas acotadas `vex_design_read`, `vex_design_patch` y `vex_design_discard`.',
    '2. Aplica UNA operación por llamada a `vex_design_patch`. Si la persona pide varios cambios, haz llamadas sucesivas de una operación cada una.',
    '3. Nunca inventes props ni tipos de sección que no estén en el catálogo de abajo. Los `block_id` son los ids reales del borrador (no existe un bloque virtual "hero": la portada es la sección `hero` del borrador).',
    '4. Para poner imágenes usa SIEMPRE `set_block_media` con un `media_id` real de la galería de la tienda (hero: `image_url`, `background_image_url` o una foto más de `images`; galería del local: `images`; cualquier sección: `background_image_url`; el logo: block_id="theme", prop="logo_url"). NUNCA inventes ni pegues URLs externas. `maps_url` es un enlace https y sí se escribe con `set_block_prop`.',
    '4b. Mostrar u ocultar una sección: `set_block_prop` con prop="hidden" (true oculta, false la muestra); sigue en el borrador pero la página pública no la pinta. Mover una sección: `reorder_blocks` con la lista COMPLETA de ids en el nuevo orden.',
    '4c. Apariencia de cualquier sección: `background_color`, `background_image_url`, `overlay_opacity` (velo sobre la imagen de fondo), `spacing` (compact|normal|spacious) y `align` (left|center|right). La portada admite además `variant` (centered|image_right|background) y varias fotos en `images` (carrusel); la galería del local admite `variant` (grid|carousel|mosaic).',
    '4d. La landing NO tiene presets de estilo ni `set_brand`: los colores, las tipografías, el borde y WhatsApp se cambian con `set_theme`. La sección `contact` es el formulario de contacto: solo cambia su texto y su diseño; los datos que captura y su envío al CRM no se modifican.',
    '5. Tus cambios modifican SOLO el borrador de esta conversación (nunca guardan ni publican la landing). Al terminar, responde en español conciso resumiendo los cambios aplicados para que el dueño los revise en la vista previa y pulse «Aplicar» o «Guardar».',
    `6. Máximo ${registry.maxSections} secciones en la landing.`,
    '',
    ...formatStoreContext(storeContext),
    '',
    ...(uploadedMedia && uploadedMedia.length > 0
      ? [
          `Fotos que el usuario acaba de subir a la galería en este mensaje: ${uploadedMedia.map((m) => `media_id=${m.id}${m.alt ? ` (${clip(m.alt, 80)})` : ''}`).join(', ')}. Úsalas con set_block_media en la sección que pidió.`,
          '',
        ]
      : []),
    'TOKENS DE TEMA (op="set_theme") — catálogo cerrado (logo_url solo con set_block_media):',
    summarizeFieldsSpec(LANDING_THEME_FIELDS),
    '',
    'SECCIONES PERMITIDAS EN LA LANDING (todas admiten además los campos de apariencia):',
    ...blockLines,
    '',
    'IMÁGENES DISPONIBLES EN LA GALERÍA DE LA TIENDA (para op="set_block_media"):',
    ...galleryLines,
    '',
    'BORRADOR ACTUAL:',
    JSON.stringify(draftSummary),
  ].join('\n');
}

const MAX_CONTEXT_NAME = 60;

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function formatCatalogItems(
  label: string,
  group: { total: number; items: VexDesignCatalogItem[] },
): string {
  if (group.total === 0) return `- ${label}: ninguno activo todavía.`;
  const lines = group.items.map(
    (item) =>
      `  · ${clip(item.name, MAX_CONTEXT_NAME)}${item.price ? ` — ${item.price}` : ''}${item.has_image ? ' (con foto)' : ' (sin foto)'}`,
  );
  const more =
    group.total > group.items.length
      ? [`  · …y ${group.total - group.items.length} más`]
      : [];
  return [`- ${label} (${group.total} activos):`, ...lines, ...more].join('\n');
}

/** Sección "Contexto de la tienda" del prompt: nicho, branding y resumen del catálogo. */
export function formatStoreContext(
  ctx: VexDesignStoreContext | null | undefined,
): string[] {
  if (!ctx) {
    return [
      'CONTEXTO DE LA TIENDA:',
      '- (no se pudo leer la configuración de la tienda; si piden "los colores de mi tienda", consulta primero `get_store_settings` con sections: ["branding"] y, si tampoco hay colores configurados, dilo y no inventes colores)',
    ];
  }
  const { branding } = ctx;
  const colors = [
    branding.primary_color ? `principal ${branding.primary_color}` : null,
    branding.secondary_color ? `secundario ${branding.secondary_color}` : null,
    branding.accent_color ? `acento ${branding.accent_color}` : null,
  ].filter((c): c is string => c !== null);
  return [
    'CONTEXTO DE LA TIENDA:',
    `- Nombre: ${ctx.name ? clip(ctx.name, MAX_CONTEXT_NAME) : '(sin nombre)'}`,
    `- Tipo y nicho: ${ctx.store_type ?? 'no definido'}${ctx.industries.length ? ` / ${ctx.industries.join(', ')}` : ''}`,
    `- Branding de la tienda (Ajustes): ${colors.length ? colors.join(', ') : 'SIN colores de marca configurados'}; logo: ${branding.has_logo ? 'sí' : 'no'}`,
    formatCatalogItems('Productos', ctx.products),
    formatCatalogItems('Servicios', ctx.services),
    'Cuando la persona pida "los colores de mi tienda", usa EXACTAMENTE los colores del branding de arriba: `set_theme` (primary_color, secondary_color, accent_color) y/o `set_brand` (primary_color, secondary_color), sin alterarlos. Si el branding no tiene colores configurados, díselo y propón una paleta SIN presentarla como la de su tienda.',
  ];
}

export function blockLabel(typeOrId: string): string {
  return BLOCK_TYPE_LABELS[typeOrId] ?? typeOrId;
}

/** Landing names that differ from the page apps (same block type, other meaning). */
export const LANDING_BLOCK_LABELS: Readonly<Record<string, string>> = {
  contact: 'Formulario de contacto',
};

export function landingBlockLabel(typeOrId: string): string {
  return LANDING_BLOCK_LABELS[typeOrId] ?? blockLabel(typeOrId);
}
