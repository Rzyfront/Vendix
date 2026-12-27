import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  StoreUserSelectComponent,
  TextareaComponent,
  ToastService,
  ToggleComponent,
  type SelectorOption,
} from '../../../../../../shared/components';
import { customerVisibleName } from '../../../../../../shared/utils/customer-display-name.util';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmService } from './crm.service';
import { CrmSegmentsService } from './crm-segments.service';
import { CrmSegment } from './crm-segments.interface';
import {
  CompleteCrmTaskBody,
  CrmOpenOpportunity,
  CrmTask,
  personName,
} from './crm.interface';
import {
  NEXT_TASK_DUE_SHORTCUTS,
  crmCanSeeAllTasks,
  dueInDays,
  fromLocalInput,
  openOpportunityLabel,
  taskTargetStages,
} from './crm.utils';

interface PendingCompletion {
  task: CrmTask;
  resolve: (task: CrmTask | null) => void;
}

/** A segment offered when completing a task; `hint` names why it is suggested. */
interface SegmentChoice {
  segment: CrmSegment;
  hint: string | null;
}

/** Max length of the outcome note (same as the API). */
const OUTCOME_NOTE_MAX = 5000;
/** Max length of a task title (same as the API). */
const TASK_TITLE_MAX = 200;

/**
 * Completing a task. The dialog always asks (everything optional):
 *
 * - QUI-1221 «¿Qué pasó?»: outcome note saved on the task.
 * - QUI-1221 «Crear siguiente tarea»: a follow-up with the same customer,
 *   opportunity and assignee; title, due date (shortcuts: tomorrow, in 3
 *   days, in 1 week) and assignee can be changed. The API completes the
 *   task, saves the note and creates the follow-up in one transaction.
 * - When its customer has an open opportunity, whether to move it to another
 *   stage: board and current stage, the target stages (active ones of that
 *   board, not the current nor `lost`), and «Mover y cerrar» / «Solo cerrar».
 *   With several opportunities, the most recently updated comes first. A task
 *   that moves its opportunity by itself is not asked about moving.
 * - (QUI-1135) adding the customer to a segment. Segments suggested by the
 *   stage of the customer's opportunities come first; the change is recorded
 *   in the customer history as coming from this task.
 *
 * `complete(task)` drives the whole step and answers the completed task, or
 * `null` when the person closed the dialog (nothing happened). When the API
 * rejects the step the dialog stays open with what was typed and shows the
 * error, so the person can fix it, retry or cancel.
 */
@Component({
  selector: 'app-crm-task-complete-modal',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    StoreUserSelectComponent,
    TextareaComponent,
    ToggleComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="onOpenChange($event)"
      [canClose]="canClose"
      title="Completar tarea"
      [subtitle]="subtitle()"
      size="md"
    >
      <div class="flex flex-col gap-4">
        @if (task(); as current) {
          <p class="text-sm text-[var(--color-text-secondary)]">
            Tarea: <strong>{{ current.title }}</strong>
          </p>
        }

        <app-textarea
          label="¿Qué pasó? (opcional)"
          placeholder="Ej.: Le interesa el plan anual, pidió la cotización por correo"
          [rows]="3"
          [readonly]="busy()"
          [ngModel]="outcomeNote()"
          (ngModelChange)="outcomeNote.set($event)"
          [error]="outcomeNoteError()"
        ></app-textarea>

        @if (opportunities().length > 1) {
          <app-selector
            label="Oportunidad"
            [options]="opportunityOptions()"
            [disabled]="busy()"
            [ngModel]="opportunityId() ?? ''"
            (ngModelChange)="selectOpportunity($event ? +$event : null)"
          ></app-selector>
        } @else if (selectedOpportunity(); as only) {
          <p class="text-sm text-[var(--color-text-secondary)]">
            Oportunidad: <strong>{{ only.title }}</strong>
          </p>
        }

        @if (selectedOpportunity(); as opportunity) {
          <p class="flex items-center gap-2 text-xs text-[var(--color-text-secondary)]">
            @if (opportunity.stage; as stage) {
              <span
                class="inline-block h-2.5 w-2.5 rounded-full"
                [style.background]="stage.color || 'var(--color-primary)'"
              ></span>
            }
            {{ opportunity.pipeline.name }} · etapa actual:
            {{ opportunity.stage?.name || 'Sin etapa' }}
          </p>
          <app-selector
            label="Mover a la etapa"
            placeholder="Elige la etapa"
            [disabled]="busy()"
            [options]="stageOptions()"
            [ngModel]="stageId() ?? ''"
            (ngModelChange)="stageId.set($event ? +$event : null)"
          ></app-selector>
        }

        @if (segmentChoices().length) {
          <app-selector
            label="Agregar el cliente a un segmento"
            placeholder="Sin segmento"
            [disabled]="busy()"
            [options]="segmentOptions()"
            [ngModel]="segmentId() ?? ''"
            (ngModelChange)="segmentId.set($event ? +$event : null)"
          ></app-selector>
        }

        <div class="flex flex-col gap-3 border-t border-[var(--color-border)] pt-4">
          <app-toggle
            label="Crear siguiente tarea"
            [disabled]="busy()"
            [checked]="createNext()"
            (changed)="setCreateNext($event)"
          ></app-toggle>
          @if (createNext()) {
            @if (nextContext(); as context) {
              <p class="text-xs text-[var(--color-text-secondary)]">{{ context }}</p>
            }
            <app-input
              label="Qué hay que hacer"
              placeholder="Ej.: Enviar la cotización"
              [maxlength]="titleMax"
              [disabled]="busy()"
              [error]="nextTitleError()"
              [ngModel]="nextTitle()"
              (ngModelChange)="nextTitle.set($event)"
            ></app-input>
            <div class="flex flex-col gap-2">
              <app-input
                label="Vence"
                type="datetime-local"
                [disabled]="busy()"
                [ngModel]="nextDueAt()"
                (ngModelChange)="nextDueAt.set($event)"
              ></app-input>
              <div class="flex flex-wrap gap-2" role="group" aria-label="Atajos de vencimiento">
                @for (shortcut of dueShortcuts; track shortcut.days) {
                  <app-button
                    size="sm"
                    [variant]="nextDueAt() === dueIn(shortcut.days) ? 'primary' : 'outline'"
                    [disabled]="busy()"
                    (clicked)="nextDueAt.set(dueIn(shortcut.days))"
                  >
                    {{ shortcut.label }}
                  </app-button>
                }
              </div>
            </div>
            @if (canSeeAll()) {
              <div class="flex flex-col gap-1" role="group" aria-labelledby="next-task-assignee-label">
                <span id="next-task-assignee-label" class="text-sm font-medium text-[var(--color-text-primary)]">Responsable</span>
                <app-store-user-select
                  placeholder="Buscar persona del equipo..."
                  lookupMode="staff"
                  [disabled]="busy()"
                  [value]="nextAssignee()"
                  [valueLabel]="nextAssigneeLabel()"
                  (valueChange)="nextAssignee.set($event)"
                ></app-store-user-select>
              </div>
            } @else {
              <p class="text-sm text-[var(--color-text-secondary)]">
                Responsable: <strong>{{ nextAssigneeLabel() || 'Tú' }}</strong>
              </p>
            }
          }
        </div>

        @if (submitError(); as message) {
          <p role="alert" class="text-sm text-[var(--color-error)]">{{ message }}</p>
        }
      </div>

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        <app-button
          variant="outline"
          size="md"
          [disabled]="busy()"
          (clicked)="dismiss()"
        >
          Cancelar
        </app-button>
        <app-button
          [variant]="opportunities().length ? 'outline' : 'primary'"
          size="md"
          [disabled]="busy() || !extrasValid()"
          [loading]="submitting() === 'close'"
          (clicked)="submit(false)"
        >
          {{ closeLabel() }}
        </app-button>
        @if (opportunities().length) {
          <app-button
            variant="primary"
            size="md"
            [disabled]="!canMove()"
            [loading]="submitting() === 'move'"
            (clicked)="submit(true)"
          >
            Mover y cerrar
          </app-button>
        }
      </div>
    </app-modal>
  `,
})
export class TaskCompleteModalComponent {
  private readonly crm = inject(CrmService);
  private readonly segmentsApi = inject(CrmSegmentsService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);

  protected readonly dueShortcuts = NEXT_TASK_DUE_SHORTCUTS;
  protected readonly titleMax = TASK_TITLE_MAX;
  protected readonly dueIn = (days: number) => dueInDays(days);
  protected readonly canSeeAll = () => crmCanSeeAllTasks(this.auth);
  /** «¿Qué pasó?» */
  protected readonly outcomeNote = signal('');
  /** «Crear siguiente tarea» and its mini form. */
  protected readonly createNext = signal(false);
  protected readonly nextTitle = signal('');
  protected readonly nextDueAt = signal('');
  protected readonly nextAssignee = signal<number | null>(null);
  protected readonly nextAssigneeLabel = signal<string | null>(null);

  protected readonly isOpen = signal(false);
  protected readonly task = signal<CrmTask | null>(null);
  /** Open opportunities of the customer that have a stage to go to. */
  protected readonly opportunities = signal<CrmOpenOpportunity[]>([]);
  protected readonly opportunityId = signal<number | null>(null);
  protected readonly stageId = signal<number | null>(null);
  /** Segments the customer can be added to; suggested ones first. */
  protected readonly segmentChoices = signal<SegmentChoice[]>([]);
  protected readonly segmentId = signal<number | null>(null);
  /** Which button is completing the task, so the dialog cannot close meanwhile. */
  protected readonly submitting = signal<'move' | 'close' | null>(null);
  protected readonly busy = computed(() => this.submitting() !== null);
  /** Why the API rejected the last attempt; the dialog stays open meanwhile. */
  protected readonly submitError = signal<string | null>(null);
  private pending: PendingCompletion | null = null;

  protected readonly selectedOpportunity = computed(
    () => this.opportunities().find((item) => item.id === this.opportunityId()) ?? null,
  );
  protected readonly opportunityOptions = computed<SelectorOption[]>(() =>
    this.opportunities().map((item) => ({ value: item.id, label: openOpportunityLabel(item) })),
  );
  protected readonly stageOptions = computed<SelectorOption[]>(() =>
    taskTargetStages(this.selectedOpportunity()).map((stage) => ({
      value: stage.id,
      label: stage.name,
    })),
  );
  protected readonly outcomeNoteError = computed(() =>
    this.outcomeNote().length > OUTCOME_NOTE_MAX
      ? `No puede superar ${OUTCOME_NOTE_MAX} caracteres.`
      : '',
  );
  /** Says why the buttons are off: the follow-up needs a title. */
  protected readonly nextTitleError = computed(() =>
    this.createNext() && !this.nextTitle().trim()
      ? 'Escribe qué hay que hacer en la siguiente tarea.'
      : '',
  );
  /** The note fits and, when asked, the follow-up has a title. */
  protected readonly extrasValid = computed(
    () =>
      !this.outcomeNoteError() && (!this.createNext() || this.nextTitle().trim().length > 0),
  );
  protected readonly canMove = computed(() => {
    const id = this.stageId();
    return (
      !this.submitting() &&
      this.extrasValid() &&
      id != null &&
      this.stageOptions().some((option) => option.value === id)
    );
  });
  protected readonly closeLabel = computed(() =>
    this.segmentId()
      ? 'Cerrar y segmentar'
      : this.opportunities().length
        ? 'Solo cerrar'
        : 'Completar',
  );
  /** Who and what the follow-up keeps from the completed task. */
  protected readonly nextContext = computed(() => {
    const current = this.task();
    if (!current) return null;
    const parts = [
      current.customer ? `Cliente: ${customerVisibleName(current.customer)}` : null,
      current.opportunity ? `Oportunidad: ${current.opportunity.title}` : null,
    ].filter(Boolean);
    return parts.length ? `${parts.join(' · ')} (los mismos de esta tarea)` : null;
  });
  protected readonly canClose = () => !this.submitting();
  protected readonly segmentOptions = computed<SelectorOption[]>(() => [
    { value: '', label: 'Sin segmento' },
    ...this.segmentChoices().map(({ segment, hint }) => ({
      value: segment.id,
      label: hint ? `${segment.name} · ${hint}` : segment.name,
    })),
  ]);
  protected readonly subtitle = computed(() =>
    this.opportunities().length && this.segmentChoices().length
      ? 'Anota qué pasó, crea la siguiente tarea, mueve la oportunidad o agrega el cliente a un segmento. Todo es opcional.'
      : this.opportunities().length
        ? 'Anota qué pasó, crea la siguiente tarea o mueve la oportunidad a otra etapa. Todo es opcional.'
        : this.segmentChoices().length
          ? 'Anota qué pasó, crea la siguiente tarea o agrega el cliente a un segmento. Todo es opcional.'
          : 'Anota qué pasó y, si quieres, crea la siguiente tarea. Todo es opcional.',
  );

  /**
   * Completes `task` after asking (note, follow-up, opportunity, segment).
   * Answers the completed task, or `null` when the dialog was dismissed.
   */
  async complete(task: CrmTask): Promise<CrmTask | null> {
    this.dismiss();
    const [opportunities, allOpen] = await this.movableOpportunities(task);
    const segments = await this.segmentChoicesFor(task, allOpen);

    this.task.set(task);
    // A reopened task keeps its previous note: who completes it sees it and
    // decides (the backend saves what is sent, or clears it when blank).
    this.outcomeNote.set(task.outcome_note ?? '');
    this.createNext.set(false);
    this.nextTitle.set(`Seguimiento: ${task.title}`.slice(0, TASK_TITLE_MAX));
    this.nextDueAt.set(dueInDays(1));
    this.presetNextAssignee(task);
    this.opportunities.set(opportunities);
    this.opportunityId.set(opportunities[0]?.id ?? null);
    this.stageId.set(null);
    this.segmentChoices.set(segments);
    this.segmentId.set(null);
    this.submitting.set(null);
    this.submitError.set(null);
    this.isOpen.set(true);
    return new Promise<CrmTask | null>((resolve) => {
      this.pending = { task, resolve };
    });
  }

  protected selectOpportunity(id: number | null): void {
    this.opportunityId.set(id);
    this.stageId.set(null);
  }

  /** «Cancelar», the close button or Escape: nothing happens. */
  protected dismiss(): void {
    if (this.submitting()) return;
    this.finish();
    this.pending?.resolve(null);
    this.pending = null;
  }

  protected onOpenChange(open: boolean): void {
    if (!open) this.dismiss();
  }

  protected setCreateNext(on: boolean): void {
    this.createNext.set(on);
  }

  /** «Mover y cerrar» (`move`) or «Solo cerrar» / «Completar». */
  protected async submit(move: boolean): Promise<void> {
    const pending = this.pending;
    if (!pending || this.submitting()) return;
    if (move && !this.canMove()) return;
    if (!this.extrasValid()) return;
    const opportunityId = this.opportunityId();
    const stageId = this.stageId();
    const segmentId = this.segmentId();
    const customerId = pending.task.customer?.id ?? null;
    const body: CompleteCrmTaskBody = {
      ...(move && opportunityId && stageId
        ? { opportunity_id: opportunityId, move_to_stage_id: stageId }
        : {}),
      ...this.extras(),
    };
    this.submitting.set(move ? 'move' : 'close');
    this.submitError.set(null);
    let completed: CrmTask;
    try {
      completed = await firstValueFrom(
        Object.keys(body).length
          ? this.crm.completeTask(pending.task.id, body)
          : this.crm.completeTask(pending.task.id),
      );
    } catch (error) {
      // Nothing was saved (one transaction): keep the dialog and what was typed.
      this.submitError.set(parseApiError(error).userMessage);
      this.submitting.set(null);
      return;
    }
    try {
      if (segmentId && customerId) {
        await this.addToSegment(customerId, segmentId, pending.task.id);
      }
      pending.resolve(completed);
    } finally {
      this.pending = null;
      this.submitting.set(null);
      this.finish();
    }
  }

  /** Outcome note and follow-up, only what was filled in. */
  private extras(): Pick<CompleteCrmTaskBody, 'outcome_note' | 'next_task'> {
    const note = this.outcomeNote().trim();
    const extras: Pick<CompleteCrmTaskBody, 'outcome_note' | 'next_task'> = {};
    if (note) extras.outcome_note = note;
    if (this.createNext()) {
      const due = fromLocalInput(this.nextDueAt());
      extras.next_task = {
        title: this.nextTitle().trim(),
        ...(due ? { due_at: due } : {}),
        // A seller can only keep it (the API picks them or the assignee).
        ...(this.canSeeAll() ? { assigned_user_id: this.nextAssignee() } : {}),
      };
    }
    return extras;
  }

  /**
   * Same assignee as the completed task. Who cannot assign to others keeps
   * it when it is theirs, otherwise it becomes theirs (the API does the same).
   */
  private presetNextAssignee(task: CrmTask): void {
    const mine = this.auth.userId();
    if (this.canSeeAll() || task.assigned_user?.id === mine) {
      this.nextAssignee.set(task.assigned_user?.id ?? null);
      this.nextAssigneeLabel.set(personName(task.assigned_user) || null);
      return;
    }
    this.nextAssignee.set(mine);
    this.nextAssigneeLabel.set(this.auth.userName() || null);
  }

  private finish(): void {
    this.isOpen.set(false);
    this.task.set(null);
    this.submitError.set(null);
    this.outcomeNote.set('');
    this.createNext.set(false);
    this.opportunities.set([]);
    this.opportunityId.set(null);
    this.stageId.set(null);
    this.segmentChoices.set([]);
    this.segmentId.set(null);
  }

  /**
   * The task is already completed: a failed segment change is told to the
   * person but never undoes the completion.
   */
  private async addToSegment(customerId: number, segmentId: number, taskId: number): Promise<void> {
    try {
      await firstValueFrom(
        this.crm.addToSegment(customerId, segmentId, { source: 'task', task_id: taskId }),
      );
      this.toast.success('Cliente agregado al segmento');
    } catch (error) {
      this.toast.error(`La tarea se completó, pero no se agregó al segmento: ${parseApiError(error).userMessage}`);
    }
  }

  /**
   * Opportunities that can be moved and every open one of the customer (they
   * suggest segments by stage).
   */
  private async movableOpportunities(
    task: CrmTask,
  ): Promise<[CrmOpenOpportunity[], CrmOpenOpportunity[]]> {
    // A task that moves its opportunity by itself is not asked about moving.
    if (!task.customer || task.move_to_stage) return [[], []];
    try {
      const list = await firstValueFrom(this.crm.openOpportunities(task.customer.id));
      return [list.filter((item) => taskTargetStages(item).length > 0), list];
    } catch {
      // Without access to the pipeline the task is just completed.
      return [[], []];
    }
  }

  /**
   * Segments the customer is not in yet, for someone who may update
   * customers. Vendix tasks have no type, so suggestions come from the stage
   * of the customer's open opportunities: the segment their stage rule adds
   * to. Without access to segments nothing is offered.
   */
  private async segmentChoicesFor(
    task: CrmTask,
    open: CrmOpenOpportunity[],
  ): Promise<SegmentChoice[]> {
    const customer = task.customer;
    const canUpdate =
      this.auth.isOwner() || this.auth.hasPermission('store:customers:update');
    if (!customer || !canUpdate) return [];
    try {
      const [catalog, memberships] = await Promise.all([
        firstValueFrom(this.segmentsApi.segments()),
        firstValueFrom(this.crm.customerSegments(customer.id)),
      ]);
      const current = new Set(memberships.segments.map((segment) => segment.id));
      const hints = new Map<number, string>();
      for (const opportunity of open) {
        const ruled = opportunity.stage?.on_enter_add_segment_id;
        if (ruled && !hints.has(ruled)) {
          hints.set(ruled, `sugerido por la etapa ${opportunity.stage!.name}`);
        }
      }
      return catalog
        .filter((segment) => !current.has(segment.id))
        .map((segment) => ({ segment, hint: hints.get(segment.id) ?? null }))
        .sort((a, b) => Number(!!b.hint) - Number(!!a.hint));
    } catch {
      return [];
    }
  }
}
