import { Component, computed, input, model, output, signal } from '@angular/core';

import { ModalComponent } from '../modal/modal.component';
import { ButtonComponent } from '../button/button.component';
import { ActiveStoreSession } from '../../../core/utils/session-limit';
import { panelHour } from '../../utils/panel-reading.util';

/**
 * QUI-1093 — aviso al owner cuando la tienda alcanzó el tope de usuarios
 * conectados a la vez de su plan: muestra las sesiones activas (usuario,
 * equipo, última actividad) y deja elegir cuál cerrar para entrar.
 */
@Component({
  selector: 'app-session-limit-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      title="Límite de sesiones de tu plan"
      size="md"
      [dialog]="true"
      (closed)="onClosed()"
    >
      <div class="space-y-4">
        <p class="text-sm text-text-primary">{{ message() }}</p>
        <p class="text-xs text-text-secondary">
          @if (sessionsToClose() === 1) {
            Elige la sesión que quieres cerrar. Esa persona saldrá al login con un aviso.
          } @else {
            Elige {{ sessionsToClose() }} sesiones para cerrar. Esas personas saldrán al
            login con un aviso.
          }
        </p>

        <ul class="divide-y divide-border rounded-card border border-border">
          @for (session of sessions(); track session.id) {
            <li>
              <label
                class="flex cursor-pointer items-start gap-3 p-3 hover:bg-muted"
                [attr.data-session-id]="session.id"
              >
                <input
                  type="checkbox"
                  class="mt-1"
                  [checked]="isSelected(session.id)"
                  [disabled]="!isSelected(session.id) && selectionFull()"
                  (change)="toggle(session.id)"
                />
                <span class="flex-1 min-w-0">
                  <span class="block text-sm font-medium text-text-primary truncate">
                    {{ session.user_name }}
                  </span>
                  <span class="block text-xs text-text-secondary truncate">
                    {{ session.device }}
                    @if (session.ip_address) {
                      · {{ session.ip_address }}
                    }
                  </span>
                  <span class="block text-xs text-text-secondary">
                    Última actividad: {{ lastActivity(session.last_activity) }}
                  </span>
                </span>
              </label>
            </li>
          } @empty {
            <li class="p-3 text-sm text-text-secondary">No hay sesiones para mostrar.</li>
          }
        </ul>
      </div>

      <div slot="footer" class="flex justify-end gap-2 md:gap-4">
        <app-button variant="outline" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button variant="danger" [disabled]="!canConfirm()" (clicked)="onConfirm()">
          {{ sessionsToClose() === 1 ? 'Cerrar sesión y entrar' : 'Cerrar sesiones y entrar' }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class SessionLimitModalComponent {
  readonly message = input('Ya hay una sesión activa. ¿Quieres cerrarla para entrar?');
  readonly sessions = input<ActiveStoreSession[]>([]);
  readonly sessionsToClose = input(1);

  readonly confirm = output<number[]>();
  readonly cancel = output<void>();

  readonly isOpen = model(true);

  private readonly selected = signal<number[]>([]);
  private confirmed = false;

  readonly selectionFull = computed(
    () => this.selected().length >= this.sessionsToClose(),
  );
  readonly canConfirm = computed(
    () => this.selected().length >= this.sessionsToClose(),
  );

  isSelected(id: number): boolean {
    return this.selected().includes(id);
  }

  toggle(id: number): void {
    this.selected.update((ids) =>
      ids.includes(id)
        ? ids.filter((value) => value !== id)
        : ids.length >= this.sessionsToClose()
          ? ids
          : [...ids, id],
    );
  }

  lastActivity(value: string | null): string {
    if (!value) return 'sin registro';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'sin registro';
    const minutes = Math.round((Date.now() - date.getTime()) / 60000);
    if (minutes < 1) return 'hace un momento';
    if (minutes < 60) return `hace ${minutes} min`;
    return date.toLocaleString('es-CO', panelHour({
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }));
  }

  onConfirm(): void {
    if (!this.canConfirm()) return;
    this.confirmed = true;
    this.confirm.emit([...this.selected()]);
    this.isOpen.set(false);
  }

  onClosed(): void {
    if (!this.confirmed) this.cancel.emit();
  }
}
