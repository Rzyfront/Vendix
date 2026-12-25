import { Provider, TransferState, inject, makeStateKey } from '@angular/core';
import { of } from 'rxjs';
import {
  PublicPlansResponse,
  PublicPlansService,
} from '../pricing/services/public-plans.service';

/**
 * SEO-TECH-11: los planes con los que se prerenderizó la portada viajan al
 * navegador en el `ng-state` del HTML. Así el primer render del cliente muestra
 * los mismos planes que el servidor, sin estado de carga ni diferencia al hidratar.
 */
export const MARKETING_PLANS_KEY = makeStateKey<PublicPlansResponse>(
  'vendix.marketing.plans',
);

/**
 * Arranque comercial del navegador: usa los planes del HTML si vienen; si no
 * (por ejemplo, un HTML anterior a este cambio), los pide a la API como siempre.
 */
export function provideMarketingPlansFromState(): Provider {
  return {
    provide: PublicPlansService,
    useFactory: (): PublicPlansService => {
      const service = new PublicPlansService();
      const state = inject(TransferState);
      const plans = state.get(MARKETING_PLANS_KEY, null);
      if (plans) {
        state.remove(MARKETING_PLANS_KEY);
        service.list$ = of(plans);
      }
      return service;
    },
  };
}
