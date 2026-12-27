import { Component, computed, input, output, signal } from '@angular/core';
import {
  BadgeComponent,
  BadgeVariant,
  IconComponent,
} from '../../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../../shared/pipes/index';
import { AppImageDirective } from '../../../../../../../shared/directives/app-image.directive';

/** Estado de la línea: color y rótulo fijos, con ticket y tiempo si pasó por cocina. */
export interface TableItemLineStatus {
  label: string;
  variant: BadgeVariant;
  icon: string;
  /** Explicación larga (tooltip y lector de pantalla). */
  hint?: string | null;
  ticketNumber?: number | null;
  /** Tiempo desde el envío, ya como texto («18 min»). */
  elapsed?: string | null;
  /** Pasó el tiempo de preparación (regla de Cocina): el tiempo se destaca. */
  late?: boolean;
}

/** Lo que se lee de una línea, siempre en el mismo orden, en todo Mesas. */
export interface TableItemLineView {
  /** Cantidad: «2×»; vacía en una cuenta dividida por partes (el «50 %» va en `detail`). */
  lead: string;
  /** Foto del producto; `null` muestra el ícono y sin definir no reserva lugar. */
  image?: string | null;
  name: string;
  variant?: string | null;
  addons?: readonly string[];
  note?: string | null;
  takeaway?: boolean;
  promotion?: string | null;
  /** Dato extra en texto («Impuesto $1.200»). */
  detail?: string | null;
  status?: TableItemLineStatus | null;
  cancelled?: { reason: string | null; suffix: string | null } | null;
  total?: number | null;
  /** Precio por unidad; solo si aporta (más de una unidad). */
  unitPrice?: number | null;
  /** Total antes de la promoción: se muestra tachado. */
  listTotal?: number | null;
  savings?: number | null;
}

/** La única acción principal de la línea. */
export interface TableItemLineAction {
  label: string;
  /** Resto del rótulo («a cocina»): se omite cuando la lista no tiene el ancho completo. */
  labelRest?: string;
  icon: string;
  tone: 'strong' | 'warning' | 'quiet';
  ariaLabel?: string;
  hint?: string | null;
  loading?: boolean;
}

export interface TableItemLineRemove {
  ariaLabel: string;
  icon?: string;
  /** Con motivo, el botón se ve pero no se puede tocar. */
  disabledReason?: string | null;
  loading?: boolean;
}

/**
 * QUI-1346 — la línea de producto de Mesas: cuenta de la mesa, cuentas
 * divididas y agregar productos. Solo presentación: quien la usa decide qué
 * acciones hay y qué hace cada una.
 *
 * Los botones son nativos y no `app-button` porque su tamaño (32 px; 44 donde
 * se toca con el dedo) sale de `_columns.scss`, igual que el ancho de la columna
 * de acciones. `data-ui-dense` los deja fuera del mínimo táctil global.
 */
@Component({
  selector: 'app-table-item-line',
  standalone: true,
  imports: [AppImageDirective, BadgeComponent, IconComponent, CurrencyPipe],
  templateUrl: './table-item-line.component.html',
  styleUrl: './table-item-line.component.scss',
  host: { 'data-ui-dense': '' },
})
export class TableItemLineComponent {
  readonly line = input.required<TableItemLineView>();
  readonly action = input<TableItemLineAction | null>(null);
  readonly remove = input<TableItemLineRemove | null>(null);
  readonly noteEditable = input(false);
  readonly noteBusy = input(false);

  /** Foto que no cargó: su lugar lo toma el ícono. */
  protected readonly brokenImage = signal<string | null>(null);

  readonly actionClicked = output<void>();
  readonly noteClicked = output<void>();
  readonly removeClicked = output<void>();

  readonly hasControls = computed(
    () =>
      !!this.line().status || !!this.action() || !!this.remove() || this.noteEditable(),
  );

  /** Solo eliminar: cabe en la misma fila, sin fila de controles. */
  readonly onlyRemove = computed(
    () => !this.line().status && !this.action() && !this.noteEditable(),
  );

  readonly noteLabel = computed(() =>
    this.line().note
      ? `Editar nota de ${this.line().name}`
      : `Agregar nota a ${this.line().name}`,
  );
}
