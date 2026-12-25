import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import type {
  AiReadMode,
  ImportAiRange,
  ImportRunStatus,
  NeedsInputReason,
} from '../../../../../../shared/constants/imports-contract';

/** What the person answered to «¿leemos con IA?» (`POST …/ai-read`, ODD §7.2). */
export interface ImportAiReadAnswer {
  mode: AiReadMode;
  /** Only with `range`; every page of a range must be waiting for AI. */
  ranges?: ImportAiRange[];
  /** «Leer cuando vuelva tu saldo». */
  at_reset?: boolean;
}

export interface ImportAiAnswerResult {
  revision: number;
  status: ImportRunStatus;
  needs_input_reason: NeedsInputReason | null;
  /** Only when a resume was scheduled. */
  resume_at?: string | null;
}

/** AI endpoints of «Analizando» (ODD §14.11, row u5-02). */
@Injectable({ providedIn: 'root' })
export class AnalyzeApi {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/imports`;

  read(publicId: string, revision: number, answer: ImportAiReadAnswer): Observable<ImportAiAnswerResult> {
    return this.post(publicId, 'ai-read', { ...answer, revision });
  }

  /** «Reanudar ahora» or, with `atReset`, «Reanudar a las 15:40». */
  resume(publicId: string, revision: number, atReset: boolean): Observable<ImportAiAnswerResult> {
    return this.post(publicId, 'ai-resume', { revision, ...(atReset ? { at_reset: true } : {}) });
  }

  private post(publicId: string, path: string, body: object): Observable<ImportAiAnswerResult> {
    return this.http
      .post<{ data: ImportAiAnswerResult }>(`${this.base}/${encodeURIComponent(publicId)}/${path}`, body)
      .pipe(map((res) => res.data));
  }
}
