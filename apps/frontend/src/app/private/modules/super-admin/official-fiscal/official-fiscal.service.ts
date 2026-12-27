import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../environments/environment';
import {
  OfficialDocumentDownload,
  OfficialFiscalKind,
  OfficialReferenceDocument,
} from '../../../../shared/official-fiscal/official-fiscal.model';

/** draft = borrador · scheduled = aún no empieza · current = rige hoy. */
export type OfficialVersionState = 'draft' | 'scheduled' | 'current' | 'past';

export interface OfficialVersion {
  id: number;
  kind: OfficialFiscalKind;
  code: string;
  name: string;
  /** Su forma depende de `kind`. */
  data: unknown;
  effective_from: string;
  state: OfficialVersionState;
  needs_review: boolean;
  source_ref: string | null;
  source_url: string | null;
  notes: string | null;
}

export interface SaveOfficialVersion {
  kind: OfficialFiscalKind;
  code: string;
  name: string;
  data: unknown;
  effective_from: string;
  source_ref: string;
  source_url: string | null;
  notes: string;
  needs_review: boolean;
}

export interface ActivationResult {
  activated: number;
  skipped: Array<{ id: number; name: string; reason: string }>;
}

export interface AdminReferenceDocument extends OfficialReferenceDocument {
  is_published: boolean;
}

export interface SaveReferenceDocument {
  title: string;
  source: string;
  year: number;
  valid_from: string;
  valid_until: string;
}

/** QUI-1208 — tabla oficial fiscal y biblioteca de documentos. */
@Injectable({ providedIn: 'root' })
export class OfficialFiscalAdminService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/superadmin/official-fiscal`;

  getVersions(): Observable<OfficialVersion[]> {
    return this.http
      .get<{ data: OfficialVersion[] }>(`${this.url}/versions`)
      .pipe(map((res) => res.data));
  }

  createVersion(dto: SaveOfficialVersion): Observable<unknown> {
    return this.http.post(`${this.url}/versions`, dto);
  }

  /** El código y el tipo identifican el dato: no se editan. */
  updateVersion(id: number, dto: SaveOfficialVersion): Observable<unknown> {
    const { kind: _kind, code: _code, ...changes } = dto;
    return this.http.patch(`${this.url}/versions/${id}`, changes);
  }

  removeVersion(id: number): Observable<unknown> {
    return this.http.delete(`${this.url}/versions/${id}`);
  }

  activate(id: number): Observable<unknown> {
    return this.http.post(`${this.url}/versions/${id}/activate`, {
      reviewed: true,
    });
  }

  withdraw(id: number, reason: string): Observable<unknown> {
    return this.http.post(`${this.url}/versions/${id}/withdraw`, { reason });
  }

  activateConfirmed(kind: OfficialFiscalKind): Observable<ActivationResult> {
    return this.http
      .post<{ data: ActivationResult }>(`${this.url}/versions/activate-confirmed`, {
        kind,
        reviewed: true,
      })
      .pipe(map((res) => res.data));
  }

  getDocuments(): Observable<AdminReferenceDocument[]> {
    return this.http
      .get<{ data: AdminReferenceDocument[] }>(`${this.url}/documents`)
      .pipe(map((res) => res.data));
  }

  createDocument(dto: SaveReferenceDocument, file: File): Observable<unknown> {
    const body = new FormData();
    body.append('file', file);
    for (const [key, value] of Object.entries(dto)) body.append(key, String(value));
    return this.http.post(`${this.url}/documents`, body);
  }

  updateDocument(
    id: number,
    dto: Partial<SaveReferenceDocument> & { is_published?: boolean },
  ): Observable<unknown> {
    return this.http.patch(`${this.url}/documents/${id}`, dto);
  }

  archiveDocument(id: number): Observable<unknown> {
    return this.http.delete(`${this.url}/documents/${id}`);
  }

  getDownload(id: number): Observable<OfficialDocumentDownload> {
    return this.http
      .get<{ data: OfficialDocumentDownload }>(`${this.url}/documents/${id}/download`)
      .pipe(map((res) => res.data));
  }
}
