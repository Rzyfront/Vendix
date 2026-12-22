import { NgTemplateOutlet } from '@angular/common';
import {
  afterNextRender,
  Component,
  computed,
  contentChild,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  signal,
  TemplateRef,
  untracked,
} from '@angular/core';
import { IconComponent } from '../../../../../../../shared/components/index';
import type { LineServicePhase } from '../../../kds/utils/order-item-service-state.util';

/** Orden de los grupos = lo que falta hacer, de lo más urgente a lo ya hecho. */
export const TABLE_ITEM_GROUPS: readonly { key: LineServicePhase; title: string }[] = [
  { key: 'to_deliver', title: 'Listos para entregar' },
  { key: 'to_fire', title: 'Sin enviar' },
  { key: 'in_kitchen', title: 'En cocina' },
  { key: 'delivered', title: 'Entregados' },
  { key: 'cancelled', title: 'Cancelados' },
];

export interface GroupedTableItem<T> {
  id: number;
  phase: LineServicePhase;
  item: T;
}

/** Tras soltar, lo que se tocó sigue quieto este tiempo (doble toque, dudas). */
export const REGROUP_DELAY_MS = 800;

/**
 * QUI-1346 — productos de la mesa agrupados por estado.
 *
 * Un producto cambia de grupo solo, pero nunca bajo el dedo: mientras se toca la
 * lista los grupos no se mueven (el contenido de cada línea sí se actualiza), y
 * al moverse, la fila que se está mirando conserva su lugar en la pantalla.
 */
@Component({
  selector: 'app-table-item-groups',
  standalone: true,
  imports: [NgTemplateOutlet, IconComponent],
  templateUrl: './table-item-groups.component.html',
  styleUrl: './table-item-groups.component.scss',
  host: {
    '[class.no-actions]': '!showActions()',
    '(pointerdown)': 'hold()',
    '(document:pointerup)': 'release()',
    '(document:pointercancel)': 'release()',
    '(pointerover)': 'onPointerOver($event)',
    '(pointerleave)': 'pointedId = null',
  },
})
export class TableItemGroupsComponent<T> {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);

  readonly items = input.required<readonly GroupedTableItem<T>[]>();
  /** Cuenta sin acciones (cerrada): la columna no ocupa lugar. */
  readonly showActions = input(true);

  /** Contexto: la línea (`$implicit`). */
  readonly lineTemplate = contentChild.required<TemplateRef<{ $implicit: T }>>('line');
  /** Acción del encabezado; contexto: la clave del grupo. */
  readonly actionTemplate =
    contentChild<TemplateRef<{ $implicit: LineServicePhase }>>('groupAction');

  /** Grupos que la persona abrió (`true`) o plegó; los demás, como empiezan. */
  private readonly chosen = signal<ReadonlyMap<LineServicePhase, boolean>>(new Map());
  /** Grupo en el que se ve cada línea; va detrás de `items` mientras se toca. */
  private readonly placed = signal<ReadonlyMap<number, LineServicePhase>>(new Map());
  private readonly touching = signal(false);
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  protected pointedId: number | null = null;

  readonly groups = computed(() => {
    const placed = this.placed();
    const chosen = this.chosen();
    return TABLE_ITEM_GROUPS.map(({ key, title }) => ({
      key,
      title,
      open: chosen.get(key) ?? !this.startsClosed(key),
      items: this.items().filter((it) => (placed.get(it.id) ?? it.phase) === key),
    })).filter((group) => group.items.length > 0);
  });

  constructor() {
    effect(() => {
      const target = new Map(this.items().map((it) => [it.id, it.phase] as const));
      if (this.touching()) return;
      untracked(() => this.place(target));
    });
    inject(DestroyRef).onDestroy(() => this.clearTimer());
  }

  /** En una cuenta cerrada lo entregado es lo que se vino a ver: empieza abierto. */
  private startsClosed(key: LineServicePhase): boolean {
    return key === 'cancelled' || (key === 'delivered' && this.showActions());
  }

  toggle(key: LineServicePhase): void {
    this.chosen.update((prev) =>
      new Map(prev).set(key, !(prev.get(key) ?? !this.startsClosed(key))),
    );
  }

  protected hold(): void {
    this.clearTimer();
    this.touching.set(true);
  }

  protected release(): void {
    if (!this.touching()) return;
    this.clearTimer();
    this.releaseTimer = setTimeout(() => this.touching.set(false), REGROUP_DELAY_MS);
  }

  protected onPointerOver(event: PointerEvent): void {
    this.pointedId = this.lineIdOf(event.target);
  }

  private clearTimer(): void {
    if (this.releaseTimer) clearTimeout(this.releaseTimer);
    this.releaseTimer = null;
  }

  private place(target: ReadonlyMap<number, LineServicePhase>): void {
    const prev = this.placed();
    const moved = (id: number) => prev.has(id) && prev.get(id) !== target.get(id);
    const changed = target.size !== prev.size || [...target.keys()].some((id) => !prev.has(id) || moved(id));
    if (!changed) return;
    this.placed.set(target);
    if (prev.size === 0) return;

    const anchor = this.anchorRow(moved);
    const anchorTop = anchor?.getBoundingClientRect().top ?? 0;
    const focusedId = this.host.contains(document.activeElement)
      ? this.lineIdOf(document.activeElement)
      : null;

    afterNextRender(
      () => {
        if (anchor?.isConnected) {
          const shift = anchor.getBoundingClientRect().top - anchorTop;
          if (Math.abs(shift) >= 1) this.scroller().scrollTop += shift;
        }
        // La línea con el foco se volvió a crear en otro grupo: sin esto, quien
        // usa teclado vuelve al inicio de la página.
        if (focusedId !== null && moved(focusedId)) {
          this.host
            .querySelector<HTMLElement>(`[data-group="${target.get(focusedId)}"] .group__toggle`)
            ?.focus({ preventScroll: true });
        }
      },
      { injector: this.injector },
    );
  }

  /** Fila que no debe moverse: la señalada o, con la página bajada, la primera a la vista. */
  private anchorRow(moved: (id: number) => boolean): HTMLElement | null {
    const rows = Array.from(this.host.querySelectorAll<HTMLElement>('[data-line-id]')).filter(
      (row) => !moved(Number(row.dataset['lineId'])),
    );
    const pointed = rows.find((row) => Number(row.dataset['lineId']) === this.pointedId);
    if (pointed) return pointed;
    if (this.scroller().scrollTop <= 0) return null;
    return rows.find((row) => row.getBoundingClientRect().top >= 0) ?? null;
  }

  private scroller(): Element {
    for (let el = this.host.parentElement; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) {
        return el;
      }
    }
    return document.scrollingElement ?? document.documentElement;
  }

  private lineIdOf(target: EventTarget | null): number | null {
    const row = target instanceof Element ? target.closest<HTMLElement>('[data-line-id]') : null;
    return row ? Number(row.dataset['lineId']) : null;
  }
}
