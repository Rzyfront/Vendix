import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import type { ApiMissingItem } from '../../../core/utils/parse-api-error';

/**
 * FQ2 (RQ2.5) · «Qué falta y cómo completarlo».
 *
 * Pinta `details.missing[]` de `FISCAL_PROCESS_NOT_READY` como una lista con
 * un enlace por pendiente. Es un componente aparte —y no un bloque dentro de
 * un banner— porque lo van a usar el asistente fiscal, Operación fiscal, la
 * facturación y la nómina; se pone dentro del cuerpo de `<app-alert-banner>`.
 * No pinta nada si la lista está vacía.
 */
@Component({
  selector: 'app-api-missing-list',
  standalone: true,
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (items().length) {
      <div class="mt-1">
        <p class="text-sm font-semibold">{{ heading() }}</p>
        <ul class="mt-1 list-disc space-y-1 pl-5 text-sm">
          @for (item of items(); track $index) {
            <li>
              <span>{{ item.message }}</span>
              @if (item.actionRoute) {
                <a
                  class="ml-1 font-semibold underline underline-offset-2"
                  [routerLink]="item.actionRoute"
                  >{{ actionLabel() }}</a
                >
              }
            </li>
          }
        </ul>
      </div>
    }
  `,
})
export class ApiMissingListComponent {
  readonly items = input<ApiMissingItem[]>([]);
  readonly heading = input('Qué falta y cómo completarlo');
  readonly actionLabel = input('Completar');
}
