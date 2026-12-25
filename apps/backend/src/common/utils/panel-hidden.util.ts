import { registerDecorator, type ValidationArguments } from 'class-validator';
import {
  LEGACY_INDUSTRY_GATED_KEYS,
  industryAllowsKey,
  isIndustryAlwaysEnforced,
} from '../access/module-industries';
import {
  HIDEABLE_PANEL_NODES,
  OWNER_KEPT_ENTRIES,
  PANEL_ENTRY_SWITCHES,
  type HideablePanel,
  type PanelOrder,
} from '../access/panel-order';

/** Mismo criterio que el menú: el resto de restricciones por industria solo se audita. */
export function isHiddenByIndustry(
  panelKey: string,
  industries: readonly string[] | null | undefined,
): boolean {
  return (
    (LEGACY_INDUSTRY_GATED_KEYS.includes(panelKey) || isIndustryAlwaysEnforced(panelKey)) &&
    !industryAllowsKey(panelKey, industries)
  );
}

/** Forma guardada (`panel_hidden`): por panel, como `panel_ui`. */
export type StoredPanelHidden = Partial<Record<HideablePanel, PanelOrder>>;

export const HIDEABLE_PANELS = Object.keys(HIDEABLE_PANEL_NODES) as HideablePanel[];

/** Panel que nombra el mismo cuerpo que se valida. */
const nodesOf = (args: ValidationArguments) => {
  const panel = (args.object as { app_type?: unknown }).app_type;
  return HIDEABLE_PANELS.includes(panel as HideablePanel)
    ? HIDEABLE_PANEL_NODES[panel as HideablePanel]
    : [];
};

const has = (list: unknown, key: string) => Array.isArray(list) && list.includes(key);

const isListOf = (value: unknown, known: readonly string[]) =>
  Array.isArray(value) &&
  new Set(value).size === value.length &&
  value.every((key) => known.includes(key));

function rule(name: string, message: string, validate: (value: unknown, args: ValidationArguments) => boolean) {
  return (): PropertyDecorator => (object, propertyName) =>
    registerDecorator({
      name,
      target: object.constructor,
      propertyName: propertyName as string,
      validator: { validate, defaultMessage: () => message },
    });
}

export const IsPanelModules = rule(
  'panelModules',
  'modules debe traer módulos conocidos del panel, sin repetir',
  (value, args) => isListOf(value, nodesOf(args).map((node) => node.key)),
);

export const IsPanelSubmodules = rule(
  'panelSubmodules',
  'submodules debe traer submódulos conocidos de cada módulo, sin repetir',
  (value, args) =>
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(([module, keys]) => {
      const node = nodesOf(args).find((entry) => entry.key === module);
      return !!node && isListOf(keys, node.children ?? []);
    }),
);

export interface PanelHiddenContext {
  panel: HideablePanel;
  /** Lo que la persona ya tenía oculto en ese panel. */
  stored: Partial<PanelOrder> | null | undefined;
  /** ¿El negocio (y su propio panel) tiene encendida esta clave de `panel_ui`? */
  isOn: (panelKey: string) => boolean;
  isOwner: boolean;
}

/**
 * Lo que queda oculto de verdad:
 *   - solo se puede ocultar lo que la persona tiene encendido; lo que ya había
 *     ocultado y hoy está apagado se conserva tal cual, y
 *   - el dueño nunca se queda sin Configuración.
 * `null` si no quedaría ningún módulo a la vista.
 */
export function resolvePanelHidden(
  requested: PanelOrder,
  { panel, stored, isOn, isOwner }: PanelHiddenContext,
): PanelOrder | null {
  const kept = isOwner ? OWNER_KEPT_ENTRIES[panel] : [];
  const entryIsOn = (key: string) => {
    const switches = PANEL_ENTRY_SWITCHES[panel][key] ?? [key];
    return !switches.length || switches.some(isOn);
  };

  const result: PanelOrder = { modules: [], submodules: {} };
  let visible = 0;
  for (const { key, children = [] } of HIDEABLE_PANEL_NODES[panel]) {
    const moduleOn = entryIsOn(key);
    const isHidden = (entry: string, on: boolean, asked: unknown, had: unknown) =>
      has(asked, entry) && !kept.includes(entry) && (on || has(had, entry));

    const moduleHidden = isHidden(key, moduleOn, requested.modules, stored?.modules);
    if (moduleHidden) result.modules.push(key);

    const hiddenChildren = children.filter((child) =>
      isHidden(
        child,
        moduleOn && entryIsOn(child),
        requested.submodules[key],
        stored?.submodules?.[key],
      ),
    );
    if (hiddenChildren.length) result.submodules[key] = hiddenChildren;

    // Un grupo solo se ve si le queda algo adentro.
    const hasContent =
      !children.length ||
      children.some((child) => entryIsOn(child) && !hiddenChildren.includes(child));
    if (moduleOn && !moduleHidden && hasContent) visible++;
  }
  return visible ? result : null;
}

/** Quita el panel que quedó sin nada oculto; `undefined` si no queda ninguno. */
export function toStoredPanelHidden(
  stored: StoredPanelHidden | undefined,
  panel: HideablePanel,
  hidden: PanelOrder,
): StoredPanelHidden | undefined {
  const { [panel]: _previous, ...others } = stored ?? {};
  const isEmpty = !hidden.modules.length && !Object.keys(hidden.submodules).length;
  const next: StoredPanelHidden = isEmpty ? others : { ...others, [panel]: hidden };
  return Object.keys(next).length ? next : undefined;
}
