/** QUI-1390 — con el teclado del celular abierto, sube el plano para que quepa la mesa. */

/** El teclado tapa al menos esto (px); menos que eso son las barras del navegador. */
const KEYBOARD_MIN_HEIGHT = 120;
/** Alto visible con el que caben el buscador, una fila y media de la lista y la mesa. */
const COMFORT_HEIGHT = 352;

export function isKeyboardOpen(): boolean {
  const screen = window.visualViewport;
  return !!screen && window.innerHeight - screen.height * screen.scale > KEYBOARD_MIN_HEIGHT;
}

/** El contenedor que de verdad desplaza la página. */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (node.scrollHeight - node.clientHeight > 1 && /auto|scroll/.test(getComputedStyle(node).overflowY)) {
      return node;
    }
  }
  return null;
}

export class FloorPageLift {
  private raised: { frame: HTMLElement; scroller: HTMLElement; scrollTop: number } | null = null;

  /** Sube `frame` al inicio de lo visible si le falta alto. Una sola vez, hasta `release`. */
  raise(frame: HTMLElement): void {
    const screen = window.visualViewport;
    if (this.raised || !screen || !isKeyboardOpen()) return;
    const { top } = frame.getBoundingClientRect();
    if (top <= screen.offsetTop || screen.offsetTop + screen.height - top >= COMFORT_HEIGHT) return;
    // Espacio detrás del teclado: sin él, la página no alcanza a subir.
    frame.style.paddingBottom = `${top - screen.offsetTop}px`;
    const scroller = scrollerOf(frame);
    if (!scroller) {
      frame.style.paddingBottom = '';
      return;
    }
    this.raised = { frame, scroller, scrollTop: scroller.scrollTop };
    this.scrollBy(top - Math.max(screen.offsetTop, scroller.getBoundingClientRect().top));
    // Las barras que quedaron pegadas arriba tampoco pueden taparlo.
    this.scrollBy(Math.min(0, frame.getBoundingClientRect().top - this.coveredTop()));
  }

  /** Hasta dónde tapan la cabecera y las barras fijas de la página, con el plano arriba. */
  coveredTop(): number {
    if (!this.raised) return 0;
    const { frame, scroller } = this.raised;
    let covered = scroller.getBoundingClientRect().top;
    for (let node: HTMLElement = frame; node !== scroller && node.parentElement; node = node.parentElement) {
      for (let bar = node.previousElementSibling; bar; bar = bar.previousElementSibling) {
        if (getComputedStyle(bar).position === 'sticky') covered = Math.max(covered, bar.getBoundingClientRect().bottom);
      }
    }
    return covered;
  }

  /** La página vuelve a donde estaba. */
  release(): void {
    if (!this.raised) return;
    const { frame, scroller, scrollTop } = this.raised;
    this.raised = null;
    frame.style.paddingBottom = '';
    scroller.scrollTo({ top: scrollTop, behavior: 'instant' });
  }

  private scrollBy(top: number): void {
    this.raised?.scroller.scrollBy({ top, behavior: 'instant' });
  }
}
