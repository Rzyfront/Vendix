import { MODULE_ROUTES, STORE_MODULE_BY_KEY } from './store-module-catalog.constant';

describe('store module catalog (QUI-1199 r2 H26)', () => {
  it('points the print and email modules at their Configuración → Plantillas tabs, not at redirecting URLs', () => {
    expect(STORE_MODULE_BY_KEY['settings_print_formats'].route).toBe('/admin/settings/templates/print');
    expect(STORE_MODULE_BY_KEY['marketing_email_templates'].route).toBe('/admin/settings/templates/email');
  });

  it('keeps the legacy paths in the URL-guard index so the new screens stay governed by settings_templates', () => {
    expect(MODULE_ROUTES['settings_print_formats']).toBe('/admin/settings/print-formats');
    expect(MODULE_ROUTES['marketing_email_templates']).toBe('/admin/marketing/email-templates');
  });
});
