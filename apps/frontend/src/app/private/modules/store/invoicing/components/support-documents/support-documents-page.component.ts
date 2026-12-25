import { Component, inject, signal, viewChild } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { toSignal } from '@angular/core/rxjs-interop';

import { SupportDocumentListComponent } from './support-document-list.component';
import { SupportDocumentCreateComponent } from './support-document-create.component';
import { SupportDocumentDetailComponent } from './support-document-detail.component';
import { InvoicingNotConfiguredComponent } from '../invoicing-not-configured/invoicing-not-configured.component';
import { SaveRequirementsModalComponent } from '../../../../../../shared/components/index';
import { FiscalRequirementsService } from '../../../../../../shared/services/fiscal-requirements.service';
import {
  selectDianConfigsLoading,
  selectSupportDocumentDianConfigStatus,
  type DianConfigGateStatus,
  type DianGateReason,
} from '../../state/selectors/invoicing.selectors';
import { loadDianConfigs } from '../../state/actions/invoicing.actions';
import type {
  SupportDocumentAdjustmentSource,
  SupportDocumentDetail,
  SupportDocumentRow,
} from '../../interfaces/support-document.interface';
import type { Invoice } from '../../interfaces/invoice.interface';

/**
 * Página "Documentos soporte" (QUI-682).
 *
 * Une el listado y el form de creación. La pestaña es visible aunque el
 * tenant no tenga `support_document` configurado (decision documentada en
 * `docs/plans/qui-308-scope-report.md` D.1): cuando se intente crear, se abre
 * `InvoicingNotConfiguredComponent` con CTA al wizard de configuración.
 *
 * Detalle, consulta DIAN, nota de ajuste y anulación: QUI-683. La fila abre
 * `SupportDocumentDetailComponent`; su «Nota de ajuste» abre este mismo form de
 * creación prellenado con el original aceptado.
 */
@Component({
  selector: 'app-support-documents-page',
  standalone: true,
  imports: [
    SupportDocumentListComponent,
    SupportDocumentCreateComponent,
    SupportDocumentDetailComponent,
    InvoicingNotConfiguredComponent,
    SaveRequirementsModalComponent,
  ],
  template: `
    <div class="w-full">
      <app-support-document-list
        #listRef
        (create)="openCreateModal()"
        (view)="viewDocument($event)"
      ></app-support-document-list>

      @defer (when isCreateModalOpen()) {
        <app-support-document-create
          [(isOpen)]="isCreateModalOpen"
          [adjustmentOf]="adjustmentOf()"
          [editing]="editing()"
          (created)="onCreated($event)"
        ></app-support-document-create>
      }

      @defer (when isDetailModalOpen()) {
        <app-support-document-detail
          [(isOpen)]="isDetailModalOpen"
          [documentId]="detailDocumentId()"
          (adjust)="openAdjustmentNote($event)"
          (edit)="openEdit($event)"
          (openRelated)="openDocumentById($event)"
          (changed)="reloadList()"
        ></app-support-document-detail>
      }

      @defer (when isNotConfiguredModalOpen()) {
        <app-invoicing-not-configured
          [(isOpen)]="isNotConfiguredModalOpen"
          [reason]="notConfiguredReason()"
        ></app-invoicing-not-configured>
      }

      <!-- Prevalidación operativa (requisitos fiscales compartidos). -->
      <app-save-requirements-modal
        [(isOpen)]="fiscalReq.isOpen"
        [requirements]="fiscalReq.requirements()"
        (action)="fiscalReq.handleAction($event)"
      />
    </div>
  `,
})
export class SupportDocumentsPageComponent {
  private store = inject(Store);
  private route = inject(ActivatedRoute);
  private router = inject(Router);

  /** Modal compartido de requisitos fiscales (accedido desde el template). */
  readonly fiscalReq = inject(FiscalRequirementsService);

  /** Referencia al listado para poder re-disparar la carga tras una creación. */
  readonly listRef = viewChild<SupportDocumentListComponent>('listRef');

  // Estado de los modales
  readonly isCreateModalOpen = signal(false);
  readonly isNotConfiguredModalOpen = signal(false);
  readonly isDetailModalOpen = signal(false);
  readonly detailDocumentId = signal<number | null>(null);
  /** Original aceptado que la próxima creación corrige (null = documento nuevo). */
  readonly adjustmentOf = signal<SupportDocumentAdjustmentSource | null>(null);
  /** Borrador a editar o rechazado a corregir. */
  readonly editing = signal<SupportDocumentDetail | null>(null);
  readonly notConfiguredReason = signal<DianGateReason>('missing');

  // Gate DIAN — la configuración de TIPO `support_document`: la habilitación
  // de facturación de venta no habilita el documento soporte. Si no está
  // lista, abrimos el modal con CTA al wizard.
  readonly dianStatus = toSignal(
    this.store.select(selectSupportDocumentDianConfigStatus),
    {
      initialValue: {
        configured: false,
        reason: null,
        default: null,
      } as DianConfigGateStatus,
    },
  );
  readonly dianConfigsLoading = toSignal(
    this.store.select(selectDianConfigsLoading),
    { initialValue: false },
  );

  constructor() {
    // Necesario para el deep-link directo a `/admin/invoicing/support-documents`
    // sin pasar por la pestaña de facturas: si nadie despacha la carga, el
    // `selectSupportDocumentDianConfigStatus` queda en su `initialValue` (no configurado) y
    // el gate abre el modal "missing" al primer clic en "Nuevo".
    this.store.dispatch(loadDianConfigs());

    this.openDeepLinkedDocument();
  }

  /** Abre otro documento en el mismo modal (nota de ajuste u original). */
  openDocumentById(id: number): void {
    this.detailDocumentId.set(id);
    this.isDetailModalOpen.set(true);
  }

  /**
   * `?document=<id>` (p. ej. desde la OC): abre el detalle una sola vez y limpia
   * el parámetro por el Router —no con `replaceState`, que no actualiza
   * `ActivatedRoute`— para que recargar la página no lo reabra.
   */
  private openDeepLinkedDocument(): void {
    const raw = this.route.snapshot.queryParamMap.get('document');
    if (raw == null) return;
    const id = Number(raw);
    if (Number.isInteger(id) && id > 0) this.openDocumentById(id);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { document: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  openCreateModal(): void {
    this.openCreate(null);
  }

  viewDocument(row: SupportDocumentRow): void {
    this.detailDocumentId.set(row.id);
    this.isDetailModalOpen.set(true);
  }

  /**
   * «Nota de ajuste» desde el detalle: un documento soporte aceptado no se
   * anula, se corrige. Abre la creación con el original y su proveedor
   * prellenados, pasando por el mismo gate DIAN que «Nuevo».
   */
  openAdjustmentNote(original: SupportDocumentAdjustmentSource): void {
    this.openCreate(original);
  }

  openEdit(document: SupportDocumentDetail): void {
    this.adjustmentOf.set(null);
    this.editing.set(document);
    this.isCreateModalOpen.set(true);
  }

  private openCreate(original: SupportDocumentAdjustmentSource | null): void {
    if (this.dianConfigsLoading()) return;

    const status = this.dianStatus();
    if (!status.configured) {
      this.notConfiguredReason.set(status.reason ?? 'missing');
      this.isNotConfiguredModalOpen.set(true);
      return;
    }
    this.adjustmentOf.set(original);
    this.editing.set(null);
    this.isCreateModalOpen.set(true);
  }

  onCreated(document: Invoice | SupportDocumentRow): void {
    // Tras un create exitoso, el form ya emite el documento por `created` y se
    // cierra. El listado debe re-cargar para mostrar la nueva fila.
    this.reloadList();
    // Lo corregido se revisa y se reenvía desde el detalle.
    if (this.editing()) this.openDocumentById(document.id);
  }

  reloadList(): void {
    this.listRef()?.load();
  }
}