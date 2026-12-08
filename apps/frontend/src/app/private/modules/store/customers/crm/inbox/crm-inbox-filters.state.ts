import { Injectable, signal } from '@angular/core';
import { InboxAdvancedFilters, SentEmailsFilters } from './crm-inbox.interface';

/**
 * Filters of the two Bandeja tabs, kept while the advisor moves between
 * «Conversaciones» and «Correos enviados» (r5 H20). Each tab is its own
 * route, so without this the filters reset on every switch. Only filter
 * choices live here (channel, origin, state, dates), never store data.
 */
@Injectable({ providedIn: 'root' })
export class CrmInboxFiltersState {
  readonly inboxAdvanced = signal<InboxAdvancedFilters>({});
  readonly sentEmails = signal<SentEmailsFilters>({});
}
