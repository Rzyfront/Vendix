import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { Observable, of, throwError } from 'rxjs';
import { SplitAccountsPanelComponent } from './split-accounts-panel.component';
import { TablesService } from '../../services/tables.service';
import { SplitAccountTicketService } from '../../services/split-account-ticket.service';
import { PaymentMethodsCatalogService } from '../../../../../../../shared/services/payment-methods-catalog.service';
import { DialogService, PaymentCollectorComponent, ToastService } from '../../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { DianConfigApiService } from '../../../../../../../shared/services/dian';
import { InvoicingService } from '../../../../invoicing/services/invoicing.service';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import type { SplitFinancialAccount, SplitResult } from '../../interfaces';
import type { PaymentSubmit } from '../../../../../../../shared/components';
import { DocumentPrintService } from '../../../../../../../shared/services/print';
import { PrintGatewayClientService } from '../../../../../../../shared/services/print/print-gateway-client.service';
import { PosTicketService } from '../../../../pos/services/pos-ticket.service';
import { CustomersService } from '../../../../customers/services/customers.service';
import { ChangeTitularSearchModalComponent } from '../../../../orders/components/change-titular-search-modal/change-titular-search-modal.component';
import { CustomerModalComponent } from '../../../../customers/components/customer-modal/customer-modal.component';
import { WompiSubMethod } from '../../../../../../../shared/services/wompi.service';

const account = (
  overrides: Partial<SplitFinancialAccount> = {},
): SplitFinancialAccount => ({
  id: 902,
  ordinal: 1,
  role: 'payable',
  label: 'Cuenta 1',
  customer_id: 7,
  customer_alias: null,
  customer_name: 'Ana',
  payer: { customer_id: 7, customer_alias: null },
  subtotal_amount: '4000.00',
  discount_amount: '0.00',
  tax_amount: '0.00',
  shipping_cost: '0.00',
  tip_amount: '0.00',
  grand_total: '4000.00',
  paid_snapshot: '0.00',
  total_paid: '0.00',
  reserved_amount: '0.00',
  remaining_balance: '4000.00',
  available_to_pay: '4000.00',
  payment_state: 'unpaid',
  invoice_id: null,
  invoice: null,
  lines: [],
  payments: [],
  ...overrides,
});
const split = (overrides: Partial<SplitResult> = {}): SplitResult => ({
  source_order_id: 41,
  split_group_id: null,
  mode: 'items',
  undo: { allowed: true, blockers: [], invoices_to_discard: [] },
  source_version: 'source-v1',
  currency: 'COP',
  original_total: '11000.00',
  preserved_paid: '3000.00',
  pending_to_split: '8000.00',
  accounts: [account(), account({ id: 903, ordinal: 2, label: 'Cuenta 2' })],
  retained_account: account({
    id: 901,
    role: 'paid_original',
    label: 'Abonos anteriores',
    grand_total: '3000.00',
    total_paid: '3000.00',
    remaining_balance: '0.00',
    available_to_pay: '0.00',
    payment_state: 'paid',
  }),
  kitchen_fire: null,
  ...overrides,
});
const paid = (o: Partial<SplitFinancialAccount> = {}) =>
  account({
    payment_state: 'paid',
    total_paid: '4000.00',
    remaining_balance: '0.00',
    available_to_pay: '0.00',
    ...o,
  });
const groupOf = (...accounts: SplitFinancialAccount[]) =>
  split({ split_group_id: 3, accounts, retained_account: null });

describe('SplitAccountsPanelComponent', () => {
  let fixture: ComponentFixture<SplitAccountsPanelComponent>;
  let component: SplitAccountsPanelComponent;
  let api: jasmine.SpyObj<TablesService>;
  let router: jasmine.SpyObj<Router>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  let autoTicket: jasmine.Spy;

  const text = (): string =>
    (fixture.nativeElement as HTMLElement).textContent!.replace(/\s+/g, ' ');

  const pos = signal<{ show_onscreen_keypad?: boolean } | null>(null);
  const create = async (
    opts: { group?: SplitResult | null; allowCreate?: boolean; items?: unknown[] } = {},
  ) => {
    api.getFinancialSplit.and.returnValue(of(opts.group ?? null));
    api.reconcileFinancialSplit.and.returnValue(of(opts.group ?? split()));
    autoTicket = spyOn(TestBed.inject(SplitAccountTicketService), 'afterCharge').and.resolveTo();
    fixture = TestBed.createComponent(SplitAccountsPanelComponent);
    fixture.componentRef.setInput('sourceOrderId', 41);
    fixture.componentRef.setInput('allowCreate', opts.allowCreate ?? true);
    if (opts.items) fixture.componentRef.setInput('items', opts.items);
    component = fixture.componentInstance;
    fixture.detectChanges();
    for (let i = 0; i < 30; i++) await Promise.resolve();
    fixture.detectChanges();
  };

  beforeEach(async () => {
    api = jasmine.createSpyObj('TablesService', [
      'getFinancialSplit',
      'previewFinancialSplit',
      'splitByAmount',
      'splitByItems',
      'payFinancialAccount',
      'updateFinancialAccountCustomer',
      'invoiceFinancialAccount',
      'reconcileFinancialSplit',
      'cancelFinancialSplit',
      'confirmFinancialAccountPayment',
    ]);
    api.previewFinancialSplit.and.returnValue(of(split()));
    api.splitByAmount.and.returnValue(of(split({ split_group_id: 3 })));
    api.cancelFinancialSplit.and.returnValue(of({ cancelled: true }));
    router = jasmine.createSpyObj('Router', ['navigate']);
    router.navigate.and.resolveTo(true);
    dialog = jasmine.createSpyObj('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']);
    await TestBed.configureTestingModule({
      imports: [SplitAccountsPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TablesService, useValue: api },
        { provide: Router, useValue: router },
        { provide: DialogService, useValue: dialog },
        { provide: AuthFacade, useValue: { hasPermission: () => true, userRoles: () => ['owner'], userPermissions: () => [] } },
        { provide: InvoicingService, useValue: { emitFinancialAccount: () => of({ success: true, data: {} }) } },
        { provide: DianConfigApiService, useValue: { getDianEmissionStatus: () => of({ data: { is_live: true } }) } },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota'), pos } },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
            format: (v: number) => `$${Math.round(v)}`,
          },
        },
        {
          provide: CustomersService,
          useValue: jasmine.createSpyObj('CustomersService', [
            'lookupByDocument',
            'resolveCustomer',
            'searchCustomers',
            'createCustomerAddress',
          ]),
        },
        {
          provide: ToastService,
          useValue: toast,
        },
        {
          provide: PaymentMethodsCatalogService,
          useValue: { getEnabledMethods: () => of([]) },
        },
      ],
    }).compileComponents();
  });
  afterEach(() => fixture?.destroy());

  describe('armado', () => {
    it('defaults to "Por productos" and shows no manual preview button', async () => {
      await create({
        items: [{ id: 1, product_name: 'Pizza', quantity: 1 }],
      });
      expect(component.mode()).toBe('items');
      expect(text()).toContain('Por productos');
      expect(text()).not.toContain('Ver vista previa');
      expect(text()).not.toContain('Vista previa calculada por el servidor');
      expect(text()).toContain('Crear 2 cuentas');
    });

    it('includes cooked items and excludes cancelled items', async () => {
      await create({
        items: [
          { id: 1, product_name: 'Cocinado', quantity: 1, inventory_consumed_at_fire: true },
          { id: 2, product_name: 'Anulado', quantity: 1, cancelled_at: '2026-09-20' },
        ],
      });
      expect(component.activeItems().map((i) => i.id)).toEqual([1]);
    });

    it('explains the proportional split only for equal/custom modes', async () => {
      await create({ items: [{ id: 1, product_name: 'Pizza', quantity: 1 }] });
      expect(text()).not.toContain('parte proporcional de cada producto');
      component.setMode('equal');
      fixture.detectChanges();
      expect(text()).toContain('parte proporcional de cada producto');
    });

    it('requires every product assigned and keeps the confirm button disabled', async () => {
      await create({
        items: [
          { id: 1, product_name: 'Pizza', quantity: 1 },
          { id: 2, product_name: 'Soda', quantity: 1 },
        ],
      });
      expect(component.draftValid()).toBeFalse();
      expect(component.draftIssue()).toContain('Faltan 2 productos');
      component.assign(1, 1);
      component.assign(2, 1);
      expect(component.draftIssue()).toContain('Cuenta 2 necesita al menos un producto');
      component.assign(2, 2);
      expect(component.draftValid()).toBeTrue();
      expect(component.canConfirm()).toBeFalse();
      await component.calculatePreview();
      expect(component.canConfirm()).toBeTrue();
      const [, dto] = api.previewFinancialSplit.calls.mostRecent().args;
      expect(dto.mode).toBe('items');
      expect(dto.item_groups).toEqual([{ order_item_ids: [1] }, { order_item_ids: [2] }]);
    });

    it('recalculates the preview automatically (debounced) without a button', async () => {
      jasmine.clock().install();
      try {
        await create({ items: [{ id: 1, product_name: 'Pizza', quantity: 1 }] });
        api.previewFinancialSplit.calls.reset();
        component.setMode('equal');
        fixture.detectChanges();
        expect(api.previewFinancialSplit).not.toHaveBeenCalled();
        jasmine.clock().tick(450);
        expect(api.previewFinancialSplit).toHaveBeenCalledTimes(1);
        expect(api.previewFinancialSplit.calls.mostRecent().args[1].mode).toBe('equal');
      } finally {
        jasmine.clock().uninstall();
      }
    });

    it('uses the server pending balance for custom defaults and shows what is left', async () => {
      await create();
      component.setMode('custom');
      expect(component.form.controls.amounts.getRawValue()).toEqual([4000, 4000]);
      expect(component.remaining()).toBe(0);
      component.amountControl(0).setValue(1000);
      expect(component.remaining()).toBe(3000);
      expect(component.draftValid()).toBeFalse();
      fixture.detectChanges();
      expect(text()).toContain('Falta repartir $3000');
    });

    it('invalidates the preview after the number of accounts changes', async () => {
      await create();
      component.setMode('equal');
      await component.calculatePreview();
      expect(component.canConfirm()).toBeTrue();
      component.addAccount();
      expect(component.accountCount()).toBe(3);
      expect(component.canConfirm()).toBeFalse();
      expect(component.payers()).toHaveSize(3);
    });

    it('removes an account and remaps product assignments (min 2)', async () => {
      await create({ items: [{ id: 1, product_name: 'A', quantity: 1 }, { id: 2, product_name: 'B', quantity: 1 }] });
      component.addAccount();
      component.assign(1, 2);
      component.assign(2, 3);
      component.removeAccount(0);
      expect(component.accountCount()).toBe(2);
      expect(component.assignments()).toEqual({ 1: 1, 2: 2 });
      component.removeAccount(0);
      expect(component.accountCount()).toBe(2);
    });

    it('confirms with source version and an idempotency key', async () => {
      await create();
      component.setMode('equal');
      await component.calculatePreview();
      await component.confirmSplit();
      const dto = api.splitByAmount.calls.mostRecent().args[1];
      expect(dto.source_version).toBe('source-v1');
      expect(dto.idempotency_key!.length).toBeGreaterThan(8);
      expect(component.group()?.accounts[0].id).toBe(902);
      expect(router.navigate).not.toHaveBeenCalled();
    });
  });

  describe('división creada', () => {
    it('main action per state: unpaid -> Cobrar, paid -> Facturar, invoiced -> Ver factura', async () => {
      await create({
        group: groupOf(
          account({ id: 1, label: 'Cuenta 1' }),
          paid({ id: 2, label: 'Cuenta 2' }),
          paid({
            id: 3,
            label: 'Cuenta 3',
            invoice_id: 70,
            invoice: {
              id: 70,
              invoice_number: 'FV-12',
              status: 'validated',
              dian_status: 'accepted',
              grand_total: '4000.00',
            },
          }),
        ),
      });
      const cards = component.accountCards();
      expect(cards[0].action?.kind).toBe('pay');
      expect(cards[1].action?.kind).toBe('invoice');
      expect(cards[2].action?.kind).toBe('view_invoice');
      expect(text()).toContain('Cobrar $4000');
      expect(text()).toContain('Facturar');
      expect(text()).toContain('Ver factura N° FV-12');
      expect(text()).toContain('Aceptada por la DIAN');
      expect(text()).toContain('Pendiente');
      expect(text()).toContain('Pagada');
      expect(text()).toContain('Facturada');
    });

    it('never offers Facturar before the account is fully paid', async () => {
      await create({
        group: groupOf(
          account({ id: 1 }),
          account({
            id: 2,
            label: 'Cuenta 2',
            payment_state: 'pending',
            reserved_amount: '4000.00',
            available_to_pay: '0.00',
            payments: [
              {
                id: 5,
                amount: '4000.00',
                state: 'pending',
                payment_method_name: 'Wompi',
                created_at: null,
                can_confirm: true,
                next_action: null,
              },
            ],
          }),
          account({ id: 3, payment_state: 'partial', total_paid: '1000.00', remaining_balance: '3000.00', available_to_pay: '3000.00' }),
        ),
      });
      const kinds = component.accountCards().map((c) => c.action?.kind);
      expect(kinds).toEqual(['pay', 'confirm', 'pay']);
      expect(kinds).not.toContain('invoice');
      expect(text()).not.toContain('Facturar');
      expect(text()).toContain('Pago por confirmar');
      expect(text()).not.toMatch(/\bpending\b|\bunpaid\b/);
    });

    it('asks to confirm before invoicing an account without customer', async () => {
      await create({ group: groupOf(paid({ customer_id: null, customer_name: null })) });
      const emit = spyOn(TestBed.inject(InvoicingService), 'emitFinancialAccount').and.callThrough();
      const acc = component.group()!.accounts[0];
      dialog.confirm.and.resolveTo(false);
      await component.runAction(acc, { kind: 'invoice', label: 'Facturar' });
      expect(dialog.confirm).toHaveBeenCalled();
      expect(dialog.confirm.calls.mostRecent().args[0].message).toBe(
        'Se facturará a consumidor final. ¿Continuar?',
      );
      expect(emit).not.toHaveBeenCalled();
      dialog.confirm.and.resolveTo(true);
      await component.runAction(acc, { kind: 'invoice', label: 'Facturar' });
      expect(emit).toHaveBeenCalledWith(902);
    });

    it('confirm() on remove mentions the invoice drafts that will be discarded', async () => {
      const g = groupOf(account({ id: 1 }), account({ id: 2, label: 'Cuenta 2' }));
      g.undo = {
        allowed: true,
        blockers: [],
        invoices_to_discard: [
          { account_id: 2, account_label: 'Cuenta 2', invoice_id: 9, invoice_number: 'BR-9' },
        ],
      };
      await create({ group: g });
      await component.removeSplit();
      const data = dialog.confirm.calls.mostRecent().args[0];
      expect(data.message).toContain('Cuenta 2');
      expect(data.message).toContain('BR-9');
      expect(api.cancelFinancialSplit).toHaveBeenCalledWith(41, 'source-v1');
    });

    it('does not cancel when the owner declines the confirm', async () => {
      await create({ group: groupOf(account()) });
      dialog.confirm.and.resolveTo(false);
      await component.removeSplit();
      expect(api.cancelFinancialSplit).not.toHaveBeenCalled();
    });

    it('blocked undo disables the button and shows the reason', async () => {
      const g = groupOf(account({ id: 1 }), account({ id: 2, label: 'Cuenta 2' }));
      g.undo = {
        allowed: false,
        blockers: [
          { account_id: 1, account_label: 'Cuenta 1', reason: 'payment_registered', amount: '2500.00' },
          { account_id: 2, account_label: 'Cuenta 2', reason: 'invoice_transmitted', amount: null },
        ],
        invoices_to_discard: [],
      };
      await create({ group: g });
      const button = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('app-button'),
      ).find((b) => b.textContent!.includes('Quitar división'))!;
      expect(button.querySelector('button')!.disabled).toBeTrue();
      expect(text()).toContain('No se puede quitar');
      expect(text()).toContain('Cuenta 1 ya tiene un pago registrado de $2500');
      expect(text()).toContain('la factura de Cuenta 2 ya fue enviada a la DIAN');
      await component.removeSplit();
      expect(dialog.confirm).not.toHaveBeenCalled();
    });

    it('header summarizes the mode, collected amount and invoiced count', async () => {
      await create({
        group: groupOf(
          paid({ id: 1 }),
          account({ id: 2, label: 'Cuenta 2' }),
        ),
      });
      expect(text()).toContain('Cuenta dividida en 2');
      expect(text()).toContain('Por productos');
      expect(text()).toContain('Cobrado $4000 de $8000');
      expect(text()).toContain('Facturadas 0 de 2');
    });

    it('labels the retained account as payments made before splitting', async () => {
      await create({ group: split({ split_group_id: 3 }) });
      expect(text()).toContain('Pagos hechos antes de dividir');
      expect(text()).not.toContain('Abonos conservados');
    });

    it('opens the detail modal with the live account', async () => {
      await create({ group: groupOf(account()) });
      component.openDetail(component.group()!.accounts[0]);
      fixture.detectChanges();
      expect(component.detailOpen()).toBeTrue();
      expect(component.liveDetailAccount()?.id).toBe(902);
    });

    it('maps SPLIT_CANCEL_BLOCKED to a clear toast', async () => {
      await create({ group: groupOf(account()) });
      const toast = TestBed.inject(ToastService) as jasmine.SpyObj<ToastService>;
      api.cancelFinancialSplit.and.returnValue(
        throwError(() => ({ error: { error_code: 'SPLIT_CANCEL_BLOCKED' } })),
      );
      await component.removeSplit();
      expect(toast.error).toHaveBeenCalledWith(
        jasmine.stringMatching(/No se puede quitar la división/),
      );
    });
  });

  describe('cliente con buscador de titular', () => {
    const customer = { id: 55, first_name: 'Luis', last_name: 'Paz', email: 'l@x.co' } as any;

    it('assigns the selected customer to a created account', async () => {
      await create({ group: groupOf(account({ customer_id: null, customer_name: null as any }), account({ id: 903, ordinal: 2 })) });
      api.updateFinancialAccountCustomer.and.returnValue(of(groupOf(account({ customer_id: 55 }))));
      component.editPayer(null, component.group()!.accounts[0]);
      expect(component.pickerOpen()).toBeTrue();
      const search = fixture.debugElement.query(By.directive(ChangeTitularSearchModalComponent));
      search.componentInstance.selected.emit(customer);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(api.updateFinancialAccountCustomer).toHaveBeenCalledWith(41, 902, { customer_id: 55 });
      expect(component.pickerOpen()).toBeFalse();
    });

    it('assigns the selected customer to a draft payer', async () => {
      await create({ allowCreate: true });
      component.editPayer(0);
      await component.selectCustomer(customer);
      expect(component.payers()[0].customer_id).toBe(55);
      expect(component.pickerOpen()).toBeFalse();
    });

    it('createNew opens the customer modal in create mode with the prefill', async () => {
      await create({ allowCreate: true });
      component.editPayer(0);
      fixture.detectChanges();
      const search = fixture.debugElement.query(By.directive(ChangeTitularSearchModalComponent));
      search.componentInstance.createNew.emit({ first_name: 'Ana' });
      fixture.detectChanges();
      expect(component.pickerOpen()).toBeFalse();
      expect(component.createCustomerOpen()).toBeTrue();
      const modal = fixture.debugElement.query(By.directive(CustomerModalComponent));
      expect(modal.componentInstance.initialValues()).toEqual({ first_name: 'Ana' });
      expect(modal.componentInstance.customer()).toBeNull();
    });

    describe('dirección capturada en crear-mode', () => {
      const address = {
        address_line1: 'Calle 10 # 5-20',
        city: 'Bogotá',
        state_province: 'Bogotá D.C.',
        country_code: 'CO',
        municipality_code: '11001',
        latitude: 4.6,
        longitude: -74.08,
      } as any;
      const emitAddressAndSave = async () => {
        component.editPayer(0);
        component.onPickerCreateNew();
        fixture.detectChanges();
        const modal = fixture.debugElement.query(By.directive(CustomerModalComponent));
        modal.componentInstance.addressData.emit(address);
        modal.componentInstance.save.emit({ first_name: 'Ana', document_number: '123' });
        for (let i = 0; i < 20; i++) await Promise.resolve();
      };

      it('persiste la dirección cuando el cliente se crea vía resolve', async () => {
        await create({ allowCreate: true });
        const customers = TestBed.inject(CustomersService) as jasmine.SpyObj<CustomersService>;
        customers.lookupByDocument.and.returnValue(of(null) as any);
        customers.resolveCustomer.and.returnValue(of({ customer: { ...customer, id: 77 } }) as any);
        customers.createCustomerAddress.and.returnValue(of({ id: 1 }));
        await emitAddressAndSave();
        expect(customers.createCustomerAddress).toHaveBeenCalledTimes(1);
        expect(customers.createCustomerAddress.calls.argsFor(0)[0]).toEqual(
          jasmine.objectContaining({
            customer_id: 77,
            municipality_code: '11001',
            address_line_1: 'Calle 10 # 5-20',
            latitude: '4.6',
            longitude: '-74.08',
          }),
        );
        expect(component.payers()[0].customer_id).toBe(77);
      });

      it('no persiste la dirección cuando el lookup encuentra un cliente existente', async () => {
        await create({ allowCreate: true });
        const customers = TestBed.inject(CustomersService) as jasmine.SpyObj<CustomersService>;
        customers.lookupByDocument.and.returnValue(of(customer) as any);
        await emitAddressAndSave();
        expect(customers.resolveCustomer).not.toHaveBeenCalled();
        expect(customers.createCustomerAddress).not.toHaveBeenCalled();
        expect(component.payers()[0].customer_id).toBe(55);
      });
    });
  });

  describe('pagos y cliente', () => {
    it('locks the payer once money is reserved, received or a document exists', async () => {
      await create({ allowCreate: false });
      expect(component.canEditPayer(account())).toBeTrue();
      expect(component.canEditPayer(account({ reserved_amount: '1.00' }))).toBeFalse();
      expect(component.canEditPayer(account({ total_paid: '1.00' }))).toBeFalse();
      expect(component.canEditPayer(account({ invoice_id: 71 }))).toBeFalse();
      expect(component.canEditPayer(account({ role: 'paid_original' }))).toBeFalse();
    });

    it('opens the real invoice list deep-link, never order/:accountId', async () => {
      await create({ allowCreate: false });
      api.invoiceFinancialAccount.and.returnValue(of({ id: 71, status: 'draft' }));
      await component.invoice(account());
      expect(api.invoiceFinancialAccount).toHaveBeenCalledWith(902);
      expect(router.navigate).toHaveBeenCalledWith(['/admin/invoicing/invoices'], {
        queryParams: { invoiceId: 71 },
      });
    });

    const wompi: PaymentSubmit = {
      storePaymentMethodId: 4,
      methodType: 'wompi',
      amount: 4000,
      mode: 'contado',
      method: { id: '4', name: 'Wompi', type: 'wompi', icon: 'credit-card', enabled: true },
      wompi: {
        subMethod: WompiSubMethod.NEQUI,
        payload: { type: 'NEQUI', phone_number: '3001234567' },
      },
    };

    it('retains the idempotency key after transport failure and preserves Wompi fields', async () => {
      await create({ allowCreate: false });
      api.payFinancialAccount.and.returnValue(throwError(() => new Error('network')));
      component.openPayment(account());
      await component.pay(wompi);
      component.openPayment(account());
      await component.pay(wompi);
      const first = api.payFinancialAccount.calls.argsFor(0)[2];
      const second = api.payFinancialAccount.calls.argsFor(1)[2];
      expect(first.idempotency_key).toBe(second.idempotency_key);
      expect(first.wompi_payment_method).toEqual({ type: 'NEQUI', phone_number: '3001234567' });
      expect(component.group()).toBeNull();
    });

    it('does not turn a pending gateway payment into a paid account', async () => {
      await create({ allowCreate: false });
      api.payFinancialAccount.and.returnValue(
        of({
          payment: {
            id: 81,
            amount: '4000.00',
            state: 'pending',
            nextAction: { url: 'https://checkout.wompi.co/' },
          },
          split: groupOf(
            account({ payment_state: 'pending', reserved_amount: '4000.00', available_to_pay: '0.00' }),
          ),
        }),
      );
      component.openPayment(account());
      await component.pay({ ...wompi, wompi: undefined });
      expect(component.group()?.accounts[0].payment_state).toBe('pending');
      expect(component.group()?.accounts[0].total_paid).toBe('0.00');
      expect(component.gatewayUrl()).toBe('https://checkout.wompi.co/');
    });

    it('refuses to charge more than the account balance (no API call)', async () => {
      await create({ allowCreate: false });
      component.openPayment(account({ available_to_pay: '15000.00', remaining_balance: '15000.00' }));
      await component.pay({ ...wompi, methodType: 'cash', wompi: undefined, amount: 20000 });
      expect(api.payFinancialAccount).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalled();
      expect(String(toast.error.calls.mostRecent().args[0])).toContain('supera el saldo');
    });

    it('enables multi-tender and the amount override in the account payment collector', async () => {
      await create({ allowCreate: false });
      component.openPayment(account({ available_to_pay: '15000.00' }));
      fixture.detectChanges();
      const collector = fixture.debugElement.query(By.directive(PaymentCollectorComponent));
      expect(collector.componentInstance.allowAmountOverrideIn()).toBeTrue();
      expect(collector.componentInstance.allowMultiTenderIn()).toBeTrue();
      expect(collector.componentInstance.amount()).toBe(15000);
    });

    it('T143: el teclado del cobro sigue el ajuste «Teclado táctil» de la tienda', async () => {
      await create({ allowCreate: false });
      const shown = () => {
        component.openPayment(account({ available_to_pay: '15000.00' }));
        fixture.detectChanges();
        const keypad = fixture.debugElement
          .query(By.directive(PaymentCollectorComponent))
          .componentInstance.config().showKeypad;
        component.paymentOpen.set(false);
        fixture.detectChanges();
        return keypad;
      };
      pos.set(null);
      expect(shown()).withContext('sin guardar').toBeTrue();
      pos.set({ show_onscreen_keypad: false });
      expect(shown()).withContext('apagado').toBeFalse();
      pos.set({ show_onscreen_keypad: true });
      expect(shown()).withContext('encendido').toBeTrue();
      pos.set(null);
    });

    const cash: PaymentSubmit = {
      storePaymentMethodId: 1,
      methodType: 'cash',
      amount: 5000,
      mode: 'contado',
      method: { id: '1', name: 'Efectivo', type: 'cash', icon: 'banknote', enabled: true },
    };
    const okResult = (state = 'succeeded') => ({
      payment: { id: 90, amount: '1.00', state },
      split: groupOf(account({ available_to_pay: '5000.00' })),
    });

    it('tras cobrar pide una vez el ticket de la cuenta fresca, aunque el panel ya no viva', async () => {
      await create({ allowCreate: false });
      const fresh = paid();
      api.payFinancialAccount.and.returnValue(of({ ...okResult(), split: groupOf(fresh) }));
      component.openPayment(account({ available_to_pay: '15000.00', remaining_balance: '15000.00' }));
      const charging = component.pay(cash);
      fixture.destroy();
      await charging;
      expect(autoTicket).toHaveBeenCalledOnceWith(41, fresh);
    });

    it('tras confirmar un pago pide el ticket de esa cuenta; un fallo no', async () => {
      await create({ allowCreate: false });
      api.confirmFinancialAccountPayment.and.returnValue(throwError(() => new Error('boom')));
      await component.confirmPayment(account(), 81);
      expect(autoTicket).not.toHaveBeenCalled();

      const fresh = paid();
      api.confirmFinancialAccountPayment.and.returnValue(of({ ...okResult(), split: groupOf(fresh) }));
      await component.confirmPayment(account(), 81);
      expect(autoTicket).toHaveBeenCalledOnceWith(41, fresh);
    });

    it('si otro equipo ya confirmó el pago no repite el ticket; tras un error propio sí', async () => {
      await create({ allowCreate: false });
      const repeated = of({ ...okResult(), split: groupOf(paid()), payment_confirmation_applied: false });
      api.confirmFinancialAccountPayment.and.returnValue(repeated);
      await component.confirmPayment(account(), 81);
      expect(autoTicket).not.toHaveBeenCalled();

      api.confirmFinancialAccountPayment.and.returnValue(throwError(() => new Error('sin red')));
      await component.confirmPayment(account(), 81);
      api.confirmFinancialAccountPayment.and.returnValue(repeated);
      await component.confirmPayment(account(), 81);
      // Con la hora del intento perdido: si se pagó antes, fue otro equipo.
      expect(autoTicket).toHaveBeenCalledTimes(1);
      expect(autoTicket.calls.mostRecent().args[2]).toEqual(jasmine.any(Number));
    });

    it('charges a partial scalar amount with one POST', async () => {
      await create({ allowCreate: false });
      api.payFinancialAccount.and.returnValue(of(okResult()));
      component.openPayment(account({ available_to_pay: '15000.00', remaining_balance: '15000.00' }));
      await component.pay(cash);
      expect(api.payFinancialAccount).toHaveBeenCalledTimes(1);
      expect(api.payFinancialAccount.calls.argsFor(0)[2].amount).toBe(5000);
      expect(component.paymentOpen()).toBeFalse();
      expect(toast.success).toHaveBeenCalledWith('Cobro registrado');
    });

    it('charges multi-tender legs in series with distinct idempotency keys', async () => {
      await create({ allowCreate: false });
      api.payFinancialAccount.and.returnValue(of(okResult()));
      component.openPayment(account({ available_to_pay: '15000.00', remaining_balance: '15000.00' }));
      await component.pay({
        ...cash,
        amount: 15000,
        legs: [
          { storePaymentMethodId: 1, methodType: 'cash', amount: 10000, amountReceived: 20000 },
          { storePaymentMethodId: 2, methodType: 'card', amount: 5000, reference: '1234' },
        ],
      });
      expect(api.payFinancialAccount).toHaveBeenCalledTimes(2);
      const first = api.payFinancialAccount.calls.argsFor(0)[2];
      const second = api.payFinancialAccount.calls.argsFor(1)[2];
      expect(first.amount).toBe(10000);
      expect(first.amount_received).toBe(20000);
      expect(first.store_payment_method_id).toBe(1);
      expect(second.amount).toBe(5000);
      expect(second.payment_reference).toBe('1234');
      expect(first.idempotency_key).not.toBe(second.idempotency_key);
      expect(component.paymentOpen()).toBeFalse();
    });

    it('rejects a leg total above the balance without any POST', async () => {
      await create({ allowCreate: false });
      component.openPayment(account({ available_to_pay: '15000.00', remaining_balance: '15000.00' }));
      await component.pay({
        ...cash,
        legs: [
          { storePaymentMethodId: 1, methodType: 'cash', amount: 10000 },
          { storePaymentMethodId: 2, methodType: 'card', amount: 6000 },
        ],
      });
      expect(api.payFinancialAccount).not.toHaveBeenCalled();
      expect(String(toast.error.calls.mostRecent().args[0])).toContain('supera el saldo');
    });

    it('stops at a failing leg and reports the registered one', async () => {
      await create({ allowCreate: false });
      api.payFinancialAccount.and.returnValues(
        of(okResult()),
        throwError(() => new Error('boom')),
      );
      component.openPayment(account({ available_to_pay: '15000.00', remaining_balance: '15000.00' }));
      component.paymentOpen.set(true);
      await component.pay({
        ...cash,
        legs: [
          { storePaymentMethodId: 1, methodType: 'cash', amount: 10000 },
          { storePaymentMethodId: 2, methodType: 'card', amount: 4000 },
          { storePaymentMethodId: 3, methodType: 'transfer', amount: 1000 },
        ],
      });
      expect(api.payFinancialAccount).toHaveBeenCalledTimes(2);
      const msg = String(toast.error.calls.mostRecent().args[0]);
      expect(msg).toContain('Quedaron registrados 1 de 3');
      expect(msg).toContain('Falló el cobro 2');
      expect(component.paymentOpen()).toBeTrue();
    });

    it('un reintento conserva la clave del cobro sin respuesta y reinicia el reparto', async () => {
      await create({ allowCreate: false });
      api.payFinancialAccount.and.returnValues(
        of(okResult()),
        throwError(() => new Error('sin respuesta')),
        of(okResult()),
      );
      component.openPayment(account({ available_to_pay: '15000.00', remaining_balance: '15000.00' }));
      const card = { storePaymentMethodId: 2, methodType: 'card', amount: 5000 };
      await component.pay({
        ...cash,
        amount: 15000,
        legs: [{ storePaymentMethodId: 1, methodType: 'cash', amount: 10000 }, card],
      });
      expect(component.paymentReset()).toBe(1);
      await component.pay({ ...cash, ...card, legs: undefined });
      const keys = api.payFinancialAccount.calls.allArgs().map((args: any[]) => args[2].idempotency_key);
      expect(keys.length).toBe(3);
      expect(keys[2]).toBe(keys[1]);
      expect(keys[0]).not.toBe(keys[1]);
    });

    describe('el servidor ya tenía ese cobro', () => {
      const conflict = () =>
        throwError(
          () =>
            new HttpErrorResponse({
              status: 409,
              error: { error_code: 'SPLIT_IDEMPOTENCY_CONFLICT', message: 'La clave de pago ya se usó' },
            }),
        );
      const lostThenConflict = async () => {
        await create({ allowCreate: false });
        api.payFinancialAccount.and.returnValues(throwError(() => new Error('sin respuesta')), conflict(), conflict());
        component.openPayment(account());
        await component.pay({ ...cash, amount: 2500, amountReceived: 2500 });
      };
      const keys = () => api.payFinancialAccount.calls.allArgs().map((args: any[]) => args[2].idempotency_key);

      it('trae el saldo al día, lo dice y el cobro siguiente es otro', async () => {
        await lostThenConflict();
        api.getFinancialSplit.and.returnValue(
          of(groupOf(account({ total_paid: '2500.00', remaining_balance: '1500.00', available_to_pay: '1500.00' }))),
        );
        await component.pay({ ...cash, amount: 2500, amountReceived: 5000 });
        expect(toast.warning.calls.mostRecent().args[0]).toContain('no se cobró otra vez');
        expect(component.payingAccount()?.available_to_pay).toBe('1500.00');
        expect(component.paymentReset()).toBe(1);
        expect(component.paymentOpen()).toBeTrue();
        await component.pay({ ...cash, amount: 1500 });
        expect(keys()[1]).toBe(keys()[0]);
        expect(keys()[2]).not.toBe(keys()[0]);
      });

      it('si la cuenta quedó pagada cierra la ventana', async () => {
        await lostThenConflict();
        api.getFinancialSplit.and.returnValue(of(groupOf(paid())));
        await component.pay({ ...cash, amount: 2500, amountReceived: 5000 });
        expect(component.paymentOpen()).toBeFalse();
      });

      it('si no pudo traer el saldo conserva la clave: reintentar tampoco duplica', async () => {
        await lostThenConflict();
        api.getFinancialSplit.and.returnValue(throwError(() => new Error('red')));
        await component.pay({ ...cash, amount: 2500, amountReceived: 5000 });
        expect(toast.warning.calls.mostRecent().args[0]).toContain('Recarga la página');
        await component.pay({ ...cash, amount: 2500, amountReceived: 5000 });
        expect(keys()[2]).toBe(keys()[0]);
      });
    });

    it('un pago por confirmar iniciado aquí imprime cuando la recarga lo trae recibido', async () => {
      await create({ allowCreate: false });
      const payment = (state: string) => ({
        id: 55,
        amount: '4000.00',
        state,
        payment_method_name: 'Wompi',
        created_at: null,
        can_confirm: false,
        next_action: null,
      });
      api.payFinancialAccount.and.returnValue(
        of({
          payment: { id: 55, amount: '4000.00', state: 'pending' },
          split: groupOf(account({ payment_state: 'pending', payments: [payment('pending')] })),
        }),
      );
      component.openPayment(account());
      await component.pay({ ...cash, amount: 4000 });
      autoTicket.calls.reset();
      const approved = paid({ payments: [payment('succeeded')] });
      api.getFinancialSplit.and.returnValue(of(groupOf(approved)));
      await component.reload(true);
      await component.reload(true);
      expect(autoTicket).toHaveBeenCalledOnceWith(41, approved, undefined, true);
    });

    it('dos tramos iguales del mismo cobro llevan claves distintas', async () => {
      await create({ allowCreate: false });
      api.payFinancialAccount.and.returnValue(of(okResult()));
      component.openPayment(account({ available_to_pay: '15000.00', remaining_balance: '15000.00' }));
      const card = { storePaymentMethodId: 2, methodType: 'card', amount: 5000 };
      await component.pay({ ...cash, amount: 10000, legs: [card, { ...card }] });
      const keys = api.payFinancialAccount.calls.allArgs().map((args: any[]) => args[2].idempotency_key);
      expect(new Set(keys).size).toBe(2);
    });

    it('shows the stock shortage and stops when the last account cannot close the order', async () => {
      await create({ allowCreate: false });
      api.payFinancialAccount.and.returnValues(
        of(okResult()),
        throwError(
          () =>
            new HttpErrorResponse({
              status: 409,
              error: {
                statusCode: 409,
                error_code: 'INV_STOCK_INSUFFICIENT_LINES',
                message: 'Stock insuficiente',
                details: {
                  items: [
                    {
                      product_id: 5,
                      product_variant_id: null,
                      product_name: 'Club Colombia',
                      kind: 'product',
                      requested: 2,
                      available: 0,
                    },
                  ],
                },
              },
            }),
        ),
      );
      component.openPayment(account({ available_to_pay: '15000.00', remaining_balance: '15000.00' }));
      component.paymentOpen.set(true);
      await component.pay({
        ...cash,
        legs: [
          { storePaymentMethodId: 1, methodType: 'cash', amount: 10000 },
          { storePaymentMethodId: 2, methodType: 'card', amount: 4000 },
          { storePaymentMethodId: 3, methodType: 'transfer', amount: 1000 },
        ],
      });
      expect(api.payFinancialAccount).toHaveBeenCalledTimes(2);
      expect(String(toast.error.calls.mostRecent().args[0])).toContain('Club Colombia');
      expect(component.busy()).toBeFalse();
    });

    it('labels the client button "Cambiar cliente" once assigned', async () => {
      await create({ allowCreate: false });
      expect(component.hasCustomer({})).toBeFalse();
      expect(component.hasCustomer({ customer_id: 7 })).toBeTrue();
      expect(component.hasCustomer({ customer_alias: 'Mesa' })).toBeTrue();
    });

    describe('ticket de una cuenta pagada: RNT (QUI-1441)', () => {
      const printTicket = async (format: Observable<unknown>) => {
        const tickets = jasmine.createSpyObj('PosTicketService', ['generateTicketHTML']);
        tickets.generateTicketHTML.and.resolveTo('<p>ticket</p>');
        const printer = jasmine.createSpyObj('DocumentPrintService', ['print']);
        printer.print.and.resolveTo(undefined);
        const gateway = jasmine.createSpyObj('PrintGatewayClientService', ['getFormatDetail']);
        gateway.getFormatDetail.and.returnValue(format);
        TestBed.overrideProvider(PosTicketService, { useValue: tickets });
        TestBed.overrideProvider(DocumentPrintService, { useValue: printer });
        TestBed.overrideProvider(PrintGatewayClientService, { useValue: gateway });
        Object.assign(TestBed.inject(AuthFacade), { getCurrentUser: () => null });
        await create({ allowCreate: false });
        await component.printAccountTicket(
          account({ payment_state: 'paid', remaining_balance: '0.00', total_paid: '4000.00' }),
        );
        expect(gateway.getFormatDetail).toHaveBeenCalledOnceWith('pos_sale_ticket');
        expect(printer.print).toHaveBeenCalledTimes(1);
        return tickets.generateTicketHTML.calls.mostRecent().args[0].rnt;
      };

      it('lleva el RNT que imprime la plantilla del ticket', async () => {
        expect(await printTicket(of({ printed_rnt: '12345' }))).toBe('12345');
      });
      it('apagado en la plantilla, o sin RNT, no lo lleva', async () => {
        expect(await printTicket(of({ printed_rnt: null }))).toBeNull();
      });
      it('si no se puede leer, el ticket sale igual, sin RNT', async () => {
        expect(await printTicket(throwError(() => new Error('sin red')))).toBeNull();
      });
    });

    it('shows cents only when the amount has them', async () => {
      await create({ allowCreate: false });
      expect(component.decimalsFor(18333)).toBeUndefined();
      expect(component.decimalsFor(18333.34)).toBe(2);
    });

    it('rejects executable or insecure gateway URLs', async () => {
      await create({ allowCreate: false });
      expect(component.safeGatewayUrl('javascript:alert(1)')).toBeNull();
      expect(component.safeGatewayUrl('http://example.com')).toBeNull();
      expect(component.safeGatewayUrl('https://checkout.wompi.co/')).not.toBeNull();
    });
  });
});
