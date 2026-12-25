import { NgClass } from '@angular/common';
import { Component, computed, input, output, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { interval } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  EmptyStateComponent,
  IconComponent,
  InputsearchComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { Table } from '../../interfaces';
import {
  buildOccupiedCards,
  groupOccupiedCardsByZone,
  OCCUPIED_STATUS_META,
  occupiedElapsed,
  OccupiedStatus,
  occupiedStatusFilters,
  searchOccupiedCards,
} from '../../utils/occupied-tables.util';
import type { TableActionsRequest } from '../../utils/table-actions.util';
import { rememberInHomePanel } from '../../../../dashboard/home-panels/home-panel-memory.service';

/**
 * QUI-1326 — «Ocupadas»: las mesas con cuenta abierta en tarjetas, con el
 * lenguaje visual de Servicios › Estaciones (filtros por estado, secciones por zona y
 * tarjetas con «Ver cuenta» y el menú «⋯»).
 */
@Component({
  selector: 'app-occupied-tables-board',
  standalone: true,
  imports: [
    NgClass,
    BadgeComponent,
    ButtonComponent,
    CurrencyPipe,
    EmptyStateComponent,
    FormsModule,
    IconComponent,
    InputsearchComponent,
    SpinnerComponent,
  ],
  templateUrl: './occupied-tables-board.component.html',
})
export class OccupiedTablesBoardComponent {
  readonly tables = input.required<Table[]>();
  /** Cuentas pagadas según el aviso en vivo, antes de releer el plano. */
  readonly paidSessionIds = input<ReadonlySet<number>>(new Set());
  readonly loading = input(false);
  readonly failed = input(false);
  /** QUI-1328 — media pantalla: las columnas salen del ancho propio, no del viewport. */
  readonly compact = input(false);

  /** Abrir la cuenta: tocar la tarjeta o «Ver cuenta». */
  readonly tableClicked = output<Table>();
  /** Mesas con «⋯»: las que tienen alguna acción permitida (QUI-1389). */
  readonly actionTableIds = input<ReadonlySet<number>>(new Set<number>());
  /** «⋯»: el mismo menú de acciones del plano. */
  readonly tableOptions = output<TableActionsRequest>();
  readonly retry = output<void>();

  /** Un solo reloj por segundo para los cronómetros de todas las tarjetas. */
  private readonly now = signal(Date.now());

  private readonly searchBox = viewChild(InputsearchComponent);

  readonly search = signal('');
  readonly statusFilter = signal<OccupiedStatus | 'all'>('all');
  readonly statusMeta = OCCUPIED_STATUS_META;

  readonly cards = computed(() => buildOccupiedCards(this.tables(), this.paidSessionIds()));
  private readonly foundCards = computed(() =>
    searchOccupiedCards(this.cards(), this.search()),
  );
  readonly filters = computed(() =>
    occupiedStatusFilters(this.foundCards(), this.statusFilter()),
  );
  readonly visibleCards = computed(() => {
    const status = this.statusFilter();
    return status === 'all'
      ? this.foundCards()
      : this.foundCards().filter((card) => card.status === status);
  });

  readonly groups = computed(() => groupOccupiedCardsByZone(this.visibleCards()));

  constructor() {
    rememberInHomePanel('occupied', {
      search: this.search,
      statusFilter: this.statusFilter,
    });
    interval(1000)
      .pipe(takeUntilDestroyed())
      .subscribe(() => this.now.set(Date.now()));
  }

  elapsed(openedAt: number): string {
    return occupiedElapsed(openedAt, this.now());
  }

  openOptions(event: Event, table: Table): void {
    const anchor = (event.target as HTMLElement).closest('button') ?? (event.target as HTMLElement);
    this.tableOptions.emit({ table, anchor });
  }

  /** Teclado sobre la tarjeta; sin `preventDefault`, Espacio desplaza la página. */
  openFromKeyboard(event: Event, table: Table): void {
    event.preventDefault();
    this.tableClicked.emit(table);
  }

  clearFilters(): void {
    this.statusFilter.set('all');
    this.search.set('');
    this.searchBox()?.setValue('');
  }
}
