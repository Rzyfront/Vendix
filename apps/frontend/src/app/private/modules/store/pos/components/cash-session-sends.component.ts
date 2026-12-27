import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs';

import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { BadgeComponent, ButtonComponent, IconComponent } from '../../../../../shared/components';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import {
  CloseSends,
  NOTICE_DELIVERY_LABEL,
  NoticeRecipientsService,
} from '../../settings/general/services/notice-recipients.service';
import { PanelDatePipe } from '../../../../../shared/pipes/panel-date.pipe';

/**
 * QUI-1379 · Who got this close and «Reenviar», in its detail. Shows nothing
 * when the store never turned on «Enviar cada cierre».
 */
@Component({
  selector: 'app-cash-session-sends',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PanelDatePipe, BadgeComponent, ButtonComponent, IconComponent],
  template: `
    @if (data(); as d) {
      @if (d.enabled || d.sends.length) {
        <section class="flex flex-col gap-2 rounded-xl border border-border p-3" data-testid="close-sends">
          <div class="flex items-center gap-2">
            <h3 class="min-w-0 flex-1 text-sm font-semibold text-text-primary">Envíos del cierre</h3>
            <app-button variant="ghost" size="sm" ariaLabel="Actualizar envíos" [disabled]="busy()" (clicked)="load()">
              <app-icon name="refresh-cw" [size]="14" slot="icon" />
            </app-button>
            @if (d.enabled) {
              <app-button variant="outline" size="sm" [disabled]="busy()" (clicked)="resend()">
                {{ d.sends.length ? 'Reenviar a todos' : 'Enviar' }}
              </app-button>
            }
          </div>
          @for (send of d.sends; track send.id) {
            <div class="flex items-center gap-2 text-sm">
              <app-icon
                [name]="send.channel === 'whatsapp' ? 'message-circle' : 'mail'"
                [size]="14"
                class="shrink-0 text-text-secondary"
              />
              <div class="min-w-0 flex-1">
                <p class="truncate text-text-primary">{{ send.name || send.address }}</p>
                <p class="text-xs text-text-secondary">
                  {{ send.at | panelDate: 'd/MM/y, h:mm a' : undefined : 'es-CO' }}@if (send.error) { · {{ send.error }} }
                </p>
              </div>
              <app-badge [variant]="labels[send.state].variant" size="xs">{{ labels[send.state].label }}</app-badge>
              @if (d.enabled && resendable().has(send.id)) {
                <app-button
                  variant="ghost"
                  size="sm"
                  [ariaLabel]="'Reenviar a ' + (send.name || send.address)"
                  [disabled]="busy()"
                  (clicked)="resend(send.recipient_id!)"
                >
                  Reenviar
                </app-button>
              }
            </div>
          } @empty {
            <p class="text-sm text-text-secondary">Este cierre no se ha enviado.</p>
          }
        </section>
      }
    }
  `,
})
export class CashSessionSendsComponent {
  private readonly api = inject(NoticeRecipientsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly sessionId = input.required<number>();
  readonly data = signal<CloseSends | null>(null);
  readonly busy = signal(false);
  protected readonly labels = NOTICE_DELIVERY_LABEL;

  /** The last send of each recipient, unless it is still on its way. */
  protected readonly resendable = computed(() => {
    const seen = new Set<number>();
    const ids = new Set<number>();
    // Newest first.
    for (const send of this.data()?.sends ?? []) {
      if (send.recipient_id === null || seen.has(send.recipient_id)) continue;
      seen.add(send.recipient_id);
      if (send.state !== 'sending' && send.state !== 'retrying') ids.add(send.id);
    }
    return ids;
  });

  constructor() {
    effect(() => {
      this.sessionId();
      untracked(() => {
        this.data.set(null);
        this.load();
      });
    });
  }

  load(): void {
    const id = this.sessionId();
    this.api
      .closeSends(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => {
          if (id === this.sessionId()) this.data.set(data);
        },
        // The detail of the close works without this block.
        error: () => undefined,
      });
  }

  resend(recipient_id?: number): void {
    if (this.busy()) return;
    const id = this.sessionId();
    this.busy.set(true);
    this.api
      .resendClose(id, recipient_id)
      .pipe(
        finalize(() => this.busy.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (data) => {
          if (id === this.sessionId()) this.data.set(data);
          this.toast.success('Cierre en camino');
        },
        error: (error: unknown) => this.toast.error(parseApiError(error).userMessage),
      });
  }
}
