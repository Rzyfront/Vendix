import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  Injector,
  input,
  model,
  output,
  signal,
} from '@angular/core';

import { IconComponent } from '../../../../../../../shared/components';
import { PosOpenTableModalComponent } from '../../pos-open-table-modal.component';
import { PosRestaurantIntegrationService } from '../../../services/pos-restaurant-integration.service';
import { CartState } from '../../../models/cart.model';
import type { Table } from '../../../../restaurant-ops/tables/interfaces';

export type EntregaChoice = 'mesa' | 'llevar' | 'enviar';

/**
 * Paso · Entrega — `app-pos-entrega-step`.
 *
 * Primer paso del checkout POS unificado (Consumir / Para llevar / Enviar).
 * Absorbe el paso Consumo (`pos-consumo-step`) y consolida la decisión de fulfillment
 * adentro del modal.
 *
 * - 'mesa' (Consumo en mesa): visible solo si el tenant es restaurante (`isRestaurantMode`).
 *   Integra el picker de mesa en modo selección pura (QUI-535).
 * - 'llevar' (Para llevar): entrega directa en mostrador (default).
 * - 'enviar' (Enviar a domicilio): inserta dinámicamente el paso Envío en el shell.
 */
@Component({
  selector: 'app-pos-entrega-step',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, PosOpenTableModalComponent],
  templateUrl: './pos-entrega-step.component.html',
  styleUrl: './pos-entrega-step.component.scss',
})
export class PosEntregaStepComponent {
  private readonly integration = inject(PosRestaurantIntegrationService);
  private readonly injector = inject(Injector);

  // ── Inputs ───────────────────────────────────────────────────────────────
  readonly cartState = input<CartState | null>(null);
  readonly tableId = input<number | null>(null);
  readonly initialChoice = input<EntregaChoice>('llevar');
  /** R1 — a scheduled order is picked up or delivered later: no table option. */
  readonly allowTable = input<boolean>(true);

  // ── State ────────────────────────────────────────────────────────────────
  readonly isRestaurantMode = computed<boolean>(() =>
    this.integration.isRestaurantMode(),
  );

  /** «Para consumir en mesa» is offered (restaurant, not while scheduling). */
  readonly showTable = computed<boolean>(() => this.isRestaurantMode() && this.allowTable());

  readonly availableChoices = computed<EntregaChoice[]>(() =>
    this.showTable() ? ['mesa', 'llevar', 'enviar'] : ['llevar', 'enviar'],
  );

  readonly choice = model<EntregaChoice>('llevar');

  /** Mesa elegida por el operador en el picker (modo selección pura). */
  readonly pickedTable = signal<Table | null>(null);
  readonly openTablePicker = signal(false);

  // ── Precedencia: operador siempre gana ────────────────────────────────────
  readonly effectiveTableId = computed<number | null>(
    () => this.pickedTable()?.id ?? this.tableId(),
  );

  readonly checkoutTableId = computed<number | null>(() =>
    this.choice() === 'mesa' ? this.effectiveTableId() : null,
  );

  readonly hasSelectedTable = computed<boolean>(
    () => this.effectiveTableId() != null,
  );

  readonly selectedTableLabel = computed<string>(() => {
    const picked = this.pickedTable();
    if (picked?.name) {
      return `${picked.name}${picked.zone ? ' · ' + picked.zone : ''}`;
    }
    const externalId = this.tableId();
    if (externalId == null) return '';
    const table = this.integration.currentTableSession()?.table;
    if (table?.name && table.id === externalId) {
      return `${table.name}${table.zone ? ' · ' + table.zone : ''}`;
    }
    return '';
  });

  readonly tablePillText = computed<string>(() => {
    const label = this.selectedTableLabel();
    return label ? `${label} seleccionada` : 'Mesa seleccionada';
  });

  readonly needsTable = computed<boolean>(
    () => this.choice() === 'mesa' && this.effectiveTableId() == null,
  );

  // ── Outputs ──────────────────────────────────────────────────────────────
  readonly advanceRequested = output<void>();

  // ── Handlers ─────────────────────────────────────────────────────────────
  /**
   * R2 — one tap decides: «Para llevar» and «Domicilio» ask the shell to move
   * on right away. «Para consumir en mesa» waits for its table: the first tap
   * selects it, a second one opens the picker, and picking the table moves on.
   */
  onOptionClick(next: EntregaChoice): void {
    const reselected = next === this.choice();
    if (!reselected) this.onOptionChange(next);
    if (next === 'mesa' && this.needsTable()) {
      if (reselected) this.openTablePicker.set(true);
      return;
    }
    this.advanceRequested.emit();
  }

  onOptionChange(next: EntregaChoice): void {
    this.choice.set(next);
    if (next !== 'mesa') {
      this.pickedTable.set(null);
    }
  }

  onTableSelected(table: Table): void {
    this.openTablePicker.set(false);
    if (!table) return;
    this.pickedTable.set(table);
    this.advanceRequested.emit();
  }

  onKeyDown(event: KeyboardEvent): void {
    const choices = this.availableChoices();
    if (choices.length <= 1) return;

    let step = 0;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') step = 1;
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') step = -1;
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    const curIdx = choices.indexOf(this.choice());
    this.onOptionChange(choices[(curIdx + step + choices.length) % choices.length]);
    // H2 — roving focus: the checked radio takes the focus, so the next Enter
    // (native click on the focused button) confirms the option just chosen.
    const group = event.currentTarget as HTMLElement | null;
    afterNextRender(
      () => group?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus(),
      { injector: this.injector },
    );
  }
}
