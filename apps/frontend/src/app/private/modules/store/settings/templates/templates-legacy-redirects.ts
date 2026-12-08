import { inject } from '@angular/core';
import { RedirectFunction, Router, Routes } from '@angular/router';
import {
  TemplatesChannel,
  templatesUrl,
} from '../../../../../shared/constants/templates-module.constant';

/**
 * QUI-1199 (D16): the old screens now live in Configuración → Plantillas.
 * Their URLs redirect, so saved links keep working, and keep the template id,
 * the query string and the fragment. No component imports: the store-admin
 * routes load this file eagerly.
 */
function toTemplates(channel: TemplatesChannel): RedirectFunction {
  return ({ params, queryParams, fragment }) =>
    inject(Router).createUrlTree([templatesUrl(channel, params['id'])], {
      queryParams,
      fragment: fragment ?? undefined,
    });
}

/** Children of `settings/print-formats`. */
export const LEGACY_PRINT_FORMATS_REDIRECTS: Routes = [
  { path: '**', redirectTo: toTemplates('print') },
];

/** Children of `marketing/email-templates` (`new` keeps opening a blank one). */
export const LEGACY_EMAIL_TEMPLATES_REDIRECTS: Routes = [
  { path: '', pathMatch: 'full', redirectTo: toTemplates('email') },
  { path: ':id', redirectTo: toTemplates('email') },
];

/** Children of `customers/whatsapp-templates`. */
export const LEGACY_WHATSAPP_TEMPLATES_REDIRECTS: Routes = [
  { path: '**', redirectTo: toTemplates('whatsapp') },
];
