import {Component, OnInit, ChangeDetectionStrategy, signal, computed, inject, DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { DataCollectionSubmissionsService } from '../services/data-collection-submissions.service';
import { DataCollectionSubmission } from '../interfaces/data-collection-submission.interface';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { SubmissionDetailModalComponent } from './submission-detail-modal/submission-detail-modal.component';
import {
  SpinnerComponent,
  EmptyStateComponent,
  ScrollableTabsComponent,
  CardComponent,
  ListSearchBarComponent,
} from '../../../../../shared/components/index';
import { BadgeComponent, BadgeVariant } from '../../../../../shared/components/badge/badge.component';
import type { ScrollableTab } from '../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import { PanelDatePipe } from '../../../../../shared/pipes/panel-date.pipe';

@Component({
  selector: 'app-submissions',
  standalone: true,
  imports: [
    PanelDatePipe,
    CommonModule,
    SubmissionDetailModalComponent,
    SpinnerComponent,
    EmptyStateComponent,
    ScrollableTabsComponent,
    BadgeComponent,
    CardComponent,
    ListSearchBarComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="md:space-y-4">
      <!-- Status filter tabs — outside card -->
      <div class="px-2 md:px-0">
        <app-scrollable-tabs
          [tabs]="statusFilterTabs"
          [activeTab]="selectedStatus()"
          size="xs"
          (tabChange)="filterByStatus($event)"
        />
      </div>

      <app-card [responsive]="true" [padding]="false" customClasses="md:min-h-[400px]">
        <!-- Search Section: sticky on mobile -->
        <app-list-search-bar
          label="Formularios enviados"
          [total]="filteredSubmissions().length"
          itemsName="formularios"
          placeholder="Buscar por cliente..."
          [debounceTime]="500"
          [searchValue]="searchTerm()"
          (termChange)="onSearchChange($event)"
          [showOptions]="false"
        />

        <!-- Loading -->
        @if (loading()) {
          <div class="p-4 md:p-6 text-center">
            <app-spinner size="md" />
            <p class="mt-2 text-text-secondary text-sm">Cargando formularios...</p>
          </div>
        } @else if (filteredSubmissions().length === 0) {
          <app-empty-state
            icon="inbox"
            title="No hay formularios"
            description="Cuando los clientes completen formularios de preconsulta, aparecerán aquí."
            [showActionButton]="false"
          />
        } @else {
          <div class="px-2 pb-2 pt-3 md:p-4 space-y-2">
            @for (sub of filteredSubmissions(); track sub.id) {
              <div class="border rounded-lg p-4 flex items-center justify-between cursor-pointer hover:opacity-80 transition-opacity"
                   style="border-color: var(--color-border); background: var(--color-surface)"
                   (click)="openDetail(sub.id)">
                <div class="flex-1 min-w-0">
                  <div class="flex items-center gap-2">
                    <span class="text-sm font-medium" style="color: var(--color-text)">
                      {{ sub.customer?.first_name }} {{ sub.customer?.last_name }}
                    </span>
                    <app-badge [variant]="getStatusBadgeVariant(sub.status)" size="xs">
                      {{ getStatusLabel(sub.status) }}
                    </app-badge>
                    @if (sub.ai_prediagnosis) {
                      <app-badge variant="service" size="xs">IA</app-badge>
                    }
                  </div>
                  <div class="text-xs mt-1" style="color: var(--color-text-muted)">
                    {{ sub.template?.name }}
                    @if (sub.booking) {
                      · {{ sub.booking.booking_number }} · {{ sub.booking.date | panelDate: 'shortDate' }}
                    }
                  </div>
                </div>
                <div class="text-xs" style="color: var(--color-text-muted)">
                  {{ sub.created_at | panelDate: 'short' }}
                </div>
              </div>
            }
          </div>
        }
      </app-card>
    </div>

    @if (isDetailOpen() && selectedSubmissionId()) {
      <app-submission-detail-modal
        [submissionId]="selectedSubmissionId()!"
        (close)="closeDetail()"
      />
    }
  `,
})
export class SubmissionsComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  private submissionsService = inject(DataCollectionSubmissionsService);
  private toastService = inject(ToastService);

  submissions = signal<DataCollectionSubmission[]>([]);
  loading = signal(true);
  selectedStatus = signal('');
  searchTerm = signal('');
  isDetailOpen = signal(false);
  selectedSubmissionId = signal<number | null>(null);

  filteredSubmissions = computed(() => {
    const term = this.searchTerm().toLowerCase().trim();
    if (!term) return this.submissions();
    return this.submissions().filter(sub => {
      const name = `${sub.customer?.first_name ?? ''} ${sub.customer?.last_name ?? ''}`.toLowerCase();
      const template = (sub.template?.name ?? '').toLowerCase();
      return name.includes(term) || template.includes(term);
    });
  });

  statusFilterTabs: ScrollableTab[] = [
    { id: '', label: 'Todos' },
    { id: 'pending', label: 'Pendientes' },
    { id: 'submitted', label: 'Enviados' },
    { id: 'completed', label: 'Completados' },
  ];

  ngOnInit() {
    this.loadSubmissions();
  }

  loadSubmissions() {
    this.loading.set(true);
    const status = this.selectedStatus() || undefined;
    this.submissionsService.getAll(status).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (subs) => {
        this.submissions.set(subs);
        this.loading.set(false);
      },
      error: (err) => {
        this.toastService.error(extractApiErrorMessage(err));
        this.loading.set(false);
      },
    });
  }

  onSearchChange(term: string): void {
    this.searchTerm.set(term);
  }

  filterByStatus(status: string) {
    this.selectedStatus.set(status);
    this.loadSubmissions();
  }

  openDetail(id: number) {
    this.selectedSubmissionId.set(id);
    this.isDetailOpen.set(true);
  }

  closeDetail() {
    this.isDetailOpen.set(false);
    this.selectedSubmissionId.set(null);
  }

  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      pending: 'Pendiente',
      in_progress: 'En progreso',
      submitted: 'Enviado',
      processing: 'Procesando',
      completed: 'Completado',
      expired: 'Expirado',
    };
    return labels[status] ?? status;
  }

  getStatusBadgeVariant(status: string): BadgeVariant {
    const variants: Record<string, BadgeVariant> = {
      pending: 'warning',
      in_progress: 'info',
      submitted: 'success',
      processing: 'service',
      completed: 'success',
      expired: 'error',
    };
    return variants[status] ?? 'neutral';
  }

}
