import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  InputComponent,
  ModalComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmSegment } from '../shared/crm-segments.interface';
import { frozenSegmentName } from './segment-members.utils';

/**
 * Name and description of a manual segment, without rules:
 * - `source` null creates an empty manual segment to fill by hand;
 * - `source` set freezes it: a manual copy with the customers it has now.
 */
@Component({
  selector: 'app-crm-segment-name-modal',
  standalone: true,
  imports: [FormsModule, ButtonComponent, InputComponent, ModalComponent, TextareaComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="source() ? 'Congelar segmento' : 'Nuevo segmento manual'"
      [subtitle]="subtitle()"
      size="md"
      [fullScreenOnMobile]="true"
    >
      @if (isOpen()) {
        <div class="flex flex-col gap-4">
          <app-input
            label="Nombre del segmento"
            placeholder="Ej.: Interesados en la feria"
            [maxlength]="120"
            [ngModel]="name()"
            (ngModelChange)="name.set($event)"
          ></app-input>
          <app-textarea
            label="Descripción (opcional)"
            [rows]="2"
            [ngModel]="description()"
            (ngModelChange)="description.set($event)"
          ></app-textarea>
          <p class="rounded-xl border border-primary/25 bg-primary/5 p-3 text-sm text-text-secondary">
            @if (source(); as segment) {
              Se crea un segmento manual con los
              <strong>{{ segment.last_count ?? 0 }}</strong> clientes que tiene «{{ segment.name }}» en este
              momento. Si después cambian sus reglas o sus clientes, la copia no cambia.
            } @else {
              Un segmento manual no tiene reglas: agregas y quitas clientes a mano desde la lista de
              clientes, su ficha, importando un archivo o con Vex. Se puede usar en campañas igual que uno
              con reglas.
            }
          </p>
        </div>
      }

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button
          variant="primary"
          size="md"
          [disabled]="!name().trim()"
          [loading]="saving()"
          (clicked)="save()"
        >
          {{ source() ? 'Congelar' : 'Crear segmento' }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class SegmentNameModalComponent {
  private readonly api = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);
  /** Segment to freeze; null creates an empty manual segment. */
  readonly source = input<CrmSegment | null>(null);
  readonly saved = output<CrmSegment>();

  protected readonly name = signal('');
  protected readonly description = signal('');
  protected readonly saving = signal(false);
  protected readonly subtitle = computed(() =>
    this.source()
      ? 'Guarda una copia fija de los clientes de este segmento.'
      : 'Solo nombre y descripción: los clientes se agregan a mano.',
  );

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      const source = this.source();
      untracked(() => {
        this.name.set(source ? frozenSegmentName(source.name, new Date()) : '');
        this.description.set(source?.description ?? '');
      });
    });
  }

  async save(): Promise<void> {
    const name = this.name().trim();
    if (!name || this.saving()) return;
    this.saving.set(true);
    const body = { name, description: this.description().trim() || null };
    const source = this.source();
    try {
      const result = await firstValueFrom(
        source
          ? this.api.freezeSegment(source.id, body)
          : this.api.createSegment({ ...body, is_dynamic: false }),
      );
      this.toast.success(source ? 'Segmento congelado' : 'Segmento creado');
      this.saved.emit(result);
      this.isOpen.set(false);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }
}
