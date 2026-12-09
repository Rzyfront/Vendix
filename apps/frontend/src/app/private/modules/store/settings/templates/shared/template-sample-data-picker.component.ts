import { ChangeDetectionStrategy, Component, computed, inject, input, model } from '@angular/core';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import {
  CustomerSelectComponent,
  type CustomerSelectOption,
} from '../../../../../../shared/components/customer-select/customer-select.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import type { PrintFormatType } from '../../../../../../core/models/print-formats.model';
import { PrintSamplePickerComponent } from '../../print-formats/components/print-sample-picker/print-sample-picker.component';
import { TemplateOrderSelectComponent, type TemplateSampleOrder } from './template-order-select.component';

export type { TemplateSampleOrder } from './template-order-select.component';

/**
 * Data the preview renders with: the «Demostración» examples of the catalog,
 * a real document of the format (print) or, in email and WhatsApp, «Datos
 * reales»: a customer and/or an order (the order brings its products and its
 * customer). A `real` value with neither still previews the examples.
 */
export type TemplateSampleData =
  | { kind: 'demo' }
  | { kind: 'document'; id: number }
  | { kind: 'real'; customer: CustomerSelectOption | null; order: TemplateSampleOrder | null };

export const DEMO_SAMPLE_DATA: TemplateSampleData = { kind: 'demo' };

/** Same permissions the API demands to preview with a real customer / order. */
export const SAMPLE_CUSTOMER_PERMISSION = 'store:customers:read';
/** Same list as the backend's `REAL_PRINT_DOCUMENT_PERMISSIONS` (r7 H11). */
export const REAL_PRINT_DOCUMENT_PERMISSIONS: readonly string[] = ['store:settings:read', 'store:settings:update', 'invoicing:read'];
export const SAMPLE_ORDER_PERMISSION = 'store:orders:read';

/** `sample_document_id` of the print preview, or null for the examples. */
export function sampleDocumentId(sample: TemplateSampleData): number | null {
  return sample.kind === 'document' ? sample.id : null;
}

/** `customer_id` of the email / WhatsApp preview and test send, or null. */
export function sampleCustomerId(sample: TemplateSampleData): number | null {
  return sample.kind === 'real' ? (sample.customer?.id ?? null) : null;
}

/** `order_id` of the email / WhatsApp preview and test send, or null. */
export function sampleOrderId(sample: TemplateSampleData): number | null {
  return sample.kind === 'real' ? (sample.order?.id ?? null) : null;
}

/**
 * QUI-1199 (S6, D93) · «Datos de ejemplo» of the editors. It does not fetch
 * anything by itself: print reuses `app-print-sample-picker` (the last real
 * documents of the format); email and WhatsApp offer «Demostración» or «Datos
 * reales» with `app-customer-select` (customer search) and
 * `app-template-order-select` (order search), each with the endpoint the
 * store already had.
 */
@Component({
  selector: 'app-template-sample-data-picker',
  standalone: true,
  imports: [
    ButtonComponent,
    CustomerSelectComponent,
    IconComponent,
    PrintSamplePickerComponent,
    TemplateOrderSelectComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-2" data-testid="template-sample-data-picker">
      @if (channel() === 'print') {
        @if (canReadDocuments()) {
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-xs font-medium text-text-secondary">Datos de la vista previa</span>
            <app-print-sample-picker
              [formatType]="formatType() ?? ''"
              [selectedDocumentId]="documentId()"
              (documentSelected)="pickDocument($event.id)"
            />
          </div>
        }
      } @else {
        @if (canReadCustomers() || canReadOrders()) {
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-xs font-medium text-text-secondary">Ver como</span>
          <div class="flex rounded-xl border border-border p-0.5" role="group" aria-label="Datos de la vista previa">
            <app-button
              size="sm"
              [variant]="!isReal() ? 'primary' : 'ghost'"
              [ariaPressed]="!isReal()"
              data-testid="template-sample-demo"
              (clicked)="useDemo()"
            >
              <app-icon slot="icon" name="sparkles" [size]="14" />
              Demostración
            </app-button>
            <app-button
              size="sm"
              [variant]="isReal() ? 'primary' : 'ghost'"
              [ariaPressed]="isReal()"
              data-testid="template-sample-real"
              (clicked)="useReal()"
            >
              <app-icon slot="icon" name="user" [size]="14" />
              Datos reales
            </app-button>
          </div>
        </div>
        }
        @if (isReal()) {
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
            @if (canReadCustomers()) {
              <app-customer-select
                label="Cliente para la vista previa"
                placeholder="Buscar por nombre o correo..."
                [allowCreate]="false"
                [selected]="customer()"
                (selectedChange)="pickCustomer($event)"
              />
            }
            @if (canReadOrders()) {
              <app-template-order-select [selected]="order()" (selectedChange)="pickOrder($event)" />
            }
          </div>
        }
        <p class="text-xs text-text-secondary" data-testid="template-sample-note">{{ note() }}</p>
      }
    </div>
  `,
})
export class TemplateSampleDataPickerComponent {
  readonly channel = input.required<'print' | 'email' | 'whatsapp'>();
  /** Print: the format whose recent documents are offered. */
  readonly formatType = input<PrintFormatType | null>(null);
  readonly value = model<TemplateSampleData>(DEMO_SAMPLE_DATA);

  private readonly auth = inject(AuthFacade);
  /**
   * r4 H5 · real customers and orders are offered with the permission of that
   * data (the one `POST store/templates/variables/sample` demands), so the
   * picker never offers what the preview would answer with a 403.
   */
  protected readonly canReadCustomers = computed(
    () => this.auth.isOwner() || this.auth.hasPermission(SAMPLE_CUSTOMER_PERMISSION),
  );
  /**
   * r7 H11 · real documents of the print preview carry customer data: they are
   * offered with the permissions the backend asks for them (`REAL_PRINT_DOCUMENT_PERMISSIONS`).
   */
  protected readonly canReadDocuments = computed(
    () => this.auth.isOwner() || REAL_PRINT_DOCUMENT_PERMISSIONS.some((permission) => this.auth.hasPermission(permission)),
  );
  protected readonly canReadOrders = computed(
    () => this.auth.isOwner() || this.auth.hasPermission(SAMPLE_ORDER_PERMISSION),
  );

  protected readonly documentId = computed(() => sampleDocumentId(this.value()));
  /** «Datos reales» stays chosen while the person searches, before picking anything. */
  protected readonly isReal = computed(() => this.value().kind === 'real');
  protected readonly customer = computed(() => {
    const value = this.value();
    return value.kind === 'real' ? value.customer : null;
  });
  protected readonly order = computed(() => {
    const value = this.value();
    return value.kind === 'real' ? value.order : null;
  });

  protected readonly note = computed(() => {
    const customer = this.customer();
    const order = this.order();
    if (customer && order) {
      return 'Vista previa con los datos reales de este cliente y de esta orden; lo que no tengan se muestra con ejemplos.';
    }
    if (order) {
      return 'Vista previa con los datos reales de esta orden, con sus productos y su cliente; lo que no tenga se muestra con ejemplos.';
    }
    if (customer) {
      return 'Vista previa con los datos reales de este cliente; la orden y los productos se muestran con ejemplos.';
    }
    return this.isReal()
      ? 'Elige un cliente, una orden o ambos para ver sus datos reales. Mientras tanto se muestran ejemplos.'
      : 'Vista previa con datos de ejemplo. Al enviarse, cada destinatario ve sus propios datos.';
  });

  protected pickDocument(id: number | null): void {
    this.value.set(id === null ? DEMO_SAMPLE_DATA : { kind: 'document', id });
  }

  protected pickCustomer(customer: CustomerSelectOption | null): void {
    this.value.set({ kind: 'real', customer, order: this.order() });
  }

  protected pickOrder(order: TemplateSampleOrder | null): void {
    this.value.set({ kind: 'real', customer: this.customer(), order });
  }

  protected useReal(): void {
    if (!this.isReal()) this.value.set({ kind: 'real', customer: null, order: null });
  }

  protected useDemo(): void {
    this.value.set(DEMO_SAMPLE_DATA);
  }
}
