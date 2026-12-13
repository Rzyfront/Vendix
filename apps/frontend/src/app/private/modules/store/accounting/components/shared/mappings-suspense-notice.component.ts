import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { Store } from '@ngrx/store';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { loadAccountMappings } from '../../state/actions/accounting.actions';
import { selectAccountMappings } from '../../state/selectors/accounting.selectors';
import { suspenseNoticeText } from './accounting-finder';

/**
 * One-line notice (never a card) shown inside the Contabilidad module when the
 * posting engine cannot use the account of some concepts (missing, inactive,
 * grouping or another meaning in the plan): they go to «Partidas por
 * Clasificar», or stay pending when the plan has no place for it. It links
 * to Mapeos, where the detail of each concept lives. It is deliberately NOT
 * placed in the main dashboard.
 */
@Component({
  selector: 'app-mappings-suspense-notice',
  standalone: true,
  imports: [RouterLink, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (text(); as notice_text) {
      @if (read_only()) {
        <!-- Consolidated organization: Mapeos is view-only, so no link to it. -->
        <div class="mappings-suspense-notice" data-testid="mappings-suspense-notice">
          <app-icon name="alert-triangle" [size]="14"></app-icon>
          <span>{{ notice_text }}</span>
        </div>
      } @else {
        <a
          class="mappings-suspense-notice"
          data-testid="mappings-suspense-notice"
          routerLink="/admin/accounting/configuration/mappings"
        >
          <app-icon name="alert-triangle" [size]="14"></app-icon>
          <span>{{ notice_text }}</span>
        </a>
      }
    }
  `,
  styles: [
    `
      .mappings-suspense-notice {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        min-height: 2rem;
        max-height: 2.5rem;
        padding: 0.25rem 0.75rem;
        border-radius: 0.5rem;
        font-size: 0.8rem;
        font-weight: 500;
        line-height: 1.2;
        color: var(--color-warning);
        background: var(--color-warning-light);
        text-decoration: none;
        overflow: hidden;
      }
      .mappings-suspense-notice span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      a.mappings-suspense-notice:hover span {
        text-decoration: underline;
      }
    `,
  ],
})
export class MappingsSuspenseNoticeComponent {
  private readonly store = inject(Store);

  private readonly mappings = toSignal(this.store.select(selectAccountMappings), {
    initialValue: [],
  });

  /**
   * What the engine does with the blocking concepts (suspense account or
   * pending tray); null hides the notice (r2 H6).
   */
  private readonly authFacade = inject(AuthFacade);

  /** r14 H8: with `fiscal_scope=ORGANIZATION` the store only consults the mappings. */
  readonly read_only = computed(() => this.authFacade.fiscalScope() === 'ORGANIZATION');

  /** r11 H16: without `account_mappings:read` the screen cannot load them, so no notice. */
  private readonly can_read = computed(() =>
    this.authFacade.hasPermission('store:accounting:account_mappings:read'),
  );

  readonly text = computed(() =>
    this.can_read()
      ? suspenseNoticeText(this.mappings(), { readOnly: this.read_only() })
      : null,
  );

  constructor() {
    // r7 H19: load only when the store has no mappings yet. Reloading on every
    // mount could answer late and wipe the unsaved edits of the Mapeos screen.
    if (this.can_read() && this.mappings().length === 0) {
      this.store.dispatch(loadAccountMappings({}));
    }
  }
}
