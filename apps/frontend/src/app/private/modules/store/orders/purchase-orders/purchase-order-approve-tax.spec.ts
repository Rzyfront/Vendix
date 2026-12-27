import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { Observable, of, throwError } from 'rxjs';

import { PurchaseOrderListComponent } from './components/purchase-order-list.component';
import { StorePurchaseOrderDetailComponent } from './pages/detail/purchase-order-detail.component';
import { PurchaseOrderPrintService } from './services/purchase-order-print.service';
import { OrgPurchaseOrderDetailComponent } from '../../../organization/purchase-orders/pages/detail/purchase-order-detail.component';
import { OrgPurchaseOrderCreateComponent } from '../../../organization/purchase-orders/pages/create/purchase-order-create.component';
import { OrgPurchaseOrdersService } from '../../../organization/purchase-orders/services/org-purchase-orders.service';
import { OrgInventoryService } from '../../../organization/inventory/services/org-inventory.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DispatchNotesService } from '../../dispatch-notes/services/dispatch-notes.service';
import { PurchaseOrdersService } from '../../inventory/services/purchase-orders.service';
import { SuppliersService } from '../../inventory/services/suppliers.service';
import { SupportDocumentService } from '../../invoicing/services/support-document.service';
import { WithholdingTaxService } from '../../withholding-tax/services/withholding-tax.service';
import { DialogService, ToastService } from '../../../../../shared/components/index';
import { PurchaseTaxConfirmService } from '../../../../../shared/components/purchase-tax-confirm-modal';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';

/**
 * Aprobar desde cada pantalla de Compras pasa por el freno del IVA: con
 * respuesta aprueba y recarga; cerrar sin responder deja la orden igual.
 */
describe('Compras — aprobar pasa por el IVA sin confirmar', () => {
  const empty = (over: Record<string, unknown> = {}): any =>
    new Proxy(over, {
      get: (t, k) => (k in t ? t[k as string] : () => of({ data: [] })),
    });

  let outcome: Observable<unknown>;
  let answered: boolean;
  let toast: Record<'success' | 'error' | 'warning' | 'info', jasmine.Spy>;
  let store: Record<string, jasmine.Spy>;
  let org: Record<string, jasmine.Spy>;
  let navigate: jasmine.Spy;

  beforeEach(() => {
    answered = false;
    toast = jasmine.createSpyObj('toast', ['success', 'error', 'warning', 'info']);
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    const saved = of({ data: { total_amount: 119, warning: null } });
    store = {
      getPurchaseOrders: jasmine.createSpy().and.returnValue(of({ data: [], meta: { total: 0 } })),
      getPurchaseOrderById: jasmine
        .createSpy()
        .and.returnValue(of({ data: { id: 7, status: 'draft', purchase_order_items: [] } })),
      confirmLineTaxes: jasmine.createSpy().and.returnValue(saved),
    };
    org = {
      findOne: jasmine.createSpy().and.returnValue(of({ data: { id: 7, status: 'draft', lines: [] } })),
      confirmLineTaxes: jasmine.createSpy().and.returnValue(saved),
      createApproveAndReceive: jasmine
        .createSpy()
        .and.callFake((_dto: unknown, _notes: unknown, approve: (id: number) => Observable<unknown>) => {
          approve(7).subscribe();
          return of({ data: { id: 7 } });
        }),
    };
    const lines = [{ line_id: 1, tax_rate: 19 }];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: PurchaseTaxConfirmService,
          useValue: {
            approve: (_a: unknown, save: (l: typeof lines) => Observable<unknown>) => {
              if (answered) save(lines).subscribe();
              return outcome;
            },
          },
        },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ id: '7' }), queryParamMap: convertToParamMap({}) } },
        },
        { provide: Router, useValue: { navigate, url: '/', events: of() } },
        { provide: PurchaseOrdersService, useValue: empty(store) },
        { provide: OrgPurchaseOrdersService, useValue: empty(org) },
        { provide: SuppliersService, useValue: empty() },
        { provide: OrgInventoryService, useValue: empty() },
        { provide: AuthFacade, useValue: { hasRole: () => true, hasPermission: () => true } },
        { provide: DispatchNotesService, useValue: empty() },
        { provide: PurchaseOrderPrintService, useValue: empty() },
        { provide: SupportDocumentService, useValue: empty() },
        { provide: WithholdingTaxService, useValue: empty() },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(true) } },
        { provide: CurrencyFormatService, useValue: empty({ format: String }) },
      ],
    });
  });

  const create = <T>(type: new (...a: any[]) => T): T => {
    TestBed.overrideComponent(type, { set: { template: '', imports: [] } });
    return TestBed.createComponent(type).componentInstance;
  };

  const screens: [string, () => { approve: () => Promise<void>; reads: jasmine.Spy; saves: jasmine.Spy }][] = [
    ['lista', () => {
      const c = create(PurchaseOrderListComponent);
      return { approve: () => c.approveOrder({ id: 7 } as any), reads: store['getPurchaseOrders'], saves: store['confirmLineTaxes'] };
    }],
    ['detalle', () => {
      const c = create(StorePurchaseOrderDetailComponent);
      return { approve: () => c.approve(), reads: store['getPurchaseOrderById'], saves: store['confirmLineTaxes'] };
    }],
    ['detalle de organización', () => {
      const c = create(OrgPurchaseOrderDetailComponent);
      return { approve: () => c.approve(), reads: org['findOne'], saves: org['confirmLineTaxes'] };
    }],
  ];

  for (const [name, open] of screens) {
    it(`${name}: con respuesta guarda el IVA, aprueba y recarga`, async () => {
      const s = open();
      s.reads.calls.reset();
      answered = true;
      outcome = of({ data: { id: 7 } });
      await s.approve();
      expect(s.saves).toHaveBeenCalledOnceWith(7, [{ line_id: 1, tax_rate: 19 }]);
      expect(toast.success).toHaveBeenCalledTimes(1);
      expect(s.reads).toHaveBeenCalledTimes(1);
    });

    it(`${name}: cerrar sin responder no anuncia nada`, async () => {
      const s = open();
      s.reads.calls.reset();
      outcome = of(null);
      await s.approve();
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(s.reads).not.toHaveBeenCalled();
    });

    it(`${name}: si el IVA se guardó y la aprobación falla, avisa y recarga el total`, async () => {
      const s = open();
      s.reads.calls.reset();
      answered = true;
      outcome = throwError(() => ({ status: 409, error: { message: 'Requiere aprobación' } }));
      await s.approve();
      expect(toast.error).toHaveBeenCalledOnceWith('Requiere aprobación');
      expect(s.reads).toHaveBeenCalledTimes(1);
    });
  }

  for (const [answer, message] of [
    [{ data: { id: 7 } }, 'Orden de compra creada y recibida'],
    [null, 'Orden de compra creada'],
  ] as const) {
    it(`organización, crear + recibir: ${answer ? 'con respuesta' : 'sin respuesta'} dice «${message}» y abre la orden`, () => {
      const c = create(OrgPurchaseOrderCreateComponent) as any;
      outcome = of(answer);
      Object.defineProperty(c, 'canSubmit', { value: () => true });
      Object.defineProperty(c, 'canRunDirectFlow', { value: () => true });
      Object.defineProperty(c, 'receiveImmediately', { value: () => true });
      c.submit();
      expect(toast.success).toHaveBeenCalledOnceWith(message);
      expect(navigate).toHaveBeenCalledWith(['/admin/purchase-orders', 7]);
    });
  }
});
