import { Component, DestroyRef, inject, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { WithholdingTaxService } from '../services/withholding-tax.service';
import { WithholdingConcept } from '../interfaces/withholding.interface';
import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  ConfirmationModalComponent,
  RowActionsMenuComponent,
  TableAction,
  ToastService,
} from '../../../../../shared/components';
import { WithholdingConceptFormModalComponent } from './withholding-concept-form-modal.component';
import {
  OfficialConceptsApi,
  OfficialConceptsModalComponent,
} from './official-concepts-modal.component';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { RowClickDirective } from '../../../../../shared/directives/row-click.directive';
import { followsLapsedOfficial, formatRatePercent } from '../utils/withholding-rate.util';

/**
 * "Conceptos" tab — CRUD of withholding concepts. Extracted as-is from the
 * former single-view WithholdingTaxComponent so the container can host the
 * Cálculos and Certificados tabs alongside it. Emits `changed` after any
 * mutation so the container refreshes the stats cards.
 */
@Component({
  selector: 'app-withholding-concepts-tab',
  standalone: true,
  imports: [
    RowClickDirective,
    AlertBannerComponent,
    ButtonComponent,
    IconComponent,
    ConfirmationModalComponent,
    RowActionsMenuComponent,
    WithholdingConceptFormModalComponent,
    OfficialConceptsModalComponent,
  ],
  template: `
    <!-- Concepts Table -->
    <div class="bg-[var(--color-surface)] rounded-lg shadow">
      <div class="p-4 border-b border-border flex justify-between items-center gap-3">
        <h2 class="text-lg font-semibold text-text-primary">Conceptos de Retención</h2>
        <div class="flex flex-wrap justify-end gap-2">
          <app-button variant="outline" size="sm" (clicked)="isOfficialOpen.set(true)">
            <app-icon name="landmark" [size]="16" slot="icon"></app-icon>
            Tabla oficial
          </app-button>
          <app-button variant="primary" size="sm" (clicked)="openCreateModal()">
            <app-icon name="plus" [size]="16" slot="icon"></app-icon>
            Nuevo Concepto
          </app-button>
        </div>
      </div>
      @if (loadError(); as msg) {
        <div class="p-4">
          <app-alert-banner variant="danger" icon="alert-triangle" heading="No se pudieron cargar los conceptos">
            {{ msg }}
            <app-button variant="outline" size="sm" (clicked)="loadConcepts()">Reintentar</app-button>
          </app-alert-banner>
        </div>
      } @else {
      <div class="overflow-x-auto">
        <table class="min-w-full divide-y divide-[var(--color-border)]">
          <thead class="bg-[var(--color-surface-secondary)]">
            <tr>
              <th class="px-4 py-3 text-left text-xs font-medium text-text-secondary uppercase">Código</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-text-secondary uppercase">Nombre</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-text-secondary uppercase hidden md:table-cell">Tipo</th>
              <th class="px-4 py-3 text-right text-xs font-medium text-text-secondary uppercase">Tasa %</th>
              <th class="px-4 py-3 text-right text-xs font-medium text-text-secondary uppercase hidden md:table-cell">Umbral UVT</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-text-secondary uppercase hidden md:table-cell">Aplica a</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-text-secondary uppercase hidden lg:table-cell">PUC</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-text-secondary uppercase">Estado</th>
              <th class="px-4 py-3 text-right text-xs font-medium text-text-secondary uppercase">Acciones</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-[var(--color-border)]">
            @for (concept of concepts(); track concept.id) {
              <tr class="hover:bg-[var(--color-surface-secondary)] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary" (appRowClick)="openEditModal(concept)">
                <td class="px-4 py-3 text-sm font-mono">{{ concept.code }}</td>
                <td class="px-4 py-3 text-sm">
                  {{ concept.name }}
                  @if (concept.official; as official) {
                    <span class="block text-xs text-text-secondary">Sigue la tabla oficial: {{ official.name }}</span>
                  } @else if (followsLapsedOfficial(concept)) {
                    <span class="block text-xs text-warning">El valor oficial ya no está vigente: se aplica tu tarifa. Revísala en «Tabla oficial».</span>
                  }
                </td>
                <td class="px-4 py-3 text-sm hidden md:table-cell">{{ withholdingTypeLabel(concept.withholding_type) }}</td>
                <td class="px-4 py-3 text-sm text-right">{{ formatRate(concept.official?.rate ?? concept.rate) }}</td>
                <td class="px-4 py-3 text-sm text-right hidden md:table-cell">{{ concept.official?.min_uvt_threshold ?? concept.min_uvt_threshold }}</td>
                <td class="px-4 py-3 text-sm hidden md:table-cell capitalize">{{ concept.applies_to }}</td>
                <td class="px-4 py-3 text-sm font-mono hidden lg:table-cell">{{ concept.account_code || '—' }}</td>
                <td class="px-4 py-3 text-sm text-center">
                  <span [class]="concept.is_active ? 'bg-success-light text-success' : 'bg-[var(--color-surface-secondary)] text-text-secondary'"
                        class="px-2 py-1 rounded-full text-xs font-medium">
                    {{ concept.is_active ? 'Activo' : 'Inactivo' }}
                  </span>
                </td>
                <td class="px-4 py-3 text-sm">
                  <div class="flex justify-end">
                    <app-row-actions-menu [actions]="rowActions" [item]="concept" [label]="concept.name" />
                  </div>
                </td>
              </tr>
            }
            @empty {
              <tr>
                <td colspan="9" class="px-4 py-8 text-center text-text-secondary">No hay conceptos de retención configurados</td>
              </tr>
            }
          </tbody>
        </table>
      </div>
      }
    </div>

    <!-- Create / Edit Modal -->
    @if (isFormModalOpen()) {
      <app-withholding-concept-form-modal
        [(isOpen)]="isFormModalOpen"
        [concept]="editingConcept()"
        (saved)="onConceptSaved()"
      ></app-withholding-concept-form-modal>
    }

    @if (isOfficialOpen()) {
      <app-official-concepts-modal
        [concepts]="concepts()"
        [api]="officialApi"
        (changed)="onConceptSaved()"
        (closed)="isOfficialOpen.set(false)"
      ></app-official-concepts-modal>
    }

    <!-- Delete Confirmation -->
    <app-confirmation-modal
      [(isOpen)]="isDeleteModalOpen"
      title="Eliminar Concepto"
      [message]="
        '¿Estás seguro de que deseas eliminar el concepto ' +
        (conceptToDelete()?.name || '') +
        '? Quedará inactivo y dejará de aplicarse.'
      "
      confirmText="Eliminar"
      confirmVariant="danger"
      (confirm)="confirmDelete()"
      (cancel)="closeDeleteModal()"
    ></app-confirmation-modal>
  `,
})
export class WithholdingConceptsTabComponent {
  private service = inject(WithholdingTaxService);
  private toast = inject(ToastService);
  private destroyRef = inject(DestroyRef);
  private errors = inject(ApiErrorService);

  /** Emitted after create/update/delete so the container refreshes stats. */
  readonly changed = output<void>();

  readonly concepts = signal<WithholdingConcept[]>([]);
  readonly loadError = signal<string | null>(null);

  readonly isFormModalOpen = signal(false);
  readonly editingConcept = signal<WithholdingConcept | null>(null);

  /** Tabla oficial de la plataforma (QUI-1208): se acepta concepto por concepto. */
  readonly isOfficialOpen = signal(false);
  readonly officialApi: OfficialConceptsApi = {
    list: () => this.service.getOfficialConcepts(),
    follow: (code, conceptId) => this.service.followOfficialConcept(code, conceptId),
    unfollow: (conceptId) => this.service.unfollowOfficialConcept(conceptId),
  };

  readonly isDeleteModalOpen = signal(false);
  readonly conceptToDelete = signal<WithholdingConcept | null>(null);

  constructor() {
    this.loadConcepts();
  }

  loadConcepts(): void {
    this.loadError.set(null);
    this.service.getConcepts()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => this.concepts.set(res.data || []),
        error: (err) => {
          this.concepts.set([]);
          this.loadError.set(
            this.errors.humanize(err, 'No se pudieron cargar los conceptos de retención.'),
          );
        },
      });
  }

  openCreateModal(): void {
    this.editingConcept.set(null);
    this.isFormModalOpen.set(true);
  }

  protected readonly rowActions: TableAction[] = [
    { label: 'Editar', icon: 'edit', action: (concept: WithholdingConcept) => this.openEditModal(concept) },
    {
      label: 'Eliminar',
      icon: 'trash',
      variant: 'danger',
      action: (concept: WithholdingConcept) => this.openDeleteModal(concept),
    },
  ];

  openEditModal(concept: WithholdingConcept): void {
    this.editingConcept.set(concept);
    this.isFormModalOpen.set(true);
  }

  onConceptSaved(): void {
    this.loadConcepts();
    this.changed.emit();
  }

  openDeleteModal(concept: WithholdingConcept): void {
    this.conceptToDelete.set(concept);
    this.isDeleteModalOpen.set(true);
  }

  closeDeleteModal(): void {
    this.isDeleteModalOpen.set(false);
    this.conceptToDelete.set(null);
  }

  confirmDelete(): void {
    const concept = this.conceptToDelete();
    if (!concept) return;
    this.service.deleteConcept(concept.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Concepto eliminado');
          this.closeDeleteModal();
          this.loadConcepts();
          this.changed.emit();
        },
        error: (err: any) => {
          const message =
            err?.error?.message ?? 'No se pudo eliminar el concepto';
          this.toast.error(
            Array.isArray(message) ? message.join(', ') : message,
          );
          this.closeDeleteModal();
        },
      });
  }

  readonly followsLapsedOfficial = followsLapsedOfficial;

  formatRate(rate: number): string {
    return formatRatePercent(rate);
  }

  withholdingTypeLabel(type?: string): string {
    switch (type) {
      case 'reteiva':
        return 'ReteIVA';
      case 'reteica':
        return 'ReteICA';
      case 'retefuente':
        return 'Retefuente';
      default:
        return 'Retefuente';
    }
  }
}
