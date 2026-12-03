import { Component, computed, inject } from '@angular/core';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { CardComponent } from '../../../../shared/components/card/card.component';
import { IconComponent } from '../../../../shared/components/icon/icon.component';
import { StickyHeaderComponent } from '../../../../shared/components/sticky-header/sticky-header.component';
import { API_PARTNER_APP_NAME } from '../api-partner-layout.config';

/**
 * «Cuenta» of the partner app (S18): who is signed in, which partner account
 * it is and how the plan is charged. Read-only; no AI, no counters (H1).
 */
@Component({
  selector: 'app-partner-account',
  standalone: true,
  imports: [StickyHeaderComponent, CardComponent, ButtonComponent, IconComponent],
  template: `
    <div class="w-full">
      <app-sticky-header
        title="Cuenta"
        subtitle="Tu cuenta de aliado"
        icon="user-circle"
      />

      <div class="grid gap-4 p-2 md:grid-cols-2 md:p-4">
        <app-card title="Aliado">
          <dl class="space-y-3 text-sm" data-testid="partner-account-identity">
            <div>
              <dt class="text-text-secondary">Organización</dt>
              <dd class="font-medium text-text-primary">{{ organizationName() }}</dd>
            </div>
            <div>
              <dt class="text-text-secondary">Usuario</dt>
              <dd class="font-medium text-text-primary">{{ userName() }}</dd>
            </div>
            <div>
              <dt class="text-text-secondary">Correo</dt>
              <dd class="font-medium text-text-primary">{{ userEmail() }}</dd>
            </div>
          </dl>
        </app-card>

        <app-card title="Plan">
          <div class="space-y-3 text-sm" data-testid="partner-account-plan">
            <p class="flex items-center gap-2 font-medium text-text-primary">
              <app-icon name="receipt" [size]="16" />
              {{ appName }}
            </p>
            <p class="text-text-secondary">
              Cada comercio se paga por separado con su suscripción anual al plan.
              Sin el pago, el comercio se puede configurar pero no emite.
            </p>
            <p class="text-text-secondary">Emisión ilimitada: sin tope de documentos.</p>
          </div>
        </app-card>
      </div>

      <div class="px-2 pb-4 md:px-4">
        <app-button variant="outline" size="md" (clicked)="logout()">
          <app-icon name="log-out" [size]="16" slot="icon" />
          Cerrar sesión
        </app-button>
      </div>
    </div>
  `,
})
export class PartnerAccountComponent {
  private readonly authFacade = inject(AuthFacade);

  readonly appName = API_PARTNER_APP_NAME;
  readonly organizationName = computed(
    () => this.authFacade.userOrganizationName() || '—',
  );
  readonly userName = computed(() => this.authFacade.userName() || '—');
  readonly userEmail = computed(() => this.authFacade.userEmail() || '—');

  logout(): void {
    this.authFacade.logout();
  }
}
