import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import {
  Observable,
  catchError,
  defaultIfEmpty,
  map,
  of,
  startWith,
  switchMap,
  tap,
  timeout,
  timer,
} from 'rxjs';

import { IconComponent } from '../../icon/icon.component';
import { DianConfigApiService, type NotePrefixCheck } from '../../../services/dian';
import { isNoteSeriesType } from '../resolutions-in-use.util';

/** Consulta del aviso. Un host con otro servicio (organización) pasa la suya. */
export type NotePrefixLookup = (
  documentType: string,
  prefix: string,
) => Observable<{ data: NotePrefixCheck }>;

export interface NotePrefixTaken {
  prefix: string;
  suggestedPrefix: string | null;
}

/** Espera a que la persona deje de escribir. */
const TYPING_PAUSE_MS = 300;
/** Una consulta colgada no puede dejar «Guardar» apagado para siempre. */
const LOOKUP_TIMEOUT_MS = 8000;

/**
 * QUI-1431 · Aviso bajo el campo «Prefijo» de una serie de notas cuando otra
 * cuenta con el mismo NIT ya lo usa. Solo avisa: no impide guardar. El host
 * apaga «Guardar» mientras `checking()`, para que el aviso llegue antes. Si la
 * consulta falla lo dice y deja guardar.
 */
@Component({
  selector: 'app-note-prefix-notice',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (result(); as taken) {
      <div
        class="rounded-lg border border-warning-300 bg-warning-light px-3 py-2 text-xs text-text-primary flex items-start gap-1.5"
        role="status"
      >
        <app-icon name="alert-triangle" [size]="13" class="shrink-0 mt-0.5"></app-icon>
        <span>
          Otra cuenta o tienda con tu mismo NIT ya usa el prefijo {{ taken.prefix }} en este
          tipo de nota. Podrían salir ante la DIAN dos notas distintas con el mismo
          número. Usa otro prefijo{{
            taken.suggestedPrefix ? ', por ejemplo ' + taken.suggestedPrefix : ''
          }}.
        </span>
      </div>
    } @else if (failed()) {
      <p class="text-xs text-text-secondary" role="status">
        No se pudo revisar si otra cuenta o tienda con tu mismo NIT ya usa este prefijo.
      </p>
    }
  `,
})
export class NotePrefixNoticeComponent {
  private readonly api = inject(DianConfigApiService);

  readonly documentType = input<string | null | undefined>(null);
  /** `null` = nada que revisar (por ejemplo, una serie que ya emitió). */
  readonly prefix = input<string | null | undefined>(null);
  readonly lookup = input<NotePrefixLookup | null>(null);

  /** El prefijo revisado está ocupado: el host puede cambiar el que propuso él. */
  readonly taken = output<NotePrefixTaken>();

  private readonly request = computed(() => {
    const documentType = this.documentType();
    const prefix = (this.prefix() ?? '').trim();
    if (!documentType || !prefix || !isNoteSeriesType(documentType)) return null;
    return { documentType, prefix, lookup: this.lookup() };
  }, { equal: (a, b) =>
    a?.documentType === b?.documentType && a?.prefix === b?.prefix && a?.lookup === b?.lookup,
  });

  /** Última petición ya respondida (o fallida). */
  private readonly settled = signal<{ request: unknown; failed: boolean } | null>(null);

  /** Hay un prefijo por revisar. Síncrono: no espera a que arranque la consulta. */
  readonly checking = computed(() => {
    const request = this.request();
    return request !== null && this.settled()?.request !== request;
  });
  readonly failed = computed(() => {
    const settled = this.settled();
    return !!settled?.failed && settled.request === this.request();
  });

  readonly result = toSignal(
    toObservable(this.request).pipe(
      switchMap((request) => {
        if (!request) return of(null);
        const { documentType, prefix, lookup } = request;
        return timer(TYPING_PAUSE_MS).pipe(
          switchMap(() =>
            lookup
              ? lookup(documentType, prefix)
              : this.api.checkNotePrefix(documentType, prefix),
          ),
          timeout(TYPING_PAUSE_MS + LOOKUP_TIMEOUT_MS),
          map(({ data }): NotePrefixTaken | null =>
            data?.used_elsewhere
              ? { prefix, suggestedPrefix: data.suggested_prefix }
              : null,
          ),
          defaultIfEmpty(null),
          tap((taken) => {
            this.settled.set({ request, failed: false });
            if (taken) this.taken.emit(taken);
          }),
          catchError(() => {
            this.settled.set({ request, failed: true });
            return of(null);
          }),
          startWith(null),
        );
      }),
    ),
    { initialValue: null },
  );
}
