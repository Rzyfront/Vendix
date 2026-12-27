import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
} from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { Observable, catchError, map, of, startWith, switchMap, tap, timer } from 'rxjs';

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

/**
 * QUI-1431 · Aviso bajo el campo «Prefijo» de una serie de notas cuando otra
 * cuenta con el mismo NIT ya lo usa. Solo avisa: no impide guardar. Si la
 * consulta falla no muestra nada.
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
          Otra cuenta con tu mismo NIT ya usa el prefijo {{ taken.prefix }} en este
          tipo de nota. Podrían salir ante la DIAN dos notas distintas con el mismo
          número. Usa otro prefijo{{
            taken.suggestedPrefix ? ', por ejemplo ' + taken.suggestedPrefix : ''
          }}.
        </span>
      </div>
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
          map(({ data }): NotePrefixTaken | null =>
            data?.used_elsewhere
              ? { prefix, suggestedPrefix: data.suggested_prefix }
              : null,
          ),
          tap((taken) => {
            if (taken) this.taken.emit(taken);
          }),
          catchError(() => of(null)),
          startWith(null),
        );
      }),
    ),
    { initialValue: null },
  );
}
