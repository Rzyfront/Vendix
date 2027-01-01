import { Component, DestroyRef, Injector, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { DispatchTicketPrintService } from '../../../dispatch-ticket/services/dispatch-ticket-print.service';
import { extractApiError } from '../../../../../../shared/utils/http-error.util';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { DispatchNotePrintService } from '../../services/dispatch-note-print.service';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';
import { ROUTE_DRIVER_PREVAILS_HINT } from '../../utils/dispatch-shipping.util';
import {
  canCloseWithoutCollection,
  CLOSE_ERROR,
  CLOSE_LABEL,
  CLOSE_MESSAGE,
  CLOSE_SUCCESS,
  COLLECT_AND_CLOSE_ERROR,
  COLLECT_AND_CLOSE_SUCCESS,
} from '../../utils/dispatch-collection.util';
import { DispatchNoteDetailComponent } from '../../components/dispatch-note-detail/dispatch-note-detail.component';
import { DispatchNotePdfViewerComponent } from '../../components/dispatch-note-pdf-viewer/dispatch-note-pdf-viewer.component';
import {
  DeliverModalComponent,
  DeliverDispatchNotePayload,
} from '../../components/deliver-modal/deliver-modal.component';
import { CourierNameModalComponent } from '../../../orders/components/courier-name-modal/courier-name-modal.component';
import { AssignRouteModalComponent } from '../../components/assign-route-modal/assign-route-modal.component';
import { VoidModalComponent } from '../../components/void-modal/void-modal.component';
import { ReplacementDestinationModalComponent } from '../../components/replacement-destination-modal/replacement-destination-modal.component';
import { InvoiceModalComponent } from '../../components/invoice-modal/invoice-modal.component';
import {
  DispatchNoteSerialsModalComponent,
  DispatchNoteSerialLine,
} from '../../components/dispatch-note-serials-modal/dispatch-note-serials-modal.component';
import {
  DispatchNote,
  ConfirmDispatchNoteItemSerialsDto,
  ReplacementDestination,
} from '../../interfaces/dispatch-note.interface';
import { voidBlockedMessage } from '../../utils/receipt-in-progress.util';
import { isActiveRouteStop } from '../../utils/active-route-stop.util';
import { tap } from 'rxjs';
import { finishInBackground } from '../../../../../../core/utils/finish-in-background.util';

@Component({
  selector: 'app-dispatch-note-detail-page',
  standalone: true,
  imports: [
    DispatchNoteDetailComponent,
    DispatchNotePdfViewerComponent,
    DeliverModalComponent,
    CourierNameModalComponent,
    AssignRouteModalComponent,
    VoidModalComponent,
    ReplacementDestinationModalComponent,
    InvoiceModalComponent,
    DispatchNoteSerialsModalComponent,
  ],
  template: `
    <div class="min-h-screen" style="background-color: var(--color-background)">
      <!-- Loading State -->
      @if (is_loading()) {
        <div class="p-8 text-center">
          <div class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
          <p class="mt-2 text-text-secondary">Cargando remisión...</p>
        </div>
      }

      <!-- Detail Component -->
      @if (!is_loading() && dispatch_note()) {
        <app-dispatch-note-detail
          [dispatch_note]="dispatch_note()!"
          (confirmAction)="handleConfirm($event)"
          (deliverAction)="openDeliverModal($event)"
          (assignRouteAction)="openAssignRouteModal($event)"
          (voidAction)="openVoidModal($event)"
          (invoiceAction)="openInvoiceModal($event)"
          (printAction)="handlePrint($event)"
          (addressSaved)="onAddressSaved()"
          (editCourierAction)="openCourierModal()"
          (createReplacementAction)="handleCreateReplacement($event)"
          (openDispatchNoteAction)="openDispatchNote($event)"
        ></app-dispatch-note-detail>
      }

      <!-- Not Found State -->
      @if (!is_loading() && !dispatch_note()) {
        <div class="p-8 text-center">
          <p class="text-text-secondary">No se encontró la remisión.</p>
        </div>
      }

      <!-- Lifecycle Modals -->
      @if (dispatch_note()) {
        <app-deliver-modal
          [isOpen]="showDeliverModal()"
          (isOpenChange)="showDeliverModal.set($event)"
          [dispatchNote]="dispatch_note()!"
          (delivered)="handleDeliver($event)"
        ></app-deliver-modal>

        <app-assign-route-modal
          [isOpen]="showAssignModal()"
          (isOpenChange)="showAssignModal.set($event)"
          [dispatchNote]="dispatch_note()!"
          (assigned)="onRouteAssigned()"
        ></app-assign-route-modal>

        @if (dispatch_note()!.return_replacement; as rr) {
          <app-replacement-destination-modal
            [isOpen]="showReplacementModal()"
            (isOpenChange)="showReplacementModal.set($event)"
            [replacement]="rr"
            [loading]="creatingReplacement()"
            (confirmed)="onReplacementDestination($event)"
          ></app-replacement-destination-modal>
        }

        <app-void-modal
          [isOpen]="showVoidModal()"
          (isOpenChange)="showVoidModal.set($event)"
          [dispatchNote]="dispatch_note()!"
          (voided)="handleVoid($event)"
        ></app-void-modal>

        <app-invoice-modal
          [isOpen]="showInvoiceModal()"
          (isOpenChange)="showInvoiceModal.set($event)"
          [dispatchNote]="dispatch_note()!"
          (invoiced)="handleInvoice()"
        ></app-invoice-modal>
      }

      <!-- QUI-1023: corregir el domiciliario de una remisión entregada -->
      @if (dispatch_note(); as dn) {
        <app-courier-name-modal
          [isOpen]="showCourierModal()"
          (isOpenChange)="showCourierModal.set($event)"
          [required]="false"
          [initialName]="dn.courier_name ?? ''"
          title="Editar domiciliario"
          confirmLabel="Guardar"
          [savesName]="false"
          [hint]="courierHint()"
          (confirmed)="handleCourierUpdate($event)"
        ></app-courier-name-modal>
      }

      <!-- Serial Selection Modal (QUI-431) -->
      <app-dispatch-note-serials-modal
        [(isOpen)]="showSerialsModal"
        [items]="serialLines()"
        [hint]="serialsHint()"
        (confirmed)="onSerialsConfirmed($event)"
      ></app-dispatch-note-serials-modal>

      <!-- PDF Viewer -->
      @if (showPdfViewer() && pdfNoteId()) {
        <app-dispatch-note-pdf-viewer
          [dispatchNoteId]="pdfNoteId()!"
          (close)="showPdfViewer.set(false)"
        ></app-dispatch-note-pdf-viewer>
      }
    </div>
  `,
})
export class DispatchNoteDetailPageComponent {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private dispatchNotesService = inject(DispatchNotesService);
  private toastService = inject(ToastService);
  private dialogService = inject(DialogService);
  private notePrint = inject(DispatchNotePrintService);
  private readonly ticketPrint = inject(DispatchTicketPrintService);
  private destroyRef = inject(DestroyRef);
  private injector = inject(Injector);
  private destroyed = false;

  dispatch_note = signal<DispatchNote | null>(null);
  is_loading = signal(false);
  showDeliverModal = signal(false);
  /** QUI-1023: modal para corregir el domiciliario. */
  showCourierModal = signal(false);

  /** Con ruta, el tiquete (#1572) y los reportes (ADR-01) muestran al conductor de la ruta. */
  readonly courierHint = computed<string>(() => {
    const stops = this.dispatch_note()?.dispatch_route_stops ?? [];
    return stops.some((s) => isActiveRouteStop(s) && !!s.route)
      ? ROUTE_DRIVER_PREVAILS_HINT
      : 'Déjalo vacío para borrar el nombre.';
  });
  showAssignModal = signal(false);
  showVoidModal = signal(false);
  showInvoiceModal = signal(false);
  showPdfViewer = signal(false);
  pdfNoteId = signal<number | null>(null);

  // QUI-431 — serial-selection modal state for confirming serialized notes.
  showSerialsModal = signal(false);
  serialLines = signal<DispatchNoteSerialLine[]>([]);
  readonly serialsHint = computed(() =>
    this.serialLines().some((line) => line.incoming)
      ? 'Esta compra incluye productos con número de serie. Escribe uno por cada unidad que recibes antes de confirmar.'
      : 'Esta remisión incluye productos serializados. Asigna a cada línea exactamente la cantidad de seriales despachados antes de confirmar.',
  );

  /** QUI-1127 fase 2: destination picker of «Enviar reposición». */
  showReplacementModal = signal(false);
  creatingReplacement = signal(false);

  constructor() {
    this.destroyRef.onDestroy(() => (this.destroyed = true));
    // Follow the route param, not just the snapshot: opening another remisión
    // of the chain (or «Atrás» in the browser) reuses this component.
    this.route.paramMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const id = Number(params.get('id'));
        if (id && id !== this.dispatch_note()?.id) this.loadDispatchNote(id);
      });
  }

  loadDispatchNote(id: number): void {
    this.is_loading.set(true);
    this.dispatchNotesService.getDispatchNote(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (dn) => {
          this.dispatch_note.set(dn);
          this.is_loading.set(false);
        },
        error: () => {
          this.toastService.error('Error al cargar la remisión');
          this.is_loading.set(false);
        },
      });
  }

  /**
   * QUI-1127 fase 2 (Rafael, 7-dic) — «Enviar reposición» asks WHERE the
   * replacement goes (annexed to the original order by default, a new sales
   * order, or a standalone $0 remisión).
   */
  handleCreateReplacement(dn: DispatchNote): void {
    if (!dn.return_replacement?.can_create) return;
    this.showReplacementModal.set(true);
  }

  onReplacementDestination(destination: ReplacementDestination): void {
    const dn = this.dispatch_note();
    if (!dn?.return_replacement?.can_create || this.creatingReplacement()) return;
    this.creatingReplacement.set(true);

    this.dispatchNotesService.createReplacement(dn.id, destination)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.creatingReplacement.set(false);
          this.showReplacementModal.set(false);
          if (result.replacement) {
            const annex = result.order ? ` Quedó anexada a la orden ${result.order.order_number}.` : '';
            this.toastService.success(
              `Reposición ${result.replacement.dispatch_number} creada.${annex} Confírmela y asígnela a una ruta.`,
            );
            this.openDispatchNote(result.replacement.id);
          } else if (result.order) {
            this.toastService.success(
              result.free_of_charge
                ? `Orden ${result.order.order_number} creada con los productos en $0.`
                : `Orden ${result.order.order_number} creada: se cobra como una venta normal.`,
            );
            this.router.navigate(['/admin/orders', result.order.id]);
          }
        },
        error: (err: Error) => {
          this.creatingReplacement.set(false);
          this.toastService.error(
            extractApiError(err).message || 'Error al crear la reposición',
          );
        },
      });
  }

  /** Open another remisión of the chain (the `paramMap` subscription reloads it). */
  openDispatchNote(id: number): void {
    this.router.navigate(['/admin/orders/dispatch-notes', id]);
  }

  async handleConfirm(dn: DispatchNote): Promise<void> {
    // QUI-431 — if any line is serialized, collect serials via the modal
    // instead of the plain confirm dialog. The backend requires exactly
    // `dispatched_quantity` serials per serialized line (SERIAL_REQUIRED_001).
    const lines = this.buildSerialLines(dn);
    if (lines.length > 0) {
      this.serialLines.set(lines);
      this.showSerialsModal.set(true);
      return;
    }

    const confirmed = await this.dialogService.confirm({
      title: 'Confirmar Remisión',
      message: `Confirmar la remisión ${dn.dispatch_number}?`,
      confirmText: 'Confirmar',
      cancelText: 'Volver',
    });
    if (!confirmed) return;

    this._doConfirm(dn.id);
  }

  /** QUI-431 — modal emitted the assembled serials → confirm with item_serials. */
  onSerialsConfirmed(item_serials: ConfirmDispatchNoteItemSerialsDto[]): void {
    const dn = this.dispatch_note();
    if (!dn) return;
    this.showSerialsModal.set(false);
    this._doConfirm(dn.id, { item_serials });
  }

  /** Shared confirm call (with or without serials). */
  private _doConfirm(
    id: number,
    body?: { item_serials: ConfirmDispatchNoteItemSerialsDto[] },
  ): void {
    // Sin `takeUntilDestroyed`: salir de la pantalla no debe dejarla sin tiquete.
    this.dispatchNotesService.confirm(id, body)
      .subscribe({
        next: (confirmed) => {
          this.toastService.success('Remisión confirmada');
          void this.ticketPrint.printOnConfirm(confirmed);
          if (!this.destroyed) this.loadDispatchNote(id);
        },
        error: (err: Error) =>
          this.toastService.error(extractApiError(err).message || 'Error al confirmar la remisión'),
      });
  }

  /**
   * QUI-431 — Extract the serialized lines from a dispatch note. A line is
   * serialized when its included product has `requires_serial_numbers`.
   */
  private buildSerialLines(dn: DispatchNote): DispatchNoteSerialLine[] {
    return (dn.dispatch_note_items ?? [])
      .filter((item) => item.product?.requires_serial_numbers === true)
      .map((item) => ({
        dispatch_note_item_id: item.id,
        product_id: item.product_id,
        product_variant_id: item.product_variant_id ?? undefined,
        location_id: item.location_id ?? dn.dispatch_location_id ?? undefined,
        dispatched_quantity: item.serial_units ?? item.dispatched_quantity,
        product_name: item.product?.name ?? `Producto #${item.product_id}`,
        // Compra: los que están en bodega son de otras unidades.
        incoming: dn.subtype === 'purchase_receipt',
      }));
  }

  openDeliverModal(dn: DispatchNote): void {
    this.showDeliverModal.set(true);
  }

  openAssignRouteModal(dn: DispatchNote): void {
    this.showAssignModal.set(true);
  }

  /** The remisión was assigned to a route → reload so the detail reflects the
   *  new active route (chip + hidden "Asignar a ruta" action). */
  onRouteAssigned(): void {
    const dn = this.dispatch_note();
    if (dn) this.loadDispatchNote(dn.id);
  }

  openVoidModal(dn: DispatchNote): void {
    this.showVoidModal.set(true);
  }

  async openInvoiceModal(dn: DispatchNote): Promise<void> {
    if (canCloseWithoutCollection(dn)) {
      // Legacy sales-order remisión: nothing to collect, plain close.
      const confirmed = await this.dialogService.confirm({
        title: `${CLOSE_LABEL} ${dn.dispatch_number}`,
        message: CLOSE_MESSAGE,
        confirmText: CLOSE_LABEL,
        cancelText: 'Volver',
      });
      if (confirmed) this.handleInvoice();
      return;
    }
    this.showInvoiceModal.set(true);
  }

  handleDeliver(payload: DeliverDispatchNotePayload): void {
    const dn = this.dispatch_note();
    if (!dn) return;

    this.showDeliverModal.set(false);
    this.dispatchNotesService.deliver(dn.id, payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Remisión marcada como entregada');
          this.loadDispatchNote(dn.id);
        },
        error: () => this.toastService.error('Error al entregar la remisión'),
      });
  }

  openCourierModal(): void {
    this.showCourierModal.set(true);
  }

  /** QUI-1023: vacío → `null` (borra el domiciliario). */
  handleCourierUpdate(name: string): void {
    const dn = this.dispatch_note();
    if (!dn) return;

    this.showCourierModal.set(false);
    this.dispatchNotesService
      .updateCourier(dn.id, name.trim() || null)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Domiciliario actualizado');
          this.loadDispatchNote(dn.id);
        },
        error: (err) =>
          this.toastService.error(
            extractApiError(err).message || 'Error al actualizar el domiciliario',
          ),
      });
  }

  handleVoid(payload: { void_reason: string }): void {
    const dn = this.dispatch_note();
    if (!dn) return;

    this.showVoidModal.set(false);
    this.dispatchNotesService.void(dn.id, payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Remisión anulada');
          this.loadDispatchNote(dn.id);
        },
        error: (err) =>
          this.toastService.error(
            voidBlockedMessage(err) ?? 'Error al anular la remisión',
          ),
      });
  }

  handleInvoice(): void {
    const dn = this.dispatch_note();
    if (!dn) return;

    this.showInvoiceModal.set(false);
    const closeOnly = canCloseWithoutCollection(dn);
    const ticket = !closeOnly && dn.order_id ? this.injector.get(SaleTicketAutoPrintService) : null;
    const since = Date.now();
    this.dispatchNotesService.invoice(dn.id)
      .pipe(
        // El pago se registra en un evento posterior a la respuesta.
        // Sin `collects_balance`, otro equipo ya la había cobrado y sacó su ticket.
        tap({
          next: (note) => {
            if (note?.collects_balance) void ticket?.afterCharge(dn.order_id, { dispatch: false, awaitPayment: true });
          },
          error: (error: unknown) =>
            void ticket?.recoverCharge(error, dn.order_id, { dispatch: false, awaitPayment: true, since }),
        }),
        finishInBackground(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () => {
          this.toastService.success(closeOnly ? CLOSE_SUCCESS : COLLECT_AND_CLOSE_SUCCESS);
          this.loadDispatchNote(dn.id);
        },
        // QUI-893 B3: shows "Abre tu caja para registrar pagos." when blocked.
        error: (err) =>
          this.toastService.error(
            extractApiError(err).message || (closeOnly ? CLOSE_ERROR : COLLECT_AND_CLOSE_ERROR),
          ),
      });
  }

  /** Sale directo si puede; si no salió (sin impresora, plantilla en A4), el PDF de siempre. */
  async handlePrint(dn: DispatchNote): Promise<void> {
    if (await this.notePrint.printDirect(dn)) return;
    this.pdfNoteId.set(dn.id);
    this.showPdfViewer.set(true);
  }

  /**
   * The dispatch-note-detail child persisted a delivery address via its inline
   * `<app-dispatch-note-address-editor (saved)>` → refetch the remision so the
   * address snapshot, the "dirección de entrega" chip and the dispatch-block
   * banner all reflect the new state.
   */
  onAddressSaved(): void {
    const dn = this.dispatch_note();
    if (dn) this.loadDispatchNote(dn.id);
  }
}
