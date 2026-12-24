/** Igual que el lector del POS (`PosBarcodeService`): más lento ya es una persona. */
const SCAN_KEY_GAP_MS = 50;
const SCAN_MIN_LENGTH = 4;
const CELL_SELECTOR =
  '.line__qty input, .line__price input, .line__discount input, input[data-scan-guard]';
const MODIFIER_KEYS = new Set(['Shift', 'CapsLock', 'AltGraph']);

export interface LineCellKeysOptions<Draft> {
  /** Lo escrito y sin guardar que la pantalla lleva aparte del campo (precio o costo). */
  getDraft: () => Draft;
  setDraft: (draft: Draft) => void;
  /** Un código leído con el cursor en la celda: se procesa como cualquier lectura. */
  onScan: (code: string) => void;
  onArrow: (step: 1 | -1) => void;
}

/**
 * QUI-1224 — teclado de las celdas editables de una orden en tabla:
 *  - Enter guarda la celda y la suelta: lo siguiente que se lea o escriba va al buscador.
 *  - Un código leído dentro de la celda no se queda como cantidad, precio ni
 *    costo: vuelve lo que había antes de la lectura y el código se procesa.
 *  - ↑ y ↓ guardan la celda y cambian de línea.
 *
 * Escucha en captura para decidir antes que el propio campo. Devuelve cómo soltarlo.
 */
export function listenLineCellKeys<Draft>(
  host: HTMLElement,
  options: LineCellKeysOptions<Draft>,
): () => void {
  let cell: HTMLInputElement | null = null;
  let code = '';
  let textBefore = '';
  let draftBefore = options.getDraft();
  let lastKeyTime = Number.NEGATIVE_INFINITY;

  const listener = (event: KeyboardEvent): void => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || !target.matches(CELL_SELECTOR)) return;
    if (event.ctrlKey || event.metaKey || event.altKey || MODIFIER_KEYS.has(event.key)) return;

    const sameBurst = target === cell && event.timeStamp - lastKeyTime <= SCAN_KEY_GAP_MS;
    cell = target;
    lastKeyTime = event.timeStamp;
    // Una tecla sostenida también es rápida, pero no es un lector.
    if (!sameBurst || event.repeat) code = '';

    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const scanned = code.length >= SCAN_MIN_LENGTH ? code : null;
      code = '';
      if (scanned) {
        target.value = textBefore;
        target.dispatchEvent(new Event('input', { bubbles: true }));
        options.setDraft(draftBefore);
      }
      target.blur();
      if (scanned) options.onScan(scanned);
      return;
    }

    // En un campo numérico las flechas ya cambian el valor.
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && target.type !== 'number') {
      event.preventDefault();
      event.stopPropagation();
      code = '';
      target.blur();
      options.onArrow(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }

    if (event.key.length !== 1) {
      code = '';
      return;
    }
    if (code === '') {
      textBefore = target.value;
      draftBefore = options.getDraft();
    }
    if (!event.repeat) code += event.key;
  };

  host.addEventListener('keydown', listener, { capture: true });
  return () => host.removeEventListener('keydown', listener, { capture: true });
}
