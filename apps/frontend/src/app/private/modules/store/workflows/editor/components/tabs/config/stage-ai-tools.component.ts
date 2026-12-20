import { Component, computed, inject, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
} from '../../../../../../../../shared/components/index';
import {
  WORKFLOW_AI_TOOL_MODES,
  WORKFLOW_LIMITS,
  WorkflowAssigneeDef,
} from '../../../../../../../../shared/workflows/contract/workflow-contract';
import { AuthFacade } from '../../../../../../../../core/store/auth/auth.facade';
import { toWholeNumber } from '../../../workflow-editor.utils';
import { AssigneeEditorComponent } from '../../assignee-editor.component';
import {
  AI_TOOL_MODE_OPTIONS,
  AiToolsContext,
  AiToolsHolder,
  HANDOFF_CAPABILITY,
  addableToolOptions,
  aiToolRows,
  withMaxToolCalls,
  withToolAssignee,
  withTool,
  withToolMode,
  withoutTool,
} from './stage-ai-tools.utils';

/**
 * QUI-1225 · «Herramientas» of a Paso de IA: functions of the unique catalog
 * the AI may use while it works, each with its mode (pide permiso / la usa
 * sola / no la usa) and a cap of calls per run. Same catalog and permissions
 * as the canvas nodes.
 */
@Component({
  selector: 'app-stage-ai-tools',
  standalone: true,
  imports: [FormsModule, AssigneeEditorComponent, ButtonComponent, IconComponent, InputComponent, SelectorComponent],
  template: `
    <fieldset class="flex flex-col gap-3 rounded-xl border border-border p-3" data-testid="ai-tools">
      <legend class="px-1 text-xs font-semibold text-text-primary">Herramientas</legend>
      <p class="text-xs text-text-secondary">
        Funciones de Vendix que la IA puede usar mientras trabaja (por ejemplo, crear una tarea o registrar un gasto).
        Corren con los permisos de quien publica el flujo y cada llamada queda en el historial de la solicitud.
      </p>

      @for (row of rows(); track row.capability.key) {
        <div class="flex flex-col gap-2 rounded-xl border border-border bg-surface p-3" data-testid="ai-tool-row">
          <div class="flex items-start gap-2">
            <app-icon [name]="row.capability.icon" [size]="16" class="mt-0.5 shrink-0 text-primary" />
            <div class="min-w-0 flex-1">
              <p class="text-sm font-medium text-text-primary">{{ row.capability.label }}</p>
              <p class="text-xs text-text-secondary">{{ row.categoryLabel }} · {{ row.capability.description }}</p>
              @if (row.readOnly) {
                <p class="mt-1 text-xs text-text-secondary" data-testid="ai-tool-read-only">Solo consulta</p>
              }
              @if (row.blockedReason; as reason) {
                <p class="mt-1 text-xs text-warning" data-testid="ai-tool-blocked">{{ reason }}</p>
              }
            </div>
            <app-button
              variant="ghost"
              size="sm"
              [ariaLabel]="'Quitar ' + row.capability.label"
              (clicked)="remove(row.capability.key)"
            >
              <app-icon name="trash-2" [size]="14" slot="icon" />
            </app-button>
          </div>
          <app-selector
            label="Modo"
            size="sm"
            placeholder="Elige un modo"
            [options]="row.modeOptions"
            [value]="row.mode"
            [helpText]="modeHint(row.mode)"
            (valueChange)="setMode(row.capability.key, $event)"
          />
          @if (row.mode === null) {
            <p class="text-xs text-warning" data-testid="ai-tool-mode-invalid">
              Las consultas no piden permiso: elige «La usa sola» o «No la usa».
            </p>
          }
          @if (row.capability.key === handoffCapability) {
            <div class="flex flex-col gap-2" data-testid="ai-tool-handoff-assignee">
              <app-assignee-editor
                label="Asignar a"
                [value]="row.fixedTo ?? undefined"
                (valueChange)="setAssignee(row.capability.key, $event)"
              />
              <p class="text-xs text-text-secondary">
                Sin elegir, el chat queda para el equipo.
              </p>
              @if (row.fixedTo) {
                <app-button variant="ghost" size="sm" (clicked)="clearAssignee(row.capability.key)">
                  Quitar asignación
                </app-button>
              }
            </div>
          }
        </div>
      } @empty {
        <p class="text-xs text-text-secondary" data-testid="ai-tools-empty">
          Sin herramientas: la IA solo lee y escribe los campos del paso.
        </p>
      }

      @if (canAdd()) {
        <app-selector
          label="Agregar herramienta"
          placeholder="Busca una función del catálogo"
          [searchable]="true"
          searchPlaceholder="Buscar por nombre o categoría"
          [options]="addOptions()"
          [value]="null"
          [helpText]="addHint()"
          (valueChange)="add($event)"
        />
      }

      @if (rows().length > 0) {
        <app-input
          [label]="callsLabel()"
          type="number"
          min="1"
          [max]="maxCalls"
          [helperText]="'De 1 a ' + maxCalls + '. Al llegar al tope, la IA responde con lo que tiene.'"
          [ngModel]="ai().max_tool_calls ?? defaultCalls"
          (ngModelChange)="setMaxCalls($event)"
        />
      }
    </fieldset>
  `,
})
export class StageAiToolsComponent {
  private readonly auth = inject(AuthFacade);

  /** The config that holds `tools` and `max_tool_calls` (`ai` or `agent`, QUI-1215). */
  readonly ai = input.required<AiToolsHolder>();
  readonly aiChange = output<AiToolsHolder>();
  /** Label of the call cap: «por ejecución» (AI step) or «por turno» (QUI-1215). */
  readonly callsLabel = input('Tope de llamadas por ejecución');
  /**
   * True only in «Responder con IA» (QUI-1215): enables the tools «del cliente
   * del chat», whose customer the server fixes (H2, review r1).
   */
  readonly conversation = input(false);
  readonly handoffCapability = HANDOFF_CAPABILITY;

  readonly maxCalls = WORKFLOW_LIMITS.maxAiToolCalls;
  readonly defaultCalls = WORKFLOW_LIMITS.defaultAiToolCalls;

  private readonly hasPermission = (permission: string): boolean =>
    this.auth.isOwner() || this.auth.hasPermission(permission);

  private readonly context = computed<AiToolsContext>(() => ({ conversation: this.conversation() }));
  readonly rows = computed(() => aiToolRows(this.ai(), this.hasPermission, this.context()));
  readonly addOptions = computed(() => addableToolOptions(this.ai(), this.hasPermission, this.context()));
  readonly canAdd = computed(
    () => this.addOptions().length > 0 && (this.ai().tools?.length ?? 0) < WORKFLOW_LIMITS.maxAiTools,
  );

  readonly addHint = computed(() =>
    this.conversation()
      ? 'Las que cambian datos llegan en «Pide permiso» y las consultas en «La usa sola»; puedes cambiar el modo después.'
      : 'Llega en «Pide permiso»; cámbiala a «La usa sola» si quieres que la IA la haga directamente.',
  );

  modeHint(mode: string | null): string {
    return AI_TOOL_MODE_OPTIONS.find((o) => o.value === mode)?.hint ?? '';
  }

  add(value: string | number | null): void {
    if (value === null || value === '') return;
    this.aiChange.emit(withTool(this.ai(), String(value), this.context()));
  }

  setMode(capability: string, value: string | number | null): void {
    const mode = WORKFLOW_AI_TOOL_MODES.find((m) => m === value);
    if (!mode) return;
    const next = withToolMode(this.ai(), capability, mode, this.context());
    if (next !== this.ai()) this.aiChange.emit(next);
  }

  remove(capability: string): void {
    this.aiChange.emit(withoutTool(this.ai(), capability));
  }

  setAssignee(capability: string, to: WorkflowAssigneeDef): void {
    this.aiChange.emit(withToolAssignee(this.ai(), capability, to));
  }

  clearAssignee(capability: string): void {
    this.aiChange.emit(withToolAssignee(this.ai(), capability, undefined));
  }

  setMaxCalls(raw: unknown): void {
    this.aiChange.emit(withMaxToolCalls(this.ai(), toWholeNumber(raw)));
  }
}
