import { Component, DestroyRef, effect, inject, input, output, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { IconComponent, ToastService } from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { CrmAgentPendingAction } from '../crm-inbox.interface';
import { CrmInboxService } from '../crm-inbox.service';
import { timeLabel } from '../crm-inbox.utils';

const MAX_VALUE_LENGTH = 60;
const MAX_REASON_LENGTH = 300;

/**
 * QUI-1215 · «La IA pide permiso»: actions the AI of a flow asked to run and
 * nobody decided yet. Pulsing so the advisor notices it (the pulse stops with
 * `prefers-reduced-motion`). Reloads when the chat or its pending count changes.
 */
@Component({
  selector: 'app-crm-agent-pending-actions',
  standalone: true,
  imports: [IconComponent],
  template: `
    @if (actions().length > 0) {
      <section
        class="animate-pulse motion-reduce:animate-none border-b border-warning/25 bg-warning/10 px-3 py-3"
        data-testid="pending-card"
        aria-label="La IA pide permiso"
        aria-live="polite"
      >
        <h3 class="mb-2 flex items-center gap-2 text-sm font-bold text-[var(--color-text-primary)]">
          <app-icon name="bot" [size]="16"></app-icon>
          La IA pide permiso
        </h3>
        <ul class="space-y-2">
          @for (action of actions(); track action.instance_id + ':' + action.call_key) {
            <li
              class="rounded-xl border border-[var(--color-border)] bg-surface p-3"
              data-testid="pending-action"
            >
              <p class="text-sm font-semibold text-[var(--color-text-primary)]">{{ action.label }}</p>
              <p class="mt-1 text-xs text-[var(--color-text-secondary)]">
                {{ summary(action) }}
              </p>
              <p class="mt-1 text-xs text-[var(--color-text-secondary)]">
                Pedido a las {{ time(action.requested_at) }}
              </p>
              @if (!action.can_decide) {
                <p class="mt-1 text-xs text-warning" data-testid="pending-hint">
                  Necesitas el permiso {{ action.permission }}
                </p>
              }
              @if (rejecting() === keyOf(action)) {
                <div class="mt-2 flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    class="h-8 min-w-0 flex-1 rounded-lg border border-[var(--color-border)] bg-surface px-2 text-xs text-[var(--color-text-primary)]"
                    placeholder="Motivo (opcional)"
                    aria-label="Motivo del rechazo"
                    [attr.maxlength]="maxReason"
                    [value]="reason()"
                    (input)="reason.set($any($event.target).value)"
                  />
                  <button
                    type="button"
                    class="inline-flex h-8 items-center rounded-full border border-error/25 bg-error/10 px-3 text-xs font-semibold text-error disabled:opacity-50"
                    data-testid="reject-confirm"
                    [disabled]="busy() !== null"
                    (click)="reject(action)"
                  >
                    Confirmar rechazo
                  </button>
                  <button
                    type="button"
                    class="inline-flex h-8 items-center rounded-full border border-[var(--color-border)] px-3 text-xs font-semibold text-[var(--color-text-primary)]"
                    (click)="cancelReject()"
                  >
                    Cancelar
                  </button>
                </div>
              } @else {
                <div class="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    class="inline-flex h-8 items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-3 text-xs font-semibold text-primary-on-tint hover:bg-primary/15 disabled:opacity-50"
                    data-testid="approve"
                    [disabled]="!action.can_decide || busy() !== null"
                    (click)="approve(action)"
                  >
                    <app-icon name="check" [size]="12"></app-icon>
                    Aprobar
                  </button>
                  <button
                    type="button"
                    class="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--color-border)] px-3 text-xs font-semibold text-[var(--color-text-primary)] hover:bg-primary/5 disabled:opacity-50"
                    data-testid="reject"
                    [disabled]="!action.can_decide || busy() !== null"
                    (click)="startReject(action)"
                  >
                    <app-icon name="x" [size]="12"></app-icon>
                    Rechazar
                  </button>
                </div>
              }
            </li>
          }
        </ul>
      </section>
    }
  `,
})
export class AgentPendingActionsComponent {
  private readonly inbox = inject(CrmInboxService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly conversationId = input.required<number>();
  /** `pending_actions` of the conversation: a change reloads the list. */
  readonly count = input(0);
  /** A decision was taken: the parent re-reads the conversation. */
  readonly decided = output<void>();

  protected readonly maxReason = MAX_REASON_LENGTH;
  protected readonly actions = signal<CrmAgentPendingAction[]>([]);
  protected readonly busy = signal<string | null>(null);
  protected readonly rejecting = signal<string | null>(null);
  protected readonly reason = signal('');
  private seq = 0;

  constructor() {
    effect(() => {
      const id = this.conversationId();
      const count = this.count();
      untracked(() => {
        if (count <= 0) {
          this.seq++;
          this.actions.set([]);
          return;
        }
        void this.load(id);
      });
    });
    this.destroyRef.onDestroy(() => this.seq++);
  }

  protected keyOf(action: CrmAgentPendingAction): string {
    return `${action.instance_id}:${action.call_key}`;
  }

  protected time(iso: string): string {
    return timeLabel(iso);
  }

  /** `key: value` pairs, each value cut short. */
  protected summary(action: CrmAgentPendingAction): string {
    const entries = Object.entries(action.args ?? {});
    if (entries.length === 0) return 'Sin datos adicionales';
    return entries
      .map(([key, value]) => `${key}: ${this.short(value)}`)
      .join(' · ');
  }

  private short(value: unknown): string {
    const text =
      value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
    return text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH - 1)}…` : text;
  }

  private async load(id: number): Promise<void> {
    const seq = ++this.seq;
    try {
      const list = await firstValueFrom(this.inbox.pendingActions(id));
      if (seq === this.seq) this.actions.set(list);
    } catch (error) {
      if (seq === this.seq) this.toast.error(parseApiError(error).userMessage);
    }
  }

  protected async approve(action: CrmAgentPendingAction): Promise<void> {
    await this.decide(action, () =>
      firstValueFrom(
        this.inbox.confirmPendingAction(this.conversationId(), action.instance_id, action.call_key),
      ),
    'Acción aprobada');
  }

  protected startReject(action: CrmAgentPendingAction): void {
    this.reason.set('');
    this.rejecting.set(this.keyOf(action));
  }

  protected cancelReject(): void {
    this.rejecting.set(null);
    this.reason.set('');
  }

  protected async reject(action: CrmAgentPendingAction): Promise<void> {
    const reason = this.reason().trim().slice(0, MAX_REASON_LENGTH) || undefined;
    await this.decide(action, () =>
      firstValueFrom(
        this.inbox.rejectPendingAction(
          this.conversationId(),
          action.instance_id,
          action.call_key,
          reason,
        ),
      ),
    'Acción rechazada');
  }

  private async decide(
    action: CrmAgentPendingAction,
    request: () => Promise<unknown>,
    success: string,
  ): Promise<void> {
    this.busy.set(this.keyOf(action));
    try {
      await request();
      this.toast.success(success);
      this.cancelReject();
      await this.load(this.conversationId());
      this.decided.emit();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.busy.set(null);
    }
  }
}
