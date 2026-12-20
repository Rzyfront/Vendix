import { NgClass } from '@angular/common';
import { Component, computed, input, output, signal, viewChild } from '@angular/core';
import {
  BadgeComponent,
  EmptyStateComponent,
  IconComponent,
  InputsearchComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { Table } from '../../interfaces';
import { elapsedLabel } from '../../utils/my-deliveries.util';
import {
  buildOccupiedCards,
  OCCUPIED_STATUS_META,
  OccupiedStatus,
  occupiedStatusFilters,
  searchOccupiedCards,
} from '../../utils/occupied-tables.util';

/**
 * QUI-1326 — «Ocupadas»: las mesas con cuenta abierta en tarjetas, con el
 * lenguaje visual de Servicios › Estaciones (filtros por estado y cuadrícula).
 */
@Component({
  selector: 'app-occupied-tables-board',
  standalone: true,
  imports: [
    NgClass,
    BadgeComponent,
    CurrencyPipe,
    EmptyStateComponent,
    IconComponent,
    InputsearchComponent,
    SpinnerComponent,
  ],
  templateUrl: './occupied-tables-board.component.html',
})
export class OccupiedTablesBoardComponent {
  readonly tables = input.required<Table[]>();
  readonly loading = input(false);
  readonly failed = input(false);
  /** Reloj de la página (ms) para «hace cuánto está abierta». */
  readonly now = input.required<number>();

  readonly tableClicked = output<Table>();
  readonly retry = output<void>();

  private readonly searchBox = viewChild(InputsearchComponent);

  readonly search = signal('');
  readonly statusFilter = signal<OccupiedStatus | 'all'>('all');
  readonly statusMeta = OCCUPIED_STATUS_META;

  readonly cards = computed(() => buildOccupiedCards(this.tables()));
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

  elapsed(openedAt: number): string {
    return elapsedLabel(openedAt, this.now());
  }

  clearFilters(): void {
    this.statusFilter.set('all');
    this.search.set('');
    this.searchBox()?.setValue('');
  }
}
