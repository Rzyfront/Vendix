import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  AiTopupInvoiceRow,
  AiTopupInvoicingAdminService,
  AiTopupInvoicingSwitch,
} from '../../services/ai-topup-invoicing-admin.service';
import { AiTopupInvoicingComponent } from './ai-topup-invoicing.component';

describe('AiTopupInvoicingComponent (QUI-1502)', () => {
  let settings: AiTopupInvoicingSwitch;
  let rows: AiTopupInvoiceRow[];
  let api: jasmine.SpyObj<AiTopupInvoicingAdminService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;

  const row = (extra: Partial<AiTopupInvoiceRow> = {}): AiTopupInvoiceRow => ({
    topup_id: 7,
    store_name: 'Tienda de Prueba',
    amount: 25_000,
    purchased_at: '2026-12-20T12:00:00Z',
    state: null,
    last_error: null,
    is_new_invoice: false,
    invoice_number: null,
    credit_note_number: null,
    ...extra,
  });

  function create() {
    const fixture = TestBed.createComponent(AiTopupInvoicingComponent);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    return {
      fixture,
      page: fixture.componentInstance,
      text: () => root.textContent ?? '',
      button: (label: string) =>
        Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.trim() === label),
    };
  }

  beforeEach(() => {
    settings = { enabled: false, vat: null, live: true, vat_responsible: true };
    rows = [row()];
    api = jasmine.createSpyObj<AiTopupInvoicingAdminService>('api', [
      'getSwitch',
      'updateSwitch',
      'list',
      'decide',
      'retry',
    ]);
    api.getSwitch.and.callFake(() => of(settings));
    api.list.and.callFake(() => of({ data: rows, meta: { total: rows.length } }));
    api.decide.and.returnValue(of(null));
    api.retry.and.returnValue(of(null));
    toast = jasmine.createSpyObj<ToastService>('toast', ['success', 'error']);
    dialog = jasmine.createSpyObj<DialogService>('dialog', ['confirm']);
    dialog.confirm.and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [AiTopupInvoicingComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AiTopupInvoicingAdminService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    });
  });

  it('off, it asks for the VAT and lists the paid top-ups without letting them be invoiced', () => {
    const { text, button } = create();

    expect(text()).toContain('Escoge el IVA para poder encenderla');
    expect(text()).toContain('Tienda de Prueba · $25000');
    expect(text()).toContain('decide una por una');
    expect(api.list).toHaveBeenCalledOnceWith('undecided', 1, 20);
    expect(button('Facturar')!.disabled).toBeTrue();
    expect(button('No facturar')!.disabled).toBeFalse();
  });

  it('turns on only after confirming, with the VAT that was chosen', async () => {
    api.updateSwitch.and.returnValue(of({ ...settings, enabled: true, vat: 'excluded' }));
    const { page } = create();
    page.vat.set('excluded');

    dialog.confirm.and.resolveTo(false);
    await page.toggle(true);
    expect(api.updateSwitch).not.toHaveBeenCalled();
    expect(page.settings()?.enabled).toBeFalse();

    dialog.confirm.and.resolveTo(true);
    await page.toggle(true);
    expect(api.updateSwitch).toHaveBeenCalledOnceWith(true, 'excluded');
    expect(page.settings()?.enabled).toBeTrue();
  });

  it('goes back to what it was when the server refuses the change', async () => {
    settings = { ...settings, enabled: true, vat: 'excluded' };
    api.updateSwitch.and.returnValue(throwError(() => ({ status: 500 })));
    const { page } = create();
    await page.toggle(false);

    expect(page.settings()?.enabled).toBeTrue();
    expect(toast.error).toHaveBeenCalled();
  });

  it('invoices one after confirming, or leaves it without invoice', async () => {
    settings = { ...settings, enabled: true, vat: 'excluded' };
    const { page } = create();

    dialog.confirm.and.resolveTo(false);
    await page.invoice(rows[0]);
    expect(api.decide).not.toHaveBeenCalled();

    dialog.confirm.and.resolveTo(true);
    await page.invoice(rows[0]);
    expect(api.decide).toHaveBeenCalledOnceWith(7, 'invoice');

    page.skip(rows[0]);
    expect(api.decide.calls.mostRecent().args).toEqual([7, 'skip']);
    expect(api.list).toHaveBeenCalledTimes(3);
  });

  it('shows why the DIAN rejected one and retries it', () => {
    settings = { ...settings, enabled: true, vat: 'excluded' };
    rows = [row({ state: 'attention', last_error: 'NIT no válido' })];
    const { page, fixture, text, button } = create();
    page.show('attention');
    fixture.detectChanges();

    expect(text()).toContain('La DIAN rechazó la factura');
    expect(text()).toContain('NIT no válido');
    button('Reintentar')!.click();
    expect(api.retry).toHaveBeenCalledOnceWith(7);
  });

  it('off, it still lets an issued invoice be finished or credited, but not a new one', () => {
    settings = { ...settings, vat: 'excluded' };
    const { page } = create();
    expect(page.canRetryNow(row({ state: 'pending', is_new_invoice: true }))).toBeFalse();
    const sent = row({ state: 'pending' });
    expect(page.canRetryNow(sent)).toBeTrue();
    expect(page.stateLabel(sent)).toContain('se reintenta sola');
    expect(page.canRetryNow(row({ state: 'credit_attention' }))).toBeTrue();

    const unfinished = row({ state: 'issued', last_error: 'sin cuenta' });
    expect(page.canRetry(unfinished)).toBeTrue();
    expect(page.canRetryNow(unfinished)).toBeTrue();
    expect(page.stateLabel(unfinished)).toContain('falta registrar el pago');
    expect(page.canRetry(row({ state: 'issued' }))).toBeFalse();
  });

  it('off, it does not promise that a pending invoice is retried', () => {
    settings = { ...settings, enabled: true, vat: 'excluded' };
    const { page } = create();
    const pending = row({ state: 'pending', is_new_invoice: true });
    expect(page.stateLabel(pending)).toContain('se reintenta sola');
    page.settings.set({ ...settings, enabled: false });
    expect(page.stateLabel(pending)).toContain('la facturación está apagada');
    page.settings.set({ ...settings, live: false });
    expect(page.stateLabel(pending)).toContain('no está en producción');
  });

  it('says so when Vendix is not invoicing in production', () => {
    settings = { ...settings, live: false, vat_responsible: false };
    const { text } = create();
    expect(text()).toContain('no está en producción');
    expect(text()).toContain('no figura como responsable de IVA');
  });
});
