import { ChangeDetectionStrategy, Component, computed, input, linkedSignal, model } from '@angular/core';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import {
  CustomerSelectComponent,
  type CustomerSelectOption,
} from '../../../../../../shared/components/customer-select/customer-select.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import type { PrintFormatType } from '../../../../../../core/models/print-formats.model';
import { PrintSamplePickerComponent } from '../../print-formats/components/print-sample-picker/print-sample-picker.component';

/**
 * Data the preview renders with: the «Demostración» examples of the
 * catalog, a real document of the format (print) or a real customer (email).
 */
export type TemplateSampleData =
  | { kind: 'demo' }
  | { kind: 'document'; id: number }
  | { kind: 'customer'; customer: CustomerSelectOption };

export const DEMO_SAMPLE_DATA: TemplateSampleData = { kind: 'demo' };

/** `sample_document_id` of the print preview, or null for the examples. */
export function sampleDocumentId(sample: TemplateSampleData): number | null {
  return sample.kind === 'document' ? sample.id : null;
}

/** `customer_id` of the email preview and test send, or null for the examples. */
export function sampleCustomerId(sample: TemplateSampleData): number | null {
  return sample.kind === 'customer' ? sample.customer.id : null;
}

type MessageMode = 'demo' | 'customer';

/**
 * QUI-1199 (S6) · «Datos de ejemplo» of the editors. It does not fetch
 * anything itself: print reuses `app-print-sample-picker` (the last real
 * documents of the format) and email reuses `app-customer-select` (the
 * customer search of the preview), each with the endpoint it already had.
 * WhatsApp has no preview in the backend, so its editor keeps the examples.
 */
@Component({
  selector: 'app-template-sample-data-picker',
  standalone: true,
  imports: [ButtonComponent, CustomerSelectComponent, IconComponent, PrintSamplePickerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-2" data-testid="template-sample-data-picker">
      @if (channel() === 'print') {
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-xs font-medium text-text-secondary">Datos de la vista previa</span>
          <app-print-sample-picker
            [formatType]="formatType() ?? ''"
            [selectedDocumentId]="documentId()"
            (documentSelected)="pickDocument($event.id)"
          />
        </div>
      } @else {
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-xs font-medium text-text-secondary">Ver como</span>
          <div class="flex rounded-xl border border-border p-0.5" role="group" aria-label="Datos de la vista previa">
            <app-button
              size="sm"
              [variant]="mode() === 'demo' ? 'primary' : 'ghost'"
              [ariaPressed]="mode() === 'demo'"
              data-testid="template-sample-demo"
              (clicked)="useDemo()"
            >
              <app-icon slot="icon" name="sparkles" [size]="14" />
              Demostración
            </app-button>
            <app-button
              size="sm"
              [variant]="mode() === 'customer' ? 'primary' : 'ghost'"
              [ariaPressed]="mode() === 'customer'"
              data-testid="template-sample-customer"
              (clicked)="mode.set('customer')"
            >
              <app-icon slot="icon" name="user" [size]="14" />
              Cliente real
            </app-button>
          </div>
        </div>
        @if (mode() === 'customer') {
          <app-customer-select
            label="Cliente para la vista previa"
            placeholder="Buscar por nombre o correo..."
            [allowCreate]="false"
            [selected]="customer()"
            (selectedChange)="pickCustomer($event)"
          />
        }
        <p class="text-xs text-text-secondary">{{ note() }}</p>
      }
    </div>
  `,
})
export class TemplateSampleDataPickerComponent {
  readonly channel = input.required<'print' | 'email'>();
  /** Print: the format whose recent documents are offered. */
  readonly formatType = input<PrintFormatType | null>(null);
  readonly value = model<TemplateSampleData>(DEMO_SAMPLE_DATA);

  protected readonly documentId = computed(() => sampleDocumentId(this.value()));
  protected readonly customer = computed(() => {
    const value = this.value();
    return value.kind === 'customer' ? value.customer : null;
  });
  /** «Cliente real» stays chosen while the person searches, before picking one. */
  protected readonly mode = linkedSignal<MessageMode>(() =>
    this.value().kind === 'customer' ? 'customer' : 'demo',
  );

  protected readonly note = computed(() =>
    this.customer()
      ? 'Vista previa con los datos reales de este cliente; lo que no tenga (orden, reserva, producto) se muestra con ejemplos.'
      : 'Vista previa con datos de ejemplo. Al enviarse, cada destinatario ve sus propios datos.',
  );

  protected pickDocument(id: number | null): void {
    this.value.set(id === null ? DEMO_SAMPLE_DATA : { kind: 'document', id });
  }

  protected pickCustomer(customer: CustomerSelectOption | null): void {
    this.value.set(customer ? { kind: 'customer', customer } : DEMO_SAMPLE_DATA);
  }

  protected useDemo(): void {
    this.mode.set('demo');
    this.value.set(DEMO_SAMPLE_DATA);
  }
}
