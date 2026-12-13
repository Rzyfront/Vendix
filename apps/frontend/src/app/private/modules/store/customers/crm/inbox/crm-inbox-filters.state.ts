import { Injectable, computed, inject, linkedSignal } from '@angular/core';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { InboxAdvancedFilters, SentEmailsFilters } from './crm-inbox.interface';

/**
 * Filters and searches of the two Bandeja tabs, kept while the advisor moves
 * between «Conversaciones» and «Correos enviados» (r5 H20, r6 H13). Each tab
 * is its own route, so without this they reset on every switch. Only filter
 * choices live here (channel, origin, state, dates, search text), never
 * store data.
 *
 * r6 H8: they belong to one store and one user. Switching store in the same
 * tab, or another user signing in, starts from clean filters (`linkedSignal`
 * resets when the scope changes), never with the previous store's.
 */
@Injectable({ providedIn: 'root' })
export class CrmInboxFiltersState {
  private readonly auth = inject(AuthFacade);
  /** `<store id>:<user id>`; any change resets every value below. */
  readonly scope = computed(
    () => `${this.auth.userStore()?.id ?? ''}:${this.auth.userId() ?? ''}`,
  );

  readonly inboxAdvanced = linkedSignal<string, InboxAdvancedFilters>({
    source: this.scope,
    computation: () => ({}),
  });
  readonly inboxSearch = linkedSignal<string, string>({
    source: this.scope,
    computation: () => '',
  });
  readonly sentEmails = linkedSignal<string, SentEmailsFilters>({
    source: this.scope,
    computation: () => ({}),
  });
  readonly sentEmailsSearch = linkedSignal<string, string>({
    source: this.scope,
    computation: () => '',
  });
}
