import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { AlertBannerComponent } from '../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import type { DispatchBlock } from '../../utils/dispatch-dishes.util';

/** «Aún no se puede despachar»: qué platos están listos y cuáles faltan en cocina. */
@Component({
  selector: 'app-dispatch-blocked-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AlertBannerComponent, ButtonComponent, ModalComponent],
  template: `
    <app-modal
      [isOpen]="block() !== null"
      title="Aún no se puede despachar"
      [subtitle]="block()?.orderNumber ? 'Orden #' + block()?.orderNumber : ''"
      size="sm"
      (closed)="closed.emit()"
    >
      @if (block(); as current) {
        <ul class="mb-4 divide-y divide-[var(--color-border)]">
          @for (dish of current.dishes; track $index) {
            <li class="flex items-center justify-between gap-3 py-2.5" data-testid="blocked-dish">
              <span class="min-w-0 text-[var(--fs-sm)] text-[var(--color-text-primary)]">{{
                dish.label
              }}</span>
              <span
                class="flex-shrink-0 rounded-full px-2.5 py-0.5 text-[var(--fs-xs)] font-medium"
                [class]="dish.ready ? 'bg-success-light text-success' : 'bg-warning-light text-warning'"
                >{{ dish.status }}</span
              >
            </li>
          }
        </ul>
        <app-alert-banner variant="warning" icon="alert-triangle">{{ current.message }}</app-alert-banner>
      }
      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" (clicked)="closed.emit()">Entendido</app-button>
      </div>
    </app-modal>
  `,
})
export class DispatchBlockedModalComponent {
  readonly block = input.required<DispatchBlock | null>();
  readonly closed = output<void>();
}
