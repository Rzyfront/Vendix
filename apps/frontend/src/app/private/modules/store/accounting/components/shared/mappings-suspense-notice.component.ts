import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { Store } from '@ngrx/store';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { loadAccountMappings } from '../../state/actions/accounting.actions';
import { selectAccountMappings } from '../../state/selectors/accounting.selectors';
import { isBlockingMappingStatus } from './accounting-finder';

/**
 * One-line notice (never a card) shown inside the Contabilidad module when the
 * posting engine sends concepts to «Partidas por Clasificar» because their
 * account is missing, inactive, a grouping account or means something else in
 * the plan. It links to Mapeos, where the detail of each concept lives. It is
 * deliberately NOT placed in the main dashboard.
 */
@Component({
  selector: 'vendix-mappings-suspense-notice',
  standalone: true,
  imports: [RouterLink, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (pending_count() > 0) {
      <a
        class="mappings-suspense-notice"
        data-testid="mappings-suspense-notice"
        routerLink="/admin/accounting/configuration/mappings"
      >
        <app-icon name="alert-triangle" [size]="14"></app-icon>
        <span>{{ text() }}</span>
      </a>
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
      .mappings-suspense-notice:hover span {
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

  /** Concepts whose entries go to the suspense account (resolver decision). */
  readonly pending_count = computed(
    () => this.mappings().filter((m) => isBlockingMappingStatus(m.account_status)).length,
  );

  readonly text = computed(() => {
    const n = this.pending_count();
    return n === 1
      ? '1 concepto usa Partidas por Clasificar: elige su cuenta en Mapeos'
      : `${n} conceptos usan Partidas por Clasificar: elige sus cuentas en Mapeos`;
  });

  constructor() {
    this.store.dispatch(loadAccountMappings({}));
  }
}
