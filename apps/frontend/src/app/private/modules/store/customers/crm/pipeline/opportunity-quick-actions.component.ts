import { Component, computed, input, model, output, signal, effect, untracked } from '@angular/core';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  StoreUserSelectComponent,
} from '../../../../../../shared/components';
import { CrmBoardStage, CrmOpportunity, personName } from '../shared/crm.interface';
import { stageDisplayColor } from '../shared/crm.utils';

export type OpportunityQuickAction = 'task' | 'segment' | 'tags' | 'edit' | 'delete';

type QuickView = 'menu' | 'stage' | 'owner';

/**
 * QUI-1220: quick actions of a board card. Opened from the «…» button
 * (desktop) or by tapping the drag tab (mobile). Plain actions are emitted and
 * the board decides what to open; stage and owner pickers live here.
 */
@Component({
  selector: 'app-crm-opportunity-quick-actions',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ModalComponent, StoreUserSelectComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="view() === 'stage' ? 'Cambiar etapa' : view() === 'owner' ? 'Asignar responsable' : 'Acciones'"
      [subtitle]="opportunity()?.title ?? ''"
      size="sm"
      [fullScreenOnMobile]="true"
    >
      @if (view() === 'menu') {
        <div class="flex flex-col gap-1" role="menu">
          @if (canTask()) {
            <button type="button" role="menuitem" class="quick-action" (click)="pick('task')">
              <app-icon name="calendar-plus" [size]="16"></app-icon> Crear tarea
            </button>
          }
          @if (canSegment()) {
            <button type="button" role="menuitem" class="quick-action" (click)="pick('segment')">
              <app-icon name="user-plus" [size]="16"></app-icon> Agregar a segmento
            </button>
          }
          @if (canTags()) {
            <button type="button" role="menuitem" class="quick-action" (click)="pick('tags')">
              <app-icon name="tags" [size]="16"></app-icon> Etiquetas
            </button>
          }
          @if (canManage()) {
            <button type="button" role="menuitem" class="quick-action" (click)="view.set('stage')">
              <app-icon name="columns" [size]="16"></app-icon> Cambiar etapa
            </button>
          }
          @if (canAssign()) {
            <button type="button" role="menuitem" class="quick-action" (click)="view.set('owner')">
              <app-icon name="user-check" [size]="16"></app-icon> Asignar responsable
            </button>
          }
          @if (canManage()) {
            <button type="button" role="menuitem" class="quick-action" (click)="pick('edit')">
              <app-icon name="pencil" [size]="16"></app-icon> Editar
            </button>
            <button type="button" role="menuitem" class="quick-action text-[var(--color-error)]" (click)="pick('delete')">
              <app-icon name="trash-2" [size]="16"></app-icon> Eliminar
            </button>
          }
        </div>
      } @else if (view() === 'stage') {
        <div class="flex flex-col gap-1">
          @for (stage of targetStages(); track stage.id) {
            <button type="button" class="quick-action" (click)="stageSelected.emit(stage.id)">
              <span class="h-2.5 w-2.5 shrink-0 rounded-full" [style.background]="stageColor(stage)"></span>
              {{ stage.name }}
            </button>
          } @empty {
            <p class="text-sm text-[var(--color-text-muted)]">No hay otras etapas activas.</p>
          }
        </div>
      } @else {
        <div class="flex flex-col gap-3">
          <app-store-user-select
            placeholder="Buscar persona del equipo..."
            lookupMode="staff"
            [value]="ownerId()"
            [valueLabel]="currentOwnerName()"
            (valueChange)="ownerId.set($event)"
          ></app-store-user-select>
        </div>
      }
      <div slot="footer" class="flex justify-end gap-3">
        @if (view() !== 'menu') {
          <app-button variant="outline" size="md" (clicked)="view.set('menu')">Volver</app-button>
        }
        @if (view() === 'owner') {
          <app-button variant="primary" size="md" (clicked)="ownerSelected.emit(ownerId())">Guardar</app-button>
        } @else if (view() === 'menu') {
          <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cerrar</app-button>
        }
      </div>
    </app-modal>
  `,
  styles: [
    `
      .quick-action {
        display: flex;
        align-items: center;
        gap: 0.75rem;
        width: 100%;
        min-height: 2.75rem;
        padding: 0 0.75rem;
        border-radius: 0.5rem;
        font-size: 0.875rem;
        text-align: left;
        color: var(--color-text-primary);
      }
      .quick-action:hover {
        background: var(--color-background);
      }
    `,
  ],
})
export class OpportunityQuickActionsComponent {
  protected readonly stageColor = stageDisplayColor;
  readonly isOpen = model(false);
  readonly opportunity = input<CrmOpportunity | null>(null);
  readonly stages = input<CrmBoardStage[]>([]);
  readonly canTask = input(false);
  readonly canSegment = input(false);
  readonly canTags = input(false);
  /** Edit, delete and change stage (pipeline manage). */
  readonly canManage = input(false);
  /** Assign owner (manage + see-all). */
  readonly canAssign = input(false);

  readonly action = output<OpportunityQuickAction>();
  readonly stageSelected = output<number>();
  /** `null` clears the owner. */
  readonly ownerSelected = output<number | null>();

  protected readonly view = signal<QuickView>('menu');
  protected readonly ownerId = signal<number | null>(null);
  protected readonly currentOwnerName = computed(() => personName(this.opportunity()?.owner) || null);
  protected readonly targetStages = computed(() =>
    this.stages().filter(
      (stage) => stage.id !== this.opportunity()?.stage_id && stage.is_active !== false,
    ),
  );

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      const opportunity = this.opportunity();
      untracked(() => {
        this.view.set('menu');
        this.ownerId.set(opportunity?.owner?.id ?? null);
      });
    });
  }

  protected pick(action: OpportunityQuickAction): void {
    this.action.emit(action);
  }
}
