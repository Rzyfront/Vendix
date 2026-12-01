import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  effect,
  inject,
  input,
  untracked,
  viewChild,
} from '@angular/core';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { CERTIFICATE_FILE_ACCEPT } from '../../withholding-tax/interfaces/received-certificate.interface';
import { PosWithholdingCertificateService } from '../services/pos-withholding-certificate.service';

/**
 * QUI-576 — notice of the POS checkout when the customer is a withholding
 * agent and withholds on this charge: the sale requires the customer's
 * withholding certificate. Offers to pick the file now (optional); it is
 * uploaded after the sale succeeds. Never a gate: the charge goes on with or
 * without it.
 */
@Component({
  selector: 'app-pos-withholding-certificate-notice',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent, CurrencyPipe],
  template: `
    @if (withholdingAmount() > 0) {
      <div
        class="mb-3 rounded-xl border border-blue-200 bg-blue-50 p-3"
        role="status"
        aria-live="polite"
      >
        <div class="flex items-start gap-2.5">
          <app-icon name="file-text" [size]="18" class="mt-0.5 shrink-0 text-blue-600" />
          <div class="min-w-0 flex-1">
            <p class="text-sm font-semibold text-slate-900">
              Esta venta tiene retención del cliente. Requiere su certificado de retención
            </p>
            <p class="mt-0.5 text-xs leading-snug text-slate-700">
              Retención: {{ withholdingAmount() | currency }}. Puedes adjuntarlo ahora o
              después desde el detalle de la orden. No bloquea el cobro.
            </p>

            <input
              #fileInput
              type="file"
              class="hidden"
              [attr.accept]="accept"
              (change)="onFileSelected($event)"
            />

            @if (certificates.pendingFile(); as file) {
              <div class="mt-2 flex items-center gap-2 rounded-lg bg-white px-2 py-1.5 text-xs text-slate-800">
                <app-icon name="paperclip" [size]="14" class="shrink-0 text-blue-600" />
                <span class="min-w-0 flex-1 truncate" [title]="file.name">{{ file.name }}</span>
                <app-button size="sm" variant="ghost" (clicked)="remove()">
                  <app-icon name="x" [size]="14" slot="icon" />
                  Quitar
                </app-button>
              </div>
              <p class="mt-1 text-[11px] text-slate-600">
                Se adjuntará a la orden al terminar la venta.
              </p>
            } @else {
              <div class="mt-2">
                <app-button size="sm" variant="outline" (clicked)="pick()">
                  <app-icon name="paperclip" [size]="14" slot="icon" />
                  Adjuntar certificado
                </app-button>
              </div>
            }
          </div>
        </div>
      </div>
    }
  `,
})
export class PosWithholdingCertificateNoticeComponent {
  readonly certificates = inject(PosWithholdingCertificateService);
  private readonly toast = inject(ToastService);

  /**
   * Suffered withholding the sale carries (cart preview), whether or not it
   * reduces the charge: credit and on-delivery sales show it too. 0 = no notice.
   */
  readonly withholdingAmount = input<number>(0);
  /** Customer of the sale: a file picked for another customer is dropped. */
  readonly customerId = input<number | null>(null);

  readonly accept = CERTIFICATE_FILE_ACCEPT;
  private readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  private lastCustomerId: number | null | undefined = undefined;

  constructor() {
    effect(() => {
      const customerId = this.customerId();
      untracked(() => {
        if (this.lastCustomerId !== undefined && this.lastCustomerId !== customerId) {
          this.certificates.clearPending();
        }
        this.lastCustomerId = customerId;
      });
    });
  }

  pick(): void {
    this.fileInput()?.nativeElement.click();
  }

  onFileSelected(event: Event): void {
    const target = event.target as HTMLInputElement;
    const file = target.files?.[0];
    // Same file can be picked again after «Quitar».
    target.value = '';
    if (!file) return;
    const error = this.certificates.setPending(file);
    if (error) this.toast.error(error, undefined, 4000);
  }

  remove(): void {
    this.certificates.clearPending();
  }
}
