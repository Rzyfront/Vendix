import {
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { type FloorSearchItem, searchFloorTables, searchPersonOf } from '../../utils/table-search.util';
import { FLOOR_MOTION } from './floor-map-motion.util';

export interface FloorFocusRequest {
  id: number;
  /** Se eligió con Enter: el foco del teclado pasa a la mesa. */
  keyboard: boolean;
}

interface SearchRow extends FloorSearchItem {
  /** «En cocina · Cumpleaños Sofía» */
  detail: string;
}

/** Con una ventana o un menú abierto, Escape es de ellos. */
const OVERLAYS = '[data-vendix-modal-wrapper], [aria-modal="true"], [role="menu"]';

/**
 * QUI-1390 — buscador del plano de mesas. Decide qué mesa coincide; mover el
 * mapa y resaltarla es del plano. En un plano angosto es una lupa que se abre
 * al tocarla: el toque cae en el propio campo, para que salga el teclado.
 */
@Component({
  selector: 'app-table-floor-search',
  standalone: true,
  imports: [IconComponent],
  templateUrl: './table-floor-search.component.html',
  styleUrl: './table-floor-search.component.scss',
  host: {
    '[class.is-open]': 'opened() || term() !== ""',
    '(document:keydown.escape)': 'onEscape($event)',
  },
})
export class TableFloorSearchComponent {
  readonly items = input.required<FloorSearchItem[]>();
  readonly focusedId = input<number | null>(null);
  /** Alto máximo de la lista (px); 0 = no cabe y se guarda. */
  readonly listRoom = input.required<number>();

  /** Conviene volver a medir lo que se ve del plano. */
  readonly areaNeeded = output<void>();
  readonly focusTable = output<FloorFocusRequest>();
  readonly focusLost = output<void>();
  readonly closed = output<void>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  private readonly list = viewChild<ElementRef<HTMLElement>>('list');

  readonly term = signal('');
  readonly opened = signal(false);
  /** Hay una búsqueda o el campo está abierto. */
  readonly active = computed(() => this.opened() || this.term() !== '' || this.focusedId() !== null);
  readonly hasTerm = computed(() => this.term().trim() !== '');

  private readonly result = computed(() => searchFloorTables(this.items(), this.term()));
  readonly rows = computed<SearchRow[]>(() =>
    this.result().hits.map((item) => ({
      ...item,
      detail: [item.status, searchPersonOf(item, this.term())].filter(Boolean).join(' · '),
    })),
  );

  /** Fila elegida con las flechas; `null` = la mesa enfocada o la primera. */
  private readonly pickedId = signal<number | null>(null);
  readonly activeId = computed(() => {
    const hits = this.result().hits;
    const has = (id: number | null): boolean => id !== null && hits.some((hit) => hit.id === id);
    if (has(this.pickedId())) return this.pickedId();
    return has(this.focusedId()) ? this.focusedId() : (hits[0]?.id ?? null);
  });

  private typingTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.cancelTyping());
  }

  /** Medidas del buscador dentro del plano. */
  frame(): { right: number; listTop: number; listHeight: number } {
    const bar = this.field().nativeElement.parentElement as HTMLElement;
    return {
      right: this.host.offsetLeft + this.host.offsetWidth,
      listTop: this.host.offsetTop + bar.offsetHeight,
      listHeight: this.list()?.nativeElement.scrollHeight ?? 0,
    };
  }

  onFocus(): void {
    this.opened.set(true);
    this.areaNeeded.emit();
  }

  onBlur(): void {
    this.opened.set(false);
  }

  onInput(value: string): void {
    this.term.set(value);
    this.pickedId.set(null);
    this.list()?.nativeElement.scrollTo({ top: 0 });
    this.areaNeeded.emit();
    const focused = this.focusedId();
    if (focused !== null && !this.result().hits.some((hit) => hit.id === focused)) this.focusLost.emit();
    // El mapa espera a que la persona termine de escribir.
    this.cancelTyping();
    this.typingTimer = setTimeout(() => {
      this.typingTimer = null;
      if (!this.hasTerm()) {
        this.closed.emit();
        return;
      }
      const match = this.result().match;
      if (match) this.focusTable.emit({ id: match.id, keyboard: false });
    }, this.rows().length > 1 ? FLOOR_MOTION.typingBranchIdleMs : FLOOR_MOTION.typingIdleMs);
  }

  onKeydown(event: KeyboardEvent): void {
    // Enter de un teclado con sugerencias solo acepta la palabra.
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.moveActive(event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const id = this.activeId();
      if (id !== null && !event.repeat) this.choose(id, true);
    }
  }

  choose(id: number, keyboard: boolean): void {
    this.cancelTyping();
    this.pickedId.set(null);
    // Se guarda el teclado del celular, que taparía la mesa.
    this.field().nativeElement.blur();
    this.focusTable.emit({ id, keyboard });
  }

  close(): void {
    this.cancelTyping();
    this.term.set('');
    this.pickedId.set(null);
    this.opened.set(false);
    this.field().nativeElement.blur();
    this.closed.emit();
  }

  onEscape(event: Event): void {
    if (!this.active() || event.defaultPrevented || document.querySelector(OVERLAYS)) return;
    event.preventDefault();
    this.close();
  }

  private moveActive(step: 1 | -1): void {
    const hits = this.result().hits;
    if (hits.length === 0) return;
    const index = hits.findIndex((hit) => hit.id === this.activeId());
    const next = (index + step + hits.length) % hits.length;
    this.pickedId.set(hits[next].id);
    // Solo se desplaza la lista, nunca la página.
    const list = this.list()?.nativeElement;
    const row = list?.children[next] as HTMLElement | undefined;
    if (!list || !row) return;
    const top = row.offsetTop - list.offsetTop;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + row.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = top + row.offsetHeight - list.clientHeight;
    }
  }

  private cancelTyping(): void {
    if (this.typingTimer !== null) clearTimeout(this.typingTimer);
    this.typingTimer = null;
  }
}
