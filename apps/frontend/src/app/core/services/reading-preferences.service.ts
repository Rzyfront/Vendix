import { HttpClient } from '@angular/common/http';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { Store } from '@ngrx/store';
import { Observable, Subject, catchError, concatMap, defer, map, of, tap } from 'rxjs';

import { environment } from '../../../environments/environment';
import { pageSizeChanged, readingPreferencesSynced } from '../store/auth/auth.actions';
import {
  DEFAULT_READING_PREFERENCES,
  ReadingPreferences,
  normalizeReading,
  panelReading,
} from '../../shared/utils/panel-reading.util';

interface ReadingResponse {
  success: boolean;
  message?: string;
  data?: { reading: unknown };
}

interface PendingSave {
  changes: Partial<ReadingPreferences>;
  done: Subject<ReadingPreferences>;
}

/**
 * QUI-1395 · «Lectura y listas» de la persona (`user_settings.config.reading`).
 * Igual que `UiScaleService`, solo se aplica mientras vive un panel interno
 * (`applyWhile`): tienda en línea, páginas públicas e impresión no cambian.
 */
@Injectable({ providedIn: 'root' })
export class ReadingPreferencesService {
  private readonly http = inject(HttpClient);
  private readonly store = inject(Store);
  private readonly root = inject(DOCUMENT).documentElement;

  /** Lo confirmado por la cuenta. */
  private confirmed = this.readPersisted();
  private readonly chosen = signal<ReadingPreferences>(this.confirmed);
  private activeLayouts = 0;
  private pending = 0;
  /** Cuántas veces se ha elegido algo en esta sesión. */
  private choices = 0;
  private readonly saves = new Subject<PendingSave>();

  /** Lo elegido: se ve al instante, antes de que responda la cuenta. */
  readonly preferences = this.chosen.asReadonly();

  readonly isFactory = computed(() => {
    const current = this.chosen();
    return (Object.keys(current) as (keyof ReadingPreferences)[]).every(
      (key) => current[key] === DEFAULT_READING_PREFERENCES[key],
    );
  });

  constructor() {
    // En fila: dos toques seguidos llegan a la cuenta en el orden en que se dieron.
    this.saves.pipe(concatMap((save) => this.send(save))).subscribe();
  }

  /** Va en el constructor del layout, antes de que nazcan sus pantallas. */
  applyWhile(layout: DestroyRef): void {
    this.activeLayouts += 1;
    this.paint();
    layout.onDestroy(() => {
      this.activeLayouts -= 1;
      this.paint();
    });
  }

  /** Lo que llega de la cuenta (inicio de sesión u otro guardado). */
  setSaved(value: unknown): void {
    this.confirmed = normalizeReading(value);
    if (this.pending === 0) this.show(this.confirmed);
  }

  /**
   * Antes de pedir los ajustes a la cuenta; con la respuesta se llama a lo que
   * devuelve, y queda al día lo elegido en otro equipo. Si mientras tanto se
   * eligió algo aquí, esa respuesta ya es vieja y se ignora.
   */
  beginSync(): (value: unknown) => void {
    const at = this.choices;
    return (value) => {
      if (at !== this.choices) return;
      this.setSaved(value);
      this.store.dispatch(readingPreferencesSynced({ reading: this.confirmed }));
    };
  }

  /** Para el panel sin menú del usuario, que es quien pide los ajustes en los demás. */
  refresh(): void {
    const sync = this.beginSync();
    this.http
      .get<{ data?: { config?: { reading?: unknown } } | null }>(`${environment.apiUrl}/auth/settings`)
      .subscribe({
        next: ({ data }) => {
          if (data?.config) sync(data.config.reading);
        },
        // Sin respuesta sigue lo guardado en este equipo.
        error: () => undefined,
      });
  }

  /** Aplica y guarda solo lo que cambia. Si falla, vuelve a lo guardado. */
  save(changes: Partial<ReadingPreferences>): Observable<ReadingPreferences> {
    const done = new Subject<ReadingPreferences>();
    return defer(() => {
      this.pending += 1;
      this.choices += 1;
      this.show({ ...this.chosen(), ...changes });
      // Tras devolver `done`, para que quien llama ya esté escuchando.
      queueMicrotask(() => this.saves.next({ changes, done }));
      return done;
    });
  }

  private send({ changes, done }: PendingSave): Observable<unknown> {
    return this.http
      .patch<ReadingResponse>(`${environment.apiUrl}/auth/reading-preferences`, changes)
      .pipe(
        map((response) => {
          if (!response.success || !response.data) throw new Error(response.message);
          return normalizeReading(response.data.reading);
        }),
        tap((reading) => {
          this.confirmed = reading;
          this.settle();
          // La sesión guardada en el equipo queda al día para la próxima recarga.
          this.store.dispatch(readingPreferencesSynced({ reading }));
          done.next(reading);
          done.complete();
        }),
        catchError((error: unknown) => {
          this.settle();
          done.error(error);
          return of(null);
        }),
      );
  }

  /** Con otro guardado en camino se conserva lo elegido. */
  private settle(): void {
    this.pending -= 1;
    if (this.pending === 0) this.show(this.confirmed);
  }

  private show(preferences: ReadingPreferences): void {
    const resized = preferences.page_size !== this.chosen().page_size;
    this.chosen.set(preferences);
    this.paint();
    if (resized) this.store.dispatch(pageSizeChanged());
  }

  private paint(): void {
    const active = this.activeLayouts > 0 ? this.chosen() : DEFAULT_READING_PREFERENCES;
    panelReading.set(active);
    this.toggle('data-list-density', active.density === 'compact' ? 'compact' : null);
    this.toggle('data-contrast', active.high_contrast ? 'more' : null);
    this.toggle('data-motion', active.reduced_motion ? 'reduce' : null);
  }

  private toggle(attribute: string, value: string | null): void {
    if (value) this.root.setAttribute(attribute, value);
    else this.root.removeAttribute(attribute);
  }

  /** Al recargar, la sesión se hidrata sin pasar por el effect de auth. */
  private readPersisted(): ReadingPreferences {
    try {
      const raw = localStorage.getItem('vendix_auth_state');
      return normalizeReading((raw ? JSON.parse(raw) : null)?.user_settings?.config?.reading);
    } catch {
      return { ...DEFAULT_READING_PREFERENCES };
    }
  }
}
