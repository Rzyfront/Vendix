import { Component, model, output } from '@angular/core';

import { ModalComponent } from '../modal/modal.component';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';

/** Código del backend cuando el ingreso quedó bloqueado por intentos fallidos. */
const LOGIN_LOCKED_ERROR_CODE = 'AUTH_ACCOUNT_LOCKED_001';

/** El ingreso quedó bloqueado por exceso de intentos (QUI-1264). */
export function isLoginLockedError(error: unknown): boolean {
  return (
    (error as { error_code?: unknown } | null)?.error_code ===
    LOGIN_LOCKED_ERROR_CODE
  );
}

/**
 * QUI-1264 — Aviso de ingreso bloqueado, compartido por el panel y la tienda
 * en línea. El texto es siempre el mismo: no recibe ni muestra el correo, el
 * nombre ni los datos de los intentos, exista o no la cuenta.
 */
@Component({
  selector: 'app-login-locked-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, IconComponent],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      size="sm"
      [dialog]="true"
      title="Ingreso bloqueado"
      (cancel)="closed.emit()"
    >
      <div class="flex flex-col items-center gap-4 py-2 text-center">
        <div
          class="flex h-16 w-16 items-center justify-center rounded-full bg-[var(--color-warning)]/10 text-[var(--color-warning)]"
        >
          <app-icon name="lock" [size]="32" />
        </div>
        <p
          role="alert"
          class="text-sm leading-relaxed text-[var(--color-text-secondary)]"
        >
          Ingreso bloqueado por exceso de intentos fallidos. Si existe una
          cuenta con estos datos, enviamos un correo con los pasos para
          desbloquearla. Revisa también tu carpeta de spam.
        </p>
      </div>

      <div slot="footer" class="flex w-full flex-col gap-2">
        <app-button
          variant="primary"
          class="w-full"
          [fullWidth]="true"
          (clicked)="onForgotPassword()"
          >¿Olvidaste tu contraseña?</app-button
        >
        <app-button
          variant="outline"
          class="w-full"
          [fullWidth]="true"
          (clicked)="onClose()"
          >Entendido</app-button
        >
      </div>
    </app-modal>
  `,
})
export class LoginLockedModalComponent {
  readonly isOpen = model<boolean>(false);

  /** Se cerró el aviso (botón, fondo, escape o X). */
  readonly closed = output<void>();

  /** La persona quiere ir a «¿Olvidaste tu contraseña?». */
  readonly forgotPassword = output<void>();

  onClose(): void {
    this.isOpen.set(false);
    this.closed.emit();
  }

  onForgotPassword(): void {
    this.onClose();
    this.forgotPassword.emit();
  }
}
