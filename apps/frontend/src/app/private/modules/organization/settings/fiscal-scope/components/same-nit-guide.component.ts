import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
} from '../../../../../../shared/components';
import {
  OPERATING_SCOPE_ROUTE,
  SAME_NIT_GUIDE_PARAMS,
} from '../../../../../../shared/components/same-nit-notice/same-nit.model';
import type { FiscalScopeValue } from '../services/fiscal-scope.service';

type StepState = 'done' | 'current' | 'pending';

/**
 * QUI-1451 · Guía para quien llega desde una tienda con un NIT repetido: qué
 * cambia, en qué orden y qué queda por revisar. El cambio conserva lo que la
 * tienda ya tiene habilitado.
 */
@Component({
  selector: 'app-same-nit-guide',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AlertBannerComponent, ButtonComponent, CardComponent, IconComponent, RouterLink],
  template: `
    <app-card [responsivePadding]="true">
      <div class="space-y-4" data-testid="same-nit-guide">
        <div>
          <h2 class="text-base font-semibold text-[var(--color-text-primary)]">
            Tus tiendas usan el mismo NIT
          </h2>
          <p class="mt-1 text-sm text-[var(--color-text-secondary)]">
            Ante la DIAN, un NIT es una sola empresa, y tus tiendas son sus
            establecimientos. Se configura una sola vez aquí, en la organización,
            y cada tienda recibe su propia numeración.
          </p>
        </div>

        @if (fiscalScope() === 'STORE') {
          <app-alert-banner
            variant="info"
            icon="info"
            heading="Antes de cambiar, ten en cuenta"
            data-testid="same-nit-guide-warning"
          >
            <ul class="list-disc space-y-1 pl-4">
              <li>
                El certificado, la habilitación y la numeración de tus tiendas
                se conservan. No repites las pruebas de la DIAN.
              </li>
              <li>
                El cambio se hace al empezar un mes, antes de la primera factura.
                Si este mes ya facturaste, lo dejas programado para el día 1.
              </li>
              <li>
                Si alguna tienda ya emite documento soporte o nómina
                electrónica, también se conservan.
              </li>
              <li>
                Si alguna tienda factura con otro NIT, el cambio no se puede
                hacer: esa tienda dejaría de facturar.
              </li>
            </ul>
          </app-alert-banner>
        }

        <ol class="space-y-3">
          <li class="flex gap-3" data-testid="same-nit-step-1" [attr.data-state]="steps()[0]">
            <app-icon [name]="icon(steps()[0])" [size]="20" [class]="iconClass(steps()[0])"></app-icon>
            <div class="min-w-0 flex-1 space-y-2">
              <p class="text-sm font-semibold text-[var(--color-text-primary)]">
                1. Pon el modo operativo en «Organización»
              </p>
              <p class="text-sm text-[var(--color-text-secondary)]">
                El modo operativo dice si tus tiendas comparten inventario,
                compras y reportes. Es distinto del modo fiscal, pero hace falta
                para facturar con un solo NIT.
              </p>
              @if (steps()[0] === 'current') {
                <a
                  class="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-[var(--color-primary)] underline"
                  [routerLink]="operatingScopeRoute"
                  [queryParams]="guideParams"
                >
                  Cambiar el modo operativo
                </a>
              }
            </div>
          </li>

          <li class="flex gap-3" data-testid="same-nit-step-2" [attr.data-state]="steps()[1]">
            <app-icon [name]="icon(steps()[1])" [size]="20" [class]="iconClass(steps()[1])"></app-icon>
            <div class="min-w-0 flex-1 space-y-2">
              <p class="text-sm font-semibold text-[var(--color-text-primary)]">
                2. Pon el modo fiscal en «Organización»
              </p>
              <p class="text-sm text-[var(--color-text-secondary)]">
                Desde ese momento todas tus tiendas facturan con el mismo NIT.
                Antes de confirmar verás qué cambia, qué se conserva y qué falta.
              </p>
              @if (steps()[1] === 'current') {
                <app-button
                  variant="primary"
                  size="sm"
                  customClasses="min-h-11"
                  [disabled]="!editable()"
                  (clicked)="changeFiscalScope.emit()"
                >
                  Revisar y cambiar el modo fiscal
                </app-button>
              }
            </div>
          </li>

          <li class="flex gap-3" data-testid="same-nit-step-3" [attr.data-state]="steps()[2]">
            <app-icon [name]="icon(steps()[2])" [size]="20" [class]="iconClass(steps()[2])"></app-icon>
            <div class="min-w-0 flex-1 space-y-2">
              <p class="text-sm font-semibold text-[var(--color-text-primary)]">
                3. Revisa la facturación de la organización
              </p>
              <p class="text-sm text-[var(--color-text-secondary)]">
                Lo que ya tenías habilitado pasa solo. Aquí activas los documentos
                que falten y le das numeración a las tiendas que no tenían.
              </p>
              @if (steps()[2] === 'current') {
                <ul class="space-y-1">
                  @for (link of manualLinks; track link.route) {
                    <li>
                      <a
                        class="inline-flex min-h-11 items-center text-sm font-semibold text-[var(--color-primary)] underline"
                        [routerLink]="link.route"
                      >
                        {{ link.label }}
                      </a>
                    </li>
                  }
                </ul>
              }
            </div>
          </li>
        </ol>
      </div>
    </app-card>
  `,
})
export class SameNitGuideComponent {
  readonly operatingScope = input.required<FiscalScopeValue>();
  readonly fiscalScope = input.required<FiscalScopeValue>();
  readonly editable = input(true);
  readonly changeFiscalScope = output<void>();

  readonly operatingScopeRoute = OPERATING_SCOPE_ROUTE;
  readonly guideParams = SAME_NIT_GUIDE_PARAMS;
  readonly manualLinks = [
    { label: 'Activar la factura electrónica', route: '/admin/invoicing/activation' },
    {
      label: 'Activar los demás documentos y dar a cada tienda su numeración',
      route: '/admin/invoicing/establishments',
    },
  ];

  readonly steps = computed<[StepState, StepState, StepState]>(() => {
    if (this.fiscalScope() === 'ORGANIZATION') return ['done', 'done', 'current'];
    return this.operatingScope() === 'ORGANIZATION'
      ? ['done', 'current', 'pending']
      : ['current', 'pending', 'pending'];
  });

  icon(state: StepState): string {
    return state === 'done' ? 'check-circle' : state === 'current' ? 'arrow-right' : 'circle';
  }

  iconClass(state: StepState): string {
    const color =
      state === 'done'
        ? 'text-[var(--color-success)]'
        : state === 'current'
          ? 'text-[var(--color-primary)]'
          : 'text-[var(--color-text-secondary)]';
    return `mt-0.5 shrink-0 ${color}`;
  }
}
