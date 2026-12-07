import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  ModalComponent,
  SelectorComponent,
  ToastService,
  type SelectorOption,
} from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmService } from '../shared/crm.service';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmSegment } from '../shared/crm-segments.interface';
import { CrmStage } from '../shared/crm.interface';

/**
 * QUI-1135: automatic segmentation of a pipeline stage. «Al entrar a esta
 * etapa, agregar el cliente al segmento X» and, optionally, «quitarlo del
 * segmento Y». Both start off; choosing «Apagado» turns a rule off. The
 * server applies the rule every time an opportunity enters the stage.
 */
@Component({
  selector: 'app-crm-stage-segment-rule-modal',
  standalone: true,
  imports: [FormsModule, ButtonComponent, ModalComponent, SelectorComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [canClose]="canClose"
      title="Segmentación automática"
      [subtitle]="'Etapa: ' + (stage()?.name ?? '')"
      size="md"
    >
      <div class="flex flex-col gap-4">
        <p class="text-sm text-[var(--color-text-secondary)]">
          Cuando una oportunidad entra a esta etapa, el cliente se agrega o se quita de un segmento sin pasos extra.
          Queda registrado en el historial del cliente.
        </p>
        <app-selector
          label="Al entrar, agregar el cliente al segmento"
          [options]="addOptions()"
          [disabled]="saving()"
          [ngModel]="addId() ?? ''"
          (ngModelChange)="addId.set($event ? +$event : null)"
        ></app-selector>
        <app-selector
          label="Al entrar, quitar el cliente del segmento"
          [options]="removeOptions()"
          [disabled]="saving()"
          [ngModel]="removeId() ?? ''"
          (ngModelChange)="removeId.set($event ? +$event : null)"
        ></app-selector>
        @if (sameSegment()) {
          <p class="text-sm text-[var(--color-error)]">Elige segmentos distintos para agregar y quitar.</p>
        }
      </div>

      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" size="md" [disabled]="saving()" (clicked)="isOpen.set(false)">
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          size="md"
          [disabled]="sameSegment()"
          [loading]="saving()"
          (clicked)="save()"
        >
          Guardar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class StageSegmentRuleModalComponent {
  private readonly crm = inject(CrmService);
  private readonly segmentsApi = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);
  readonly stage = input<CrmStage | null>(null);
  readonly saved = output<CrmStage>();

  protected readonly catalog = signal<CrmSegment[]>([]);
  protected readonly addId = signal<number | null>(null);
  protected readonly removeId = signal<number | null>(null);
  protected readonly saving = signal(false);
  protected readonly canClose = () => !this.saving();

  private readonly segmentOptions = computed<SelectorOption[]>(() =>
    this.catalog().map((segment) => ({
      value: segment.id,
      label: segment.is_dynamic ? segment.name : `${segment.name} (manual)`,
    })),
  );
  protected readonly addOptions = computed<SelectorOption[]>(() => [
    { value: '', label: 'Apagado' },
    ...this.segmentOptions(),
  ]);
  protected readonly removeOptions = computed<SelectorOption[]>(() => [
    { value: '', label: 'Apagado' },
    ...this.segmentOptions(),
  ]);
  protected readonly sameSegment = computed(
    () => this.addId() !== null && this.addId() === this.removeId(),
  );

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      const stage = this.stage();
      untracked(() => {
        this.addId.set(stage?.on_enter_add_segment_id ?? null);
        this.removeId.set(stage?.on_enter_remove_segment_id ?? null);
        firstValueFrom(this.segmentsApi.segments())
          .then((rows) => this.catalog.set(rows))
          .catch((error) => this.toast.error(parseApiError(error).userMessage));
      });
    });
  }

  async save(): Promise<void> {
    const stage = this.stage();
    if (!stage || this.saving() || this.sameSegment()) return;
    this.saving.set(true);
    try {
      const updated = await firstValueFrom(
        this.crm.updateStageSegmentRule(stage.id, {
          on_enter_add_segment_id: this.addId(),
          on_enter_remove_segment_id: this.removeId(),
        }),
      );
      this.toast.success(
        this.addId() || this.removeId()
          ? 'Segmentación automática guardada'
          : 'Segmentación automática apagada',
      );
      this.saved.emit(updated);
      this.isOpen.set(false);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }
}
