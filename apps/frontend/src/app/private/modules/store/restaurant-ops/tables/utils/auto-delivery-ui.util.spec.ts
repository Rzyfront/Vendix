import type { DestroyRef } from '@angular/core';
import { Subject } from 'rxjs';
import type { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { offerUndoAdded } from './auto-delivery-ui.util';

/** «Deshacer» sigue a la vista al salir de la mesa o de la estación. */
describe('offerUndoAdded', () => {
  function offer() {
    const toast = jasmine.createSpyObj<ToastService>('ToastService', [
      'show', 'dismiss', 'success', 'warning', 'error',
    ]);
    const screen = { destroyed: false, onDestroy: () => () => undefined };
    const answer = new Subject<unknown>();
    const undo = jasmine.createSpy('undo').and.returnValue(answer);
    const onDone = jasmine.createSpy('onDone');
    offerUndoAdded(toast, screen as DestroyRef, 'Agregado', undo, onDone);
    const press = () => toast.show.calls.mostRecent().args[0].action!.onClick();
    return { toast, screen, answer, undo, onDone, press };
  }

  it('en la pantalla quita, avisa y recarga la cuenta', () => {
    const { toast, answer, onDone, press } = offer();
    press();
    answer.next({ data: { failed: [] } });
    expect(toast.success).toHaveBeenCalledOnceWith('Se quitó lo que agregaste');
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('fuera de la pantalla también quita y avisa, sin recargar', () => {
    const { toast, screen, answer, undo, onDone, press } = offer();
    screen.destroyed = true;
    press();
    expect(undo).toHaveBeenCalledTimes(1);
    answer.next({ data: { failed: [] } });
    expect(toast.success).toHaveBeenCalledOnceWith('Se quitó lo que agregaste');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('si se sale mientras responde y no se pudo, dice por qué', () => {
    const { toast, screen, answer, onDone, press } = offer();
    press();
    screen.destroyed = true;
    answer.error('La cuenta ya está pagada');
    expect(toast.error).toHaveBeenCalledOnceWith('La cuenta ya está pagada');
    expect(onDone).not.toHaveBeenCalled();
  });
});
