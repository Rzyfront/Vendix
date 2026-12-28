import { Component, computed, inject } from '@angular/core';
import { NavigationEnd, Router, RouterModule, ActivatedRoute } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { filter, map } from 'rxjs/operators';

import {
  StickyHeaderActionButton,
  StickyHeaderComponent,
} from '../../../../shared/components/index';
import type { FiscalNoticeFamily } from '../../../../shared/components/fiscal-module-notice/fiscal-module-notice.component';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { OrgFiscalPlanNoticeComponent } from '../shared/components/org-fiscal-plan-notice.component';
import { OrgFiscalSetupNoticeComponent } from '../shared/components/org-fiscal-setup-notice.component';

export type OrgInvoicingSection =
  | 'invoices'
  | 'notes'
  | 'support-documents'
  | 'received-documents'
  | 'resolutions'
  | 'establishments'
  | 'dian-config';

/**
 * Shell of the organization invoicing module (F6-R4, F6-R6, F6-R11).
 *
 * Tabs: Facturas, Notas, Documentos soporte, Buzón de facturas, Resoluciones,
 * Establecimientos (organization NIT only) and DIAN. Switching tabs keeps ONLY `store_id` in the query string (no
 * foreign params dragged along). The plan notice under the header is evaluated
 * with the store read from `store_id` (null = «Todos (consolidado)»); child
 * pages write `store_id` to the URL when their selector changes.
 */
@Component({
  selector: 'vendix-org-invoicing',
  standalone: true,
  imports: [
    RouterModule,
    StickyHeaderComponent,
    OrgFiscalPlanNoticeComponent,
    OrgFiscalSetupNoticeComponent,
  ],
  template: `
    <div class="w-full">
      <app-sticky-header
        title="Facturación"
        subtitle="Facturas, notas, documentos soporte, resoluciones y configuración DIAN"
        icon="receipt"
        variant="glass"
        badgeText="Fiscal"
        badgeColor="blue"
        [actions]="headerActions()"
        (actionClicked)="onHeaderAction($event)"
      />

      @if (showNotice()) {
        <div class="px-2 pt-2 md:px-4" data-testid="org-invoicing-notice">
          <app-org-fiscal-plan-notice
            [family]="noticeFamily()"
            [storeId]="storeId()"
            [includesDianEvents]="includesDianEvents()"
          />
          <!-- F4-R9: light setup band under the plan notice (F4-R13). -->
          <app-org-fiscal-setup-notice area="invoicing" [storeId]="storeId()" />
        </div>
      }

      <router-outlet />
    </div>
  `,
})
export class OrgInvoicingComponent {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly auth = inject(AuthFacade);

  private readonly currentUrl = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects),
    ),
    { initialValue: this.router.url },
  );

  /** Store chosen in the page selector (`store_id`); null = consolidated. */
  readonly storeId = toSignal(
    this.route.queryParamMap.pipe(
      map((params) => {
        const id = Number(params.get('store_id'));
        return Number.isSafeInteger(id) && id > 0 ? id : null;
      }),
    ),
    { initialValue: null as number | null },
  );

  readonly activeSection = computed<OrgInvoicingSection>(() => {
    const url = this.currentUrl().split('?')[0];
    if (url.includes('/support-documents')) return 'support-documents';
    if (url.includes('/notes')) return 'notes';
    if (url.includes('/received-documents')) return 'received-documents';
    if (url.includes('/resolutions')) return 'resolutions';
    if (url.includes('/establishments')) return 'establishments';
    if (url.includes('/dian-config')) return 'dian-config';
    return 'invoices';
  });

  readonly noticeFamily = computed<FiscalNoticeFamily>(() =>
    this.activeSection() === 'support-documents' ? 'support_document' : 'invoicing',
  );

  /**
   * F4-R5 / Q46: accepting/rejecting issued documents before the DIAN also
   * needs the plan. Every invoicing section says so, except Documentos soporte.
   */
  readonly includesDianEvents = computed(() => this.activeSection() !== 'support-documents');

  /** Under STORE the page selector always picks a store; wait for it. */
  readonly showNotice = computed(
    () => !(this.auth.fiscalScope() === 'STORE' && this.storeId() === null),
  );

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    const active = this.activeSection();
    const tab = (
      id: OrgInvoicingSection,
      label: string,
      icon: string,
    ): StickyHeaderActionButton => ({
      id,
      label,
      icon,
      variant: active === id ? 'primary' : 'outline',
    });
    return [
      tab('invoices', 'Facturas', 'receipt'),
      tab('notes', 'Notas', 'file-minus'),
      tab('support-documents', 'Documentos soporte', 'file-text'),
      tab('received-documents', 'Buzón de facturas', 'inbox'),
      tab('resolutions', 'Resoluciones', 'hash'),
      // QUI-1451: solo con un NIT para toda la organización.
      ...(this.auth.fiscalScope() === 'ORGANIZATION'
        ? [tab('establishments', 'Establecimientos', 'store')]
        : []),
      tab('dian-config', 'DIAN', 'settings'),
    ];
  });

  onHeaderAction(actionId: string): void {
    const storeId = this.storeId();
    void this.router.navigate([actionId], {
      relativeTo: this.route,
      // Only the establishment travels between tabs; page, search and filters
      // belong to the tab being left.
      queryParams: storeId ? { store_id: storeId } : {},
    });
  }
}
