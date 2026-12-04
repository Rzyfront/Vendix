import { Component, computed, inject, input } from '@angular/core';
import { Router } from '@angular/router';

import {
  PENDING_FAMILY_LABELS,
  PENDING_FAMILY_ORDER,
  PendingFamily,
  PendingItem,
  pendingItemText,
} from '../../../core/models/fiscal-pending.model';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';

interface PendingGroup {
  family: PendingFamily;
  title: string;
  items: { item: PendingItem; text: string }[];
}

/**
 * F5-R13 / F5-R16 · Lista de lo que falta para emitir, agrupada por área.
 * Una sola presentación para el asistente y para Operación fiscal; los datos
 * vienen del backend (`FiscalPendingService`), aquí no se calcula nada.
 * Muestra nombres de tienda, nunca ids (F5-R17).
 */
@Component({
  selector: 'app-fiscal-pending-list',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  template: `
    @if (groups().length) {
      <div class="flex flex-col gap-3" data-testid="fiscal-pending-list">
        @for (group of groups(); track group.family) {
          <section class="flex flex-col gap-2" [attr.aria-label]="group.title">
            <h3 class="text-xs font-bold uppercase text-[var(--color-text-secondary)]">
              {{ group.title }}
            </h3>
            @for (entry of group.items; track $index) {
              <div
                class="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3"
                data-testid="fiscal-pending-item"
              >
                <app-icon
                  name="alert-circle"
                  [size]="16"
                  class="shrink-0 text-[var(--color-warning)]"
                ></app-icon>
                <span class="min-w-0 flex-1 text-sm text-[var(--color-text-primary)]">
                  {{ entry.text }}
                </span>
                <app-button
                  variant="ghost"
                  size="sm"
                  data-testid="fiscal-pending-resolve"
                  (clicked)="resolve(entry.item)"
                >
                  Ir a resolverlo
                </app-button>
              </div>
            }
          </section>
        }
      </div>
    }
  `,
})
export class FiscalPendingListComponent {
  private readonly router = inject(Router);

  readonly items = input<readonly PendingItem[]>([]);

  readonly groups = computed<PendingGroup[]>(() => {
    const items = this.items();
    return PENDING_FAMILY_ORDER.map((family) => ({
      family,
      title: PENDING_FAMILY_LABELS[family],
      items: items
        .filter((item) => item.family === family)
        .map((item) => ({ item, text: pendingItemText(item) })),
    })).filter((group) => group.items.length > 0);
  });

  resolve(item: PendingItem): void {
    if (item.action_route) void this.router.navigateByUrl(item.action_route);
  }
}
