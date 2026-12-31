import { Component, input, output } from '@angular/core';

import { BadgeComponent, IconComponent } from '../../../../../../../shared/components/index';
import type { ProductionSessionPlant } from '../../../../restaurant-ops/production/interfaces';
import { ALL_PLANTS } from '../../../services/plant-selection.util';

/**
 * QUI-1532 — entry of «Órdenes de producción» with several plants: the plant is
 * chosen first, with the same cards as the station of the KDS.
 */
@Component({
  selector: 'app-plant-picker',
  standalone: true,
  imports: [IconComponent, BadgeComponent],
  template: `
    <section class="plant-picker" aria-labelledby="plant-picker-title">
      <h2 id="plant-picker-title" class="plant-picker__title">¿En qué planta vas a trabajar?</h2>
      <div class="plant-picker__grid">
        @for (plant of plants(); track plant.id) {
          <button
            type="button"
            class="plant-card"
            [disabled]="busy()"
            [attr.data-testid]="'plant-card-' + plant.id"
            (click)="picked.emit(plant.id)"
          >
            <app-icon name="factory" [size]="22" />
            <span class="plant-card__name">{{ plant.name }}</span>
            @if (plant.code) {
              <span class="plant-card__code">{{ plant.code }}</span>
            }
            @if (plant.is_default) {
              <app-badge variant="primary">Por defecto</app-badge>
            }
          </button>
        }
      </div>
      <button
        type="button"
        class="plant-picker__all"
        data-testid="plant-picker-all"
        [disabled]="busy()"
        (click)="picked.emit(allPlants)"
      >
        Ver todas las plantas
      </button>
    </section>
  `,
  styleUrl: './plant-picker.component.scss',
})
export class PlantPickerComponent {
  readonly plants = input.required<ReadonlyArray<ProductionSessionPlant>>();
  /** The session is being opened: no second choice until it answers. */
  readonly busy = input(false);
  readonly picked = output<number | typeof ALL_PLANTS>();

  protected readonly allPlants = ALL_PLANTS;
}
