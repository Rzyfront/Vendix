import { computed, inject, type Signal } from '@angular/core';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  TEMPLATES_MANAGE_PERMISSIONS,
  type TemplatesChannel,
} from '../../../../../../shared/constants/templates-module.constant';

/**
 * Write access of a tab (D3, D42): the owner, the module permission or the
 * old one of the channel, the same pair the API accepts. Call it in an
 * injection context.
 */
export function injectCanManageTemplates(channel: TemplatesChannel): Signal<boolean> {
  const auth = inject(AuthFacade);
  return computed(
    () =>
      auth.isOwner() ||
      TEMPLATES_MANAGE_PERMISSIONS[channel].some((permission) => auth.hasPermission(permission)),
  );
}

/** «8 dic 2026, 10:15 a. m.» for card footers; empty without a date. */
export function formatTemplateDate(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' });
}

/** Case and accent insensitive «contains» for the client-side search. */
export function matchesSearch(term: string, ...values: Array<string | null | undefined>): boolean {
  const needle = normalize(term);
  return !needle || values.some((value) => normalize(value ?? '').includes(needle));
}

function normalize(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}
