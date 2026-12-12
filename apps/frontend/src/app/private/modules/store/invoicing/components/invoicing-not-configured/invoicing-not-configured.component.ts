import { Component, computed, inject, input, model } from '@angular/core';
import { Router } from '@angular/router';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
} from '../../../../../../shared/components';
import { DianGateReason } from '../../state/selectors/invoicing.selectors';

@Component({
  selector: 'app-invoicing-not-configured',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, IconComponent],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      (cancel)="onCancel()"
      [title]="title()"
      size="md"
    >
      <div class="p-4 md:p-6 space-y-4">
        <div class="flex items-start gap-3">
          <div
            class="w-10 h-10 rounded-full bg-warning-light flex items-center justify-center text-warning flex-shrink-0"
          >
            <app-icon name="alert-triangle" [size]="20"></app-icon>
          </div>
          <div class="flex-1 min-w-0">
            <p class="text-sm text-text-primary leading-relaxed">
              {{ message() }}
            </p>
            @if (!isPermissionIssue()) {
              <p class="text-xs text-text-secondary mt-2">
                Ve a la configuración DIAN para completar los datos antes de emitir facturas electrónicas.
              </p>
            }
          </div>
        </div>
      </div>

      <div slot="footer" class="flex gap-3 justify-end w-full">
        @if (isPermissionIssue()) {
          <app-button variant="primary" (clicked)="onCancel()">Entendido</app-button>
        } @else {
          <app-button variant="ghost" (clicked)="onCancel()">Cancelar</app-button>
          <app-button variant="primary" (clicked)="goToConfig()">
            <app-icon slot="icon" name="arrow-right" [size]="14"></app-icon>
            Ir a configuración
          </app-button>
        }
      </div>
    </app-modal>
  `,
})
export class InvoicingNotConfiguredComponent {
  private router = inject(Router);

  readonly isOpen = model.required<boolean>();
  readonly reason = input<DianGateReason>('missing');

  /**
   * Permiso faltante: no es un problema de configuración. Ni el título ni el
   * botón deben mandar a «Configuración DIAN», que ese usuario tampoco puede abrir.
   */
  readonly isPermissionIssue = computed(
    () => this.reason() === 'no_permission',
  );

  readonly title = computed(() =>
    this.isPermissionIssue()
      ? 'Permiso requerido'
      : 'Configuración DIAN requerida',
  );

  readonly message = computed<string>(() => {
    switch (this.reason()) {
      case 'no_permission':
        // Los permisos del front se leen al iniciar sesión: si ya se lo
        // asignaron con la sesión abierta, hay que volver a entrar.
        return 'Tu rol no tiene permiso para facturar electrónicamente. Pídele al administrador que te lo asigne. Si ya te lo asignó, cierra sesión y vuelve a entrar.';
      // El motivo `not_enabled` sale de `enablement_status !== 'enabled'`; el
      // selector no mira el ambiente. Decir «en producción» mandaba a buscar
      // un problema de ambiente donde lo que falta es terminar la habilitación
      // ante la DIAN — que es lo mismo en habilitación y en producción.
      case 'not_enabled':
        return 'La habilitación ante la DIAN no está terminada. Completa el set de pruebas en Configuración DIAN antes de facturar.';
      case 'expired_cert':
        return 'El certificado digital está vencido. Renuévalo antes de facturar.';
      case 'missing':
      default:
        return 'No hay configuración DIAN activa. Configura una antes de facturar.';
    }
  });

  onCancel(): void {
    this.isOpen.set(false);
  }

  goToConfig(): void {
    this.isOpen.set(false);
    this.router.navigate(['/admin/invoicing/dian-config']);
  }
}
