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
 * cambia, en qué orden y qué queda por hacer a mano. El cambio de modo de hoy
 * no traslada nada (T161), así que lo dice ANTES de cambiar.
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
            variant="warning"
            icon="alert-triangle"
            heading="Antes de cambiar, ten en cuenta"
            data-testid="same-nit-guide-warning"
          >
            <ul class="list-disc space-y-1 pl-4">
              <li>
                El certificado, la habilitación y la numeración de la tienda que
                ya factura no pasan solos a la organización. Tendrás que
                configurarlos aquí después del cambio.
              </li>
              <li>
                Mientras no termines el paso 3, ninguna tienda podrá facturar.
                Ten a la mano el certificado y los datos de la DIAN.
              </li>
              <li>
                Si alguna tienda ya emite documento soporte o nómina
                electrónica, tampoco pasan solos: actívalos aquí después del
                cambio, igual que la factura.
              </li>
              <li>
                El cambio solo se puede hacer al inicio del mes, antes de emitir
                el primer documento.
              </li>
              <li>
                Si alguna tienda factura con otro NIT, no hagas este cambio:
                todas quedarían con el de la organización.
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
                Desde ese momento todas tus tiendas facturan con el NIT de la
                organización. Antes de confirmar verás si algo lo impide.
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
                3. Configura la facturación de la organización
              </p>
              <p class="text-sm text-[var(--color-text-secondary)]">
                Esto se hace a mano: los datos de la empresa, el certificado, la
                habilitación de cada documento y la numeración de cada tienda.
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
