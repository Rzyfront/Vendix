import { NgTemplateOutlet } from '@angular/common';
import {
  afterNextRender,
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  contentChild,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  signal,
  TemplateRef,
  viewChildren,
} from '@angular/core';
import type { KitchenTicket } from '../../interfaces';

/** Se monta un poco más de lo que se ve, para no mostrar huecos al desplazar. */
const MARGIN_Y = 600;
const MARGIN_X = 320;
/** La zona visible se redondea: no hay trabajo por cada píxel de scroll. */
const STEP = 200;
/** Separación entre tarjetas (el `padding-bottom` del ítem). */
const GAP = 8;

interface Viewport {
  near: boolean;
  from: number;
  to: number;
}

interface RenderedSlice {
  items: KitchenTicket[];
  before: number;
  after: number;
}

/**
 * Lista virtual de una columna del tablero (QUI-1329): solo existen en el DOM
 * las tarjetas a la vista más un margen; el resto es un espacio vacío del mismo
 * alto, así la barra y la posición no se mueven.
 *
 * Las tarjetas tienen alto variable: cada una se mide al montarse y ese alto se
 * recuerda; la que nunca se ha visto usa un estimado por sus platos.
 *
 * Si algo cambia por encima de lo que se está mirando (sale un ticket, una
 * tarjeta crece), el scroll se corrige y lo que se ve no se mueve.
 *
 * La posición se compara contra la PANTALLA y no contra un contenedor concreto:
 * en modo normal desplaza el panel y en pantalla completa cada columna.
 */
@Component({
  selector: 'app-kds-ticket-list',
  standalone: true,
  imports: [NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="kds-list__gap" [style.height.px]="slice().before"></div>
    @for (ticket of slice().items; track ticket.id) {
      <div class="kds-list__item" #item [attr.data-ticket-id]="ticket.id">
        <ng-container
          [ngTemplateOutlet]="card()"
          [ngTemplateOutletContext]="{ $implicit: ticket }"
        />
      </div>
    }
    <div class="kds-list__gap" [style.height.px]="slice().after"></div>
  `,
  styles: `
    /* La posición la cuida la propia lista (keepPosition): el ajuste del
       navegador se apaga para no corregir dos veces. Safari no lo tiene. */
    :host {
      display: block;
      flex: none;
      overflow-anchor: none;
    }
    /* El espacio entre tarjetas va dentro del ítem: su alto medido lo incluye. */
    .kds-list__item {
      padding-bottom: 8px;
    }
  `,
})
export class KdsTicketListComponent {
  readonly tickets = input.required<KitchenTicket[]>();
  /** Zoom CSS del tamaño de tarjeta elegido. */
  readonly zoom = input(1);
  /** Cambia cuando la lista se mueve sin scroll ni resize (pantalla completa). */
  readonly layoutKey = input<unknown>(null);

  readonly card = contentChild.required<TemplateRef<{ $implicit: KitchenTicket }>>(TemplateRef);
  private readonly rendered = viewChildren<ElementRef<HTMLElement>>('item');
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  private readonly heights = new Map<number, number>();
  private readonly heightsVersion = signal(0);
  /** Dónde quedó cada tarjeta montada, medido desde el inicio de la lista. */
  private positions = new Map<number, { top: number; bottom: number }>();
  private readonly viewport = signal<Viewport>(
    { near: false, from: 0, to: 0 },
    { equal: (a, b) => a.near === b.near && a.from === b.from && a.to === b.to },
  );

  readonly slice = computed<RenderedSlice>(
    () => {
      this.heightsVersion();
      const { near, from, to } = this.viewport();
      const slice: RenderedSlice = { items: [], before: 0, after: 0 };
      let top = 0;
      for (const ticket of this.tickets()) {
        const height = this.heightOf(ticket);
        if (top + height < from) slice.before += height;
        else if (!near || top > to) slice.after += height;
        else slice.items.push(ticket);
        top += height;
      }
      return slice;
    },
    {
      equal: (a, b) =>
        a.before === b.before &&
        a.after === b.after &&
        a.items.length === b.items.length &&
        a.items.every((ticket, i) => ticket === b.items[i]),
    },
  );

  private observer: ResizeObserver | null = null;
  private readonly observed = new Set<Element>();
  private width = 0;
  private frame = 0;

  constructor() {
    const schedule = () => this.scheduleUpdate();
    afterNextRender(() => {
      this.observer = new ResizeObserver((entries) => this.onResize(entries));
      this.observer.observe(this.host);
      this.observeRendered();
      document.addEventListener('scroll', schedule, { capture: true, passive: true });
      window.addEventListener('resize', schedule);
      this.updateViewport();
    });
    effect(() => {
      this.rendered();
      this.observeRendered();
    });
    afterRenderEffect(() => {
      this.slice();
      this.keepPosition();
    });
    effect(() => {
      this.layoutKey();
      this.zoom();
      this.scheduleUpdate();
    });
    inject(DestroyRef).onDestroy(() => {
      this.observer?.disconnect();
      this.observed.clear();
      cancelAnimationFrame(this.frame);
      document.removeEventListener('scroll', schedule, { capture: true });
      window.removeEventListener('resize', schedule);
    });
  }

  private heightOf(ticket: KitchenTicket): number {
    return this.heights.get(ticket.id) ?? estimateHeight(ticket);
  }

  private observeRendered(): void {
    if (!this.observer) return;
    const current = new Set<Element>(this.rendered().map((ref) => ref.nativeElement));
    for (const element of this.observed) {
      if (current.has(element)) continue;
      this.observer.unobserve(element);
      this.observed.delete(element);
    }
    for (const element of current) {
      if (this.observed.has(element)) continue;
      this.observer.observe(element);
      this.observed.add(element);
    }
  }

  private onResize(entries: ResizeObserverEntry[]): void {
    const scale = this.rectScale();
    let changed = false;

    // Otro ancho (giro, tamaño de tarjeta): los altos guardados ya no sirven.
    const width = this.host.offsetWidth;
    if (width !== this.width) {
      this.width = width;
      this.heights.clear();
      for (const element of this.observed) this.measure(element, scale);
      changed = true;
    } else {
      for (const { target } of entries) {
        if (!this.observed.has(target)) continue;
        if (this.measure(target, scale)) changed = true;
      }
    }
    this.keepPosition();
    if (changed) {
      this.forgetGone();
      this.heightsVersion.update((v) => v + 1);
    }
    this.scheduleUpdate();
  }

  /** Guarda el alto real de una tarjeta; `true` si no era el que se suponía. */
  private measure(element: Element, scale: number): boolean {
    const id = Number((element as HTMLElement).dataset['ticketId']);
    const height = element.getBoundingClientRect().height / scale;
    if (!height) return false;
    const ticket = this.tickets().find((t) => t.id === id);
    if (!ticket) return false;
    const changed = Math.abs(height - this.heightOf(ticket)) >= 0.1;
    this.heights.set(id, height);
    return changed;
  }

  /**
   * Compara dónde está ahora cada tarjeta con dónde estaba y, si la primera que
   * se veía se corrió, desplaza lo mismo.
   */
  private keepPosition(): void {
    const scale = this.rectScale();
    const origin = this.host.getBoundingClientRect().top;
    const before = this.positions;
    this.positions = new Map();
    const moved: { bottom: number; shift: number }[] = [];
    for (const { nativeElement } of this.rendered()) {
      const id = Number(nativeElement.dataset['ticketId']);
      const rect = nativeElement.getBoundingClientRect();
      const now = { top: (rect.top - origin) / scale, bottom: (rect.bottom - origin) / scale };
      this.positions.set(id, now);
      const old = before.get(id);
      if (old) moved.push({ bottom: origin + old.bottom * scale, shift: now.top - old.top });
    }
    if (!moved.some(({ shift }) => Math.abs(shift) >= 0.5)) return;

    const toScreen = this.zoom() / scale;
    const scroller = scrollParent(this.host);
    const edge = Math.max(0, scroller.getBoundingClientRect().top);
    // Con el inicio a la vista no hay nada que conservar: lo nuevo aparece arriba.
    if (!this.leads(scroller, edge / toScreen)) return;
    // La separación no cuenta: una tarjeta de la que solo asoma eso no se ve.
    const seen = moved.find(({ bottom }) => (bottom - GAP * scale) * toScreen > edge);
    if (seen) scroller.scrollTop += seen.shift * this.zoom();
  }

  /**
   * En modo normal todas las columnas comparten el scroll del panel: solo una
   * puede corregirlo, la primera que ya va por debajo de su inicio.
   */
  private leads(scroller: Element, edge: number): boolean {
    for (const list of Array.from(scroller.querySelectorAll(this.host.localName))) {
      const { top, bottom } = list.getBoundingClientRect();
      if (top < edge && bottom > edge) return list === this.host;
    }
    return false;
  }

  private forgetGone(): void {
    if (this.heights.size <= this.tickets().length) return;
    const present = new Set(this.tickets().map((t) => t.id));
    for (const id of this.heights.keys()) if (!present.has(id)) this.heights.delete(id);
  }

  private scheduleUpdate(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.updateViewport();
    });
  }

  private updateViewport(): void {
    const zoom = this.zoom();
    const scale = this.rectScale();
    const rect = this.host.getBoundingClientRect();
    const top = rect.top / scale;
    const toScreen = zoom / scale;
    this.viewport.set({
      near:
        rect.right * toScreen > -MARGIN_X && rect.left * toScreen < window.innerWidth + MARGIN_X,
      from: Math.floor((-top - MARGIN_Y) / STEP) * STEP,
      to: Math.ceil((-top + window.innerHeight / zoom + MARGIN_Y) / STEP) * STEP,
    });
  }

  /**
   * Con `zoom`, Chrome desde la 128 da `getBoundingClientRect` en píxeles de
   * pantalla y los anteriores en píxeles del elemento. Devuelve por cuánto
   * dividir para quedar siempre en píxeles del elemento.
   */
  private rectScale(): number {
    const zoom = this.zoom();
    const own = this.host.offsetWidth;
    if (zoom === 1 || !own) return 1;
    const ratio = this.host.getBoundingClientRect().width / own;
    return Math.abs(ratio - 1) < Math.abs(ratio - zoom) ? 1 : zoom;
  }
}

/** Alto aproximado de una tarjeta que aún no se ha medido. */
function estimateHeight(ticket: KitchenTicket): number {
  const cooking = ticket.status === 'pending' || ticket.status === 'in_preparation';
  return (ticket.items ?? []).reduce(
    (height, item) =>
      height +
      (cooking ? 54 : 22) +
      (item.variant_label ? 16 : 0) +
      (item.notes ? 38 : 0) +
      (item.addons?.length ?? 0) * 28,
    ticket.order?.notes?.trim() ? 188 : 134,
  );
}

function scrollParent(element: HTMLElement): Element {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
      return node;
    }
  }
  return document.scrollingElement ?? document.documentElement;
}
