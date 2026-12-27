import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';
import type { BadgeVariant } from '../../../../../shared/components';

/** The server sends only the newest ones. */
export const MCP_CHANGES_LISTED = 50;
export const MCP_CHANGES_ROUTE = '/admin/integrations/mcp/cambios';

export type McpChangeStatus =
  | 'pending'
  | 'awaiting_amount'
  | 'executing'
  | 'applied'
  | 'failed'
  | 'unknown'
  | 'changed'
  | 'cancelled'
  | 'superseded'
  | 'expired'
  | 'disconnected';

/** A change an outside AI proposed. Vendix writes `title` and `lines`, not the AI. */
export interface McpChange {
  id: number;
  status: McpChangeStatus;
  title: string;
  lines: string[];
  store_name: string;
  connection_name: string;
  result: string | null;
  created_at: string;
  expires_at: string;
}

export interface McpChangeSettings {
  platform_enabled: boolean;
  enabled: boolean;
  blocked: boolean;
  changes_enabled: boolean;
  can_manage: boolean;
}

const NOT_APPLIED = { label: 'No se aplicó', variant: 'error' } as const;
const VIEW: Record<McpChangeStatus, { label: string; variant: BadgeVariant }> = {
  pending: { label: 'Por aprobar', variant: 'warning' },
  awaiting_amount: { label: 'Por aprobar', variant: 'warning' },
  executing: { label: 'Aplicando', variant: 'neutral' },
  applied: { label: 'Aplicado', variant: 'success' },
  failed: NOT_APPLIED,
  changed: NOT_APPLIED,
  unknown: { label: 'Por revisar', variant: 'warning' },
  cancelled: { label: 'Descartado', variant: 'neutral' },
  superseded: { label: 'Reemplazado', variant: 'neutral' },
  expired: { label: 'Vencido', variant: 'neutral' },
  disconnected: { label: 'Desconectada', variant: 'neutral' },
};
export const changeStatusView = (status: McpChangeStatus) => VIEW[status] ?? VIEW.unknown;

/** QUI-1385 · Changes proposed by an outside AI; only their owner answers them. */
@Injectable({ providedIn: 'root' })
export class McpChangesService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/integrations/mcp`;

  settings(): Observable<McpChangeSettings> {
    return this.data(this.http.get<{ data: McpChangeSettings }>(`${this.url}/settings`));
  }

  setEnabled(enabled: boolean): Observable<McpChangeSettings> {
    return this.data(
      this.http.put<{ data: McpChangeSettings }>(`${this.url}/changes/settings`, { enabled }),
    );
  }

  list(): Observable<McpChange[]> {
    return this.data(this.http.get<{ data: McpChange[] }>(`${this.url}/changes`));
  }

  get(id: number): Observable<McpChange> {
    return this.data(this.http.get<{ data: McpChange }>(`${this.url}/changes/${id}`));
  }

  answer(id: number, choice: 'approve' | 'discard'): Observable<McpChange> {
    return this.data(
      this.http.post<{ data: McpChange }>(`${this.url}/changes/${id}/${choice}`, {}),
    );
  }

  private data<T>(response: Observable<{ data: T }>): Observable<T> {
    return response.pipe(map((res) => res.data));
  }
}
