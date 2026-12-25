/** QUI-1391 — cuándo las flechas y Escape son del plano y no de otra cosa en pantalla. */

import type { FloorDirection } from './floor-map-focus.util';

export const FLOOR_ARROWS: Readonly<Record<string, FloorDirection | undefined>> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
};

/** Controles que usan las flechas o Escape por su cuenta. */
const OWN_KEYS = [
  'input', 'textarea', 'select', 'audio', 'video', 'iframe',
  '[contenteditable]:not([contenteditable="false"])',
  ...['textbox', 'searchbox', 'combobox', 'listbox', 'option', 'menu', 'menubar', 'menuitem', 'radio',
    'slider', 'spinbutton', 'grid', 'tree', 'dialog', 'alertdialog', 'application'].map((role) => `[role="${role}"]`),
  '[aria-haspopup][aria-expanded="true"]',
].join(',');

/** Ventanas, menús y listas abiertas aunque el foco no esté en ellas. */
const OPEN_LAYERS = [
  '[data-vendix-modal-wrapper]', '[aria-modal="true"]', 'dialog[open]', '.app-dialog-backdrop',
  '[role="menu"]', '[role="listbox"]',
  // Menú de usuario y notificaciones de la cabecera: no declaran `role`.
  '.user-dropdown-container.open', '.notif-dropdown-container.open',
  // «Acciones» y «Filtros» de las listas (`app-options-dropdown`): solo existe abierto.
  '.options-dropdown-content',
].join(',');

/** El plano está a la vista (al menos la mitad) y nada lo tapa por completo. */
function isInSight(viewport: HTMLElement): boolean {
  const box = viewport.getBoundingClientRect();
  const left = Math.max(box.left, 0);
  const right = Math.min(box.right, window.innerWidth);
  const top = Math.max(box.top, 0);
  const bottom = Math.min(box.bottom, window.innerHeight);
  if (right <= left || bottom <= top || bottom - top < box.height / 2) return false;
  return [0.5, 0.25, 0.75].some((part) => {
    const hit = document.elementFromPoint((left + right) / 2, top + (bottom - top) * part);
    return !!hit && viewport.contains(hit);
  });
}

/**
 * El foco está en otra zona que esa flecha puede desplazar, como la lista de órdenes junto al plano.
 * El menú lateral no cuenta: su enlace conserva el foco después de abrir Mesas.
 */
function scrollsElsewhere(key: string, target: Element, viewport: HTMLElement): boolean {
  if (!FLOOR_ARROWS[key] || viewport.contains(target) || target.closest('app-sidebar')) return false;
  const vertical = key === 'ArrowUp' || key === 'ArrowDown';
  for (let el: Element | null = target; el && !el.contains(viewport); el = el.parentElement) {
    if (vertical ? el.scrollHeight <= el.clientHeight : el.scrollWidth <= el.clientWidth) continue;
    const style = getComputedStyle(el);
    if (/auto|scroll/.test(vertical ? style.overflowY : style.overflowX)) return true;
  }
  return false;
}

export function floorOwnsKey(ev: KeyboardEvent, viewport: HTMLElement): boolean {
  if (ev.defaultPrevented || ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return false;
  if (ev.target instanceof Element) {
    if (ev.target.closest(OWN_KEYS)) return false;
    // Una pestaña solo usa ← y →: con ↑, ↓ y Escape la página no se desplaza.
    if ((ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') && ev.target.closest('[role="tab"]')) return false;
    if (scrollsElsewhere(ev.key, ev.target, viewport)) return false;
  }
  // La lista del buscador del plano sigue abierta al elegir una mesa: no lo frena.
  const layers = Array.from(document.querySelectorAll<HTMLElement>(OPEN_LAYERS)).filter(
    (layer) => !layer.closest('app-table-floor-search'),
  );
  if (layers.some((layer) => layer.checkVisibility({ visibilityProperty: true }))) return false;
  return isInSight(viewport);
}
