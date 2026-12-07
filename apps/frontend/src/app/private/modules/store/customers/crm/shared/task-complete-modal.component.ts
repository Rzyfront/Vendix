import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  ModalComponent,
  SelectorComponent,
  ToastService,
  type SelectorOption,
} from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmService } from './crm.service';
import { CrmSegmentsService } from './crm-segments.service';
import { CrmSegment } from './crm-segments.interface';
import { CrmOpenOpportunity, CrmTask } from './crm.interface';
import { openOpportunityLabel, taskTargetStages } from './crm.utils';

interface PendingCompletion {
  task: CrmTask;
  resolve: (task: CrmTask | null) => void;
  reject: (error: unknown) => void;
}

/** A segment offered when completing a task; `hint` names why it is suggested. */
interface SegmentChoice {
  segment: CrmSegment;
  hint: string | null;
}

/**
 * Completing a task: when its customer has an open opportunity, ask
 * (optionally) whether to move it to another stage, and (QUI-1135) offer to
 * add the customer to a segment in the same step. Segments suggested by the
 * stage of the customer's opportunities come first; the change is recorded in
 * the customer history as coming from this task.
 *
 * `complete(task)` drives the whole step and answers the completed task, or
 * `null` when the person closed the dialog (nothing happened). API errors
 * are thrown, so each caller keeps its own error toast.
 *
 * - The task has no customer, or there is neither an opportunity to move nor a
 *   segment to offer (or they cannot be read) → it is completed right away,
 *   without asking. A task that moves its opportunity by itself only offers
 *   segments.
 * - Otherwise the dialog shows board and current stage, the target stages
 *   (active ones of that board, not the current nor `lost`), and «Mover y
 *   cerrar» / «Solo cerrar». With several opportunities, one is chosen; the
 *   most recently updated comes first.
 */
@Component({
  selector: 'app-crm-task-complete-modal',
  standalone: true,
  imports: [FormsModule, ButtonComponent, ModalComponent, SelectorComponent],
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
          variant="outline"
          size="md"
          [disabled]="busy()"
          [loading]="submitting() === 'close'"
          (clicked)="submit(false)"
        >
          {{ segmentId() ? 'Cerrar y segmentar' : 'Solo cerrar' }}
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
  protected readonly canMove = computed(() => {
    const id = this.stageId();
    return (
      !this.submitting() &&
      id != null &&
      this.stageOptions().some((option) => option.value === id)
    );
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
      ? 'Puedes mover la oportunidad del cliente y agregarlo a un segmento. Es opcional.'
      : this.opportunities().length
        ? '¿Quieres mover la oportunidad del cliente a otra etapa? Es opcional.'
        : '¿Quieres agregar el cliente a un segmento? Es opcional.',
  );

  /**
   * Completes `task`, asking first when there is an opportunity to move.
   * Answers the completed task, or `null` when the dialog was dismissed.
   */
  async complete(task: CrmTask): Promise<CrmTask | null> {
    this.dismiss();
    const [opportunities, allOpen] = await this.movableOpportunities(task);
    const segments = await this.segmentChoicesFor(task, allOpen);
    if (!opportunities.length && !segments.length) {
      return firstValueFrom(this.crm.completeTask(task.id));
    }

    this.task.set(task);
    this.opportunities.set(opportunities);
    this.opportunityId.set(opportunities[0]?.id ?? null);
    this.stageId.set(null);
    this.segmentChoices.set(segments);
    this.segmentId.set(null);
    this.submitting.set(null);
    this.isOpen.set(true);
    return new Promise<CrmTask | null>((resolve, reject) => {
      this.pending = { task, resolve, reject };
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

  /** «Mover y cerrar» (`move`) or «Solo cerrar». */
  protected async submit(move: boolean): Promise<void> {
    const pending = this.pending;
    if (!pending || this.submitting()) return;
    if (move && !this.canMove()) return;
    const opportunityId = this.opportunityId();
    const stageId = this.stageId();
    const segmentId = this.segmentId();
    const customerId = pending.task.customer?.id ?? null;
    this.submitting.set(move ? 'move' : 'close');
    try {
      const completed = await firstValueFrom(
        move && opportunityId && stageId
          ? this.crm.completeTask(pending.task.id, {
              opportunity_id: opportunityId,
              move_to_stage_id: stageId,
            })
          : this.crm.completeTask(pending.task.id),
      );
      if (segmentId && customerId) {
        await this.addToSegment(customerId, segmentId, pending.task.id);
      }
      pending.resolve(completed);
    } catch (error) {
      pending.reject(error);
    } finally {
      this.pending = null;
      this.submitting.set(null);
      this.finish();
    }
  }

  private finish(): void {
    this.isOpen.set(false);
    this.task.set(null);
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
