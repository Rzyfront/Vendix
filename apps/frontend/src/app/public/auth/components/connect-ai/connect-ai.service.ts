import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../environments/environment';

export interface AiConnectRequest {
  program: {
    name: string;
    returns_to: string;
    local: boolean;
    known: boolean;
  };
  /** Persona de la sesión abierta: autoriza ella, con su contraseña. */
  user: { name: string; email: string };
  /** `changes_enabled`: la tienda deja que una IA proponga cambios. */
  stores: { id: number; name: string; changes_enabled: boolean }[];
  consent: { version: string; text: string };
}

export interface AiConnectChoice {
  store_id: number;
  personal_data: boolean;
  can_propose: boolean;
  expires_in_days: number;
  password: string;
  consent_version: string;
}

/**
 * `withCredentials`: la solicitud solo vale en el navegador donde empezó, y eso
 * lo prueba una cookie de la API.
 */
@Injectable({ providedIn: 'root' })
export class ConnectAiService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/ai-connections/authorizations`;

  load(uid: string): Observable<AiConnectRequest> {
    return this.http
      .get<{ data: AiConnectRequest }>(this.path(uid), { withCredentials: true })
      .pipe(map(({ data }) => data));
  }

  approve(uid: string, choice: AiConnectChoice): Observable<string> {
    return this.decide(`${this.path(uid)}/approve`, choice);
  }

  deny(uid: string): Observable<string> {
    return this.decide(`${this.path(uid)}/deny`, {});
  }

  private decide(url: string, body: object): Observable<string> {
    return this.http
      .post<{ data: { return_to: string } }>(url, body, { withCredentials: true })
      .pipe(map(({ data }) => data.return_to));
  }

  private path(uid: string): string {
    return `${this.url}/${encodeURIComponent(uid)}`;
  }
}
