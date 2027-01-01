import { registerDecorator, type ValidationArguments } from 'class-validator';
import {
  HIDEABLE_PANEL_NODES,
  OWNER_KEPT_ENTRIES,
  type HideablePanel,
  type PanelOrder,
} from '../access/panel-order';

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

/**
 * Lo que queda oculto: todo lo pedido, menos lo que el dueño nunca pierde.
 * No mira si cada entrada está encendida. Eso lo decide el menú, y ocultar solo
 * resta: repetir aquí esa regla descartaba en silencio lo que la persona sí veía.
 * `null` si no deja ningún módulo del panel. Si con lo guardado no le quedara
 * nada de lo que ve, el menú se muestra completo (`hideMenuItems`).
 */
export function resolvePanelHidden(
  requested: PanelOrder,
  { panel, isOwner }: { panel: HideablePanel; isOwner: boolean },
): PanelOrder | null {
  const kept = isOwner ? OWNER_KEPT_ENTRIES[panel] : [];
  const isHidden = (keys: readonly string[] | undefined, entry: string) =>
    !!keys?.includes(entry) && !kept.includes(entry);

  const result: PanelOrder = { modules: [], submodules: {} };
  let visible = 0;
  for (const { key, children = [] } of HIDEABLE_PANEL_NODES[panel]) {
    const moduleHidden = isHidden(requested.modules, key);
    if (moduleHidden) result.modules.push(key);

    const hiddenChildren = children.filter((child) => isHidden(requested.submodules[key], child));
    // QUI-1532: una lista vacía de «Producción» junto a Restaurante oculto dice que
    // la persona ya la vio en su nuevo lugar y quiere tenerla a la vista.
    const keepsProduction =
      key === 'manufacturing' &&
      !!requested.submodules[key] &&
      isHidden(requested.modules, 'restaurant_ops');
    if (hiddenChildren.length || keepsProduction) result.submodules[key] = hiddenChildren;

    // Un grupo solo se ve si le queda algo adentro.
    if (!moduleHidden && (!children.length || hiddenChildren.length < children.length)) visible++;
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
