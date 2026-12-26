import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import { NoticeRecipientsComponent } from '../../general/components/notice-recipients/notice-recipients.component';
import { NotificationFlowsService } from '../../general/services/notification-flows.service';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsGroupComponent } from '../components/settings-group.component';

export const CASH_CLOSE_SEND_FLOW = 'cash_close_report';

/** QUI-1379 · «Enviar cada cierre»: the same notice of Avisos, where cash rules are set. */
@Component({
  selector: 'app-cash-close-send-setting',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [ButtonComponent, NoticeRecipientsComponent, SettingRowComponent, SettingsGroupComponent, ToggleComponent],
  template: `
    <app-settings-group label="Enviar cada cierre" [titled]="false">
      <app-setting-row
        settingId="enviar-cierre"
        name="Enviar cada cierre"
        hint="Por correo o WhatsApp a quien elijas"
        [warning]="error()"
      >
        @if (enabled() !== null) {
          <app-toggle
            ariaLabel="Enviar cada cierre"
            [checked]="enabled()!"
            [disabled]="saving() || !canEdit()"
            (changed)="toggle($event)"
          />
        } @else if (error()) {
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        }
      </app-setting-row>
      @if (enabled()) {
        <div class="px-4 py-3"><app-notice-recipients [flowKey]="flowKey" [readOnly]="!canEdit()" /></div>
      }
    </app-settings-group>
  `,
})
export class CashCloseSendSetting {
  private readonly flows = inject(NotificationFlowsService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly flowKey = CASH_CLOSE_SEND_FLOW;
  /** `null` until the notices of the store are read. */
  readonly enabled = signal<boolean | null>(null);
  protected readonly saving = signal(false);
  protected readonly error = signal('');
  protected readonly canEdit = computed(
    () => this.auth.isOwner() || this.auth.hasAnyPermission(['store:settings:update']),
  );

  constructor() {
    this.load();
  }

  protected load(): void {
    this.error.set('');
    this.flows
      .list('admin')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ flows }) => this.enabled.set(flows.find(({ key }) => key === CASH_CLOSE_SEND_FLOW)?.enabled ?? false),
        error: (error: unknown) => this.error.set(parseApiError(error).userMessage),
      });
  }

  toggle(enabled: boolean): void {
    if (this.saving()) return;
    const before = this.enabled();
    this.enabled.set(enabled);
    this.saving.set(true);
    this.flows
      .update(CASH_CLOSE_SEND_FLOW, { enabled })
      .pipe(
        finalize(() => this.saving.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (flow) => this.enabled.set(flow.enabled),
        error: (error: unknown) => {
          this.enabled.set(before);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }
}
