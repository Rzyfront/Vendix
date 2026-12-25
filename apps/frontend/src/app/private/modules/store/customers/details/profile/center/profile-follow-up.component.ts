import { Component, computed, inject, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  SelectorComponent,
  SpinnerComponent,
  type SelectorOption,
} from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { CrmOpportunity, CrmTask, personName } from '../../../crm/shared/crm.interface';
import {
  CRM_SHORT_DATE_TIME,
  isTaskSupporter,
  supportLine,
  taskMoveLine,
} from '../../../crm/shared/crm.utils';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { formatPanelDateTime } from '../../../../../../../shared/utils/date.util';
import { TaskCompleteModalComponent } from '../../../crm/shared/task-complete-modal.component';
import { TaskFormModalComponent } from '../../../crm/shared/task-form-modal.component';
import { OpportunityFormModalComponent } from '../../../crm/pipeline/opportunity-form-modal.component';
import {
  CustomerSectionComponent,
  CustomerSectionEmptyComponent,
} from '../../../components/customer-section/customer-section.component';
import { CustomerProfileStore } from '../customer-profile.store';

/**
 * Center zone of the profile (QUI-1219 S4), top: pending tasks and open
 * opportunities. All state and actions live in the shared CustomerProfileStore.
 */
@Component({
  selector: 'app-customer-profile-follow-up',
  standalone: true,
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonComponent,
    CurrencyPipe,
    IconComponent,
    SelectorComponent,
    SpinnerComponent,
    TaskCompleteModalComponent,
    TaskFormModalComponent,
    OpportunityFormModalComponent,
    CustomerSectionComponent,
    CustomerSectionEmptyComponent,
  ],
  template: `
    <div class="flex flex-col gap-4 md:gap-6">
      @if (store.canManageTasks()) {
        <app-customer-section
          title="Tareas pendientes"
          icon="check-square"
          hint="Seguimientos pendientes con este cliente."
        >
          <app-button slot="actions" variant="outline" size="sm" (clicked)="taskModalOpen.set(true)">
            <app-icon slot="icon" name="plus" [size]="14"></app-icon>
            Nueva tarea
          </app-button>

          @if (store.tasksLoading() && !store.tasks().length) {
            <div class="flex justify-center py-4"><app-spinner size="sm"></app-spinner></div>
          } @else {
            <ul class="flex flex-col gap-2" role="list">
              @for (task of store.tasks(); track task.id) {
                <li class="flex items-start gap-3 rounded-xl border border-border p-3">
                  <button
                    type="button"
                    class="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border text-primary hover:bg-primary/10"
                    [attr.aria-label]="'Completar ' + task.title"
                    [disabled]="store.completingId() === task.id"
                    (click)="completeTask(task)"
                  >
                    <app-icon name="check" [size]="14"></app-icon>
                  </button>
                  <div class="min-w-0 flex-1">
                    <p class="text-sm font-semibold text-text-primary">{{ task.title }}</p>
                    <p class="flex flex-wrap items-center gap-x-2 text-xs text-text-secondary">
                      @if (task.due_at) {
                        <span class="inline-flex items-center gap-1">
                          <app-icon name="calendar" [size]="12"></app-icon>
                          {{ dateTime(task.due_at) }}
                        </span>
                      }
                      <span>{{ name(task.assigned_user) || 'Sin responsable' }}</span>
                      @if (supportLine(task.support_users); as line) {
                        <span>· {{ line }}</span>
                      }
                      @if (isSupporter(task)) {
                        <app-badge variant="info" size="xs">Apoyo</app-badge>
                      }
                      @if (task.previous_task; as previous) {
                        <span class="inline-flex items-center gap-1">
                          <app-icon name="git-branch" [size]="12"></app-icon>
                          Viene de «{{ previous.title }}»
                        </span>
                      }
                      @if (task.is_overdue) {
                        <app-badge variant="error" size="xs">Vencida</app-badge>
                      }
                    </p>
                    @if (moveLine(task); as line) {
                      <p class="flex items-center gap-1 text-xs text-text-secondary">
                        <app-icon name="trending-up" [size]="12"></app-icon>
                        {{ line }}
                      </p>
                    }
                    @if (task.description) {
                      <p class="mt-1 whitespace-pre-line text-xs text-text-secondary">{{ task.description }}</p>
                    }
                  </div>
                </li>
              } @empty {
                <app-customer-section-empty
                  icon="check-square"
                  text="Sin tareas pendientes."
                ></app-customer-section-empty>
              }
            </ul>
            @if (store.tasksTotal() > store.tasks().length) {
              <a
                routerLink="/admin/customers/tasks"
                class="mt-3 inline-flex text-xs font-semibold text-primary hover:underline"
              >
                Ver los {{ store.tasksTotal() }} en Tareas
              </a>
            }
          }
        </app-customer-section>
      }

      @if (store.canReadPipeline()) {
        <app-customer-section
          title="Oportunidades abiertas"
          icon="trending-up"
          hint="Pipeline y etapa en que va el cliente."
        >
          <a
            slot="actions"
            routerLink="/admin/customers/pipeline"
            class="inline-flex h-8 items-center gap-1 rounded-xl border border-border px-3 text-xs font-semibold text-text-primary hover:bg-primary/5"
          >
            <app-icon name="external-link" [size]="14"></app-icon>
            Ver pipeline
          </a>

          @if (store.boardLoading() && !openOpportunities().length) {
            <div class="flex justify-center py-4"><app-spinner size="sm"></app-spinner></div>
          } @else {
            <ul class="flex flex-col gap-2" role="list">
              @for (opportunity of openOpportunities(); track opportunity.id) {
                <li class="flex flex-col gap-2 rounded-xl border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
                  <div class="min-w-0">
                    <p class="truncate text-sm font-semibold text-text-primary">{{ opportunity.title }}</p>
                    <p class="text-xs text-text-secondary">
                      {{ store.pipelineName(opportunity.pipeline_id) }}
                      @if (opportunity.amount !== null) {
                        · {{ +opportunity.amount | currency }}
                      }
                    </p>
                  </div>
                  @if (store.canManagePipeline()) {
                    <app-selector
                      class="w-full sm:w-48"
                      size="sm"
                      label="Etapa"
                      [attr.data-testid]="'opportunity-stage-' + opportunity.id"
                      [options]="stageOptions().get(opportunity.id) ?? []"
                      [disabled]="store.boardSaving()"
                      [value]="pendingStage()[opportunity.id] ?? opportunity.stage_id"
                      (valueChange)="onStageChange(opportunity, $event)"
                    ></app-selector>
                  } @else {
                    <app-badge variant="primary" size="xs">{{ opportunity.stage?.name }}</app-badge>
                  }
                </li>
              } @empty {
                <app-customer-section-empty
                  icon="trending-up"
                  text="Sin oportunidades abiertas."
                ></app-customer-section-empty>
              }
            </ul>
          }

          @if (store.canManagePipeline() && store.pipelines().length) {
            <div class="mt-4 flex border-t border-border pt-4">
              <app-button variant="outline" size="md" (clicked)="opportunityModalOpen.set(true)">
                <app-icon slot="icon" name="plus" [size]="14"></app-icon>
                Nueva oportunidad
              </app-button>
            </div>
          }
        </app-customer-section>
      }
    </div>

    <app-crm-task-complete-modal></app-crm-task-complete-modal>

    @if (store.canManageTasks()) {
      <app-crm-task-form-modal
        [isOpen]="taskModalOpen()"
        (isOpenChange)="taskModalOpen.set($event)"
        [fixedCustomer]="store.formCustomer()"
        (saved)="store.afterTaskSaved()"
      ></app-crm-task-form-modal>
    }

    @if (store.canManagePipeline()) {
      <app-crm-opportunity-form-modal
        [isOpen]="opportunityModalOpen()"
        (isOpenChange)="opportunityModalOpen.set($event)"
        [presetCustomer]="store.formCustomer()"
        [lockCustomer]="true"
        [pipelines]="store.pipelines()"
        [presetPipelineId]="store.defaultPipelineId()"
        (saved)="store.afterBoardChange()"
      ></app-crm-opportunity-form-modal>
    }
  `,
})
export class CustomerProfileFollowUpComponent {
  protected readonly store = inject(CustomerProfileStore);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);

  /** Asks the outcome (and whether to move the opportunity) when completing. */
  private readonly completer = viewChild(TaskCompleteModalComponent);

  protected readonly taskModalOpen = signal(false);
  protected readonly opportunityModalOpen = signal(false);
  /** Won opportunities stay out of «abiertas»; the store keeps them for the header. */
  protected readonly openOpportunities = computed(() =>
    this.store.opportunities().filter((opportunity) => opportunity.status === 'open'),
  );

  /** Stages each open opportunity can move to, as selector options. */
  protected readonly stageOptions = computed(() => {
    const options = new Map<number, SelectorOption[]>();
    for (const opportunity of this.openOpportunities()) {
      options.set(
        opportunity.id,
        this.store
          .placeableStages(opportunity.pipeline_id, opportunity.stage_id)
          .map((stage) => ({ value: stage.id, label: stage.name })),
      );
    }
    return options;
  });
  /**
   * Stage picked while the move is saving. Cleared afterwards, so the
   * selector goes back to the stored stage when the move is rejected (the
   * board comes back with the same stage, r2 H5).
   */
  protected readonly pendingStage = signal<Record<number, number>>({});

  protected readonly name = personName;
  /** Store time zone, like the timeline that shows the same task (r5 H6). */
  protected readonly dateTime = (value: string) =>
    formatPanelDateTime(value, this.settings.timezone(), CRM_SHORT_DATE_TIME);
  protected readonly moveLine = taskMoveLine;
  protected readonly supportLine = supportLine;
  /** "Apoyo" badge: the viewer helps with the task without owning it. */
  protected readonly isSupporter = (task: CrmTask) => isTaskSupporter(task, this.auth.userId());

  protected async onStageChange(
    opportunity: CrmOpportunity,
    value: string | number | null,
  ): Promise<void> {
    const stageId = Number(value);
    if (!stageId || stageId === opportunity.stage_id) return;
    this.pendingStage.update((current) => ({ ...current, [opportunity.id]: stageId }));
    try {
      await this.store.moveOpportunity(opportunity, stageId);
    } finally {
      this.pendingStage.update((current) => {
        const { [opportunity.id]: _picked, ...rest } = current;
        return rest;
      });
    }
  }

  protected completeTask(task: CrmTask): void {
    void this.store.completeTask(task, this.completer());
  }
}
