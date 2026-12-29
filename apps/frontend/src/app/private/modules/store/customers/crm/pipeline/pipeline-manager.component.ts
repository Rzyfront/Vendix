import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CdkDrag, CdkDragDrop, CdkDragHandle, CdkDropList, moveItemInArray } from '@angular/cdk/drag-drop';
import { firstValueFrom } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  ColorPickerComponent,
  ConfirmationModalComponent,
  EmptyStateComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  SpinnerComponent,
  StickyHeaderComponent,
  ToastService,
  ToggleComponent,
} from '../../../../../../shared/components';
import type { SelectorOption, StickyHeaderActionButton } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmService } from '../shared/crm.service';
import {
  CRM_DEFAULT_LOST_REASONS,
  CrmManagedPipeline,
  CrmStage,
  CrmStageKind,
} from '../shared/crm.interface';
import { crmCanSeeAll, escapeHtml, stageDisplayColor } from '../shared/crm.utils';
import { StageTemplatesModalComponent } from './stage-templates-modal.component';
import { SegmentFormModalComponent } from '../segments/segment-form-modal.component';
import {
  SegmentPreset,
  pipelineSegmentPreset,
  stageSegmentPreset,
} from '../segments/segment-conditions.utils';
import { StageSegmentRuleModalComponent } from './stage-segment-rule-modal.component';

const MAX_LOST_REASONS = 20;
const MAX_LOST_REASON_LENGTH = 160;
const DEFAULT_STAGE_COLOR = '#3b82f6';

const KIND_LABELS: Record<CrmStageKind, string> = {
  open: 'Abierta',
  won: 'Ganada',
  lost: 'Perdida',
};

/** Empty input becomes null; anything else becomes a number (NaN when invalid). */
function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  return Number(value);
}

type PipelineDialog = 'rename' | 'duplicate' | 'lost-reasons' | null;

/**
 * QUI-1220: Clientes → Pipeline → Gestionar pipelines. Create (from a stage
 * template), rename, duplicate, archive and order pipelines; per pipeline,
 * manage its stages (order, color, probability, days to stall, active,
 * automatic segmentation) and its lost-reason list.
 * Without configure permission the screen is read-only.
 */
@Component({
  selector: 'app-crm-pipeline-manager',
  standalone: true,
  imports: [
    FormsModule,
    CdkDrag,
    CdkDragHandle,
    CdkDropList,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    ColorPickerComponent,
    ConfirmationModalComponent,
    EmptyStateComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    SpinnerComponent,
    StickyHeaderComponent,
    ToggleComponent,
    StageTemplatesModalComponent,
    StageSegmentRuleModalComponent,
    SegmentFormModalComponent,
  ],
  template: `
    <section class="w-full">
      <app-sticky-header
        title="Gestionar pipelines"
        subtitle="Crea, ordena y configura tus embudos de venta y sus etapas"
        icon="git-branch"
        [showBackButton]="true"
        backRoute="/admin/customers/pipeline"
        [actions]="headerActions()"
        (actionClicked)="onHeaderAction($event)"
      ></app-sticky-header>

      @if (!canConfigure()) {
        <p class="mb-3 rounded-xl border border-[var(--color-border)] bg-surface p-3 text-sm text-[var(--color-text-secondary)]" role="status">
          Solo el dueño o un administrador con permiso puede modificar los pipelines. Aquí los ves en modo lectura.
        </p>
      }

      @if (loading() && !pipelines().length) {
        <div class="flex justify-center py-16"><app-spinner></app-spinner></div>
      } @else if (loadError(); as message) {
        <app-empty-state mode="error" title="No pudimos cargar los pipelines" [description]="message" (retry)="reload()"></app-empty-state>
      } @else if (!pipelines().length) {
        <app-empty-state
          icon="git-branch"
          title="Aún no hay pipelines"
          description="Crea uno desde una plantilla de etapas."
          actionButtonText="Crear pipeline"
          [showActionButton]="canConfigure()"
          (actionClick)="onHeaderAction('new')"
        ></app-empty-state>
      } @else {
        <div class="grid grid-cols-1 gap-4 lg:grid-cols-[22rem_1fr] lg:items-start">
          <!-- Pipelines -->
          <app-card [responsivePadding]="true" customClasses="w-full">
            <h2 class="mb-3 text-sm font-semibold text-[var(--color-text-primary)]">Pipelines</h2>
            <ul
              cdkDropList
              class="flex flex-col gap-2"
              role="list"
              [cdkDropListDisabled]="!canConfigure() || busy()"
              (cdkDropListDropped)="dropPipeline($event)"
            >
              @for (pipeline of pipelines(); track pipeline.id) {
                <li
                  cdkDrag
                  [cdkDragData]="pipeline"
                  class="rounded-xl border bg-surface p-2"
                  [class.border-[var(--color-primary)]]="pipeline.id === selectedId()"
                  [class.border-[var(--color-border)]]="pipeline.id !== selectedId()"
                  [class.opacity-60]="pipeline.is_archived"
                >
                  <div class="flex items-center gap-2">
                    @if (canConfigure()) {
                      <span cdkDragHandle class="inline-flex h-11 w-8 cursor-grab touch-none items-center justify-center text-[var(--color-text-muted)]" aria-label="Arrastrar para ordenar">
                        <app-icon name="grip-vertical" [size]="16"></app-icon>
                      </span>
                    }
                    <button type="button" class="min-h-[44px] min-w-0 flex-1 text-left" (click)="select(pipeline.id)">
                      <span class="block truncate text-sm font-semibold text-[var(--color-text-primary)]">{{ pipeline.name }}</span>
                      <span class="mt-0.5 flex flex-wrap items-center gap-1">
                        @if (pipeline.is_default) {
                          <app-badge variant="primary" size="xsm">Predeterminado</app-badge>
                        }
                        @if (pipeline.is_archived) {
                          <app-badge variant="neutral" size="xsm">Archivado</app-badge>
                        }
                        <span class="text-xs text-[var(--color-text-muted)]">
                          {{ pipeline.open_count }} {{ pipeline.open_count === 1 ? 'abierta' : 'abiertas' }}
                        </span>
                      </span>
                    </button>
                  </div>
                  @if (canConfigure() && pipeline.id === selectedId()) {
                    <div class="mt-2 flex flex-wrap gap-1 border-t border-[var(--color-border)] pt-2">
                      @if (canCreateSegments()) {
                        <button type="button" class="{{ iconBtn }}" title="Crear segmento" aria-label="Crear segmento" (click)="openSegment(pipelinePreset(pipeline))">
                          <app-icon name="pie-chart" [size]="15"></app-icon>
                        </button>
                      }
                      <button type="button" class="{{ iconBtn }}" title="Editar nombre" aria-label="Editar nombre" (click)="openRename(pipeline)">
                        <app-icon name="pencil" [size]="15"></app-icon>
                      </button>
                      @if (!pipeline.is_archived && !pipeline.is_default) {
                        <button type="button" class="{{ iconBtn }}" title="Marcar como predeterminado" aria-label="Marcar como predeterminado" (click)="setDefault(pipeline)">
                          <app-icon name="star" [size]="15"></app-icon>
                        </button>
                      }
                      <button type="button" class="{{ iconBtn }}" title="Duplicar" aria-label="Duplicar" (click)="openDuplicate(pipeline)">
                        <app-icon name="copy" [size]="15"></app-icon>
                      </button>
                      <button type="button" class="{{ iconBtn }}" title="Motivos de pérdida" aria-label="Motivos de pérdida" (click)="openLostReasons(pipeline)">
                        <app-icon name="flag" [size]="15"></app-icon>
                      </button>
                      @if (pipeline.is_archived) {
                        <button type="button" class="{{ iconBtn }}" title="Desarchivar" aria-label="Desarchivar" (click)="unarchive(pipeline)">
                          <app-icon name="rotate-ccw" [size]="15"></app-icon>
                        </button>
                      } @else {
                        <button
                          type="button"
                          class="{{ iconBtn }} text-[var(--color-error)] disabled:opacity-40"
                          [title]="archiveBlockedReason(pipeline) ?? 'Archivar'"
                          aria-label="Archivar"
                          [disabled]="!!archiveBlockedReason(pipeline)"
                          (click)="toArchive.set(pipeline)"
                        >
                          <app-icon name="archive" [size]="15"></app-icon>
                        </button>
                      }
                    </div>
                  }
                </li>
              }
            </ul>
          </app-card>

          <!-- Stages -->
          <app-card [responsivePadding]="true" customClasses="w-full">
            @if (selected(); as pipeline) {
              <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 class="text-sm font-semibold text-[var(--color-text-primary)]">Etapas de «{{ pipeline.name }}»</h2>
                @if (canConfigure() && !pipeline.is_archived) {
                  <app-button variant="outline" size="sm" [disabled]="busy()" (clicked)="openNewStage()">
                    <app-icon slot="icon" name="plus" [size]="14"></app-icon> Agregar etapa
                  </app-button>
                }
              </div>

              <app-input
                customWrapperClass="mb-3"
                placeholder="Buscar etapa por nombre"
                [ngModel]="stageSearch()"
                (ngModelChange)="stageSearch.set($event ?? '')"
              ></app-input>
              @if (stageSearch().trim() && canConfigure()) {
                <p class="mb-2 text-xs text-[var(--color-text-muted)]">Borra la búsqueda para reordenar las etapas arrastrando.</p>
              }

              <ul
                cdkDropList
                class="flex flex-col gap-2"
                role="list"
                [cdkDropListDisabled]="!canReorderStages()"
                (cdkDropListDropped)="dropStage($event)"
              >
                @for (stage of visibleStages(); track stage.id) {
                  <li cdkDrag class="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--color-border)] bg-surface p-2" [class.opacity-60]="stage.is_active === false">
                    @if (canReorderStages()) {
                      <span cdkDragHandle class="inline-flex h-11 w-8 cursor-grab touch-none items-center justify-center text-[var(--color-text-muted)]" aria-label="Arrastrar para ordenar">
                        <app-icon name="grip-vertical" [size]="16"></app-icon>
                      </span>
                    }
                    <span class="h-3 w-3 shrink-0 rounded-full" [style.background]="displayColor(stage)"></span>
                    <div class="min-w-0 flex-1">
                      <p class="truncate text-sm font-medium text-[var(--color-text-primary)]">{{ stage.name }}</p>
                      <p class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--color-text-muted)]">
                        <span>{{ kindLabel(stage.kind) }}</span>
                        <span>{{ stage.probability === null || stage.probability === undefined ? 'Sin probabilidad' : stage.probability + '%' }}</span>
                        @if (stage.stale_after_days) {
                          <span>Estancada a los {{ stage.stale_after_days }} d</span>
                        }
                        @if (stage.on_enter_add_segment_id || stage.on_enter_remove_segment_id) {
                          <span>Segmentación automática</span>
                        }
                        @if (stage.is_active === false) {
                          <app-badge variant="neutral" size="xsm">Inactiva</app-badge>
                        }
                      </p>
                    </div>
                    @if (canConfigure() && !pipeline.is_archived) {
                      <div class="flex items-center gap-1">
                        @if (canCreateSegments()) {
                          <button type="button" class="{{ iconBtn }}" title="Crear segmento" aria-label="Crear segmento" (click)="openSegment(stagePreset(pipeline, stage))">
                            <app-icon name="pie-chart" [size]="15"></app-icon>
                          </button>
                        }
                        <button type="button" class="{{ iconBtn }}" title="Segmentación automática" aria-label="Segmentación automática" (click)="openSegmentRule(stage)">
                          <app-icon name="users" [size]="15"></app-icon>
                        </button>
                        <button type="button" class="{{ iconBtn }}" title="Editar etapa" aria-label="Editar etapa" (click)="openEditStage(stage)">
                          <app-icon name="pencil" [size]="15"></app-icon>
                        </button>
                      </div>
                    }
                  </li>
                } @empty {
                  <li class="py-6 text-center text-sm text-[var(--color-text-muted)]">
                    {{ stageSearch().trim() ? 'Ninguna etapa coincide con la búsqueda.' : 'Este pipeline no tiene etapas.' }}
                  </li>
                }
              </ul>

              <div class="mt-4 border-t border-[var(--color-border)] pt-3">
                <p class="text-xs font-semibold text-[var(--color-text-secondary)]">Motivos de pérdida</p>
                <div class="mt-2 flex flex-wrap gap-1.5">
                  @for (reason of lostReasonsOf(pipeline); track reason) {
                    <span class="rounded-full border border-[var(--color-border)] px-2 py-0.5 text-xs">{{ reason }}</span>
                  }
                </div>
                @if (!pipeline.lost_reasons.length) {
                  <p class="mt-1 text-xs text-[var(--color-text-muted)]">Usa los motivos de siempre.</p>
                }
              </div>
            } @else {
              <p class="py-8 text-center text-sm text-[var(--color-text-muted)]">Elige un pipeline para ver sus etapas.</p>
            }
          </app-card>
        </div>
      }
    </section>

    <!-- Rename / duplicate -->
    <app-modal
      [isOpen]="dialog() === 'rename' || dialog() === 'duplicate'"
      (isOpenChange)="!$event && closeDialog()"
      [title]="dialog() === 'duplicate' ? 'Duplicar pipeline' : 'Editar nombre'"
      size="md"
    >
      <label class="flex flex-col gap-1 text-sm font-medium">
        <span>Nombre del pipeline</span>
        <app-input
          [maxlength]="80"
          [ngModel]="nameDraft()"
          (ngModelChange)="nameDraft.set($event ?? '')"
          (keydown.enter)="saveName()"
        ></app-input>
      </label>
      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="closeDialog()">Cancelar</app-button>
        <app-button variant="primary" size="md" [loading]="busy()" [disabled]="!nameDraft().trim()" (clicked)="saveName()">
          {{ dialog() === 'duplicate' ? 'Duplicar' : 'Guardar' }}
        </app-button>
      </div>
    </app-modal>

    <!-- Lost reasons -->
    <app-modal
      [isOpen]="dialog() === 'lost-reasons'"
      (isOpenChange)="!$event && closeDialog()"
      title="Motivos de pérdida"
      subtitle="Se ofrecen al mover una oportunidad a «Perdido». Vacío = los de siempre."
      size="md"
      [fullScreenOnMobile]="true"
    >
      <div class="flex flex-col gap-3">
        <div class="flex gap-2">
          <app-input
            class="min-w-0 flex-1"
            placeholder="Ej.: Precio"
            [maxlength]="maxReasonLength"
            [ngModel]="reasonInput()"
            (ngModelChange)="reasonInput.set($event ?? '')"
            (keydown.enter)="addReason()"
          ></app-input>
          <app-button variant="outline" size="md" [disabled]="!reasonInput().trim() || reasonsDraft().length >= maxReasons" (clicked)="addReason()">
            <app-icon slot="icon" name="plus" [size]="14"></app-icon> Agregar
          </app-button>
        </div>
        <ul class="flex flex-wrap gap-1.5" role="list">
          @for (reason of reasonsDraft(); track reason) {
            <li class="inline-flex items-center gap-1 rounded-full border border-[var(--color-border)] py-0.5 pl-2.5 pr-1 text-xs">
              {{ reason }}
              <button type="button" class="-my-3 inline-flex h-11 w-11 items-center justify-center rounded-full hover:bg-[var(--color-background)]" aria-label="Quitar motivo" (click)="removeReason(reason)">
                <app-icon name="x" [size]="12"></app-icon>
              </button>
            </li>
          } @empty {
            <li class="text-xs text-[var(--color-text-muted)]">Sin motivos propios: se usan {{ defaultReasons.join(', ') }}.</li>
          }
        </ul>
        <p class="text-xs text-[var(--color-text-muted)]">{{ reasonsDraft().length }} de {{ maxReasons }} motivos.</p>
      </div>
      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="closeDialog()">Cancelar</app-button>
        <app-button variant="primary" size="md" [loading]="busy()" (clicked)="saveReasons()">Guardar</app-button>
      </div>
    </app-modal>

    <!-- Stage edit / new -->
    <app-modal
      [isOpen]="stageDialogOpen()"
      (isOpenChange)="!$event && stageDialogOpen.set(false)"
      [title]="editingStage() ? 'Editar etapa' : 'Nueva etapa'"
      size="md"
      [fullScreenOnMobile]="true"
    >
      <div class="flex flex-col gap-4">
        <app-input
          label="Nombre"
          [maxlength]="80"
          [ngModel]="stageName()"
          (ngModelChange)="stageName.set($event ?? '')"
        ></app-input>
        @if (!editingStage()) {
          <app-selector
            label="Tipo"
            [options]="kindOptions"
            [value]="stageKind()"
            (valueChange)="onStageKind($event)"
          ></app-selector>
        } @else {
          <p class="text-sm text-[var(--color-text-secondary)]">Tipo: {{ kindLabel(stageKind()) }} (no se puede cambiar)</p>
        }
        <div class="flex flex-col gap-1 text-sm font-medium">
          Color
          <div class="flex items-center gap-2 text-xs font-normal text-[var(--color-text-secondary)]">
            <span class="h-4 w-4 shrink-0 rounded-full border border-[var(--color-border)]" data-testid="stage-color-preview" [style.background]="stagePreviewColor()"></span>
            {{ stageColor() ? 'Color propio' : 'Color según el tipo de etapa' }}
          </div>
          <app-color-picker [value]="stageColor() ?? defaultColor" (valueChange)="onStageColor($event)"></app-color-picker>
        </div>
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <app-input
            label="Probabilidad (0 a 100)"
            type="number"
            [min]="0"
            [max]="100"
            placeholder="Sin probabilidad"
            [ngModel]="stageProbability()"
            (ngModelChange)="stageProbability.set($event)"
          ></app-input>
          <app-input
            label="Días para marcar como estancada"
            type="number"
            [min]="1"
            [max]="365"
            placeholder="Sin alerta"
            [ngModel]="stageStaleDays()"
            (ngModelChange)="stageStaleDays.set($event)"
          ></app-input>
        </div>
        @if (editingStage()) {
          <app-toggle label="Etapa activa" [checked]="stageActive()" (toggled)="stageActive.set($event)"></app-toggle>
          @if (!stageActive()) {
            <p class="text-xs text-[var(--color-text-muted)]">Una etapa inactiva no aparece en el tablero. Falla si tiene oportunidades abiertas.</p>
          }
        }
        @if (stageError(); as message) {
          <p class="text-sm text-[var(--color-error)]" role="alert">{{ message }}</p>
        }
      </div>
      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="stageDialogOpen.set(false)">Cancelar</app-button>
        <app-button variant="primary" size="md" [loading]="busy()" [disabled]="!!stageError()" (clicked)="saveStage()">Guardar</app-button>
      </div>
    </app-modal>

    <app-confirmation-modal
      [isOpen]="!!toArchive()"
      (isOpenChange)="!$event && toArchive.set(null)"
      title="Archivar pipeline"
      [message]="archiveMessage()"
      confirmText="Archivar"
      cancelText="Cancelar"
      confirmVariant="danger"
      (confirm)="confirmArchive()"
      (cancel)="toArchive.set(null)"
    ></app-confirmation-modal>

    <app-crm-stage-templates-modal
      [(isOpen)]="templatesOpen"
      [pipelineId]="selectedId()"
      [pipelineName]="selected()?.name ?? ''"
      (applied)="reload()"
      (pipelineCreated)="onPipelineCreated($event)"
    ></app-crm-stage-templates-modal>

    <app-crm-stage-segment-rule-modal
      [(isOpen)]="segmentRuleOpen"
      [stage]="segmentRuleStage()"
      (saved)="reload()"
    ></app-crm-stage-segment-rule-modal>

    @if (canCreateSegments()) {
      @defer (when segmentOpen()) {
        <app-crm-segment-form-modal
          [isOpen]="segmentOpen()"
          (isOpenChange)="segmentOpen.set($event)"
          [preset]="segmentPreset()"
        ></app-crm-segment-form-modal>
      }
    }
  `,
})
export class PipelineManagerComponent {
  private readonly crm = inject(CrmService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);

  protected readonly iconBtn =
    'inline-flex h-11 w-11 items-center justify-center rounded-md hover:bg-[var(--color-background)]';
  protected readonly kindOptions: SelectorOption[] = (['open', 'won', 'lost'] as CrmStageKind[]).map(
    (kind) => ({ value: kind, label: KIND_LABELS[kind] }),
  );
  protected readonly maxReasons = MAX_LOST_REASONS;
  protected readonly maxReasonLength = MAX_LOST_REASON_LENGTH;
  protected readonly defaultReasons = CRM_DEFAULT_LOST_REASONS;
  protected readonly defaultColor = DEFAULT_STAGE_COLOR;

  protected readonly pipelines = signal<CrmManagedPipeline[]>([]);
  protected readonly loading = signal(false);
  protected readonly loadError = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly selectedId = signal<number | null>(null);
  protected readonly stageSearch = signal('');

  protected readonly canSeeAll = computed(() => crmCanSeeAll(this.auth));
  protected readonly canManage = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_pipeline:manage'),
  );
  /** Only owner/admin (see-all) with manage permission configure pipelines. */
  protected readonly canConfigure = computed(() => this.canSeeAll() && this.canManage());
  /** QUI-1480: segment form opened from a pipeline or a stage; saving is up to the user. */
  protected readonly segmentOpen = signal(false);
  protected readonly segmentPreset = signal<SegmentPreset | null>(null);
  protected readonly canCreateSegments = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_segments:manage'),
  );
  protected readonly pipelinePreset = pipelineSegmentPreset;
  protected readonly stagePreset = stageSegmentPreset;

  protected readonly selected = computed(
    () => this.pipelines().find((p) => p.id === this.selectedId()) ?? null,
  );
  protected readonly visibleStages = computed<CrmStage[]>(() => {
    const stages = this.selected()?.stages ?? [];
    const term = this.stageSearch().trim().toLowerCase();
    return term ? stages.filter((s) => s.name.toLowerCase().includes(term)) : stages;
  });
  protected readonly canReorderStages = computed(
    () =>
      this.canConfigure() &&
      !this.busy() &&
      !this.stageSearch().trim() &&
      !this.selected()?.is_archived,
  );
  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() =>
    this.canConfigure()
      ? [
          { id: 'templates', label: 'Plantillas de etapas', variant: 'outline', icon: 'layout-template' },
          { id: 'new', label: 'Nuevo pipeline', variant: 'primary', icon: 'plus' },
        ]
      : [],
  );

  // Dialog state
  protected readonly dialog = signal<PipelineDialog>(null);
  protected readonly nameDraft = signal('');
  protected readonly reasonsDraft = signal<string[]>([]);
  protected readonly reasonInput = signal('');
  protected readonly toArchive = signal<CrmManagedPipeline | null>(null);
  protected readonly templatesOpen = signal(false);
  protected readonly segmentRuleOpen = signal(false);
  protected readonly segmentRuleStage = signal<CrmStage | null>(null);

  protected readonly stageDialogOpen = signal(false);
  protected readonly editingStage = signal<CrmStage | null>(null);
  protected readonly stageName = signal('');
  protected readonly stageKind = signal<CrmStageKind>('open');
  /** null = the stage keeps (or gets) the color of its kind; only a user pick sets it. */
  protected readonly stageColor = signal<string | null>(null);
  protected readonly stageProbability = signal<number | string | null>(null);
  protected readonly stageStaleDays = signal<number | string | null>(null);
  protected readonly stageActive = signal(true);

  protected readonly stagePreviewColor = computed(() =>
    stageDisplayColor({ color: this.stageColor(), kind: this.stageKind() }),
  );

  protected readonly archiveMessage = computed(
    () =>
      `¿Archivar el pipeline «${escapeHtml(this.toArchive()?.name ?? '')}»? Deja de aparecer en el tablero; puedes desarchivarlo cuando quieras.`,
  );
  protected readonly stageError = computed<string | null>(() => {
    if (!this.stageDialogOpen()) return null;
    if (!this.stageName().trim()) return 'Escribe el nombre de la etapa.';
    const probability = toNumberOrNull(this.stageProbability());
    if (probability !== null && (!Number.isInteger(probability) || probability < 0 || probability > 100)) {
      return 'La probabilidad debe ser un número entero entre 0 y 100.';
    }
    const days = toNumberOrNull(this.stageStaleDays());
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) {
      return 'Los días para estancada deben ser un entero entre 1 y 365.';
    }
    return null;
  });

  constructor() {
    // Reset the stage search when the user switches pipeline.
    effect(() => {
      this.selectedId();
      untracked(() => this.stageSearch.set(''));
    });
    void this.load();
  }

  protected openSegment(preset: SegmentPreset): void {
    this.segmentPreset.set(preset);
    this.segmentOpen.set(true);
  }

  protected onStageKind(value: string | number | null): void {
    if (value === 'open' || value === 'won' || value === 'lost') this.stageKind.set(value);
  }

  protected displayColor(stage: CrmStage): string {
    return stageDisplayColor(stage);
  }

  /** The picker echoes the color it displays on init: only a different one is a user pick. */
  protected onStageColor(color: string): void {
    if (color === (this.stageColor() ?? DEFAULT_STAGE_COLOR)) return;
    this.stageColor.set(color);
  }

  protected kindLabel(kind: CrmStageKind): string {
    return KIND_LABELS[kind];
  }

  protected lostReasonsOf(pipeline: CrmManagedPipeline): string[] {
    return pipeline.lost_reasons.length ? pipeline.lost_reasons : [...CRM_DEFAULT_LOST_REASONS];
  }

  protected archiveBlockedReason(pipeline: CrmManagedPipeline): string | null {
    if (pipeline.is_default) return 'El pipeline predeterminado no se puede archivar';
    if (pipeline.open_count > 0) return 'Tiene oportunidades abiertas';
    return null;
  }

  protected onHeaderAction(id: string): void {
    if (!this.canConfigure()) return;
    if (id === 'templates' || id === 'new') this.templatesOpen.set(true);
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);
    try {
      const rows = await firstValueFrom(this.crm.managedPipelines());
      this.pipelines.set(rows);
      const current = this.selectedId();
      if (current === null || !rows.some((p) => p.id === current)) {
        this.selectedId.set((rows.find((p) => p.is_default) ?? rows[0])?.id ?? null);
      }
    } catch (error) {
      this.loadError.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  protected reload(): void {
    void this.load();
  }

  protected select(id: number): void {
    this.selectedId.set(id);
  }

  protected onPipelineCreated(id: number): void {
    this.selectedId.set(id);
    void this.load();
  }

  /** Runs a mutation, toasts the outcome and re-reads the managed list. */
  private async mutate(action: () => Promise<unknown>, success: string): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    try {
      await action();
      this.toast.success(success);
      await this.load();
      return true;
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  // ── Pipelines ──────────────────────────────────────────────
  async dropPipeline(event: CdkDragDrop<unknown>): Promise<void> {
    if (!this.canConfigure() || event.previousIndex === event.currentIndex || this.busy()) return;
    const previous = this.pipelines();
    const next = [...previous];
    moveItemInArray(next, event.previousIndex, event.currentIndex);
    this.pipelines.set(next);
    this.busy.set(true);
    try {
      await firstValueFrom(this.crm.reorderPipelines(next.map((p) => p.id)));
      this.toast.success('Orden de pipelines guardado');
      await this.load();
    } catch (error) {
      this.pipelines.set(previous);
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  protected openRename(pipeline: CrmManagedPipeline): void {
    this.nameDraft.set(pipeline.name);
    this.dialog.set('rename');
  }

  protected openDuplicate(pipeline: CrmManagedPipeline): void {
    this.nameDraft.set(`${pipeline.name} (copia)`.slice(0, 80));
    this.dialog.set('duplicate');
  }

  protected closeDialog(): void {
    this.dialog.set(null);
  }

  async saveName(): Promise<void> {
    const pipeline = this.selected();
    const name = this.nameDraft().trim();
    const mode = this.dialog();
    if (!pipeline || !name || (mode !== 'rename' && mode !== 'duplicate')) return;
    let createdId: number | null = null;
    const ok = await this.mutate(async () => {
      if (mode === 'duplicate') {
        createdId = (await firstValueFrom(this.crm.duplicatePipeline(pipeline.id, name))).id;
      } else {
        await firstValueFrom(this.crm.updatePipeline(pipeline.id, { name }));
      }
    }, mode === 'duplicate' ? 'Pipeline duplicado' : 'Nombre actualizado');
    if (ok) {
      if (createdId !== null) this.selectedId.set(createdId);
      this.closeDialog();
    }
  }

  async setDefault(pipeline: CrmManagedPipeline): Promise<void> {
    await this.mutate(
      () => firstValueFrom(this.crm.updatePipeline(pipeline.id, { is_default: true })),
      `«${pipeline.name}» es ahora el pipeline predeterminado`,
    );
  }

  async confirmArchive(): Promise<void> {
    const pipeline = this.toArchive();
    this.toArchive.set(null);
    if (!pipeline) return;
    await this.mutate(
      () => firstValueFrom(this.crm.updatePipeline(pipeline.id, { is_archived: true })),
      'Pipeline archivado',
    );
  }

  async unarchive(pipeline: CrmManagedPipeline): Promise<void> {
    await this.mutate(
      () => firstValueFrom(this.crm.updatePipeline(pipeline.id, { is_archived: false })),
      'Pipeline desarchivado',
    );
  }

  // ── Lost reasons ───────────────────────────────────────────
  protected openLostReasons(pipeline: CrmManagedPipeline): void {
    this.reasonsDraft.set([...pipeline.lost_reasons]);
    this.reasonInput.set('');
    this.dialog.set('lost-reasons');
  }

  protected addReason(): void {
    const text = this.reasonInput().trim().slice(0, MAX_LOST_REASON_LENGTH);
    if (!text || this.reasonsDraft().length >= MAX_LOST_REASONS) return;
    const exists = this.reasonsDraft().some((r) => r.toLowerCase() === text.toLowerCase());
    if (!exists) this.reasonsDraft.update((rows) => [...rows, text]);
    this.reasonInput.set('');
  }

  protected removeReason(reason: string): void {
    this.reasonsDraft.update((rows) => rows.filter((r) => r !== reason));
  }

  async saveReasons(): Promise<void> {
    const pipeline = this.selected();
    if (!pipeline) return;
    const ok = await this.mutate(
      () => firstValueFrom(this.crm.updatePipeline(pipeline.id, { lost_reasons: this.reasonsDraft() })),
      'Motivos de pérdida guardados',
    );
    if (ok) this.closeDialog();
  }

  // ── Stages ─────────────────────────────────────────────────
  async dropStage(event: CdkDragDrop<unknown>): Promise<void> {
    const pipeline = this.selected();
    if (!pipeline || !this.canReorderStages() || event.previousIndex === event.currentIndex) return;
    const previous = this.pipelines();
    const stages = [...pipeline.stages];
    moveItemInArray(stages, event.previousIndex, event.currentIndex);
    this.pipelines.set(previous.map((p) => (p.id === pipeline.id ? { ...p, stages } : p)));
    this.busy.set(true);
    try {
      // The backend needs EVERY stage id, inactive ones included.
      await firstValueFrom(this.crm.reorderStages(pipeline.id, stages.map((s) => s.id)));
      this.toast.success('Orden de etapas guardado');
      await this.load();
    } catch (error) {
      this.pipelines.set(previous);
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  protected openNewStage(): void {
    this.editingStage.set(null);
    this.stageName.set('');
    this.stageKind.set('open');
    this.stageColor.set(null);
    this.stageProbability.set(null);
    this.stageStaleDays.set(null);
    this.stageActive.set(true);
    this.stageDialogOpen.set(true);
  }

  protected openEditStage(stage: CrmStage): void {
    this.editingStage.set(stage);
    this.stageName.set(stage.name);
    this.stageKind.set(stage.kind);
    this.stageColor.set(stage.color || null);
    this.stageProbability.set(stage.probability ?? null);
    this.stageStaleDays.set(stage.stale_after_days ?? null);
    this.stageActive.set(stage.is_active !== false);
    this.stageDialogOpen.set(true);
  }

  async saveStage(): Promise<void> {
    const pipeline = this.selected();
    if (!pipeline || this.stageError()) return;
    const stage = this.editingStage();
    const probability = toNumberOrNull(this.stageProbability());
    const staleDays = toNumberOrNull(this.stageStaleDays());
    const ok = await this.mutate(async () => {
      if (stage) {
        await firstValueFrom(
          this.crm.updateStage(stage.id, {
            name: this.stageName().trim(),
            ...(this.stageColor() !== null ? { color: this.stageColor() as string } : {}),
            probability,
            stale_after_days: staleDays,
            is_active: this.stageActive(),
          }),
        );
      } else {
        await firstValueFrom(
          this.crm.createStage(pipeline.id, {
            name: this.stageName().trim(),
            kind: this.stageKind(),
            ...(this.stageColor() !== null ? { color: this.stageColor() as string } : {}),
            ...(probability !== null ? { probability } : {}),
            stale_after_days: staleDays,
          }),
        );
      }
    }, stage ? 'Etapa actualizada' : 'Etapa creada');
    if (ok) this.stageDialogOpen.set(false);
  }

  protected openSegmentRule(stage: CrmStage): void {
    this.segmentRuleStage.set(stage);
    this.segmentRuleOpen.set(true);
  }
}
