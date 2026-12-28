import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import {
  AiApiKeyList,
  AiApiKeyModel,
  AiApiKeyResult,
  AiApiKeyWriteDto,
} from '../interfaces';

@Injectable({ providedIn: 'root' })
export class AiApiKeysService {
  private http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/superadmin/ai-engine/api-keys`;

  list(): Observable<AiApiKeyList> {
    return this.http
      .get<{ data: AiApiKeyList }>(this.baseUrl)
      .pipe(map((r) => r.data));
  }

  models(id: number): Observable<AiApiKeyModel[]> {
    return this.http
      .get<{ data: AiApiKeyModel[] }>(`${this.baseUrl}/${id}/models`)
      .pipe(map((r) => r.data));
  }

  create(dto: AiApiKeyWriteDto): Observable<AiApiKeyResult> {
    return this.http
      .post<{ data: AiApiKeyResult }>(this.baseUrl, dto)
      .pipe(map((r) => r.data));
  }

  update(id: number, dto: AiApiKeyWriteDto): Observable<AiApiKeyResult> {
    return this.http
      .patch<{ data: AiApiKeyResult }>(`${this.baseUrl}/${id}`, dto)
      .pipe(map((r) => r.data));
  }

  assign(id: number, configIds: number[]): Observable<AiApiKeyResult> {
    return this.http
      .post<{ data: AiApiKeyResult }>(`${this.baseUrl}/${id}/assign`, {
        config_ids: configIds,
      })
      .pipe(map((r) => r.data));
  }

  test(id: number): Observable<AiApiKeyResult> {
    return this.http
      .post<{ data: AiApiKeyResult }>(`${this.baseUrl}/${id}/test`, {})
      .pipe(map((r) => r.data));
  }

  remove(id: number): Observable<unknown> {
    return this.http.delete(`${this.baseUrl}/${id}`);
  }
}
