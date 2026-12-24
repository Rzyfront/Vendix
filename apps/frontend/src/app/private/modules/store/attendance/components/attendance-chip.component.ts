import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { clock } from '../attendance-format';
import { AttendanceSessionService } from '../services/attendance-session.service';

/** QUI-1375 · Acceso siempre a mano en la cabecera: marcar más tarde o marcar la salida. */
@Component({
  selector: 'app-attendance-chip',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  template: `
    @if (session.hasAccess()) {
      <button
        type="button"
        class="inline-flex h-11 min-w-11 items-center justify-center gap-1.5 rounded-xl border px-2.5 text-xs font-semibold transition active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
        [class]="
          pending()
            ? 'border-primary/25 bg-primary/10 text-primary-on-tint hover:bg-primary/15'
            : 'border-border bg-surface text-text-primary hover:bg-text-secondary/10'
        "
        [attr.aria-label]="'Asistencia. ' + label()"
        [attr.title]="label()"
        data-testid="attendance-chip"
        (click)="session.open()"
      >
        <app-icon [name]="icon()" [size]="16" />
        <span class="hidden whitespace-nowrap sm:inline">{{ label() }}</span>
      </button>
    }
  `,
})
export class AttendanceChipComponent {
  protected readonly session = inject(AttendanceSessionService);
  private readonly settings = inject(StoreSettingsFacade);

  protected readonly pending = computed(() => this.session.kind() === 'check_in');
  protected readonly icon = computed(() => {
    const kind = this.session.kind();
    if (kind) return kind === 'check_in' ? 'log-in' : 'log-out';
    return this.session.status()?.state === 'done' ? 'user-check' : 'clock';
  });
  protected readonly label = computed(() => {
    const status = this.session.status();
    const kind = this.session.kind();
    if (kind) return kind === 'check_in' ? 'Marcar entrada' : 'Marcar salida';
    return status?.state === 'done'
      ? `Salida ${clock(status.record?.check_out_at, this.settings.timezone())}`
      : 'Sin entrada hoy';
  });
}
