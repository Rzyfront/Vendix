import {
  ApplicationRef,
  ComponentRef,
  EnvironmentInjector,
  Injectable,
  Type,
  createComponent,
  inject,
} from '@angular/core';
import { Observable, catchError, defer, of, switchMap, tap, throwError } from 'rxjs';
import { parseApiError } from '../../../core/utils/parse-api-error';
import { ConfirmationModalComponent } from '../confirmation-modal/confirmation-modal.component';
import { ToastService } from '../toast/toast.service';
import {
  LineTaxAnswer,
  PendingPurchaseTax,
  PurchaseTaxConfirmModalComponent,
} from './purchase-tax-confirm-modal.component';

export const PO_TAX_UNCONFIRMED = 'PO_TAX_UNCONFIRMED_001';

/** Respuesta de `PATCH …/purchase-orders/:id/confirm-tax`. */
export interface ConfirmLineTaxesResponse {
  data?: { warning?: string | null };
}

/**
 * El freno del IVA sin confirmar en las pantallas de Compras. No pasa por
 * `DialogService`: allí Vexi puede responder «cancelar», y aquí un «no» es
 * una declaración de impuestos que solo da la persona.
 */
@Injectable({ providedIn: 'root' })
export class PurchaseTaxConfirmService {
  private readonly appRef = inject(ApplicationRef);
  private readonly injector = inject(EnvironmentInjector);
  private readonly toast = inject(ToastService);

  /** `true` lleva, `false` no lleva, `null` cerrada sin responder. */
  askHasVat(): Observable<boolean | null> {
    return this.open(ConfirmationModalComponent, (ref, answer) => {
      ref.setInput('title', '¿Esta compra tiene IVA?');
      ref.setInput('message', 'Falta decirlo para crear la orden.');
      ref.setInput('confirmText', 'Sí, lleva IVA');
      ref.setInput('cancelText', 'No lleva IVA');
      ref.instance.confirm.subscribe(() => answer(true));
      ref.instance.cancel.subscribe(() => answer(false));
      ref.instance.dismissed.subscribe(() => answer(null));
    });
  }

  /** Tasas elegidas por línea, o `null` si se cerró sin responder. */
  askLineTaxes(pending: PendingPurchaseTax): Observable<LineTaxAnswer[] | null> {
    return this.open(PurchaseTaxConfirmModalComponent, (ref, answer) => {
      ref.setInput('pending', pending);
      ref.instance.saved.subscribe((lines) => answer(lines));
      ref.instance.dismissed.subscribe(() => answer(null));
    });
  }

  /**
   * Aprueba; si el servidor responde que falta el IVA, lo pregunta, lo guarda
   * y vuelve a aprobar. Emite `null` si la persona cerró sin responder.
   */
  approve<T>(
    approve: () => Observable<T>,
    saveTaxes: (lines: LineTaxAnswer[]) => Observable<ConfirmLineTaxesResponse>,
  ): Observable<T | null> {
    return defer(approve).pipe(
      catchError((err) => {
        const pending = this.pendingTax(err);
        if (!pending) return throwError(() => err);
        return this.askLineTaxes(pending).pipe(
          switchMap((lines) => {
            if (!lines) return of(null);
            return saveTaxes(lines).pipe(
              tap((res) => {
                if (res?.data?.warning) this.toast.warning(res.data.warning);
              }),
              switchMap(() => approve()),
            );
          }),
        );
      }),
    );
  }

  private pendingTax(err: unknown): PendingPurchaseTax | null {
    const { errorCode, details } = parseApiError(err);
    if (errorCode !== PO_TAX_UNCONFIRMED) return null;
    const pending = details as PendingPurchaseTax | null;
    return pending?.lines?.length ? pending : null;
  }

  /** Monta el modal en `body`; desuscribirse (p. ej. al salir) lo retira. */
  private open<C, R>(
    component: Type<C>,
    setup: (ref: ComponentRef<C>, answer: (value: R) => void) => void,
  ): Observable<R> {
    return new Observable<R>((observer) => {
      const ref = createComponent(component, { environmentInjector: this.injector });
      setup(ref, (value) => {
        observer.next(value);
        observer.complete();
      });
      this.appRef.attachView(ref.hostView);
      document.body.appendChild(ref.location.nativeElement);
      return () => {
        this.appRef.detachView(ref.hostView);
        ref.destroy();
      };
    });
  }
}
