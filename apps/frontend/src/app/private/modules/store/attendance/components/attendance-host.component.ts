import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  untracked,
} from '@angular/core';

import {
  type UserMenuShortcut,
  UserMenuShortcutService,
} from '../../../../../shared/components/user-dropdown/user-menu-shortcut.service';
import { clock } from '../attendance-format';
import { AttendanceApiService } from '../services/attendance-api.service';
import { AttendanceSessionService } from '../services/attendance-session.service';
import { AttendanceMarkModalComponent } from './attendance-mark-modal.component';

/**
 * QUI-1375 · Existe solo con la función activa: al montarse empieza, al irse se
 * apaga. También pone en el menú de la foto la opción para marcar más tarde.
 */
@Component({
  selector: 'app-attendance-host',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AttendanceMarkModalComponent],
  template: `
    @if (session.isOpen()) {
      <app-attendance-mark-modal />
    }
  `,
})
export class AttendanceHostComponent {
  protected readonly session = inject(AttendanceSessionService);
  private readonly api = inject(AttendanceApiService);
  private readonly userMenu = inject(UserMenuShortcutService);
  readonly storeId = input.required<number>();

  private readonly label = computed(() => {
    const status = this.session.status();
    if (!status) return 'Asistencia';
    const kind = this.session.kind();
    if (kind) return kind === 'check_in' ? 'Marcar entrada' : 'Marcar salida';
    return status.state === 'done'
      ? `Salida ${clock(status.record?.check_out_at, this.api.timezone())}`
      : 'Sin entrada hoy';
  });

  private readonly shortcut = computed<UserMenuShortcut | null>(() => {
    if (!this.session.hasAccess()) return null;
    const label = this.label();
    const kind = this.session.kind();
    const done = this.session.status()?.state === 'done';
    return {
      label,
      ariaLabel: this.session.status() ? `Asistencia. ${label}` : label,
      // `log-out` es el dibujo de «Cerrar sesión», que está en el mismo menú.
      icon: kind === 'check_in' ? 'log-in' : done ? 'user-check' : 'clock',
      pending: kind && (kind === 'check_in' ? 'Falta marcar tu entrada' : 'Falta marcar tu salida'),
      action: () => this.session.open(),
    };
  });

  constructor() {
    effect(() => {
      this.storeId();
      untracked(() => this.session.start());
    });
    effect(() => this.userMenu.shortcut.set(this.shortcut()));
    inject(DestroyRef).onDestroy(() => {
      this.session.stop();
      this.userMenu.shortcut.set(null);
    });
  }
}
