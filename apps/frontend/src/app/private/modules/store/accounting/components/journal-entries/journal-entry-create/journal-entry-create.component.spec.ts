import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Actions } from '@ngrx/effects';
import { Action, Store } from '@ngrx/store';
import { provideMockStore } from '@ngrx/store/testing';
import { of, Subject } from 'rxjs';

import { AccountingService } from '../../../services/accounting.service';
import { createEntryFailure, createEntrySuccess } from '../../../state/actions/accounting.actions';
import { entryErrorMessage } from '../../../state/effects/entry-error-message.util';
import { selectOpenFiscalPeriods } from '../../../state/selectors/accounting.selectors';
import { ToastService } from '../../../../../../../shared/components/index';
import { JournalEntryCreateComponent } from './journal-entry-create.component';

/** QUI-1420 · Como contador, si el asiento no se guarda, no quiero perder lo escrito. */
describe('Nuevo asiento: guardar y fallar (QUI-1420)', () => {
  function build() {
    const actions = new Subject<Action>();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideMockStore({ selectors: [{ selector: selectOpenFiscalPeriods, value: [] }] }),
        { provide: Actions, useValue: new Actions(actions) },
        {
          provide: AccountingService,
          useValue: { getSourceDocumentTypes: () => of({ success: true, data: [] }) },
        },
      ],
    });
    TestBed.overrideComponent(JournalEntryCreateComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(JournalEntryCreateComponent);
    const component = fixture.componentInstance;
    const toast = spyOn(TestBed.inject(ToastService), 'error');
    const dispatch = spyOn(TestBed.inject(Store), 'dispatch');
    const open: boolean[] = [];
    component.isOpenChange.subscribe((value) => open.push(value));
    component.form.patchValue({
      entry_type: 'adjustment',
      fiscal_period_id: 3,
      entry_date: '2026-12-10',
      description: 'Ajuste de caja',
    });
    component.lines.at(0).patchValue({ account_id: 1, debit_amount: 100 });
    component.lines.at(1).patchValue({ account_id: 2, credit_amount: 100 });
    return { component, fixture, toast, actions, dispatch, open };
  }

  it('solo ofrece los tipos que se pueden crear a mano', () => {
    const { component } = build();
    expect(component.entry_type_options.map((o) => o.value)).toEqual([
      'manual',
      'adjustment',
      'closing',
      'opening',
    ]);
  });

  it('si falla, sigue abierta con lo escrito y el motivo, y deja reintentar', () => {
    const { component, actions, dispatch, open } = build();
    component.onSubmit();
    expect(component.is_submitting()).toBeTrue();
    expect(component.canClose()).toBeFalse();

    actions.next(createEntryFailure({ error: 'El asiento no cuadra.' }));
    expect(open).toEqual([]);
    expect(component.submit_error()).toBe('El asiento no cuadra.');
    expect(component.form.value.description).toBe('Ajuste de caja');
    expect(component.lines.at(0).value.debit_amount).toBe(100);

    component.onSubmit();
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(component.submit_error()).toBeNull();
  });

  it('se cierra y se limpia solo cuando el servidor confirma', () => {
    const { component, actions, dispatch, open } = build();
    component.onSubmit();
    component.onSubmit();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(open).toEqual([]);

    actions.next(createEntrySuccess({ entry: { id: 9 } as never }));
    expect(open).toEqual([false]);
    expect(component.is_submitting()).toBeFalse();
    expect(component.form.value.description).toBe('');
  });

  it('si la persona sale mientras se guarda, el fallo se avisa una sola vez', () => {
    const { component, fixture, toast, actions } = build();
    component.onSubmit();
    fixture.destroy();
    expect(toast).not.toHaveBeenCalled();
    actions.next(createEntryFailure({ error: 'El asiento no cuadra.' }));
    actions.next(createEntryFailure({ error: 'Otro.' }));
    expect(toast).toHaveBeenCalledOnceWith('El asiento no cuadra.');
  });

  it('con la ventana abierta no sale el mensaje emergente, y otra ventana no muestra ese fallo', () => {
    const { component, toast, actions } = build();
    actions.next(createEntryFailure({ error: 'De otra ventana.' }));
    expect(component.submit_error()).toBeNull();
    component.onSubmit();
    actions.next(createEntryFailure({ error: 'El asiento no cuadra.' }));
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('entryErrorMessage (QUI-1420)', () => {
  const http = (error: unknown, status = 400) => new HttpErrorResponse({ status, error });

  it('traduce los campos rechazados a lo que se ve en pantalla', () => {
    const message = entryErrorMessage(
      http({
        message: 'Validation failed',
        details: {
          validationErrors: [
            'entry_type must be one of the following values: manual',
            'lines.0.account_id must be a number conforming to the specified constraints',
          ],
        },
      }),
    );
    expect(message).toBe('Revisa el tipo de asiento, la cuenta de la línea 1 e inténtalo de nuevo.');
  });

  it('sin respuesta del servidor, pide revisar la lista antes de repetir', () => {
    for (const status of [0, 502, 504]) {
      expect(entryErrorMessage(http(null, status))).toContain('no sabemos si el asiento se guardó');
    }
  });

  it('muestra el motivo en español del servidor y nunca «Validation failed»', () => {
    expect(entryErrorMessage(http({ message: 'El asiento no cuadra: revisa las líneas.' }))).toBe(
      'El asiento no cuadra: revisa las líneas.',
    );
    expect(entryErrorMessage(http({ message: 'Validation failed' }))).toBe(
      'No se pudo crear el asiento. Revisa los datos e inténtalo de nuevo.',
    );
  });
});
