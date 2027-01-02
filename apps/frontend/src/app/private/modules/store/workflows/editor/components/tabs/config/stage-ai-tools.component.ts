import { Component, computed, inject, input, output, signal } from '@angular/core';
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
  WorkflowAiToolMode,
  WorkflowAssigneeDef,
} from '../../../../../../../../shared/workflows/contract/workflow-contract';
import { AuthFacade } from '../../../../../../../../core/store/auth/auth.facade';
import { toWholeNumber } from '../../../workflow-editor.utils';
import { AssigneeEditorComponent } from '../../assignee-editor.component';
import {
  AI_TOOL_MODE_OPTIONS,
  AiToolRow,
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
 * as the canvas nodes. QUI-1557: one row per tool with its mode in sight; the
 * rest of the tool opens under the row.
 */
@Component({
  selector: 'app-stage-ai-tools',
  standalone: true,
  imports: [FormsModule, AssigneeEditorComponent, ButtonComponent, IconComponent, InputComponent, SelectorComponent],
  template: `
    <fieldset class="flex min-w-0 flex-col gap-3 rounded-xl border border-border p-3" data-testid="ai-tools">
      <legend class="px-1 text-xs font-semibold text-text-primary">
        Herramientas{{ rows().length > 0 ? ' · ' + rows().length : '' }}
      </legend>
      <p class="text-xs text-text-secondary">
        Funciones de Vendix que la IA puede usar mientras trabaja (por ejemplo, crear una tarea o registrar un gasto).
        Corren con los permisos de quien publica el flujo y cada llamada queda en el historial de la solicitud.
      </p>

      @if (canAdd()) {
        <div class="flex flex-col gap-1" data-testid="ai-tools-add">
          <div class="flex items-center gap-2">
            <app-selector
              #catalog
              class="min-w-0 flex-1"
              ariaLabel="Agregar herramienta"
              placeholder="Buscar una función del catálogo…"
              [searchable]="true"
              searchPlaceholder="Buscar por nombre o categoría"
              [options]="addOptions()"
              [value]="null"
              (valueChange)="add($event)"
            />
            <app-button class="shrink-0" ariaLabel="Agregar herramienta" (clicked)="openCatalog($event, catalog)">
              <app-icon name="plus" [size]="16" slot="icon" />
              Agregar
            </app-button>
          </div>
          <p class="text-xs text-text-secondary">{{ addHint() }}</p>
        </div>
      }

      @for (row of rows(); track row.capability.key) {
        <div class="rounded-xl border border-border bg-surface p-2" data-testid="ai-tool-row">
          <!-- The mode drops to its own line when the panel is narrow (mobile, 384 px). -->
          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="flex min-w-0 flex-1 basis-44 items-center gap-2 rounded-xl p-1 text-left transition-colors hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              [attr.aria-expanded]="openKey() === row.capability.key"
              [attr.aria-controls]="openKey() === row.capability.key ? 'ai-tool-detail-' + $index : null"
              data-testid="ai-tool-toggle"
              (click)="toggleDetail(row.capability.key)"
            >
              <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                <app-icon [name]="row.capability.icon" [size]="16" />
              </span>
              <span class="min-w-0 flex-1">
                <span class="block break-words text-sm font-semibold text-text-primary">{{ row.capability.label }}</span>
                <span class="block text-xs text-text-secondary">{{ row.categoryLabel }}</span>
                @if (row.blockedReason) {
                  <span class="flex items-center gap-1 text-xs text-warning" data-testid="ai-tool-blocked-flag">
                    <app-icon name="alert-triangle" [size]="12" />
                    Revisar
                  </span>
                }
              </span>
              <app-icon
                name="chevron-down"
                [size]="14"
                class="shrink-0 text-text-secondary transition-transform"
                [class.rotate-180]="openKey() === row.capability.key"
              />
            </button>
            <div class="ml-auto flex max-w-full items-center gap-2">
              <div
                class="flex min-w-0 overflow-hidden rounded-xl border border-border"
                role="group"
                [attr.aria-label]="'Modo de ' + row.capability.label"
                data-testid="ai-tool-mode"
              >
                @for (option of modes; track option.value) {
                  <button
                    type="button"
                    class="min-h-10 border-l border-border px-2 text-xs font-semibold transition-colors first:border-l-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
                    [class]="
                      row.mode === option.value
                        ? 'bg-primary/10 text-primary-on-tint'
                        : 'bg-surface text-text-secondary enabled:hover:bg-primary/5'
                    "
                    [attr.aria-pressed]="row.mode === option.value"
                    [disabled]="!offersMode(row, option.value)"
                    [title]="offersMode(row, option.value) ? option.hint : 'Las consultas no piden permiso.'"
                    (click)="setMode(row.capability.key, option.value)"
                  >
                    {{ option.label }}
                  </button>
                }
              </div>
              <button
                type="button"
                class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-error/10 hover:text-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                [attr.aria-label]="'Quitar ' + row.capability.label"
                [title]="'Quitar ' + row.capability.label"
                data-testid="ai-tool-remove"
                (click)="remove(row.capability.key)"
              >
                <app-icon name="trash-2" [size]="14" />
              </button>
            </div>
          </div>
          @if (row.mode === null) {
            <p class="p-1 text-xs text-warning" data-testid="ai-tool-mode-invalid">
              Las consultas no piden permiso: elige «La usa sola» o «No la usa».
            </p>
          }
          @if (openKey() === row.capability.key) {
            <div
              class="mt-2 flex flex-col gap-2 border-t border-border px-1 pb-1 pt-2"
              [id]="'ai-tool-detail-' + $index"
              data-testid="ai-tool-detail"
            >
              <p class="text-xs text-text-secondary">{{ row.capability.description }}</p>
              @if (row.readOnly) {
                <p class="text-xs text-text-secondary" data-testid="ai-tool-read-only">
                  Solo consulta{{ offersMode(row, 'ask') ? '' : ': no pide permiso' }}
                </p>
              }
              @if (row.blockedReason; as reason) {
                <p class="text-xs text-warning" data-testid="ai-tool-blocked">{{ reason }}</p>
              }
              @if (modeHint(row.mode); as hint) {
                <p class="text-xs text-text-secondary" data-testid="ai-tool-mode-hint">{{ hint }}</p>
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
              <!-- One cap for the whole step: shown here, edited below the list. -->
              <p class="text-xs text-text-secondary" data-testid="ai-tool-calls">
                {{ callsLabel() }}: {{ ai().max_tool_calls ?? defaultCalls }}, entre todas las herramientas. Se cambia
                debajo de la lista.
              </p>
            </div>
          }
        </div>
      } @empty {
        <p class="text-xs text-text-secondary" data-testid="ai-tools-empty">
          Sin herramientas: la IA solo lee y escribe los campos del paso.
        </p>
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

  /** The three positions of the mode control, always in the same place. */
  readonly modes = AI_TOOL_MODE_OPTIONS;
  /** Tool whose detail is open (one at a time). */
  readonly openKey = signal<string | null>(null);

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

  toggleDetail(capability: string): void {
    this.openKey.update((key) => (key === capability ? null : capability));
  }

  /** False for «Pide permiso» of a read in «Responder con IA» (H10). */
  offersMode(row: AiToolRow, mode: WorkflowAiToolMode): boolean {
    return row.modeOptions.some((o) => o.value === mode);
  }

  /** «Agregar» opens the catalog; the selector closes on any click that reaches the document. */
  openCatalog(event: Event, catalog: SelectorComponent): void {
    event.stopPropagation();
    catalog.toggleDropdown();
  }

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
    if (this.openKey() === capability) this.openKey.set(null);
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
