import { HttpClient, HttpContext } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { catchError, map, of, startWith, switchMap } from 'rxjs';

import { environment } from '../../../../../../../../environments/environment';
import { SKIP_ERROR_SAFETY } from '../../../../../../../core/interceptors/error-safety.interceptor';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { ImportRunView } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_VEX_COPY } from '../../constants/copy/vex';

/**
 * «Viene de tu conversación con Vex» under the header of an import (ODD §10.4,
 * §14.9). «Volver a Vex» only appears when the conversation of the link is the
 * person's: the server answers it, never the URL.
 */
@Component({
  selector: 'app-import-vex-banner',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block empty:hidden' },
  template: `
    @if (visible()) {
      <div
        role="status"
        class="mb-3 flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl border border-border bg-surface px-3 py-1 text-sm text-text-secondary"
      >
        <span class="flex items-center gap-2">
          <app-icon name="bot" [size]="16" aria-hidden="true" />
          {{ copy.bannerText }}
        </span>
        @if (back(); as id) {
          <app-button variant="ghost" size="sm" (clicked)="goBack(id)">
            <app-icon slot="icon" name="message-square" [size]="14" />
            {{ copy.bannerBack }}
          </app-button>
        }
      </div>
    }
  `,
})
export class ImportVexBannerComponent {
  private readonly http = inject(HttpClient);
  private readonly router = inject(Router);
  readonly copy = IMPORT_VEX_COPY;

  /** `?from=` of the link. */
  readonly from = input<string | null>(null);
  /** `?conversation=` of the link, not yet trusted. */
  readonly conversation = input<string | null>(null);
  /** Where the import was started; `null` before it exists. */
  readonly origin = input<ImportRunView['origin'] | null>(null);

  /** Vexi has no page to go back to. */
  readonly visible = computed(() => this.from() === 'vex' || (this.origin() === 'vex' && this.from() !== 'vexi'));

  private readonly asked = computed(() => {
    const id = this.conversation();
    return this.visible() && id && /^[1-9]\d{0,14}$/.test(id) ? id : null;
  });

  /** The conversation, once the server said it is of this person. */
  readonly back = toSignal(
    toObservable(this.asked).pipe(
      switchMap((id) =>
        id === null
          ? of(null)
          : this.http
              .get(`${environment.apiUrl}/store/ai-chat/conversations/${id}`, {
                context: new HttpContext().set(SKIP_ERROR_SAFETY, true),
              })
              .pipe(
                map(() => id),
                catchError(() => of(null)),
                startWith(null),
              ),
      ),
    ),
    { initialValue: null },
  );

  goBack(id: string): void {
    void this.router.navigate(['/admin/vex/c', id]);
  }
}
