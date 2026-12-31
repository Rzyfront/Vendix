import { MonoTypeOperatorFunction, Observable, ReplaySubject } from 'rxjs';

/**
 * Deja terminar la petición aunque quien la pidió se vaya: salir de la pantalla
 * no corta un cobro en curso ni lo que se haga con su respuesta. Lo que toca la
 * pantalla va después, detrás de `takeUntilDestroyed`.
 */
export function finishInBackground<T>(): MonoTypeOperatorFunction<T> {
  return (source) =>
    new Observable<T>((subscriber) => {
      const result = new ReplaySubject<T>();
      const subscription = result.subscribe(subscriber);
      source.subscribe(result);
      return subscription;
    });
}
