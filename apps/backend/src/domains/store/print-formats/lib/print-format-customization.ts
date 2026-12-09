/**
 * Whether a store print format config differs from the factory design.
 *
 * A config is customized when it carries non-empty overrides or points to a
 * template that is not a system template. The row that the first print seeds
 * on its own (`ensureStorePrintConfig`) points to the system template with no
 * overrides, so it still counts as factory: the store never changed anything.
 */
export interface PrintFormatCustomizationSource {
  template_id?: number | null;
  overrides?: unknown;
  template?: { is_system?: boolean | null } | null;
}

export function hasPrintOverrides(overrides: unknown): boolean {
  if (overrides === null || overrides === undefined) return false;
  if (typeof overrides !== 'object') return true;
  return Object.keys(overrides as Record<string, unknown>).length > 0;
}

export function isPrintFormatCustomized(
  config: PrintFormatCustomizationSource | null | undefined,
): boolean {
  if (!config) return false;
  if (hasPrintOverrides(config.overrides)) return true;
  if (config.template_id === null || config.template_id === undefined) return false;
  return config.template?.is_system !== true;
}
