import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Subscription } from 'rxjs';
import {
  ButtonComponent,
  CardComponent,
  IconComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { workflowCapability } from '../../../../../../shared/workflows/contract/workflow-contract';
import { AiToolCallDecision, AiToolPendingCall } from '../../interfaces/workflow.interfaces';
import { WorkflowsApiService } from '../../services/workflows-api.service';
import { apiErrorMessage } from '../../utils/workflow-errors.util';

/** Backend limit of the optional reject reason. */
export const AI_TOOL_REJECT_REASON_MAX = 300;
const ARG_VALUE_MAX = 80;

/**
 * QUI-1225: tool calls the AI step left waiting for a person (mode «pide
 * permiso»). Lists them and lets whoever holds the capability permission
 * approve or reject each one. Renders nothing when there are no pending calls.
 * Emits `decided` so the host reloads the request (stage and timeline).
 */
@Component({
  selector: 'app-instance-ai-tool-calls',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CardComponent, ButtonComponent, IconComponent, TextareaComponent],
  template: `
    @if (calls().length > 0) {
      <app-card title="La IA pide permiso" [responsivePadding]="true" overflow="visible">
        <ul class="flex flex-col gap-3" data-testid="ai-tool-calls">
          @for (call of calls(); track call.call_key) {
            <li class="flex flex-col gap-2 rounded-xl border border-border p-3" data-testid="ai-tool-call">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="flex items-center gap-2 text-sm font-semibold text-text-primary">
                  <app-icon name="bot" [size]="16" class="text-primary" />
                  {{ call.label }}
                </span>
                <span class="text-xs text-text-secondary">{{ dateText(call.requested_at) }}</span>
              </div>

              @if (argRows(call).length > 0) {
                <dl class="flex flex-col gap-1 text-xs" data-testid="ai-tool-call-args">
                  @for (row of argRows(call); track row.key) {
                    <div class="flex min-w-0 gap-1">
                      <dt class="shrink-0 text-text-secondary">{{ row.label }}:</dt>
                      <dd class="min-w-0 break-words text-text-primary">{{ row.value }}</dd>
                    </div>
                  }
                </dl>
              }

              @if (call.can_decide) {
                @if (rejecting() === call.call_key) {
                  <div class="flex flex-col gap-2" data-testid="ai-tool-call-reject-form">
                    <app-textarea
                      label="Motivo del rechazo (opcional)"
                      placeholder="Cuéntale a tu equipo por qué no se usa"
                      [rows]="2"
                      [error]="reasonError()"
                      [ngModel]="reason()"
                      (ngModelChange)="reason.set($event ?? '')"
                    />
                    <div class="flex flex-col gap-2 sm:flex-row sm:justify-end">
                      <app-button variant="outline" size="sm" [disabled]="busy() !== null" (clicked)="cancelReject()">
                        Cancelar
                      </app-button>
                      <app-button
                        variant="outline-danger"
                        size="sm"
                        ariaLabel="Confirmar rechazo"
                        [disabled]="busy() !== null || !!reasonError()"
                        [loading]="busy() === call.call_key"
                        (clicked)="reject(call)"
                      >
                        <app-icon name="x" [size]="14" slot="icon" />
                        Confirmar rechazo
                      </app-button>
                    </div>
                  </div>
                } @else {
                  <div class="flex flex-col gap-2 sm:flex-row sm:justify-end">
                    <app-button
                      variant="outline-danger"
                      size="sm"
                      [ariaLabel]="'Rechazar ' + call.label"
                      [disabled]="busy() !== null"
                      (clicked)="startReject(call)"
                    >
                      <app-icon name="x" [size]="14" slot="icon" />
                      Rechazar
                    </app-button>
                    <app-button
                      variant="primary"
                      size="sm"
                      [ariaLabel]="'Aprobar ' + call.label"
                      [disabled]="busy() !== null"
                      [loading]="busy() === call.call_key"
                      (clicked)="approve(call)"
                    >
                      <app-icon name="check" [size]="14" slot="icon" />
                      Aprobar
                    </app-button>
                  </div>
                }
              } @else {
                <p class="text-xs text-text-secondary" data-testid="ai-tool-call-no-permission">
                  Necesitas el permiso {{ call.permission }} para decidir esta llamada.
                </p>
              }
            </li>
          }
        </ul>
      </app-card>
    }
  `,
})
export class InstanceAiToolCallsComponent {
  private readonly api = inject(WorkflowsApiService);
  private readonly toast = inject(ToastService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly instanceId = input.required<number>();
  /** Changes whenever the host reloads the request, so the list follows it. */
  readonly refreshKey = input<number | string>(0);
  /** A call was approved or rejected: the host reloads the request. */
  readonly decided = output<void>();

  readonly calls = signal<AiToolPendingCall[]>([]);
  readonly busy = signal<string | null>(null);
  readonly rejecting = signal<string | null>(null);
  readonly reason = signal('');
  readonly reasonError = computed(() =>
    this.reason().trim().length > AI_TOOL_REJECT_REASON_MAX
      ? `Máximo ${AI_TOOL_REJECT_REASON_MAX} caracteres.`
      : undefined,
  );

  private loadSub: Subscription | null = null;

  constructor() {
    effect(() => {
      const id = this.instanceId();
      this.refreshKey();
      untracked(() => this.load(id));
    });
  }

  /** H3 (review r2): each argument with the label of the function's input. */
  argRows(call: AiToolPendingCall): { key: string; label: string; value: string }[] {
    const inputs = workflowCapability(call.capability)?.inputs ?? {};
    return Object.entries(call.args ?? {})
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => ({ key, label: inputs[key]?.label ?? key, value: this.argText(value) }));
  }

  dateText(value: string): string {
    return formatStoreDateTime(value, this.settings.timezone());
  }

  approve(call: AiToolPendingCall): void {
    if (this.busy() !== null) return;
    this.busy.set(call.call_key);
    this.api
      .confirmAiToolCall(call.instance_id, call.call_key)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => this.afterDecision(result, 'Llamada aprobada'),
        error: (error) => this.failed(error),
      });
  }

  startReject(call: AiToolPendingCall): void {
    this.reason.set('');
    this.rejecting.set(call.call_key);
  }

  cancelReject(): void {
    this.rejecting.set(null);
    this.reason.set('');
  }

  reject(call: AiToolPendingCall): void {
    if (this.busy() !== null || this.reasonError()) return;
    this.busy.set(call.call_key);
    this.api
      .rejectAiToolCall(call.instance_id, call.call_key, this.reason())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => this.afterDecision(result, 'Llamada rechazada'),
        error: (error) => this.failed(error),
      });
  }

  private afterDecision(result: AiToolCallDecision, message: string): void {
    this.busy.set(null);
    this.rejecting.set(null);
    this.reason.set('');
    if (result?.status === 'failed') {
      this.toast.warning(result.error || 'La herramienta no se pudo usar.');
    } else {
      this.toast.success(message);
    }
    this.load(this.instanceId());
    this.decided.emit();
  }

  private failed(error: unknown): void {
    this.busy.set(null);
    this.toast.error(apiErrorMessage(error));
    // The call may have been decided by someone else meanwhile.
    this.load(this.instanceId());
  }

  private load(instanceId: number): void {
    this.loadSub?.unsubscribe();
    if (!Number.isInteger(instanceId) || instanceId <= 0) {
      this.calls.set([]);
      return;
    }
    this.loadSub = this.api
      .listPendingAiToolCalls(instanceId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (calls) => this.calls.set(calls),
        // Not blocking: the request detail stays usable without this block.
        error: () => this.calls.set([]),
      });
  }

  private argText(value: unknown): string {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text.length > ARG_VALUE_MAX ? `${text.slice(0, ARG_VALUE_MAX - 1)}…` : text;
  }
}
