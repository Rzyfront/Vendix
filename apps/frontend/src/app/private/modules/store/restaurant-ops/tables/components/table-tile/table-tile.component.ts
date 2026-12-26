import { Component, computed, input } from '@angular/core';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { FloorTone } from '../../utils/occupied-tables.util';
import { floorLabelOf } from '../table-floor-map/floor-map-label.util';

/**
 * QUI-1434 — la mesa del plano en tarjeta pequeña, para las listas donde se
 * elige una. Comparte con el plano los colores, la franja y el número
 * (`styles/_table-card.scss`). Solo pinta: el botón y su nombre accesible los
 * pone quien la usa.
 */
@Component({
  selector: 'app-table-tile',
  standalone: true,
  imports: [IconComponent],
  templateUrl: './table-tile.component.html',
  styleUrl: './table-tile.component.scss',
})
export class TableTileComponent {
  readonly name = input.required<string>();
  readonly tone = input.required<FloorTone>();
  /** «Ocupada» */
  readonly status = input.required<string>();
  /** «35 min»: va junto al estado o, si no cabe, en otra línea. */
  readonly statusDetail = input<string | null>(null);
  readonly zone = input<string | null>(null);
  readonly seats = input<string | null>(null);
  readonly selected = input(false);
  /** No se puede elegir: colores apagados. */
  readonly muted = input(false);

  readonly label = computed(() => floorLabelOf(this.name()));
}
