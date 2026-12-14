import { Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { IconComponent, ToastService } from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { workflowCapability } from '../../../../../../../shared/workflows/contract/workflow-contract';
import { CrmAgentPendingAction } from '../crm-inbox.interface';
import { CrmInboxService } from '../crm-inbox.service';
import { timeLabel } from '../crm-inbox.utils';

const MAX_VALUE_LENGTH = 60;
const MAX_REASON_LENGTH = 300;

/**
 * QUI-1215 · «La IA pide permiso»: actions the AI of a flow asked to run and
 * nobody decided yet. Only the title icon pulses so the advisor notices it
 * while the card stays readable (H7, review r1; the pulse stops with
 * `prefers-reduced-motion`). A live region, always in the DOM, announces new
 * requests. Reloads when the chat or its pending count changes.
 */
@Component({
  selector: 'app-crm-agent-pending-actions',
  standalone: true,
  imports: [IconComponent],
  template: `
    <p class="sr-only" aria-live="polite" data-testid="pending-live">{{ liveMessage() }}</p>
    @if (actions().length > 0) {
      <section
        class="border-b border-warning/25 bg-warning/10 px-3 py-3"
        data-testid="pending-card"
        aria-label="La IA pide permiso"
      >
        <h3 class="mb-2 flex items-center gap-2 text-sm font-bold text-[var(--color-text-primary)]">
          <span
            class="inline-flex animate-pulse text-warning motion-reduce:animate-none"
            data-testid="pending-pulse"
            aria-hidden="true"
          >
            <app-icon name="bot" [size]="16"></app-icon>
          </span>
          La IA pide permiso
        </h3>
        <ul class="max-h-60 space-y-2 overflow-y-auto" data-testid="pending-list">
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
              @if (!canDecide(action)) {
                <p class="mt-1 text-xs text-warning" data-testid="pending-hint">
                  No tienes permiso para aprobar esta acción
                </p>
              }
              @if (rejecting() === keyOf(action)) {
                <div class="mt-2 flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    class="h-10 min-w-0 flex-1 rounded-xl border border-[var(--color-border)] bg-surface px-3 text-base text-[var(--color-text-primary)] sm:h-8 sm:text-xs"
                    placeholder="Motivo (opcional)"
                    aria-label="Motivo del rechazo"
                    [attr.maxlength]="maxReason"
                    [value]="reason()"
                    (input)="onReasonInput($event)"
                  />
                  <button
                    type="button"
                    class="inline-flex h-10 items-center rounded-full border border-error/25 bg-error/10 px-3 text-xs font-semibold text-error disabled:opacity-50 sm:h-8"
                    data-testid="reject-confirm"
                    [disabled]="busy() !== null"
                    (click)="reject(action)"
                  >
                    Confirmar rechazo
                  </button>
                  <button
                    type="button"
                    class="inline-flex h-10 items-center rounded-full border border-[var(--color-border)] px-3 text-xs font-semibold text-[var(--color-text-primary)] sm:h-8"
                    data-testid="reject-cancel"
                    (click)="cancelReject()"
                  >
                    Cancelar
                  </button>
                </div>
              } @else {
                <div class="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    class="inline-flex h-10 items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-3 text-xs font-semibold text-primary-on-tint hover:bg-primary/15 disabled:opacity-50 sm:h-8"
                    data-testid="approve"
                    [disabled]="!canDecide(action) || busy() !== null"
                    (click)="approve(action)"
                  >
                    <app-icon name="check" [size]="12"></app-icon>
                    Aprobar
                  </button>
                  <button
                    type="button"
                    class="inline-flex h-10 items-center gap-1 rounded-full border border-[var(--color-border)] px-3 text-xs font-semibold text-[var(--color-text-primary)] hover:bg-primary/5 disabled:opacity-50 sm:h-8"
                    data-testid="reject"
                    [disabled]="!canDecide(action) || busy() !== null"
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
  /**
   * `store:crm_inbox:manage` of the user (r2 H9): the decision endpoints
   * require it besides the capability permission behind `can_decide`.
   */
  readonly canManage = input(false);
  /** A decision was taken: the parent re-reads the conversation. */
  readonly decided = output<void>();

  protected readonly maxReason = MAX_REASON_LENGTH;
  protected readonly actions = signal<CrmAgentPendingAction[]>([]);
  protected readonly busy = signal<string | null>(null);
  protected readonly rejecting = signal<string | null>(null);
  protected readonly reason = signal('');
  private seq = 0;
  private loadedId: number | null = null;
  /** Identity of the decision in flight; a chat change drops it (r4 H6). */
  private decision: object | null = null;
  /** Chat whose last load failed: later failures stay quiet (r4 H11). */
  private failedId: number | null = null;

  /** Announced by the live region (empty when nothing is pending). */
  protected readonly liveMessage = computed(() => {
    const n = this.actions().length;
    if (n === 0) return '';
    return n === 1 ? 'La IA pide permiso para una acción' : `La IA pide permiso para ${n} acciones`;
  });

  constructor() {
    effect(() => {
      const id = this.conversationId();
      const count = this.count();
      untracked(() => {
        // r2 H9: another chat never shows (or lets decide) the previous one's actions.
        if (id !== this.loadedId) {
          this.loadedId = id;
          this.seq++;
          this.actions.set([]);
          this.cancelReject();
          // r4 H6: a decision still in flight for the previous chat does not lock this one.
          this.decision = null;
          this.busy.set(null);
        }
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

  protected canDecide(action: CrmAgentPendingAction): boolean {
    return this.canManage() && action.can_decide;
  }

  protected keyOf(action: CrmAgentPendingAction): string {
    return `${action.instance_id}:${action.call_key}`;
  }

  protected time(iso: string): string {
    return timeLabel(iso);
  }

  /**
   * `label: value` pairs, each value cut short. The label comes from the
   * capability catalog (H13, review r1); an unknown argument keeps its key.
   */
  protected summary(action: CrmAgentPendingAction): string {
    const entries = Object.entries(action.args ?? {});
    if (entries.length === 0) return 'Sin datos adicionales';
    const inputs = workflowCapability(action.capability)?.inputs ?? {};
    return entries
      .map(([key, value]) => `${inputs[key]?.label ?? key}: ${this.short(value)}`)
      .join(' · ');
  }

  protected onReasonInput(event: Event): void {
    const target = event.target;
    if (target instanceof HTMLInputElement) this.reason.set(target.value);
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
      if (seq !== this.seq) return;
      this.actions.set(list);
      this.failedId = null;
    } catch (error) {
      if (seq !== this.seq) return;
      // r4 H11: every SSE count change reloads; a broken endpoint warns once per chat.
      if (this.failedId === id) return;
      this.failedId = id;
      this.toast.error(parseApiError(error).userMessage);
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
    // H12 (review r1): a second click before the buttons re-render is ignored.
    if (this.busy() !== null) return;
    const decision = {};
    const id = this.conversationId();
    this.decision = decision;
    this.busy.set(this.keyOf(action));
    try {
      await request();
      this.toast.success(success);
      // r4 H6: the advisor moved to another chat meanwhile; leave that chat alone.
      if (this.decision !== decision || this.conversationId() !== id) return;
      this.cancelReject();
      // Before reloading: an empty reload can remove this card with the chat.
      this.decided.emit();
      await this.load(id);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      if (this.decision === decision) {
        this.decision = null;
        this.busy.set(null);
      }
    }
  }
}
