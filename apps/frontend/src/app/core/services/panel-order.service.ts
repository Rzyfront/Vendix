import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map, tap } from 'rxjs';

import { environment } from '../../../environments/environment';
import { type HideablePanel, PANEL_ORDER_KEY, type PanelOrder } from '../../shared/constants/panel-order';
import { AuthFacade } from '../store/auth/auth.facade';

interface PanelOrderResponse {
  success: boolean;
  message?: string;
  data?: { panel_order: { STORE_ADMIN: PanelOrder } | null };
}

export type SavedPanelHidden = Partial<Record<HideablePanel, PanelOrder>>;

interface PanelHiddenResponse {
  success: boolean;
  message?: string;
  data?: { panel_hidden: SavedPanelHidden | null };
}

const EMPTY: PanelOrder = { modules: [], submodules: {} };

/**
 * QUI-1392 · Saves the order of the store panel, and what each person hides from
 * their own menu. Two endpoints for the order on purpose: the
 * store one needs `store:settings:update`; the own one only ever writes the
 * account of whoever is signed in. Both leave the session updated, so the
 * sidebar follows without reloading (`MenuFilterService.panelOrder`).
 */
@Injectable({ providedIn: 'root' })
export class PanelOrderService {
  private readonly http = inject(HttpClient);
  private readonly authFacade = inject(AuthFacade);

  /** `null` = back to the recommended order. */
  saveStoreOrder(order: PanelOrder | null): Observable<void> {
    return this.put('store/settings/panel-order', order).pipe(
      tap((panel_order) => {
        const { [PANEL_ORDER_KEY]: _previous, ...settings } = this.authFacade.storeSettings() ?? {};
        this.authFacade.updateStoreSettings(panel_order ? { ...settings, panel_order } : settings);
      }),
      map(() => undefined),
    );
  }

  /** `null` = back to the order of the store. */
  saveOwnOrder(order: PanelOrder | null): Observable<void> {
    return this.put('auth/panel-order', order).pipe(
      tap((panel_order) => this.authFacade.panelOrderSynced(panel_order)),
      map(() => undefined),
    );
  }

  /** What the person hides from their own menu. It never touches `panel_ui`. */
  saveOwnHidden(app_type: HideablePanel, hidden: PanelOrder): Observable<void> {
    return this.http
      .put<PanelHiddenResponse>(`${environment.apiUrl}/auth/panel-hidden`, { app_type, ...hidden })
      .pipe(
        map((response) => {
          if (!response.success) throw new Error(response.message || 'No se pudo guardar tu panel');
          this.authFacade.panelHiddenSynced(response.data?.panel_hidden ?? null);
        }),
      );
  }

  private put(path: string, order: PanelOrder | null) {
    return this.http.put<PanelOrderResponse>(`${environment.apiUrl}/${path}`, order ?? EMPTY).pipe(
      map((response) => {
        // `ResponseService.error` can answer 200 with `success: false`.
        if (!response.success) throw new Error(response.message || 'No se pudo guardar el orden');
        return response.data?.panel_order ?? null;
      }),
    );
  }
}
