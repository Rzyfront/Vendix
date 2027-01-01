import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, firstValueFrom, switchMap, tap, catchError, of } from 'rxjs';
import {
  FormBuilder,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
} from '@angular/forms';

import {
  ButtonComponent,
  CardComponent,
  DialogService,
  DropdownAction,
  FilterConfig,
  FilterValues,
  IconComponent,
  ItemListCardConfig,
  ListSearchBarComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  SelectorComponent,
  StatsComponent,
  TableAction,
  TableColumn,
  ToastService,
  ToggleComponent,
} from '../../../../../../../shared/components';
import {
  PatchVendorSupportFiscalConfigDto,
  SubscriptionFiscalEnvironment,
  VendorSupportAdjustmentNote,
  VendorSupportAdjustments,
  VendorSupportDocument,
  VendorSupportFiscalConfig,
  VendorSupportFiscalOutcome,
  VendorSupportFiscalTransmission,
} from '../../../../subscriptions/interfaces/fiscal-billing.interface';
import { supportRejectionReasons } from '../../../../../../../shared/components/dian/support-document-rules.util';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { formatPanelDateTime } from '../../../../../../../shared/utils/date.util';
import { downloadBlob } from '../../../../../../../shared/utils/download-blob.util';
import { parseApiErrorAsync } from '../../../../../../../core/utils/parse-api-error';
import { FiscalBillingAdminService } from '../../../../subscriptions/services/fiscal-billing-admin.service';
import { PlatformInvoicingStore } from '../../platform-invoicing.store';
import {
  ENVIRONMENT_OPTIONS,
  formatDateOnly,
  optionalNumericIdValidator,
  parseOptionalId,
} from '../../platform-invoicing.constants';
import {
  DOCUMENT_STATUS_COLORS,
  DOCUMENT_STATUS_LABELS,
  FISCAL_OUTCOME_COLORS,
  FISCAL_OUTCOME_LABELS,
  SKIPPED_SEND_LABELS,
  closedDeclarationsWarning,
} from '../../vendor-support-document.constants';
import { VendorSupportAdjustmentModalComponent } from '../../components/vendor-support-adjustment-modal/vendor-support-adjustment-modal.component';
import {
  VendorSupportDetailAction,
  VendorSupportDocumentDetailModalComponent,
  VendorSupportNoteAction,
} from '../../components/vendor-support-document-detail-modal/vendor-support-document-detail-modal.component';
import { PlatformSupportTestSetComponent } from './platform-support-test-set.component';
import { VendorSupportDocumentFormModalComponent } from '../../components/vendor-support-document-form-modal/vendor-support-document-form-modal.component';
import { initialPageSize } from '../../../../../../../shared/utils/panel-reading.util';

const outcomeLabel = (value: unknown): string =>
  FISCAL_OUTCOME_LABELS[value as VendorSupportFiscalOutcome] ?? '—';

const documentStatusLabel = (value: unknown): string =>
  DOCUMENT_STATUS_LABELS[value as VendorSupportDocument['status']] ?? '—';

const plainReason = (message: string | null | undefined): string | null =>
  supportRejectionReasons(message).join(' ') || null;

const NOTE_ENDPOINTS = {
  confirm: 'confirm',
  'discard-note': 'discard',
  'post-note': 'post-entry',
} as const;

interface VendorSupportFiscalFormControls {
  is_enabled: FormControl<boolean>;
  auto_transmit: FormControl<boolean>;
  environment: FormControl<SubscriptionFiscalEnvironment>;
  invoice_resolution_id: FormControl<string | null>;
}

/**
 * Pestaña «Documento soporte»: emisión electrónica del documento soporte a la
 * DIAN por compras a proveedores no obligados a facturar electrónicamente.
 *
 * Va en su propia pestaña y no dentro de «Facturas» porque es el flujo inverso:
 * lo que Vendix COMPRA, no lo que factura. Comparte credenciales DIAN, pero su
 * interruptor, su resolución y su registro son independientes.
 */
@Component({
  selector: 'app-platform-support-document',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ButtonComponent,
    CardComponent,
    IconComponent,
    ListSearchBarComponent,
    PaginationComponent,
    PlatformSupportTestSetComponent,
    ResponsiveDataViewComponent,
    SelectorComponent,
    StatsComponent,
    ToggleComponent,
    VendorSupportAdjustmentModalComponent,
    VendorSupportDocumentDetailModalComponent,
    VendorSupportDocumentFormModalComponent,
  ],
  templateUrl: './platform-support-document.component.html',
})
export class PlatformSupportDocumentComponent {
  private readonly fb = inject(FormBuilder);
  private readonly fiscal = inject(FiscalBillingAdminService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly store = inject(PlatformInvoicingStore);

  readonly config = signal<VendorSupportFiscalConfig | null>(null);
  readonly emitsInProduction = computed(() => {
    const settings = this.config()?.settings;
    return !!settings?.is_enabled && settings.environment === 'production';
  });
  readonly testSetApproved = computed(() =>
    ['test_set_passed', 'enabled'].includes(
      this.config()?.dian_config?.enablement_status ?? '',
    ),
  );
  readonly loadingConfig = signal(false);
  readonly saving = signal(false);
  readonly transmissions = signal<VendorSupportFiscalTransmission[]>([]);
  readonly loadingTransmissions = signal(false);
  readonly retryingId = signal<number | null>(null);
  readonly isEnabled = signal(false);
  readonly selectedEnvironment = signal<SubscriptionFiscalEnvironment>('test');
  readonly pagination = signal({ page: 1, limit: initialPageSize(20), total: 0, totalPages: 0 });

  readonly environmentOptions = ENVIRONMENT_OPTIONS;

  // ── Documentos ─────────────────────────────────────────────
  readonly documents = signal<VendorSupportDocument[]>([]);
  readonly loadingDocuments = signal(false);
  readonly documentsPage = signal({ page: 1, limit: initialPageSize(10), total: 0, totalPages: 0 });
  readonly search = signal('');
  readonly filterValues = signal<FilterValues>({});
  readonly selected = signal<VendorSupportDocument | null>(null);
  readonly editing = signal<VendorSupportDocument | null>(null);
  readonly detailOpen = signal(false);
  readonly formOpen = signal(false);
  /** Acción en curso: mientras exista, ninguna otra arranca. */
  readonly busy = signal<
    VendorSupportDetailAction | VendorSupportNoteAction | null
  >(null);
  readonly busyNote = signal<number | null>(null);
  readonly adjustOpen = signal(false);
  /** Notas de ajuste del documento abierto. */
  readonly adjustments = signal<VendorSupportAdjustments | null>(null);
  private readonly documentsRequest$ = new Subject<void>();

  readonly filters: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      placeholder: 'Todos los estados',
      options: Object.entries(DOCUMENT_STATUS_LABELS).map(([value, label]) => ({
        value,
        label,
      })),
    },
  ];
  readonly listActions: DropdownAction[] = [
    {
      label: 'Nuevo documento soporte',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
  ];
  readonly isFiltered = computed(
    () => !!this.search() || !!this.filterValues()['status'],
  );

  readonly documentColumns: TableColumn[] = [
    { key: 'vendor_name', label: 'Proveedor' },
    { key: 'invoice_number', label: 'Referencia' },
    {
      key: 'issue_date',
      label: 'Fecha',
      transform: (v) => formatDateOnly(v),
    },
    {
      key: 'total',
      label: 'Total',
      align: 'right',
      transform: (v) => this.money(v),
    },
    {
      key: 'status',
      label: 'Estado',
      badge: true,
      badgeConfig: { type: 'custom', colorMap: DOCUMENT_STATUS_COLORS },
      transform: documentStatusLabel,
    },
    {
      key: 'fiscal_transmission.document_number',
      label: 'Número',
      defaultValue: '—',
    },
    {
      key: 'fiscal_outcome',
      label: 'DIAN',
      badge: true,
      badgeConfig: { type: 'custom', colorMap: FISCAL_OUTCOME_COLORS },
      transform: outcomeLabel,
    },
  ];

  readonly documentCard: ItemListCardConfig = {
    titleKey: 'vendor_name',
    subtitleKey: 'invoice_number',
    badgeKey: 'status',
    badgeConfig: { type: 'custom', colorMap: DOCUMENT_STATUS_COLORS },
    badgeTransform: documentStatusLabel,
    detailKeys: [
      { key: 'issue_date', label: 'Fecha', transform: (v) => formatDateOnly(v) },
      { key: 'fiscal_outcome', label: 'DIAN', transform: outcomeLabel },
    ],
    footerKey: 'total',
    footerLabel: 'Total',
    footerStyle: 'prominent',
    footerTransform: (v) => this.money(v),
  };

  readonly documentActions: TableAction[] = [
    {
      label: 'Ver',
      icon: 'eye',
      action: (doc: VendorSupportDocument) => this.openDetail(doc),
    },
    {
      label: 'Aprobar',
      icon: 'check',
      variant: 'success',
      show: (doc: VendorSupportDocument) => doc.status === 'pending',
      disabled: () => !!this.busy(),
      action: (doc: VendorSupportDocument) => this.run('approve', doc),
    },
    {
      label: (doc: VendorSupportDocument) =>
        doc.fiscal_outcome === 'none' ? 'Enviar a la DIAN' : 'Reenviar a la DIAN',
      icon: 'send',
      variant: 'primary',
      show: (doc: VendorSupportDocument) => doc.actions.can_transmit,
      disabled: () => !!this.busy(),
      action: (doc: VendorSupportDocument) => this.run('transmit', doc),
    },
  ];

  readonly columns: TableColumn[] = [
    {
      key: 'document_number',
      label: 'Documento',
      transform: (v, item: VendorSupportFiscalTransmission) =>
        item.document_number || `ID #${item.id}`,
    },
    {
      key: 'vendor_support_document.vendor_name',
      label: 'Proveedor',
      defaultValue: '—',
    },
    {
      key: 'vendor_support_document.total',
      label: 'Total',
      align: 'right',
      transform: (v) => this.money(v),
    },
    {
      key: 'sent_at',
      label: 'Fecha transmisión',
      transform: (v) => this.dateTime(v),
    },
    {
      key: 'fiscal_outcome',
      label: 'Estado DIAN',
      badge: true,
      badgeConfig: { type: 'custom', colorMap: FISCAL_OUTCOME_COLORS },
      transform: outcomeLabel,
    },
    {
      key: 'error_message',
      label: 'Motivo',
      transform: (v, item: VendorSupportFiscalTransmission) =>
        this.reason(item) ?? '—',
      cellClass: () => 'whitespace-normal break-words max-w-xs',
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'vendor_support_document.vendor_name',
    subtitleKey: 'document_number',
    noteTransform: (item: VendorSupportFiscalTransmission) => this.reason(item),
    badgeKey: 'fiscal_outcome',
    badgeConfig: { type: 'custom', colorMap: FISCAL_OUTCOME_COLORS },
    badgeTransform: outcomeLabel,
    detailKeys: [
      {
        key: 'sent_at',
        label: 'Fecha transmisión',
        transform: (v) => this.dateTime(v),
      },
    ],
    footerKey: 'vendor_support_document.total',
    footerLabel: 'Total',
    footerStyle: 'prominent',
    footerTransform: (v) => this.money(v),
  };

  readonly tableActions: TableAction[] = [
    {
      label: 'Reintentar',
      icon: 'refresh-cw',
      show: (item: VendorSupportFiscalTransmission) => this.canRetry(item),
      disabled: () => !!this.busy() || !!this.retryingId(),
      action: (item: VendorSupportFiscalTransmission) => this.onRetry(item),
    },
  ];

  readonly form: FormGroup<VendorSupportFiscalFormControls> =
    this.fb.group<VendorSupportFiscalFormControls>({
      is_enabled: this.fb.nonNullable.control(false),
      auto_transmit: this.fb.nonNullable.control(false),
      environment:
        this.fb.nonNullable.control<SubscriptionFiscalEnvironment>('test'),
      invoice_resolution_id: this.fb.control<string | null>(null, [
        optionalNumericIdValidator,
      ]),
    });

  readonly resolutionOptions = computed(() =>
    this.store.resolutionOptions('support_document', this.selectedEnvironment()),
  );

  constructor() {
    this.store.loadResolutions();
    // `switchMap`: al escribir rápido, una respuesta vieja no pisa la nueva.
    this.documentsRequest$
      .pipe(
        tap(() => this.loadingDocuments.set(true)),
        switchMap(() => {
          const { page, limit } = this.documentsPage();
          return this.fiscal
            .listVendorSupportDocuments({
              page,
              limit,
              search: this.search(),
              status: String(this.filterValues()['status'] ?? ''),
            })
            .pipe(catchError(() => of(null)));
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        this.loadingDocuments.set(false);
        if (!res) {
          this.toast.error('No se pudieron cargar los documentos soporte', 'Error');
          return;
        }
        this.documents.set(res.data ?? []);
        this.documentsPage.update((p) => ({
          ...p,
          total: res.meta?.total ?? 0,
          totalPages: res.meta?.totalPages ?? 0,
        }));
      });
    this.loadDocuments();
    this.loadConfig();
    this.loadTransmissions();

    this.form.controls.is_enabled.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((enabled) => {
        this.isEnabled.set(enabled);
        if (!enabled) {
          this.form.controls.auto_transmit.setValue(false, {
            emitEvent: false,
          });
        }
      });

    // El selector de resolución filtra por ambiente: sin esto seguiría
    // ofreciendo las de sandbox después de cambiar a producción.
    this.form.controls.environment.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((environment) => this.selectedEnvironment.set(environment));
  }

  loadDocuments(): void {
    this.documentsRequest$.next();
  }

  onSearch(term: string): void {
    this.search.set(term);
    this.goToDocumentsPage(1);
  }

  onFilter(values: FilterValues): void {
    this.filterValues.set(values);
    this.goToDocumentsPage(1);
  }

  goToDocumentsPage(page: number): void {
    this.documentsPage.update((p) => ({ ...p, page }));
    this.loadDocuments();
  }

  openForm(document: VendorSupportDocument | null): void {
    this.editing.set(document);
    this.detailOpen.set(false);
    this.formOpen.set(true);
  }

  openDetail(document: VendorSupportDocument): void {
    this.selected.set(document);
    this.adjustments.set(null);
    this.detailOpen.set(true);
    void this.loadAdjustments(document);
  }

  async onSaved(id: number): Promise<void> {
    this.toast.success('Documento soporte guardado');
    this.loadDocuments();
    // Vuelve al detalle: desde ahí se aprueba o se reenvía.
    try {
      this.openDetail(
        await firstValueFrom(this.fiscal.getVendorSupportDocument(id)),
      );
    } catch {
      // La lista ya muestra lo guardado.
    }
  }

  async run(
    action: VendorSupportDetailAction,
    doc: VendorSupportDocument,
  ): Promise<void> {
    if (this.busy() || this.retryingId()) return;
    if (action === 'edit') {
      this.openForm(doc);
      return;
    }
    if (action === 'adjust') {
      this.adjustOpen.set(true);
      return;
    }
    // Se reserva antes de preguntar: un segundo clic no abre otro proceso.
    this.busy.set(action);
    try {
      if (!(await this.confirmed(action, doc))) return;
      switch (action) {
        case 'pdf':
          downloadBlob(
            await firstValueFrom(this.fiscal.downloadVendorSupportPdf(doc.id)),
            `${doc.fiscal_transmission?.document_number ?? 'documento-soporte'}.pdf`,
          );
          return;
        case 'attachment':
          window.open(
            await firstValueFrom(
              this.fiscal.getVendorSupportAttachmentUrl(doc.id),
            ),
            '_blank',
            'noopener',
          );
          return;
        case 'delete':
          await firstValueFrom(this.fiscal.deleteVendorSupportDocument(doc.id));
          this.detailOpen.set(false);
          this.toast.success('Documento soporte eliminado');
          break;
        case 'post-entry': {
          // Aprobar o anular de nuevo solo registra los asientos que falten.
          await firstValueFrom(
            this.fiscal.runVendorSupportDocumentAction(
              doc.id,
              doc.status === 'void' ? 'void' : 'approve',
            ),
          );
          const current = await firstValueFrom(
            this.fiscal.getVendorSupportDocument(doc.id),
          );
          if (this.selected()?.id === doc.id) this.selected.set(current);
          // Si el reverso de un anulado no entra, el servidor responde con error.
          const posted =
            current.status === 'void' ||
            (current.approved_journal_entry_id &&
              (current.status !== 'paid' || current.paid_journal_entry_id));
          if (posted) {
            this.toast.success('Documento soporte contabilizado');
          } else {
            this.toast.warning(
              'Revisa que la contabilidad de Vendix esté activa y tenga sus cuentas configuradas.',
              'No se pudo contabilizar',
            );
          }
          break;
        }
        default: {
          const result = await firstValueFrom(
            this.fiscal.runVendorSupportDocumentAction(doc.id, action),
          );
          await this.announce(action, doc.id, result);
        }
      }
      this.refreshAfterChange();
    } catch (error) {
      this.toast.error((await parseApiErrorAsync(error)).userMessage, 'Error');
      // Pudo cambiar en otra pestaña: se muestra el estado real.
      if (action !== 'pdf' && action !== 'attachment') {
        this.refreshAfterChange();
        await this.refreshDetail(doc.id);
      }
    } finally {
      this.busy.set(null);
    }
  }

  /** Un documento que la DIAN no ha aceptado no tiene notas de ajuste. */
  private async loadAdjustments(doc: VendorSupportDocument): Promise<void> {
    if (!['accepted', 'accepted_test'].includes(doc.fiscal_outcome)) {
      this.adjustments.set(null);
      return;
    }
    try {
      const current = await firstValueFrom(
        this.fiscal.getVendorSupportAdjustments(doc.id),
      );
      if (this.selected()?.id === doc.id) this.adjustments.set(current);
    } catch (error) {
      this.toast.error((await parseApiErrorAsync(error)).userMessage, 'Error');
    }
  }

  async runNote(
    action: VendorSupportNoteAction,
    note: VendorSupportAdjustmentNote,
    doc: VendorSupportDocument,
  ): Promise<void> {
    if (this.busy() || this.retryingId()) return;
    this.busy.set(action);
    this.busyNote.set(note.id);
    try {
      if (action === 'note-pdf') {
        downloadBlob(
          await firstValueFrom(
            this.fiscal.downloadVendorSupportAdjustmentPdf(doc.id, note.id),
          ),
          `${note.document_number}.pdf`,
        );
        return;
      }
      if (action === 'discard-note' && !(await this.confirmDiscard(note))) {
        return;
      }
      const current = await firstValueFrom(
        this.fiscal.runVendorSupportAdjustmentAction(
          doc.id,
          note.id,
          NOTE_ENDPOINTS[action],
        ),
      );
      const updated = current.notes.find((own) => own.id === note.id);
      if (action === 'confirm') {
        this.announceNote(updated);
      } else if (action === 'post-note' && updated?.entry_missing) {
        this.toast.warning('Falta registrarla en la contabilidad.');
      } else {
        this.toast.success(
          action === 'discard-note'
            ? 'Nota de ajuste descartada'
            : 'Nota de ajuste contabilizada',
        );
      }
      this.refreshAfterChange();
      await this.refreshDetail(doc.id);
    } catch (error) {
      this.toast.error((await parseApiErrorAsync(error)).userMessage, 'Error');
      if (action !== 'note-pdf') await this.refreshDetail(doc.id);
    } finally {
      this.busy.set(null);
      this.busyNote.set(null);
    }
  }

  private confirmDiscard(note: VendorSupportAdjustmentNote): Promise<boolean> {
    return this.dialog.confirm({
      title: 'Descartar nota de ajuste',
      message: `Se descartará la nota ${note.document_number}. El documento soporte sigue igual y ese número no se vuelve a usar.`,
      confirmText: 'Descartar',
      confirmVariant: 'danger',
    });
  }

  /** La DIAN ya respondió por la nota: se muestra cómo quedó todo. */
  async onAdjusted(current: VendorSupportAdjustments): Promise<void> {
    this.announceNote(current.notes.at(-1));
    this.refreshAfterChange();
    const doc = this.selected();
    if (doc) await this.refreshDetail(doc.id);
  }

  private announceNote(note: VendorSupportAdjustmentNote | undefined): void {
    switch (note?.outcome) {
      case 'accepted': {
        const accepted =
          note.type === 'void'
            ? 'La DIAN aceptó la nota y el documento soporte quedó anulado'
            : 'La DIAN aceptó la nota de ajuste';
        if (note.entry_missing) {
          this.toast.warning(
            `${accepted}. En unos minutos abre el documento y toca «Contabilizar».`,
            'Falta registrarla en la contabilidad',
          );
        } else {
          this.toast.success(accepted);
        }
        return;
      }
      case 'accepted_test':
        this.toast.success('La DIAN aceptó la prueba en Sandbox');
        return;
      case 'rejected':
        this.toast.error(
          plainReason(note.error_message) || 'Revisa el motivo.',
          'La DIAN rechazó la nota',
        );
        return;
      case 'failed':
        this.toast.error(
          plainReason(note.error_message) || 'Intenta de nuevo.',
          'No se envió a la DIAN',
        );
        return;
      case 'uncertain':
        this.toast.warning(
          'La DIAN no confirmó el resultado. Toca «Confirmar con la DIAN» en unos minutos.',
        );
        return;
      default:
        this.toast.info('La nota de ajuste se está enviando a la DIAN');
    }
  }

  async refreshDetail(id: number): Promise<void> {
    if (!this.detailOpen() || this.selected()?.id !== id) return;
    try {
      const current = await firstValueFrom(
        this.fiscal.getVendorSupportDocument(id),
      );
      if (this.selected()?.id !== id) return;
      this.selected.set(current);
      await this.loadAdjustments(current);
    } catch {
      // El aviso del error ya salió; la lista muestra el estado real.
    }
  }

  private async confirmed(
    action: VendorSupportDetailAction,
    doc: VendorSupportDocument,
  ): Promise<boolean> {
    if (action === 'delete') {
      return this.dialog.confirm({
        title: 'Eliminar documento soporte',
        message: `Se eliminará la compra ${doc.invoice_number} de ${doc.vendor_name}.`,
        confirmText: 'Eliminar',
        confirmVariant: 'danger',
      });
    }
    if (action === 'void') {
      // Se lee de nuevo: la declaración pudo aprobarse con la lista ya abierta.
      const current = await firstValueFrom(
        this.fiscal.getVendorSupportDocument(doc.id),
      );
      return this.dialog.confirm({
        title: 'Anular documento soporte',
        message: `Se anulará la compra ${doc.invoice_number} de ${doc.vendor_name} y se ${current.status === 'paid' ? 'reversarán su compra y su pago en la contabilidad' : 'reversará su asiento contable'}.${closedDeclarationsWarning(current.closed_declarations)}`,
        confirmText: 'Anular',
        confirmVariant: 'danger',
      });
    }
    if (action === 'mark-paid' && doc.fiscal_outcome === 'accepted') {
      // Se lee de nuevo: si la DIAN acepta esa nota después, se pagó de más.
      const { notes } = await firstValueFrom(
        this.fiscal.getVendorSupportAdjustments(doc.id),
      );
      const open = notes.find((note) =>
        ['in_progress', 'uncertain'].includes(note.outcome),
      );
      if (!open) return true;
      return this.dialog.confirm({
        title: 'Marcar como pagado',
        message: `La nota de ajuste ${open.document_number} todavía no tiene respuesta de la DIAN. Si la acepta después del pago, el proveedor tendrá que devolver ese valor.`,
        confirmText: 'Marcar pagado',
      });
    }
    if (action === 'transmit') {
      return this.confirmSend(`${doc.invoice_number} de ${doc.vendor_name}`);
    }
    if (action === 'approve') {
      const settings = this.config()?.settings;
      // Sin configuración cargada se pregunta: podría enviarse solo.
      if (!settings || (settings.is_enabled && settings.auto_transmit)) {
        return this.confirmSend(
          `${doc.invoice_number} de ${doc.vendor_name}`,
          true,
        );
      }
    }
    return true;
  }

  /** Lo que la DIAN acepta en producción solo cambia con una nota de ajuste. */
  private confirmSend(purchase: string, approving = false): Promise<boolean> {
    const sandbox = this.config()?.settings.environment === 'test';
    return this.dialog.confirm({
      title: approving ? 'Aprobar y enviar a la DIAN' : 'Enviar a la DIAN',
      message: `Se ${approving ? 'aprobará y ' : ''}enviará la compra ${purchase}. ${
        sandbox
          ? 'Es una prueba en Sandbox, sin validez fiscal.'
          : 'Si la DIAN la acepta, solo se podrá anular o corregir con una nota de ajuste.'
      }`,
      confirmText: approving ? 'Aprobar y enviar' : 'Enviar',
    });
  }

  /** Cuenta qué pasó, con el estado que quedó guardado. */
  private async announce(
    action: 'approve' | 'mark-paid' | 'void' | 'transmit',
    id: number,
    result: unknown,
  ): Promise<void> {
    const skipped = (result as { skipped?: boolean; reason?: string } | null)
      ?.skipped
      ? (result as { reason?: string }).reason
      : null;
    const doc = await firstValueFrom(this.fiscal.getVendorSupportDocument(id));
    if (this.selected()?.id === id) {
      this.selected.set(doc);
      void this.loadAdjustments(doc);
    }

    if (action === 'mark-paid') {
      this.toast.success('Documento soporte marcado como pagado');
      return;
    }
    if (action === 'void') {
      this.toast.success('Documento soporte anulado');
      return;
    }
    const send_error = (result as { send_error?: string | null } | null)
      ?.send_error;
    if (action === 'approve' && send_error) {
      this.toast.warning(send_error, 'Quedó aprobado, pero no se envió');
      return;
    }
    if (skipped && SKIPPED_SEND_LABELS[skipped]) {
      this.toast.warning(SKIPPED_SEND_LABELS[skipped]);
      return;
    }
    this.announceOutcome(
      doc.fiscal_outcome,
      plainReason(doc.fiscal_transmission?.error_message),
    );
  }

  private announceOutcome(
    outcome: VendorSupportFiscalOutcome | undefined,
    reason?: string | null,
  ): void {
    switch (outcome) {
      case 'none':
        this.toast.success('Documento soporte aprobado');
        return;
      case 'accepted':
        this.toast.success('La DIAN aceptó el documento soporte');
        return;
      case 'accepted_test':
        this.toast.success('La DIAN aceptó la prueba en Sandbox');
        return;
      case 'rejected':
        this.toast.error(reason || 'Revisa el motivo.', 'La DIAN lo rechazó');
        return;
      case 'failed':
        this.toast.error(reason || 'Intenta de nuevo.', 'No se envió a la DIAN');
        return;
      case 'uncertain':
        this.toast.warning(
          'La DIAN no confirmó el resultado. Vuelve a enviarlo en unos minutos.',
        );
        return;
      default:
        this.toast.info('El documento se está enviando a la DIAN');
    }
  }

  private refreshAfterChange(): void {
    this.loadDocuments();
    this.loadTransmissions();
    this.loadStats();
  }

  /** Solo refresca los contadores: no pisa lo que se esté editando abajo. */
  private loadStats(): void {
    this.fiscal
      .getVendorSupportFiscalConfig()
      .pipe(
        catchError(() => of(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((config) => config && this.config.set(config));
  }

  private money(value: unknown): string {
    return value == null ? '—' : this.currency.format(Number(value));
  }

  private dateTime(value: unknown): string {
    return value
      ? formatPanelDateTime(String(value), 'America/Bogota')
      : '—';
  }

  private reason(item: VendorSupportFiscalTransmission): string | null {
    return ['rejected', 'failed', 'uncertain'].includes(item.fiscal_outcome ?? '')
      ? plainReason(item.error_message)
      : null;
  }

  loadConfig(): void {
    this.loadingConfig.set(true);
    this.fiscal
      .getVendorSupportFiscalConfig()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (config) => {
          this.config.set(config);
          this.applyConfigToForm(config);
          this.loadingConfig.set(false);
        },
        error: () => {
          this.toast.error(
            'No se pudo cargar la configuración de documento soporte',
            'Error',
          );
          this.loadingConfig.set(false);
        },
      });
  }

  loadTransmissions(): void {
    this.loadingTransmissions.set(true);
    const pagination = this.pagination();
    this.fiscal
      .listVendorSupportTransmissions({
        page: pagination.page,
        limit: pagination.limit,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.transmissions.set(res.data ?? []);
          this.pagination.update((p) => ({
            ...p,
            total: res.meta?.total ?? 0,
            totalPages: res.meta?.totalPages ?? 0,
          }));
          this.loadingTransmissions.set(false);
        },
        error: () => {
          this.toast.error(
            'No se pudo cargar el registro de documento soporte',
            'Error',
          );
          this.loadingTransmissions.set(false);
        },
      });
  }

  onSave(): void {
    if (this.saving()) return;
    const value = this.form.getRawValue();
    const dto: PatchVendorSupportFiscalConfigDto = {
      is_enabled: value.is_enabled,
      auto_transmit: value.auto_transmit,
      environment: value.environment,
    };
    const resolutionId = parseOptionalId(value.invoice_resolution_id);
    if (resolutionId) dto.invoice_resolution_id = resolutionId;

    this.saving.set(true);
    this.fiscal
      .patchVendorSupportFiscalConfig(dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (config) => {
          this.config.set(config);
          this.applyConfigToForm(config);
          this.saving.set(false);
          this.toast.success(
            'Configuración de documento soporte guardada',
            'Plataforma',
          );
          this.loadTransmissions();
        },
        error: (err: { error?: { message?: string } }) => {
          this.saving.set(false);
          this.toast.error(
            err?.error?.message ?? 'No se pudo guardar la configuración',
            'Error',
          );
        },
      });
  }

  async onRetry(row: VendorSupportFiscalTransmission): Promise<void> {
    if (!this.canRetry(row) || this.retryingId() || this.busy()) return;
    this.retryingId.set(row.id);
    const doc = row.vendor_support_document;
    const confirmed = await this.confirmSend(
      doc ? `${doc.invoice_number} de ${doc.vendor_name}` : row.document_number,
    );
    if (!confirmed) {
      this.retryingId.set(null);
      return;
    }
    this.fiscal
      .retryVendorSupportTransmission(row.id)
      .pipe(
        switchMap((result) =>
          this.announce('transmit', row.source_id, result),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () => {
          this.retryingId.set(null);
          this.refreshAfterChange();
        },
        error: async (error: unknown) => {
          this.retryingId.set(null);
          this.toast.error(
            (await parseApiErrorAsync(error)).userMessage,
            'Error',
          );
          this.refreshAfterChange();
        },
      });
  }

  canRetry(row: VendorSupportFiscalTransmission): boolean {
    return ['rejected', 'failed', 'uncertain'].includes(row.fiscal_outcome ?? '');
  }

  changePage(page: number): void {
    this.pagination.update((p) => ({ ...p, page }));
    this.loadTransmissions();
  }

  private applyConfigToForm(config: VendorSupportFiscalConfig): void {
    const settings = config.settings;
    this.form.patchValue(
      {
        is_enabled: settings.is_enabled,
        auto_transmit: settings.auto_transmit,
        environment: settings.environment,
        invoice_resolution_id: settings.invoice_resolution_id
          ? String(settings.invoice_resolution_id)
          : null,
      },
      { emitEvent: false },
    );
    this.isEnabled.set(settings.is_enabled);
    this.selectedEnvironment.set(settings.environment);
  }
}
