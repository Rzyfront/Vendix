import { provideZonelessChangeDetection } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  PurchaseDueRuleService,
  type StorePurchaseDueRule,
} from '../../../inventory/services/purchase-due-rule.service';
import { SettingsDraftService } from '../settings-draft.service';
import { PurchasesEditor } from './purchases.editor';

/**
 * Como dueño en Configuración, quiero decidir cuándo vence una compra a cuotas
 * y a qué compras aplica, para que Cuentas por Pagar me avise como acordé.
 */
describe('PurchasesEditor (QUI-1453)', () => {
  let api: jasmine.SpyObj<PurchaseDueRuleService>;
  let confirmChoice: jasmine.Spy;
  let fixture: ComponentFixture<PurchasesEditor>;
  let drafts: SettingsDraftService;

  const open = async (view: Partial<StorePurchaseDueRule> = {}) => {
    api = jasmine.createSpyObj<PurchaseDueRuleService>('PurchaseDueRuleService', ['storeRule', 'saveStoreRule']);
    api.storeRule.and.returnValue(of({ rule: 'days', days: 30, open_purchases: 2, ...view }));
    api.saveStoreRule.and.returnValue(of({ updated_payables: 0 }));
    confirmChoice = jasmine.createSpy('confirmChoice');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: PurchaseDueRuleService, useValue: api },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasAnyPermission: () => true } },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: DialogService, useValue: { confirmChoice } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    });
    fixture = TestBed.createComponent(PurchasesEditor);
    drafts = TestBed.inject(SettingsDraftService);
    await fixture.whenStable();
  };

  it('quien no la ha cambiado ve los 30 días de siempre, sin cambios por guardar', async () => {
    await open();
    expect(fixture.componentInstance.rule()).toBe('days');
    expect(fixture.componentInstance.daysText()).toBe('30');
    expect(drafts.dirty()).toBeFalse();
  });

  for (const [answer, apply_to_open] of [['cancel', false], ['confirm', true]] as const) {
    it(`con compras abiertas pregunta y guarda (${answer})`, async () => {
      await open();
      confirmChoice.and.resolveTo(answer);
      fixture.componentInstance.rule.set('next_installment');
      expect(await drafts.save()).toBeTrue();
      expect(api.saveStoreRule).toHaveBeenCalledOnceWith({ rule: 'next_installment', apply_to_open });
      expect(drafts.dirty()).toBeFalse();
    });
  }

  it('cerrar la pregunta no guarda nada y deja el cambio en pantalla', async () => {
    await open();
    confirmChoice.and.resolveTo('dismiss');
    fixture.componentInstance.rule.set('last_installment');
    expect(await drafts.save()).toBeFalse();
    expect(api.saveStoreRule).not.toHaveBeenCalled();
    expect(drafts.dirty()).toBeTrue();
  });

  it('sin compras abiertas guarda sin preguntar', async () => {
    await open({ open_purchases: 0 });
    fixture.componentInstance.daysText.set('45');
    expect(await drafts.save()).toBeTrue();
    expect(confirmChoice).not.toHaveBeenCalled();
    expect(api.saveStoreRule).toHaveBeenCalledOnceWith({ rule: 'days', days: 45, apply_to_open: false });
  });

  it('no deja guardar días fuera de rango', async () => {
    await open();
    for (const text of ['', '0', '366', '1,5', 'x']) {
      fixture.componentInstance.daysText.set(text);
      expect(drafts.canSave()).withContext(text).toBeFalse();
    }
  });
});
