import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface StreamTicketPayload {
  ticket: string;
  expires_in: number;
}

interface StreamTicketEnvelope {
  data?: Partial<StreamTicketPayload>;
  ticket?: string;
  expires_in?: number;
}

export type StreamQueryParams = Record<
  string,
  string | number | boolean | null | undefined
>;

/**
 * Issues ephemeral, single-use SSE stream tickets via `POST /auth/stream-ticket`
 * and builds EventSource URLs carrying `?stream_ticket=` instead of the Bearer JWT (QUI-1040).
 *
 * Each (re)connection must request a fresh URL because tickets are consumed
 * atomically with Redis `GETDEL` and expire after 60 seconds.
 */
@Injectable({ providedIn: 'root' })
export class StreamTicketService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = environment.apiUrl;

  async issueTicket(): Promise<string> {
    const response = await firstValueFrom(
      this.http.post<StreamTicketEnvelope>(
        `${this.apiUrl}/auth/stream-ticket`,
        {},
      ),
    );
    const ticket = response?.data?.ticket ?? response?.ticket;
    if (typeof ticket !== 'string' || ticket.trim().length === 0) {
      throw new Error('No se recibió un ticket de stream válido.');
    }
    return ticket;
  }

  async streamUrl(
    pathOrUrl: string,
    extraParams?: StreamQueryParams,
  ): Promise<string> {
    const ticket = await this.issueTicket();
    return this.buildUrlWithTicket(pathOrUrl, ticket, extraParams);
  }

  isAuthError(error: unknown): boolean {
    if (error instanceof HttpErrorResponse) {
      return error.status === 401 || error.status === 403;
    }
    if (typeof error === 'object' && error !== null && 'status' in error) {
      const status = (error as { status?: unknown }).status;
      return status === 401 || status === 403;
    }
    return false;
  }

  private buildUrlWithTicket(
    pathOrUrl: string,
    ticket: string,
    extraParams?: StreamQueryParams,
  ): string {
    const normalizedBase =
      /^https?:\/\//i.test(pathOrUrl) || pathOrUrl.startsWith(this.apiUrl)
        ? pathOrUrl
        : `${this.apiUrl}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;

    const hashIndex = normalizedBase.indexOf('#');
    const withoutHash =
      hashIndex >= 0 ? normalizedBase.slice(0, hashIndex) : normalizedBase;
    const hash = hashIndex >= 0 ? normalizedBase.slice(hashIndex) : '';

    const queryIndex = withoutHash.indexOf('?');
    const pathname =
      queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
    const existingQuery =
      queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '';

    const params = new URLSearchParams(existingQuery);
    if (extraParams) {
      for (const [key, value] of Object.entries(extraParams)) {
        if (value !== undefined && value !== null) {
          params.set(key, String(value));
        }
      }
    }
    params.set('stream_ticket', ticket);

    return `${pathname}?${params.toString()}${hash}`;
  }
}
