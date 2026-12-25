import { environment } from '../../../../environments/environment';

// Interruptor de vista previa: en desarrollo monta todas las guías y la sección de
// la portada; en producción está apagado.
export const SECTOR_GUIDES_ENABLED = environment.sectorGuidesEnabled;

/** Todas las guías que existen en `sector-guides.content.ts`. */
export const SECTOR_GUIDE_KEYS: readonly string[] = [
  'comandas-restaurantes',
  'ventas-mayoristas-al-detal',
  'preparar-demostracion',
  'cierre-de-caja',
  'control-de-inventario',
  'elegir-software-pos',
  'pasar-productos-excel-a-pos',
  'evitar-robos-en-tu-negocio',
  'del-cuaderno-al-sistema',
];

/**
 * SEO-OPS-36: guías piloto aprobadas una por una por Adel (Producto y Ventas) el
 * 19 y el 20-nov-2026. Son las únicas que se sirven en producción, indexables y con
 * canonical propio. Al publicar otra: agregarla aquí, al sitemap del backend
 * (marketing-sitemap.registry.ts) y al smoke SEO.
 */
export const PUBLISHED_SECTOR_GUIDES: readonly string[] = [
  'comandas-restaurantes',
  'ventas-mayoristas-al-detal',
  'pasar-productos-excel-a-pos',
  // Quinto piloto, aprobado por Adel el 20-nov-2026.
  'preparar-demostracion',
  // SEO-OPS-23: aprobadas por Adel el 25-nov-2026 (cierre de caja sin la parte contable).
  'cierre-de-caja',
  'control-de-inventario',
  'elegir-software-pos',
  // Aprobada por Adel el 9-dic-2026 (frases de clientes de OPS-08 y búsquedas de OPS-09).
  'evitar-robos-en-tu-negocio',
  // Aprobada por Adel el 11-dic-2026 (objeciones «prefiero seguir apuntando» y «muy complejas», OPS-08).
  'del-cuaderno-al-sistema',
];

/** Guías con ruta: todas en vista previa; solo las publicadas en producción. */
export const ROUTED_SECTOR_GUIDES: readonly string[] = SECTOR_GUIDES_ENABLED
  ? SECTOR_GUIDE_KEYS
  : PUBLISHED_SECTOR_GUIDES;

export function isPublishedSectorGuide(key: string): boolean {
  return PUBLISHED_SECTOR_GUIDES.includes(key);
}
