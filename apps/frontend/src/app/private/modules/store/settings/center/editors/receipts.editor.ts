import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { catchError, firstValueFrom, map, of } from 'rxjs';

import {
  PRINT_DEFAULTS,
  PRINT_FORMAT_LABELS,
  type PrintFormat,
} from '../../../../../../core/models/store-settings.interface';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { printTemplateEditorUrl, templatesUrl } from '../../../../../../shared/constants/templates-module.constant';
import { InvoicingService } from '../../../invoicing/services/invoicing.service';
import { PosTicketService } from '../../../pos/services/pos-ticket.service';
import { SettingFieldsComponent } from '../components/setting-fields.component';
import { SettingLinkComponent } from '../components/setting-link.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';
import { settingsFieldsOf } from '../settings-fields';

type Sample = 'ticket' | 'invoice';

/** «Recibos». A store that already invoices sends the invoice, not the receipt, as in General. */
@Component({
  selector: 'app-receipts-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [
    ButtonComponent,
    ModalComponent,
    SettingFieldsComponent,
    SettingLinkComponent,
    SettingRowComponent,
    SettingsEditorComponent,
  ],
  template: `
    <app-settings-editor label="Recibos">
      <ng-template #rows>
        <app-setting-fields [fields]="fields()" />
        @for (format of formats(); track format.sample) {
          <app-setting-row
            [settingId]="format.id"
            entry="formato-recibo"
            [name]="format.name"
            [hint]="format.label"
          >
            <app-button
              variant="ghost"
              size="sm"
              [loading]="loading() === format.sample"
              [disabled]="loading() !== null"
              (clicked)="preview(format.sample)"
            >
              Ver muestra
            </app-button>
            <app-setting-link [route]="format.route" [name]="format.name" />
          </app-setting-row>
        }
      </ng-template>
    </app-settings-editor>
    <app-modal [isOpen]="sample() !== null" (isOpenChange)="$event || close()" title="Muestra" size="lg">
      @if (sample()) {
        <iframe #frame class="h-[70vh] w-full rounded-xl border border-border" title="Muestra"></iframe>
      }
    </app-modal>
  `,
})
export class ReceiptsEditor {
  private readonly store = inject(SettingsEditorStore);
  private readonly invoicing = inject(InvoicingService);
  private readonly tickets = inject(PosTicketService);
  private readonly toast = inject(ToastService);

  /** Unknown counts as «not yet»: hiding the receipt from who needs it is worse. */
  private readonly invoices = toSignal(
    this.invoicing.getDianEmissionStatus().pipe(
      map(({ data }) => data?.is_live === true),
      catchError(() => of(false)),
    ),
    { initialValue: false },
  );
  protected readonly fields = computed(() =>
    settingsFieldsOf('recibos').filter(({ setting }) => setting !== 'recibo-correo' || !this.invoices()),
  );

  private readonly ticketFormat = computed(() => this.format('pos_ticket'));
  private readonly invoiceFormat = computed(() => this.format('invoice'));
  protected readonly formats = computed(() => [
    {
      sample: 'ticket' as Sample,
      id: 'formato-recibo',
      name: 'Formato del tiquete',
      label: PRINT_FORMAT_LABELS[this.ticketFormat()],
      route: printTemplateEditorUrl('pos_sale_ticket'),
    },
    ...(this.invoices()
      ? [
          {
            sample: 'invoice' as Sample,
            id: 'formato-factura',
            name: 'Formato de la factura',
            label: PRINT_FORMAT_LABELS[this.invoiceFormat()],
            route: templatesUrl('print'),
          },
        ]
      : []),
  ]);

  protected readonly loading = signal<Sample | null>(null);
  /** Address of the document on screen; it holds it in memory until released. */
  protected readonly sample = signal<string | null>(null);
  private readonly frame = viewChild<ElementRef<HTMLIFrameElement>>('frame');

  constructor() {
    // Set on the element: a bound `src` would need to skip the sanitizer.
    effect(() => {
      const frame = this.frame();
      const url = this.sample();
      if (frame && url) frame.nativeElement.src = url;
    });
    inject(DestroyRef).onDestroy(() => this.close());
  }

  /** A sample with made-up data: it uses no invoice number. */
  protected async preview(sample: Sample): Promise<void> {
    this.loading.set(sample);
    try {
      const document =
        sample === 'invoice'
          ? await firstValueFrom(this.invoicing.previewInvoicePdf(this.invoiceFormat()))
          : new Blob(
              [await this.tickets.buildSampleTicketHTML(this.ticketFormat(), { asInvoiceCopy: this.invoices() })],
              { type: 'text/html' },
            );
      this.close();
      this.sample.set(URL.createObjectURL(document));
    } catch {
      this.toast.error('No se pudo generar la muestra');
    } finally {
      this.loading.set(null);
    }
  }

  protected close(): void {
    const url = this.sample();
    if (url) URL.revokeObjectURL(url);
    this.sample.set(null);
  }

  /** The same order as the printing screen. */
  private format(document: 'pos_ticket' | 'invoice'): PrintFormat {
    return (
      this.store.value<PrintFormat | undefined>(`receipts.printing.${document}.format`) ??
      this.store.value<PrintFormat | undefined>(`receipts.${document}_format`) ??
      PRINT_DEFAULTS[document].format
    );
  }
}
