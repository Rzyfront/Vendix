import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { HeldNotice } from '../../interfaces/notice-source.interface';
import { PaymentAssistantService } from '../../services/payment-assistant.service';
import { HeldNoticesComponent } from './held-notices.component';

const held: HeldNotice = {
  id: 4,
  reason: 'several_stores',
  bank_name: 'Bancolombia',
  amount: 50_000,
  occurred_at: '2026-12-27T14:00:00.000Z',
  received_at: '2026-12-27T14:01:00.000Z',
  payer_name: 'PERSONA DE EJEMPLO',
  destination_account_last4: '1234',
  trusted: true,
  source: { name: 'Correo del grupo', email: 'pagos@ejemplo.co' },
  stores: [{ id: 7, name: 'Centro' }, { id: 9, name: 'Norte' }],
};

describe('HeldNoticesComponent (QUI-1467)', () => {
  let api: jasmine.SpyObj<PaymentAssistantService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  let fixture: ComponentFixture<HeldNoticesComponent>;

  async function settle(): Promise<void> {
    fixture.detectChanges();
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  async function open(notices: HeldNotice[], canValidate = true, forOwner = 0): Promise<jasmine.Spy> {
    api = jasmine.createSpyObj<PaymentAssistantService>('PaymentAssistantService', ['heldNotices', 'heldForOwner', 'assignHeldNotice', 'discardHeldNotice']);
    api.heldNotices.and.returnValues(of(notices), of([]));
    api.heldForOwner.and.returnValue(of(forOwner));
    api.assignHeldNotice.and.returnValue(of(undefined));
    api.discardHeldNotice.and.returnValue(of(undefined));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [HeldNoticesComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PaymentAssistantService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        { provide: AuthFacade, useValue: { hasPermission: () => canValidate } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$ ${v}` } },
      ],
    });
    fixture = TestBed.createComponent(HeldNoticesComponent);
    const placed = jasmine.createSpy('placed');
    fixture.componentInstance.placed.subscribe(placed);
    await settle();
    return placed;
  }
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  async function press(label: string): Promise<void> {
    [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')].find((b) => b.textContent?.includes(label))?.click();
    await settle();
  }

  it('without held notices, or without permission to validate, nothing is shown', async () => {
    await open([]);
    expect(text().trim()).toBe('');
    TestBed.resetTestingModule();
    await open([held], false);
    expect(api.heldNotices).not.toHaveBeenCalled();
    expect(text().trim()).toBe('');
  });

  it('explains the doubt and sends the notice to the chosen store', async () => {
    const placed = await open([held]);
    expect(text()).toContain('¿De qué tienda es este pago?');
    expect(text()).toContain('$ 50000');
    expect(text()).toContain('Correo del grupo');
    expect(text()).toContain('Más de una tienda');
    await press('Norte');
    expect(api.assignHeldNotice).toHaveBeenCalledOnceWith(4, 9);
    expect(toast.success).toHaveBeenCalledWith('Aviso enviado a Norte');
    expect(placed).toHaveBeenCalledTimes(1);
    expect(text().trim()).toBe('');
  });

  it('who cannot answer reads that it waits for the owner, without any detail', async () => {
    await open([], true, 1);
    expect(text().trim()).toBe('1 aviso espera que el dueño diga de qué tienda es');
    TestBed.resetTestingModule();
    await open([], true, 2);
    expect(text()).toContain('2 avisos esperan que el dueño diga de qué tienda es');
    expect(text()).not.toContain('¿De qué tienda es este pago?');
  });

  it('says so when the notice could not be proven', async () => {
    await open([held]);
    expect(text()).not.toContain('No pudimos comprobar');
    TestBed.resetTestingModule();
    await open([{ ...held, trusted: false }]);
    expect(text()).toContain('No pudimos comprobar que este aviso sea auténtico');
  });

  it('discarding asks first', async () => {
    await open([held]);
    dialog.confirm.and.resolveTo(false);
    await press('No es una venta');
    expect(api.discardHeldNotice).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await press('No es una venta');
    expect(api.discardHeldNotice).toHaveBeenCalledOnceWith(4);
  });

  it('when someone else already answered it says so and reads the list again', async () => {
    const placed = await open([held]);
    api.assignHeldNotice.and.returnValue(throwError(() => new Error('taken')));
    await press('Centro');
    expect(toast.error).toHaveBeenCalled();
    expect(placed).not.toHaveBeenCalled();
    expect(api.heldNotices).toHaveBeenCalledTimes(2);
  });
});
