import { Component, computed, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { CrmTask, personName } from '../../../crm/shared/crm.interface';
import { formatDateTime, isTaskSupporter, supportLine, taskMoveLine } from '../../../crm/shared/crm.utils';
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
    FormsModule,
    RouterLink,
    BadgeComponent,
    ButtonComponent,
    CurrencyPipe,
    IconComponent,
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
                    <select
                      class="h-8 rounded-xl border border-border bg-surface px-2 text-xs font-semibold text-text-primary"
                      [attr.aria-label]="'Etapa de ' + opportunity.title"
                      [disabled]="store.boardSaving()"
                      [ngModel]="opportunity.stage_id"
                      (ngModelChange)="store.moveOpportunity(opportunity, +$event)"
                    >
                      @for (stage of store.placeableStages(opportunity.pipeline_id, opportunity.stage_id); track stage.id) {
                        <option [ngValue]="stage.id">{{ stage.name }}</option>
                      }
                    </select>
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

  /** Asks the outcome (and whether to move the opportunity) when completing. */
  private readonly completer = viewChild(TaskCompleteModalComponent);

  protected readonly taskModalOpen = signal(false);
  protected readonly opportunityModalOpen = signal(false);
  /** Won opportunities stay out of «abiertas»; the store keeps them for the header. */
  protected readonly openOpportunities = computed(() =>
    this.store.opportunities().filter((opportunity) => opportunity.status === 'open'),
  );

  protected readonly name = personName;
  protected readonly dateTime = formatDateTime;
  protected readonly moveLine = taskMoveLine;
  protected readonly supportLine = supportLine;
  /** "Apoyo" badge: the viewer helps with the task without owning it. */
  protected readonly isSupporter = (task: CrmTask) => isTaskSupporter(task, this.auth.userId());

  protected completeTask(task: CrmTask): void {
    void this.store.completeTask(task, this.completer());
  }
}
