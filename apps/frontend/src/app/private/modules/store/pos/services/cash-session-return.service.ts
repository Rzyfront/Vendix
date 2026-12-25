import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import type { SessionReversalKind } from './pos-cash-register.service';

/** QUI-1288 — query param con el que una orden regresa al detalle de su sesión. */
export const CASH_SESSION_RETURN_PARAM = 'cash_session';
/** QUI-1378 — listados de canceladas y devueltas que estaban desplegados. */
export const CASH_SESSION_OPEN_PARAM = 'cash_session_open';

const KINDS: readonly SessionReversalKind[] = ['cancellation', 'refund'];

/** Ida y vuelta entre una sesión de caja y las órdenes que se abren desde ella. */
@Injectable({ providedIn: 'root' })
export class CashSessionReturn {
  private readonly router = inject(Router);
  private pending: { session_id: number; open: SessionReversalKind[] } | null = null;

  /** URL actual con la sesión y sus listados desplegados. */
  url(session_id: number | null | undefined, open: readonly SessionReversalKind[]): string {
    const tree = this.router.parseUrl(this.router.url);
    if (session_id != null) {
      tree.queryParams = {
        ...tree.queryParams,
        [CASH_SESSION_RETURN_PARAM]: String(session_id),
        ...(open.length ? { [CASH_SESSION_OPEN_PARAM]: open.join(',') } : {}),
      };
    }
    return this.router.serializeUrl(tree);
  }

  /** El detalle se abre cuando la URL ya se limpió: lo desplegado espera aquí. */
  remember(session_id: number, value: string | null): void {
    const asked = (value ?? '').split(',');
    const open = KINDS.filter((kind) => asked.includes(kind));
    this.pending = open.length ? { session_id, open } : null;
  }

  /** Se usa una sola vez: abrir otra sesión empieza con todo plegado. */
  take(session_id: number): SessionReversalKind[] {
    const pending = this.pending;
    this.pending = null;
    return pending?.session_id === session_id ? pending.open : [];
  }
}
