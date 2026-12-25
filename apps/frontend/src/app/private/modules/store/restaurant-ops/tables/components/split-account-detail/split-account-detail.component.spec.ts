import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { SplitAccountDetailComponent } from './split-account-detail.component';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { PaymentReceiptService } from '../../../../payment-center/services/payment-receipt.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import type { SplitFinancialAccount, SplitResultMode } from '../../interfaces';
import type { SplitPrimaryAction } from './split-account-view.util';

const base = (o: Partial<SplitFinancialAccount> = {}): SplitFinancialAccount => ({
  id: 5,
  ordinal: 1,
  role: 'payable',
  label: 'Cuenta 1',
  customer_id: null,
  customer_alias: null,
  payer: { customer_id: null, customer_alias: null },
  subtotal_amount: '3000.00',
  discount_amount: '100.00',
  tax_amount: '570.00',
  shipping_cost: '0.00',
  tip_amount: '200.00',
  grand_total: '3670.00',
  paid_snapshot: '0.00',
  total_paid: '0.00',
  reserved_amount: '0.00',
  remaining_balance: '3670.00',
  available_to_pay: '3670.00',
  payment_state: 'unpaid',
  invoice_id: null,
  invoice: null,
  lines: [
    { id: 1, order_item_id: 10, product_name: 'Pizza', variant_name: 'Grande', original_quantity: 2, share_ratio: '0.5', subtotal: '2000.00', discount: '0', tax: '380.00', total: '2380.00' },
    { id: 2, order_item_id: 11, product_name: 'Soda', variant_name: null, original_quantity: 1, share_ratio: '0.25', subtotal: '1000.00', discount: '0', tax: '190.00', total: '1190.00' },
  ],
  payments: [],
  ...o,
});

describe('SplitAccountDetailComponent', () => {
  let fixture: ComponentFixture<SplitAccountDetailComponent>;
  const text = (): string =>
    (document.querySelector('[role="dialog"]')?.textContent ?? '').replace(/\s+/g, ' ');

  const create = (account: SplitFinancialAccount, mode: SplitResultMode | null, canInvoice = true, canConfirm = true) => {
    fixture = TestBed.createComponent(SplitAccountDetailComponent);
    fixture.componentRef.setInput('account', account);
    fixture.componentRef.setInput('mode', mode);
    fixture.componentRef.setInput('orderId', 30);
    fixture.componentRef.setInput('currency', 'COP');
    fixture.componentRef.setInput('canPay', true);
    fixture.componentRef.setInput('canConfirm', canConfirm);
    fixture.componentRef.setInput('canInvoice', canInvoice);
    fixture.componentRef.setInput('electronicInvoicingLive', true);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    return fixture.componentInstance;
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SplitAccountDetailComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { userRoles: () => [], userPermissions: () => ['store:orders:update'] } },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'warning', 'error']) },
        { provide: PaymentReceiptService, useValue: jasmine.createSpyObj('PaymentReceiptService', ['upload', 'getLink']) },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${Math.round(v)}` },
        },
      ],
    }).compileComponents();
  });
  afterEach(() => fixture?.destroy());

  it('renders as an accessible dialog', () => {
    create(base(), 'items');
    const dlg = document.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();
    expect(dlg!.getAttribute('aria-modal')).toBe('true');
  });

  it('items mode lists the products with variant, quantity, tax and total', () => {
    create(base(), 'items');
    expect(text()).toContain('Qué incluye');
    expect(text()).toMatch(/2×\s*Pizza\s*Variante: Grande/);
    expect(text()).toContain('Precio $1000 · Impuesto $380');
    expect(text()).toContain('Soda');
    expect(text()).not.toContain('Participación por producto');
    expect(text()).not.toContain('Monto asignado');
    expect(document.querySelector('[data-testid="items-list"]')).not.toBeNull();
  });

  it('equal/custom mode shows the assigned amount, breakdown and share per product', () => {
    create(base(), 'equal');
    expect(text()).toContain('Monto asignado');
    expect(text()).toContain('Base');
    expect(text()).toContain('Descuento');
    expect(text()).toContain('Impuestos');
    expect(text()).toContain('Propina');
    expect(text()).toContain('Participación por producto');
    expect(text()).toContain('50 %');
    expect(text()).toContain('25 %');
    expect(document.querySelector('[data-testid="items-list"]')).toBeNull();
  });

  it('shows why the invoice is not available yet when the account is unpaid', () => {
    create(base(), 'items');
    expect(text()).toContain('Cobra la cuenta para poder facturarla');
    expect(text()).toContain('Cobrar $3670');
    expect(text()).not.toContain('Facturar');
  });

  it('lists payments in Spanish and emits the confirm action', () => {
    const detail = create(
      base({
        payment_state: 'pending',
        reserved_amount: '3670.00',
        payments: [
          { id: 8, amount: '3670.00', state: 'pending', payment_method_name: 'Nequi', created_at: '2026-10-03T15:30:00Z', can_confirm: true, next_action: null },
        ],
      }),
      'items',
    );
    expect(text()).toContain('Nequi');
    expect(text()).toContain('03/10/2026 10:30');
    expect(text()).toContain('Por confirmar');
    expect(text()).not.toContain('pending');
    let emitted: SplitPrimaryAction | null = null;
    detail.actionRequested.subscribe((a) => (emitted = a));
    detail.runAction();
    expect(emitted!.kind).toBe('confirm');
  });

  it('QUI-1351: el mesero ve el pago de esa cuenta y su comprobante, sin poder confirmarlo', () => {
    const detail = create(
      base({
        payment_state: 'pending',
        reserved_amount: '3670.00',
        available_to_pay: '0.00',
        payments: [
          { id: 8, amount: '3670.00', state: 'pending', payment_method_name: 'Nequi', created_at: '2026-10-03T15:30:00Z', can_confirm: true, next_action: null, has_receipt: true, receipt_uploaded_at: '2026-10-03T15:40:00Z', receipt_uploaded_by: 'Cliente' },
        ],
      }),
      'items',
      true,
      false,
    );
    expect(text()).toContain('Lo confirma caja');
    expect(text()).toContain('Subido por Cliente · 03/10/2026 10:40');
    let emitted: SplitPrimaryAction | null = null;
    detail.actionRequested.subscribe((a) => (emitted = a));
    detail.runAction();
    expect((emitted as SplitPrimaryAction | null)?.kind).not.toBe('confirm');
  });

  it('shows the invoice number, DIAN status and a view button when invoiced', () => {
    create(
      base({
        payment_state: 'paid',
        invoice_id: 70,
        invoice: { id: 70, invoice_number: 'FV-12', status: 'validated', dian_status: 'accepted', grand_total: '3670.00' },
      }),
      'items',
    );
    expect(text()).toContain('N° FV-12');
    expect(text()).toContain('Aceptada por la DIAN');
    expect(text()).toContain('Ver factura');
  });
});
