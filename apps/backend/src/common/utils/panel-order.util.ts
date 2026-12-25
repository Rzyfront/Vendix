import {
  registerDecorator,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import {
  PANEL_ORDER_KEY,
  RECOMMENDED_PANEL_ORDER,
  type PanelOrder,
} from '../access/panel-order';

export const PANEL_MODULE_KEYS: string[] = RECOMMENDED_PANEL_ORDER.map(
  (node) => node.key,
);

const SUBMODULE_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  RECOMMENDED_PANEL_ORDER.map((node) => [node.key, new Set(node.children)]),
);

/** Forma guardada (`panel_order`), anidada por panel como `panel_ui`. */
export type StoredPanelOrder = { STORE_ADMIN: PanelOrder };

/** Listas vacías fuera; `null` si no queda orden que guardar. */
export function toStoredPanelOrder(order: PanelOrder): StoredPanelOrder | null {
  const submodules = Object.fromEntries(
    Object.entries(order.submodules).filter(([, keys]) => keys.length > 0),
  );
  if (!order.modules.length && !Object.keys(submodules).length) return null;
  return { STORE_ADMIN: { modules: order.modules, submodules } };
}

/**
 * Para las entradas que reemplazan los ajustes completos: `next` queda con el
 * orden guardado, nunca con el que haya recibido.
 */
export function keepStoredPanelOrder(
  next: Record<string, unknown>,
  stored: unknown,
): void {
  const saved = (stored as Record<string, unknown> | null | undefined)?.[PANEL_ORDER_KEY];
  if (saved) next[PANEL_ORDER_KEY] = saved;
  else delete next[PANEL_ORDER_KEY];
}

/** Cada módulo existe y sus submódulos son suyos, sin repetir. */
@ValidatorConstraint({ name: 'panelSubmoduleOrder', async: false })
class PanelSubmoduleOrderConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.entries(value).every(([module, keys]) => {
      const known = SUBMODULE_KEYS.get(module);
      return (
        !!known &&
        Array.isArray(keys) &&
        new Set(keys).size === keys.length &&
        keys.every((key) => known.has(key))
      );
    });
  }

  defaultMessage(): string {
    return 'submodules debe traer submódulos conocidos de cada módulo, sin repetir';
  }
}

export function IsPanelSubmoduleOrder(): PropertyDecorator {
  return (object, propertyName) =>
    registerDecorator({
      target: object.constructor,
      propertyName: propertyName as string,
      constraints: [],
      validator: PanelSubmoduleOrderConstraint,
    });
}
