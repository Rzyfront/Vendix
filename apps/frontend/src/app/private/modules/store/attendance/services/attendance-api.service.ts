import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Observable, map, tap } from 'rxjs';

import { environment } from '../../../../../../environments/environment';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import type {
  AttendanceConsent,
  AttendanceCorrection,
  AttendanceExclusion,
  AttendanceLive,
  AttendanceMark,
  AttendancePage,
  AttendancePerson,
  AttendancePlace,
  AttendanceQuery,
  AttendanceRow,
  AttendanceSettings,
  AttendanceSettingsView,
  AttendanceStatus,
  AttendanceSummary,
  LocationTest,
  MarkKind,
  MarkResult,
  NewExclusion,
  PositionBody,
} from '../attendance.models';

interface Envelope<T> {
  data: T;
  meta?: { total?: number; totalPages?: number; summary?: AttendanceSummary; timezone?: string };
}

const PATH: Record<MarkKind, string> = { check_in: 'check-in', check_out: 'check-out' };

function params(query: object): HttpParams {
  return Object.entries(query).reduce(
    (all, [key, value]) =>
      value === undefined || value === null || value === '' ? all : all.set(key, String(value)),
    new HttpParams(),
  );
}

/** QUI-1375 · `/store/attendance`. La tienda la pone el servidor desde el token. */
@Injectable({ providedIn: 'root' })
export class AttendanceApiService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/attendance`;

  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly serverTimezone = signal<string | null>(null);

  /**
   * Zona horaria con la que el servidor cuenta los días y lee las correcciones.
   * La de la sesión puede venir distinta al iniciar.
   */
  readonly timezone = computed(() => this.serverTimezone() ?? this.settingsFacade.timezone());

  status(): Observable<AttendanceStatus> {
    return this.get<AttendanceStatus>('me/status').pipe(this.keepTimezone());
  }

  consent(): Observable<AttendanceConsent> {
    return this.get('me/consent');
  }

  acceptConsent(version: string): Observable<AttendanceConsent> {
    return this.post('me/consent', { version });
  }

  mark(kind: MarkKind, position: PositionBody): Observable<MarkResult> {
    return this.post(`me/${PATH[kind]}`, position);
  }

  myRecords(query: AttendanceQuery): Observable<AttendancePage> {
    return this.page('me/records', query);
  }

  records(query: AttendanceQuery): Observable<AttendancePage> {
    return this.page('records', query);
  }

  export(query: AttendanceQuery): Observable<Blob> {
    return this.http.get(`${this.url}/records/export`, {
      params: params(query),
      responseType: 'blob',
    });
  }

  live(): Observable<AttendanceLive> {
    return this.get<AttendanceLive>('live').pipe(this.keepTimezone());
  }

  people(): Observable<AttendancePerson[]> {
    return this.get('people');
  }

  history(recordId: number): Observable<{ record: AttendanceRow; marks: AttendanceMark[] }> {
    return this.get(`records/${recordId}/marks`);
  }

  correct(correction: AttendanceCorrection): Observable<AttendanceRow> {
    return this.post('corrections', correction);
  }

  settings(): Observable<AttendanceSettingsView> {
    return this.get('settings');
  }

  saveSettings(settings: AttendanceSettings): Observable<AttendanceSettingsView> {
    return this.http
      .put<Envelope<AttendanceSettingsView>>(`${this.url}/settings`, settings)
      .pipe(map(({ data }) => data));
  }

  testLocation(position: PositionBody, place: AttendancePlace): Observable<LocationTest> {
    return this.post('settings/test-location', { ...position, place });
  }

  exclusions(): Observable<AttendanceExclusion[]> {
    return this.get('exclusions');
  }

  exclude(exclusion: NewExclusion): Observable<AttendanceExclusion[]> {
    return this.post('exclusions', exclusion);
  }

  removeExclusion(id: number): Observable<AttendanceExclusion[]> {
    return this.http
      .delete<Envelope<AttendanceExclusion[]>>(`${this.url}/exclusions/${id}`)
      .pipe(map(({ data }) => data));
  }

  private keepTimezone<T extends { timezone?: string }>() {
    return tap<T>(({ timezone }) => {
      if (timezone) this.serverTimezone.set(timezone);
    });
  }

  private get<T>(path: string): Observable<T> {
    return this.http.get<Envelope<T>>(`${this.url}/${path}`).pipe(map(({ data }) => data));
  }

  private post<T>(path: string, body: object): Observable<T> {
    return this.http.post<Envelope<T>>(`${this.url}/${path}`, body).pipe(map(({ data }) => data));
  }

  private page(path: string, query: AttendanceQuery): Observable<AttendancePage> {
    return this.http
      .get<Envelope<AttendanceRow[]>>(`${this.url}/${path}`, { params: params(query) })
      .pipe(
        tap(({ meta }) => {
          if (meta?.timezone) this.serverTimezone.set(meta.timezone);
        }),
        map(({ data, meta }) => ({
          rows: data ?? [],
          total: meta?.total ?? 0,
          totalPages: meta?.totalPages ?? 0,
          summary: meta?.summary ?? null,
        })),
      );
  }
}
