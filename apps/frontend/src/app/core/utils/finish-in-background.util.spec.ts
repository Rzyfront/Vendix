import { Subject, tap } from 'rxjs';
import { finishInBackground } from './finish-in-background.util';

describe('finishInBackground', () => {
  it('salir antes de la respuesta no corta la petición ni lo que va antes', () => {
    const request = new Subject<number>();
    const ticket = jasmine.createSpy('ticket');
    const screen = jasmine.createSpy('screen');
    const subscription = request.pipe(tap(ticket), finishInBackground()).subscribe(screen);

    subscription.unsubscribe();
    request.next(7);

    expect(ticket).toHaveBeenCalledOnceWith(7);
    expect(screen).not.toHaveBeenCalled();
  });

  it('quien se queda recibe la respuesta o el error una vez', () => {
    const request = new Subject<number>();
    const next = jasmine.createSpy('next');
    const error = jasmine.createSpy('error');
    request.pipe(finishInBackground()).subscribe({ next, error });
    request.next(7);
    request.error('red');
    expect(next).toHaveBeenCalledOnceWith(7);
    expect(error).toHaveBeenCalledOnceWith('red');
  });
});
