/**
 * QUI-1199 (E-P3, E-P4, E-P6): el 422 `PRINT_CONFIG_VALIDATION_001` llegaba al
 * usuario como «schema validation failed for …» (inglés, sin decir qué
 * arreglar). Esta función traduce los errores de AJV y de las invariantes
 * propias (`ajv-instance.ts`) a un mensaje en español accionable. El detalle
 * técnico sigue viajando en `details.errors`.
 */

interface DefinitionValidationError {
  keyword?: string;
  instancePath?: string;
  params?: Record<string, unknown>;
}

const MAX_LISTED = 3;

function describeOne(raw: unknown): string {
  const err = (raw ?? {}) as DefinitionValidationError;
  const path = err.instancePath ?? '';
  const params = err.params ?? {};

  switch (err.keyword) {
    case 'columnsWidthSum100':
      return `los anchos de las columnas visibles deben sumar 100 % (hoy suman ${Number(params.total ?? 0)} %)`;
    case 'customTemplateBalanced':
      return `la plantilla personalizada tiene llaves sin cerrar (${Number(params.opens ?? 0)} «{{» y ${Number(params.closes ?? 0)} «}}»)`;
    case 'printableWidthRange':
      return `el ancho imprimible debe estar entre ${Number(params.min)} y ${Number(params.max)} mm para un rollo de ${Number(params.width)} mm`;
    case 'printImageLimit':
      return `el formato admite como máximo ${Number(params.limit)} imágenes`;
    case 'printWatermarkLimit':
      return 'el formato admite una sola contramarca';
    case 'printImageMediaRequired':
      return 'una imagen de la galería debe indicar cuál imagen usar';
    case 'printWatermarkOpacity':
      return `la opacidad de la contramarca debe ser como máximo ${Number(params.max)} %`;
  }

  if (/^\/sections\/\d+\/image(\/|$)/.test(path) || (err.keyword === 'required' && params.missingProperty === 'image') || err.keyword === 'if') {
    return 'la configuración de una imagen no es válida';
  }

  if (err.keyword === 'maxItems') {
    // Each list of the definition has a ceiling.
    const limit = Number(params.limit);
    if (path === '/sections') return `el formato admite como máximo ${limit} secciones`;
    if (path === '/columns') return `la tabla admite como máximo ${limit} columnas`;
    return `una lista de la definición supera su máximo de ${limit} elementos`;
  }
  if (err.keyword === 'pattern' && /\/id$/.test(path)) {
    return 'el identificador de una sección o columna solo admite letras, números, «_» y «-»';
  }
  if (err.keyword === 'pattern' && /\/font_family$/.test(path)) {
    return 'la fuente solo admite nombres de fuentes separados por comas';
  }
  if (/^\/sections\/\d+\/order$/.test(path)) {
    return 'el orden de las secciones debe ser un número entero';
  }
  if (/^\/columns\/\d+\/width_percent$/.test(path)) {
    return 'el ancho de cada columna debe ser un porcentaje entre 0 y 100';
  }
  if (path.startsWith('/paper')) {
    return 'la configuración del papel no es válida';
  }
  if (path === '/custom_template') {
    return 'la plantilla personalizada no es válida';
  }
  if (err.keyword === 'additionalProperties') {
    return 'la definición incluye un campo que no se reconoce';
  }
  return 'hay un valor no válido en la definición';
}

export function describeDefinitionErrors(
  errors: readonly unknown[],
  lead = 'No se puede guardar el formato',
): string {
  const reasons = Array.from(new Set(errors.map(describeOne)));
  if (reasons.length === 0) return 'La configuración del formato no es válida.';
  const listed = reasons.slice(0, MAX_LISTED).join('; ');
  const extra = reasons.length > MAX_LISTED ? ` (y ${reasons.length - MAX_LISTED} más)` : '';
  return `${lead}: ${listed}${extra}.`;
}
