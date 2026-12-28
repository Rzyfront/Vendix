import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { map, Observable } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import {
  AssistantConnectionStatus,
  AssistantGmailCode,
  AssistantSettings,
  AssistantSettingsUpdate,
  AssistantTestResult,
} from '../interfaces/payment-assistant.interface';
import { HeldNotice, NoticeSource, NoticeSourceList, NoticeSourceUpdate } from '../interfaces/notice-source.interface';
import { BankGuideProgress, BankGuideUpdate } from '../interfaces/bank-guide.interface';

interface Envelope<T> {
  data: T;
}

const ofSource = (sourceId?: number): Record<string, string> => (sourceId ? { source_id: String(sourceId) } : {});

/** QUI-1197 F3 · API of the payment assistant configuration. */
@Injectable({ providedIn: 'root' })
export class PaymentAssistantService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/payment-center/assistant`;

  // `sourceId`: only what belongs to that mail; without it, the first mail of the store (QUI-1467).

  settings(sourceId?: number): Observable<AssistantSettings> {
    return this.http
      .get<Envelope<AssistantSettings>>(`${this.base}/settings`, { params: ofSource(sourceId) })
      .pipe(map((r) => r.data));
  }

  update(changes: AssistantSettingsUpdate, sourceId?: number): Observable<AssistantSettings> {
    return this.http
      .patch<Envelope<AssistantSettings>>(`${this.base}/settings`, changes, { params: ofSource(sourceId) })
      .pipe(map((r) => r.data));
  }

  rotateMailbox(sourceId?: number): Observable<{ address: string; rotated_at: string }> {
    return this.http
      .post<Envelope<{ address: string; rotated_at: string }>>(`${this.base}/mailbox/rotate`, {}, { params: ofSource(sourceId) })
      .pipe(map((r) => r.data));
  }

  gmailCode(sourceId?: number): Observable<AssistantGmailCode> {
    return this.http
      .get<Envelope<AssistantGmailCode>>(`${this.base}/gmail-code`, { params: ofSource(sourceId) })
      .pipe(map((r) => r.data));
  }

  // ---------- QUI-1467 · «Correos que avisan» ----------

  sources(): Observable<NoticeSourceList> {
    return this.http.get<Envelope<NoticeSourceList>>(`${this.base}/sources`).pipe(map((r) => r.data));
  }

  createSource(source: { email?: string; name?: string } = {}): Observable<NoticeSource> {
    return this.http.post<Envelope<NoticeSource>>(`${this.base}/sources`, source).pipe(map((r) => r.data));
  }

  updateSource(id: number, changes: NoticeSourceUpdate): Observable<NoticeSource> {
    return this.http.patch<Envelope<NoticeSource>>(`${this.base}/sources/${id}`, changes).pipe(map((r) => r.data));
  }

  removeSource(id: number): Observable<void> {
    return this.http.delete<Envelope<null>>(`${this.base}/sources/${id}`).pipe(map(() => undefined));
  }

  /** Notices of a mail shared by several stores that nobody could place. */
  heldNotices(): Observable<HeldNotice[]> {
    return this.http.get<Envelope<HeldNotice[]>>(`${this.base}/held-notices`).pipe(map((r) => r.data ?? []));
  }

  /** How many wait for the owner because this person does not manage every store in doubt. */
  heldForOwner(): Observable<number> {
    return this.http.get<Envelope<{ count: number }>>(`${this.base}/held-notices/waiting`).pipe(map((r) => r.data?.count ?? 0));
  }

  assignHeldNotice(id: number, storeId: number): Observable<void> {
    return this.http
      .post<Envelope<unknown>>(`${this.base}/held-notices/${id}/assign`, { store_id: storeId })
      .pipe(map(() => undefined));
  }

  discardHeldNotice(id: number): Observable<void> {
    return this.http.post<Envelope<null>>(`${this.base}/held-notices/${id}/discard`, {}).pipe(map(() => undefined));
  }

  status(): Observable<AssistantConnectionStatus> {
    return this.http
      .get<Envelope<AssistantConnectionStatus>>(`${this.base}/status`)
      .pipe(map((r) => r.data));
  }

  // ---------- QUI-1447 · «Conectar mi banco» ----------

  bankGuide(sourceId?: number): Observable<BankGuideProgress> {
    return this.http
      .get<Envelope<BankGuideProgress>>(`${this.base}/bank-guide`, { params: ofSource(sourceId) })
      .pipe(map((r) => r.data));
  }

  updateBankGuide(changes: BankGuideUpdate, sourceId?: number): Observable<BankGuideProgress> {
    return this.http
      .patch<Envelope<BankGuideProgress>>(`${this.base}/bank-guide`, changes, { params: ofSource(sourceId) })
      .pipe(map((r) => r.data));
  }

  /** Uploaded images that replace the built-in illustrations, by name. */
  bankGuideImages(): Observable<Record<string, string>> {
    return this.http.get<Envelope<Record<string, string>>>(`${this.base}/bank-guide/images`).pipe(map((r) => r.data ?? {}));
  }

  /** First poll without `since`; later polls send back the `since` the server returned. */
  testResult(since?: string, sourceId?: number): Observable<AssistantTestResult> {
    const params: Record<string, string> = { ...ofSource(sourceId), ...(since ? { since } : {}) };
    return this.http
      .get<Envelope<AssistantTestResult>>(`${this.base}/test-result`, { params })
      .pipe(map((r) => r.data));
  }
}
