import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  model,
  output,
} from '@angular/core';

import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  ModalComponent,
} from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import type {
  VendorSupportDocument,
  VendorSupportDocumentItem,
} from '../../../../subscriptions/interfaces/fiscal-billing.interface';
import { formatDateOnly } from '../../platform-invoicing.constants';
import {
  COLOMBIA,
  DOCUMENT_STATUS_LABELS,
  FISCAL_OUTCOME_LABELS,
  VENDOR_DOCUMENT_TYPE_OPTIONS,
  countryName,
  supportLineAmount,
} from '../../vendor-support-document.constants';

export type VendorSupportDetailAction =
  | 'edit'
  | 'delete'
  | 'approve'
  | 'post-entry'
  | 'transmit'
  | 'mark-paid'
  | 'void'
  | 'pdf'
  | 'attachment';

@Component({
  selector: 'app-vendor-support-document-detail-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CurrencyPipe,
    IconComponent,
    ModalComponent,
  ],
  templateUrl: './vendor-support-document-detail-modal.component.html',
})
export class VendorSupportDocumentDetailModalComponent {
  readonly isOpen = model<boolean>(false);
  readonly document = input<VendorSupportDocument | null>(null);
  /** Acción en curso: bloquea las demás para no repetir envíos. */
  readonly busy = input<VendorSupportDetailAction | null>(null);
  readonly action = output<VendorSupportDetailAction>();

  readonly date = formatDateOnly;
  readonly lineAmount = (item: VendorSupportDocumentItem): number =>
    supportLineAmount(item).toNumber();
  readonly statusLabels = DOCUMENT_STATUS_LABELS;
  readonly outcomeLabels = FISCAL_OUTCOME_LABELS;

  readonly identification = computed(() => {
    const doc = this.document();
    if (!doc) return '';
    const type = VENDOR_DOCUMENT_TYPE_OPTIONS.find(
      (option) => option.value === doc.vendor_document_type,
    )?.label;
    const dv = doc.vendor_nit_dv ? `-${doc.vendor_nit_dv}` : '';
    return [type, `${doc.vendor_nit}${dv}`].filter(Boolean).join(' ');
  });

  readonly location = computed(() => {
    const doc = this.document();
    if (!doc) return '';
    return [
      doc.vendor_address,
      doc.vendor_city_name,
      doc.vendor_department_name,
      doc.vendor_country_code && doc.vendor_country_code !== COLOMBIA
        ? countryName(doc.vendor_country_code)
        : null,
    ]
      .filter(Boolean)
      .join(', ');
  });

  /** El servidor envía los decimales como texto. */
  readonly amounts = computed(() => ({
    tax: Number(this.document()?.tax_amount ?? 0),
    total: Number(this.document()?.total ?? 0),
  }));

  readonly showsDianReason = computed(() =>
    ['rejected', 'failed', 'uncertain'].includes(
      this.document()?.fiscal_outcome ?? '',
    ),
  );

  /** También en Sandbox: su PDF sale marcado como prueba. */
  readonly isAccepted = computed(() =>
    ['accepted', 'accepted_test'].includes(
      this.document()?.fiscal_outcome ?? '',
    ),
  );

  readonly canVoid = computed(() => {
    const status = this.document()?.status;
    return status === 'approved' || status === 'paid';
  });
}
