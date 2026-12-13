import { normalizeDefinition } from '../schemas/definition-normalizer';

/**
 * Normaliza el papel de rollo/hoja antes de validar y guardar: un formato
 * `thermal_*` es SIEMPRE rollo (sin orientación); una hoja conocida NUNCA es
 * rollo. No toca filas existentes en BD: sólo lo que entra por guardado.
 * Opera sobre el payload (parche parcial o definición completa).
 */
export function normalizeRollPaper<T extends Record<string, any> | null | undefined>(
  payload: T,
): T {
  const paper = payload?.paper;
  if (!paper || typeof paper !== 'object') return payload;
  const format = paper.format;
  if (typeof format !== 'string') return payload;
  if (format.startsWith('thermal_')) {
    const { orientation: _orientation, ...rest } = paper;
    return { ...payload, paper: { ...rest, is_roll: true } } as T;
  }
  if (format === 'letter' || format === 'a4' || format === 'half_letter') {
    return { ...payload, paper: { ...paper, is_roll: false } } as T;
  }
  return payload;
}

/**
 * QUI-1199 (P9) · A library template exactly as `updateLibraryTemplate` saves
 * it, so the editor previews the same definition the save will store.
 */
export function normalizeTemplateDefinition(definition: Record<string, any>): Record<string, any> {
  return normalizeRollPaper(normalizeDefinition(definition) as Record<string, any>);
}
