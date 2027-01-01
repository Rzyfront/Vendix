import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';
import type { McpChangeStatus } from '../mcp-changes/mcp-changes.service';

/** See and use this section. The server checks it again on every request. */
export const MCP_CONNECT_PERMISSION = 'store:integrations:mcp';

export interface McpSettings {
  /** Main switch of Vendix. */
  platform_enabled: boolean;
  /** Switch of this store. */
  enabled: boolean;
  /** Vendix turned it off for this store. */
  blocked: boolean;
  /** Turns it on, and sees and disconnects everybody's. */
  can_manage: boolean;
  /** This store lets an AI propose changes. */
  changes_enabled: boolean;
  consent: { version: string; text: string };
}

export interface McpConnection {
  id: number;
  name: string;
  prefix: string;
  status: 'active' | 'expired' | 'revoked';
  personal_data: boolean;
  can_propose: boolean;
  is_mine: boolean;
  user_name: string | null;
  last_used_at: string | null;
  last_used_ip: string | null;
  expires_at: string | null;
}

/** `secret` arrives only here, once. */
export type McpConnectionCreated = McpConnection & { secret: string };

export interface CreateMcpConnection {
  name: string;
  personal_data: boolean;
  can_propose: boolean;
  expires_in_days: number;
  password: string;
  consent_version: string;
}

export interface McpActivity {
  id: number;
  title: string;
  outcome: 'ok' | 'error' | 'denied' | 'limited';
  /** How the change it proposed ended up; `null` when it left none. */
  change_status: McpChangeStatus | null;
  created_at: string;
}

export interface McpGuideProgram {
  id: string;
  name: string;
  note?: string;
  steps: { text: string; copy?: string }[];
}

export interface McpGuide {
  programs: McpGuideProgram[];
  tips: string[];
}

/** QUI-1385 · Connections of outside AI programs with the store. */
@Injectable({ providedIn: 'root' })
export class McpService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/integrations/mcp`;

  settings(): Observable<McpSettings> {
    return this.data(this.http.get<{ data: McpSettings }>(`${this.url}/settings`));
  }

  setEnabled(enabled: boolean): Observable<McpSettings> {
    return this.data(this.http.put<{ data: McpSettings }>(`${this.url}/settings`, { enabled }));
  }

  guide(): Observable<McpGuide> {
    return this.data(this.http.get<{ data: McpGuide }>(`${this.url}/guide`));
  }

  connections(): Observable<McpConnection[]> {
    return this.data(this.http.get<{ data: McpConnection[] }>(`${this.url}/connections`));
  }

  create(body: CreateMcpConnection): Observable<McpConnectionCreated> {
    return this.data(
      this.http.post<{ data: McpConnectionCreated }>(`${this.url}/connections`, body),
    );
  }

  /** `password` is needed only to let it propose changes. */
  setMode(id: number, can_propose: boolean, password?: string): Observable<McpConnection> {
    return this.data(
      this.http.put<{ data: McpConnection }>(`${this.url}/connections/${id}/mode`, {
        can_propose,
        ...(password ? { password } : {}),
      }),
    );
  }

  disconnect(id: number): Observable<unknown> {
    return this.http.delete(`${this.url}/connections/${id}`);
  }

  activity(id: number, page: number, limit: number): Observable<{ rows: McpActivity[]; total: number }> {
    return this.http
      .get<{ data: McpActivity[]; meta?: { total?: number } }>(
        `${this.url}/connections/${id}/activity`,
        { params: { page, limit } },
      )
      .pipe(map(({ data, meta }) => ({ rows: data, total: meta?.total ?? data.length })));
  }

  private data<T>(response: Observable<{ data: T }>): Observable<T> {
    return response.pipe(map((res) => res.data));
  }
}
