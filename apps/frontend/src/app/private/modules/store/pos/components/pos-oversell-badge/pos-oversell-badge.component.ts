import { Component, input } from '@angular/core';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { TooltipComponent } from '../../../../../../shared/components/tooltip/tooltip.component';

/**
 * QUI-1355 — «Sobreventa» tag of a cart line. The explanation lives in the
 * tooltip (hover, tap or keyboard focus) and in the accessible name, so screen
 * readers get it without opening anything. The tag only informs: its click
 * never reaches the cart line.
 */
@Component({
  selector: 'app-pos-oversell-badge',
  standalone: true,
  imports: [BadgeComponent, TooltipComponent],
  host: { class: 'inline-flex', '(click)': '$event.stopPropagation()' },
  template: `
    <app-tooltip [content]="detail()" size="sm" color="default" [openOnTap]="true">
      <button
        type="button"
        class="-my-1 flex min-h-7 items-center rounded-full"
        [attr.aria-label]="'Sobreventa. ' + detail()"
        data-testid="cart-oversell-badge"
      >
        <app-badge variant="warning" size="xs">Sobreventa</app-badge>
      </button>
    </app-tooltip>
  `,
})
export class PosOversellBadgeComponent {
  /** Short explanation, e.g. «Pides 1 y hay 0 disponibles. Actualiza el inventario.» */
  readonly detail = input.required<string>();
}
