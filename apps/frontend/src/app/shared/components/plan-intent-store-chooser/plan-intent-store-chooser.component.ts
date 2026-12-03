import { ChangeDetectionStrategy, Component, input, model, output } from '@angular/core';

import { ModalComponent } from '../modal/modal.component';
import { IconComponent } from '../icon/icon.component';

export interface PlanIntentStoreOption {
  id: number;
  name: string;
  slug: string;
}

/**
 * S8 — asks which store the chosen plan is bought for. The store used last is
 * listed first and marked.
 */
@Component({
  selector: 'app-plan-intent-store-chooser',
  standalone: true,
  imports: [ModalComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      title="¿Para qué tienda es el plan?"
      subtitle="Elige a cuál le quieres comprar el plan"
      size="md"
      [dialog]="true"
      (closed)="onClosed()"
    >
      <ul class="space-y-2" data-testid="store-chooser-list">
        @for (store of stores(); track store.id; let first = $first) {
          <li>
            <button
              type="button"
              class="w-full min-h-11 flex items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-left transition-colors hover:bg-primary/5 hover:border-primary/25 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
              [attr.data-store-id]="store.id"
              (click)="pick(store)"
            >
              <span class="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary-on-tint">
                <app-icon name="store" [size]="16" />
              </span>
              <span class="flex-1 min-w-0">
                <span class="block text-sm font-semibold text-text-primary truncate">{{ store.name }}</span>
                @if (first) {
                  <span class="block text-xs text-text-secondary">La última que usaste</span>
                }
              </span>
              <app-icon name="chevron-right" [size]="16" class="text-text-secondary" />
            </button>
          </li>
        }
      </ul>
    </app-modal>
  `,
})
export class PlanIntentStoreChooserComponent {
  readonly stores = input<PlanIntentStoreOption[]>([]);
  readonly chosen = output<PlanIntentStoreOption>();
  readonly dismissed = output<void>();

  readonly isOpen = model(true);
  private picked = false;

  pick(store: PlanIntentStoreOption): void {
    this.picked = true;
    this.chosen.emit(store);
    this.isOpen.set(false);
  }

  onClosed(): void {
    if (!this.picked) this.dismissed.emit();
  }
}
