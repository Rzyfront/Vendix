import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore, MockStore } from '@ngrx/store/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { NEVER, Observable, Subject, of, throwError } from 'rxjs';
import {
  PayrollRunDetailComponent,
  PAYROLL_PLAN_NOTICE,
} from './payroll-run-detail.component';
import { PayrollService } from '../../../services/payroll.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { DialogService } from '../../../../../../../shared/components/dialog/dialog.service';
import { AccessGateService } from '../../../../../../../core/services/access-gate.service';
import { PayrollRun } from '../../../interfaces/payroll.interface';
import * as selectors from '../../../state/selectors/payroll.selectors';
import {
  approvePayrollRun,
  approvePayrollRunSuccess,
  calculatePayrollRun,
  payPayrollRun,
  regularizePayrollRunWithholdings,
  revertPayrollRunApproval,
  sendPayrollRun,
} from '../../../state/actions/payroll.actions';

const LITERAL =
  'Si estás obligado a facturar electrónicamente, necesitas emitirlo con un plan que lo incluya o con tu proveedor actual';

const run = (status: PayrollRun['status']): PayrollRun =>
  ({
    id: 77,
    organization_id: 1,
    payroll_number: 'NOM-2026-0001',
    status,
    frequency: 'monthly',
    period_start: '2026-04-01T00:00:00.000Z',
    period_end: '2026-04-30T00:00:00.000Z',
    total_earnings: 1000,
    total_deductions: 100,
    total_employer_costs: 200,
    total_net_pay: 900,
    items: [],
    created_at: '',
    updated_at: '',
  }) as PayrollRun;

describe('PayrollRunDetailComponent · pago sin nómina electrónica (FQ3)', () => {
  let fixture: ComponentFixture<PayrollRunDetailComponent>;
  let store: MockStore;
  let actions$: Observable<any> = NEVER;
  const emission = signal<boolean | null>(null);
  const getLegalValuesNotice = jasmine.createSpy('getLegalValuesNotice');
  const confirm = jasmine.createSpy('confirm');

  const setup = async (
    status: PayrollRun['status'],
    canEmit: boolean | null,
    // The detail always carries it; by default, a store that transmits if its plan does.
    canTransmit: boolean = canEmit !== false,
  ) => {
    emission.set(canEmit);
    fixture = TestBed.createComponent(PayrollRunDetailComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('payrollRun', { ...run(status), can_transmit: canTransmit });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(() => {
    actions$ = NEVER;
    TestBed.configureTestingModule({
      imports: [PayrollRunDetailComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({
          selectors: [
            { selector: selectors.selectDianStatusByRun, value: {} },
            { selector: selectors.selectDianLoading, value: false },
            { selector: selectors.selectAvailableBanks, value: [] },
            { selector: selectors.selectAvailableBanksLoading, value: false },
            { selector: selectors.selectBankValidationResult, value: null },
            { selector: selectors.selectBankValidationLoading, value: false },
            { selector: selectors.selectBankExportResult, value: null },
            { selector: selectors.selectBankExportLoading, value: false },
          ],
        }),
        provideMockActions(() => actions$),
        {
          provide: PayrollService,
          useValue: { getNovelties: () => of({ data: [] }), getLegalValuesNotice },
        },
        {
          provide: DialogService,
          useValue: { confirm },
        },
        {
          provide: CurrencyFormatService,
          useValue: { format: (v: number) => `$${v}`, loadCurrency: () => undefined },
        },
        {
          provide: AccessGateService,
          useValue: {
            planSwitch: (key: string) =>
              key === 'electronic_emission_enabled' ? emission() : null,
          },
        },
      ],
    });
    getLegalValuesNotice.calls.reset();
    getLegalValuesNotice.and.returnValue(of(null));
    confirm.calls.reset();
    store = TestBed.inject(MockStore);
    spyOn(store, 'dispatch');
  });

  // QUI-1416: figures of the year, checked before calculating.
  const settle = () => new Promise((resolve) => setTimeout(resolve));
  const calculated = () =>
    (store.dispatch as jasmine.Spy).calls
      .allArgs()
      .filter(([action]) => (action as { type: string }).type === calculatePayrollRun.type).length;

  for (const step of ['onNextStep', 'onFastTrack'] as const) {
    it(`QUI-1416 ${step}: sin aviso calcula de una vez`, async () => {
      await setup('draft', false);
      void fixture.componentInstance[step]();
      await settle();
      expect(confirm).not.toHaveBeenCalled();
      expect(calculated()).toBe(1);
    });

    it(`QUI-1416 ${step}: con aviso, «Volver» no calcula y «Calcular así» sí`, async () => {
      await setup('draft', false);
      getLegalValuesNotice.and.returnValue(of('Falta cargar el salario mínimo de 2027.'));
      confirm.and.resolveTo(false);
      await fixture.componentInstance[step]();
      expect(confirm.calls.mostRecent().args[0].message).toContain('2027');
      expect(calculated()).toBe(0);
      expect(fixture.componentInstance.loading()).toBeFalse();
      expect(fixture.componentInstance.fastTracking()).toBeFalse();

      confirm.and.resolveTo(true);
      void fixture.componentInstance[step]();
      await settle();
      expect(calculated()).toBe(1);
    });

    it(`QUI-1416 ${step}: si la consulta del aviso falla, lo dice y pregunta`, async () => {
      await setup('draft', false);
      getLegalValuesNotice.and.returnValue(throwError(() => new Error('red')));
      confirm.and.resolveTo(false);
      await fixture.componentInstance[step]();
      expect(confirm.calls.mostRecent().args[0].title).toContain('No pudimos comprobar');
      expect(calculated()).toBe(0);
      expect(fixture.componentInstance.loading()).toBeFalse();

      confirm.and.resolveTo(true);
      void fixture.componentInstance[step]();
      await settle();
      expect(calculated()).toBe(1);
    });
  }

  it('exports the literal R10 line', () => {
    expect(PAYROLL_PLAN_NOTICE).toBe(LITERAL);
  });

  it('approved + plan without electronic payroll: «Marcar Pagada» is offered with the neutral line', async () => {
    await setup('approved', false);
    expect(text()).toContain('Marcar Pagada');
    expect(text()).toContain(LITERAL);
    expect(text()).not.toContain('Enviada');
  });

  it('approved + plan without electronic payroll: the main button pays, it does not send', async () => {
    await setup('approved', false);
    void fixture.componentInstance.onNextStep();
    await settle();
    expect(store.dispatch).toHaveBeenCalledWith(payPayrollRun({ id: 77 }));
    expect(store.dispatch).not.toHaveBeenCalledWith(sendPayrollRun({ id: 77 }));
  });

  it('approved + transmitting plan: unchanged, the main button sends and no plan line shows', async () => {
    await setup('approved', true);
    expect(text()).not.toContain(LITERAL);
    expect(text()).toContain('Enviada');
    void fixture.componentInstance.onNextStep();
    await settle();
    expect(store.dispatch).toHaveBeenCalledWith(sendPayrollRun({ id: 77 }));
  });

  it('plan not defined (null) never restricts', async () => {
    await setup('approved', null);
    expect(text()).not.toContain(LITERAL);
  });

  it('«Cancelar esta nomina» only appears in states that can be cancelled', async () => {
    await setup('sent', true);
    expect(text()).not.toContain('Cancelar esta nómina');
    await setup('approved', true);
    expect(text()).toContain('Cancelar esta nómina');
  });

  it('QUI-1427: sin confirmar no es rechazo, y se puede reenviar', async () => {
    await setup('approved', true, true);
    fixture.componentRef.setInput('payrollRun', {
      ...run('approved'),
      can_transmit: true,
      dian_status: 'pending',
    });
    fixture.detectChanges();
    expect(text()).toContain('Sin confirmar');
    expect(text()).not.toContain('Rechazado');
    expect(text()).toContain('no se repite lo que ya aceptó');
    expect(text()).toContain('Reenviar a la DIAN');
  });

  describe('FQ3 r1 · P1-2: «no transmite» = plan bloqueado || habilitación inactiva (criterio del backend)', () => {
    it('plan completo SIN habilitación (can_transmit=false): «Marcar Pagada», paga y explica la habilitación', async () => {
      await setup('approved', true, false);
      expect(text()).toContain('Marcar Pagada');
      expect(text()).not.toContain('Enviada');
      expect(text()).toContain('no tiene activa la habilitación de nómina electrónica');
      expect(text()).not.toContain('Enviar a la DIAN');
      expect(text()).toContain('Activar nómina electrónica');
      expect(text()).not.toContain('Tu plan no incluye la nómina electrónica');
      void fixture.componentInstance.onNextStep();
      await settle();
      expect(store.dispatch).toHaveBeenCalledWith(payPayrollRun({ id: 77 }));
      expect(store.dispatch).not.toHaveBeenCalledWith(sendPayrollRun({ id: 77 }));
    });

    it('plan bloqueado (can_transmit=false): «Marcar Pagada» y el aviso del plan', async () => {
      await setup('approved', false, false);
      expect(text()).toContain('Marcar Pagada');
      expect(text()).toContain('Tu plan no incluye la nómina electrónica');
      void fixture.componentInstance.onNextStep();
      await settle();
      expect(store.dispatch).toHaveBeenCalledWith(payPayrollRun({ id: 77 }));
    });

    it('plan completo y habilitación activa (can_transmit=true): envía a la DIAN', async () => {
      await setup('approved', true, true);
      expect(text()).not.toContain(LITERAL);
      expect(text()).toContain('Enviar a la DIAN');
      expect(text()).not.toContain('Activar nómina electrónica');
      void fixture.componentInstance.onNextStep();
      await settle();
      expect(store.dispatch).toHaveBeenCalledWith(sendPayrollRun({ id: 77 }));
    });

    it('P3-1: la línea neutra junto a «Marcar Pagada» también se ve en móvil', async () => {
      await setup('approved', true, false);
      const notice = (fixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="payroll-pay-notice"]',
      );
      expect(notice).not.toBeNull();
      expect(notice!.classList.contains('hidden')).toBeFalse();
    });
  });

  describe('QUI-1417 ($16): abrir y volver a abrir', () => {
    const show = async (value: PayrollRun | null, loadFailed = false) => {
      fixture.componentRef.setInput('payrollRun', value);
      fixture.componentRef.setInput('loadFailed', loadFailed);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('mientras carga el detalle (fila de la lista) no ofrece ninguna acción', async () => {
      await setup('approved', true, false);
      await show(run('approved'));
      expect(text()).toContain('Cargando nómina');
      for (const action of ['Marcar Pagada', 'Enviar', 'Enviada', 'Revertir aprobación', 'Cancelar esta nómina', '0 empleados']) {
        expect(text()).not.toContain(action);
      }
      (store.dispatch as jasmine.Spy).calls.reset();
      await fixture.componentInstance.onNextStep();
      await fixture.componentInstance.onFastTrack();
      expect(store.dispatch).not.toHaveBeenCalled();
    });

    it('si el detalle no carga, lo dice y deja reintentar', async () => {
      await setup('approved', true, false);
      const retry = jasmine.createSpy('retry');
      fixture.componentInstance.retryLoad.subscribe(retry);
      await show(run('approved'), true);
      expect(text()).toContain('No se pudo cargar el detalle');
      (fixture.nativeElement as HTMLElement)
        .querySelector<HTMLButtonElement>('[data-testid="payroll-run-loading"] button')!
        .click();
      expect(retry).toHaveBeenCalledTimes(1);
    });

    it('«Enviar a la DIAN» solo sale si la tienda tiene nómina electrónica', async () => {
      await setup('approved', true, false);
      expect(text()).not.toContain('Enviar a la DIAN');
      await setup('approved', true, true);
      expect(text()).toContain('Enviar a la DIAN');
    });

    it('lo que quedó a medio confirmar en una nómina no pasa a la siguiente', async () => {
      await setup('approved', false, false);
      fixture.componentInstance.quickProcessEnabled.set(true);
      fixture.componentInstance.cancelConfirmStep.set(2);
      fixture.componentInstance.revertConfirm.set(true);
      await show({ ...run('approved'), id: 78, can_transmit: false });
      expect(fixture.componentInstance.quickProcessEnabled()).toBeFalse();
      expect(fixture.componentInstance.cancelConfirmStep()).toBe(0);
      expect(fixture.componentInstance.revertConfirm()).toBeFalse();
    });
  });

  describe('QUI-1417: avisos de retención y estado de la DIAN guardado', () => {
    for (const warned of [true, false]) {
      it(`«Procesar Completo» ${warned ? 'se detiene en «Aprobada» si falta la retención' : 'sin avisos sigue hasta pagar'}`, async () => {
        const answers = new Subject<any>();
        actions$ = answers;
        await setup('calculated', false, false);
        fixture.componentInstance.quickProcessEnabled.set(true);
        await fixture.componentInstance.onFastTrack();
        expect(store.dispatch).toHaveBeenCalledWith(approvePayrollRun({ id: 77 }));

        answers.next(
          approvePayrollRunSuccess({
            payrollRun: {
              ...run('approved'),
              can_transmit: false,
              ...(warned && { accounting_warnings: ['Falta el concepto'] }),
            },
          }),
        );
        await settle();

        const paid = (store.dispatch as jasmine.Spy).calls
          .allArgs()
          .some(([action]) => action.type === payPayrollRun.type);
        expect(paid).toBe(!warned);
        expect(fixture.componentInstance.fastTracking()).toBe(!warned);
        expect(fixture.componentInstance.quickProcessEnabled()).toBe(!warned);
      });
    }

    for (const [status, says, omits] of [
      ['approved', 'Se vuelve a intentar al marcarla como pagada y quedará en la declaración del mes en que se registre', 'tu contador'],
      ['paid', 'tu contador debe sumarla', 'Se vuelve a intentar al marcarla'],
    ] as const) {
      it(`retención pendiente en «${status}»: el detalle lo dice y se quita al registrarse`, async () => {
        await setup(status, false, false);
        const show = async (withholdings_pending: boolean) => {
          fixture.componentRef.setInput('payrollRun', {
            ...run(status),
            can_transmit: false,
            withholdings_pending,
          });
          fixture.detectChanges();
          await fixture.whenStable();
          fixture.detectChanges();
        };
        const notice = () =>
          (fixture.nativeElement as HTMLElement)
            .querySelector('[data-testid="withholdings-pending"]')
            ?.textContent?.replace(/\s+/g, ' ');
        await show(true);
        expect(notice()).toContain(says);
        expect(notice()).not.toContain(omits);
        await show(false);
        expect(notice()).toBeUndefined();
      });
    }

    for (const [step, status, transmits, pending, asks] of [
      ['onNextStep', 'approved', false, true, true],
      ['onNextStep', 'sent', true, true, true],
      ['onNextStep', 'accepted', true, true, true],
      ['onFastTrack', 'approved', false, true, true],
      ['onNextStep', 'approved', false, false, false],
    ] as const) {
      it(`${step} en «${status}» ${asks ? 'pide confirmar antes de pagar con la retención pendiente' : 'paga de una vez sin retención pendiente'}`, async () => {
        await setup(status, transmits, transmits);
        fixture.componentRef.setInput('payrollRun', {
          ...run(status),
          can_transmit: transmits,
          withholdings_pending: pending,
        });
        fixture.detectChanges();
        const paid = () =>
          (store.dispatch as jasmine.Spy).calls
            .allArgs()
            .filter(([action]) => action.type === payPayrollRun.type).length;

        if (asks) {
          confirm.and.resolveTo(false);
          await fixture.componentInstance[step]();
          expect(confirm.calls.mostRecent().args[0].message).toContain(
            'por última vez y quedará en la declaración de este mes',
          );
          expect(paid()).toBe(0);
          expect(fixture.componentInstance.loading()).toBeFalse();
          confirm.and.resolveTo(true);
        }
        void fixture.componentInstance[step]();
        await settle();
        expect(confirm).toHaveBeenCalledTimes(asks ? 2 : 0);
        expect(paid()).toBe(1);
      });
    }

    it('una nómina «Rechazada» no muestra un botón vacío', async () => {
      await setup('rejected', false, false);
      expect(fixture.componentInstance.canProcess).toBeFalse();
      const empty = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('[slot="footer"] app-button'),
      ).filter((button) => !button.textContent?.trim());
      expect(empty).toEqual([]);
    });

    it('una nómina ya aceptada por la DIAN lo dice al recargar y no ofrece enviarla otra vez', async () => {
      await setup('paid', true, true);
      expect(text()).toContain('Enviar a la DIAN');
      fixture.componentRef.setInput('payrollRun', {
        ...run('paid'),
        can_transmit: true,
        dian_status: 'accepted',
        cune: 'cune-guardado',
      });
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(text()).toContain('Aceptado');
      expect(text()).toContain('cune-guardado');
      expect(text()).not.toMatch(/(Enviar|Reenviar) a la DIAN/);
    });
  });

  it('never prints the internal run id', async () => {
    await setup('approved', false);
    expect(text()).not.toMatch(/\b77\b/);
  });

  describe('FQ3 r2 · P2-2: «Revertir aprobación»', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const setRun = async (value: PayrollRun) => {
      fixture.componentRef.setInput('payrollRun', value);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('an approved run (unpaid, not transmitted) offers it; confirming sends the reason', async () => {
      await setup('approved', false, false);
      expect(text()).toContain('Revertir aprobación');

      (el().querySelector('[data-testid="revert-approval-open"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(text()).toContain('La nómina vuelve a «Calculada»');
      const input = el().querySelector('[data-testid="revert-approval-reason"]') as HTMLInputElement;
      input.value = 'Periodo equivocado';
      input.dispatchEvent(new Event('input'));
      fixture.componentInstance.onRevertApproval();

      expect(store.dispatch).toHaveBeenCalledWith(
        revertPayrollRunApproval({ id: 77, reason: 'Periodo equivocado' }),
      );
    });

    it('is not offered once paid, sent, or for a run transmitted to DIAN', async () => {
      await setup('paid', false, false);
      expect(text()).not.toContain('Revertir aprobación');
      await setup('sent', true, true);
      expect(text()).not.toContain('Revertir aprobación');
      await setup('approved', true, true);
      await setRun({ ...run('approved'), can_transmit: true, cune: 'cune-1', dian_status: 'accepted' });
      expect(text()).not.toContain('Revertir aprobación');
    });
  });

  describe('QUI-1125 · DT-88: «Regularizar retención»', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const setRun = async (value: PayrollRun) => {
      fixture.componentRef.setInput('payrollRun', value);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('a run that needs it explains why and confirming sends the note', async () => {
      await setup('approved', false, false);
      await setRun({ ...run('approved'), can_transmit: false, withholdings_regularization_required: true });
      expect(text()).toContain('Esta nómina necesita regularizar su retención antes de pagarse');

      expect(el().querySelector('[data-testid="regularize-withholdings-open"]')).not.toBeNull();
      fixture.componentInstance.regularizeConfirm.set(true);
      fixture.detectChanges();
      const input = el().querySelector('[data-testid="regularize-withholdings-note"]') as HTMLInputElement;
      input.value = 'Revisado con el contador';
      input.dispatchEvent(new Event('input'));
      fixture.componentInstance.onRegularizeWithholdings();

      expect(store.dispatch).toHaveBeenCalledWith(
        regularizePayrollRunWithholdings({ id: 77, note: 'Revisado con el contador' }),
      );
    });

    it('a paid run without its withholding gets a truthful notice and the retroactive regularization', async () => {
      await setup('paid', false, false);
      await setRun({ ...run('paid'), can_transmit: false, withholdings_regularization_required: true });

      expect(text()).toContain('La retención de esta nómina pagada no está registrada');
      expect(text()).toContain('no cambia el pago ni los asientos contables');
      expect(text()).not.toContain('ya está registrada');
      expect(el().querySelector('[data-testid="regularize-withholdings-open"]')).not.toBeNull();
    });

    it('an unverifiable cutoff tells the user to contact support', async () => {
      await setup('approved', false, false);
      await setRun({ ...run('approved'), can_transmit: false, withholdings_cutoff_unverifiable: true });

      expect(el().querySelector('[data-testid="withholdings-cutoff-unverifiable"]')).not.toBeNull();
      expect(text()).toContain('No se puede verificar el corte de retención');
      expect(text()).toContain('Contacta a soporte');
    });

    it('is not shown for a run that does not need it', async () => {
      await setup('approved', false, false);
      expect(text()).not.toContain('Regularizar retención');
      await setRun({ ...run('approved'), can_transmit: false, withholdings_regularization_required: false });
      expect(text()).not.toContain('Regularizar retención');
    });
  });
});
