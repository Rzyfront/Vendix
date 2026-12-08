import { industryAllowsKey } from '../../shared/constants/module-industries';

/**
 * QUI-1196 · Store layer of the module gate, apart from `MenuFilterService`
 * so it is tested without a browser.
 */
export interface StoreLayerInput {
  /** `ORG_ADMIN` reads the organization ceiling; the store panel otherwise. */
  app: 'STORE_ADMIN' | 'ORG_ADMIN';
  /** `organization_settings.panel_ui.ORG_ADMIN`. */
  orgPanelUi?: Record<string, boolean> | null;
  /** `store_settings.panel_ui.STORE_ADMIN`. */
  storePanel?: Record<string, boolean> | null;
  /** Keys a store setting hides (kitchen screen with a physical kitchen). */
  hiddenBySettings: readonly string[];
}

/** Store layer of `canSeeKey`: only an explicit `false` denies. */
export function storeLayerAllowsKey(key: string, input: StoreLayerInput): boolean {
  if (input.app === 'ORG_ADMIN') return input.orgPanelUi?.[key] !== false;
  return input.storePanel?.[key] !== false && !input.hiddenBySettings.includes(key);
}

/**
 * Whether the STORE has the module active: its panel ceiling and its
 * industry, leaving out the person's own panel (QUI-1196 r2 H9).
 */
export function isModuleActiveForStore(
  key: string,
  input: StoreLayerInput,
  industries: readonly string[] | null | undefined,
): boolean {
  return storeLayerAllowsKey(key, input) && industryAllowsKey(key, industries);
}
