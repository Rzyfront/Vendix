import { computed, inject, type Signal } from '@angular/core';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import {
  TEMPLATES_MANAGE_PERMISSIONS,
  type TemplatesChannel,
} from '../../../../../../shared/constants/templates-module.constant';
import { panelHour } from '../../../../../../shared/utils/panel-reading.util';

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

/**
 * «Diseñar con Vex» on a template (D77): Vex on in the store, write access to
 * the channel and the owner or admin role. Every Vex turn passes the backend
 * role gate (`assertVexTurnAccess`: owner/admin only, the same rule as
 * `/admin/vex`), so offering the panel to any other role would end every
 * message in a 403. Call it in an injection context.
 */
export function injectCanDesignWithVex(canManage: Signal<boolean>): Signal<boolean> {
  const auth = inject(AuthFacade);
  const settings = inject(StoreSettingsFacade);
  return computed(
    () => settings.vexEnabled() && canManage() && (auth.isOwner() || auth.isAdmin()),
  );
}

/**
 * IANA timezone of the store (`StoreSettingsFacade.timezone`, the single
 * source of the date formatters), for `formatTemplateDate`. Call it in an
 * injection context.
 */
export function injectTemplateTimezone(): () => string | undefined {
  const settings = inject(StoreSettingsFacade);
  return () => settings.timezone?.();
}

/**
 * «8 dic 2026, 10:15 a. m.» for card footers; empty without a date. Pass the
 * store timezone (`injectTemplateTimezone`): without it the browser's is used.
 */
export function formatTemplateDate(
  value: string | null | undefined,
  timeZone?: string,
): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('es-CO', panelHour({ dateStyle: 'medium', timeStyle: 'short', timeZone }));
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

/** Below the `lg` breakpoint (phones and small tablets): one panel at a time. */
export function isPhoneWidth(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(max-width: 1023.98px)').matches;
}
