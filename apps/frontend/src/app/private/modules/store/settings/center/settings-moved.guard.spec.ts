import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { type Route, Router, type Routes, provideRouter } from '@angular/router';

import { AccessGateService } from '../../../../../core/services/access-gate.service';
import { storeAdminRoutes } from '../../../../../routes/private/store_admin.routes';
import { SETTINGS_SECTIONS, type SettingsSectionDef } from './settings-catalog';
import { SettingsCenterService } from './settings-center.service';

@Component({ standalone: true, template: '' })
class StubPage {}

const child = (routes: Routes, path: string): Route => routes.find((route) => route.path === path)!;

/** The routes and redirects shipped, with every page and its other guards swapped. */
const stubbed = (routes: Routes): Routes =>
  routes.map((route) => ({
    path: route.path,
    pathMatch: route.pathMatch,
    ...(route.redirectTo !== undefined
      ? { redirectTo: route.redirectTo }
      : route.path === 'general' || route.path === 'templates'
        ? { children: [{ path: '', pathMatch: 'full', redirectTo: route.path === 'general' ? 'negocio' : 'print' }, { path: '**', component: StubPage }] }
        : route.children
          ? { children: stubbed(route.children) }
          : { component: StubPage }),
  }));

/** Old address → new one, for whoever can open everything. */
const MOVED: Readonly<Record<string, string>> = {
  '/admin/settings': 'negocio/datos',
  '/admin/settings/general': 'negocio/datos',
  '/admin/settings/general/negocio': 'negocio/datos',
  '/admin/settings/general/negocio#section-branding': 'negocio/marca#section-branding',
  '/admin/settings/general/negocio#panel-principal': 'negocio/panel-principal#panel-principal',
  '/admin/settings/general/negocio#section-apps': 'equipo/modulo-apps#section-apps',
  '/admin/settings/appearance': 'negocio/marca#section-branding',
  '/admin/settings/general/venta': 'ventas/punto-venta',
  '/admin/settings/general/venta#section-hours': 'negocio/horarios#section-hours',
  '/admin/settings/general/venta#section-tips': 'ventas/propinas#section-tips',
  '/admin/settings/general/venta#section-queue': 'ventas/cola-virtual#section-queue',
  '/admin/settings/general/venta#section-promotions': 'ventas/promociones#section-promotions',
  '/admin/settings/general/venta#section-credit-reminders': 'ventas/credito#section-credit-reminders',
  '/admin/settings/general/venta#section-scheduled-orders': 'ventas/pedidos-programados#section-scheduled-orders',
  '/admin/settings/general/venta#section-receipts': 'ventas/recibos#section-receipts',
  '/admin/settings/general/venta#section-cash': 'caja/reglas-caja#section-cash',
  '/admin/settings/general/facturacion': 'facturacion/emision',
  '/admin/settings/general/facturacion#section-vat-exempt': 'facturacion/servicios-exentos#section-vat-exempt',
  '/admin/settings/general/logistica': 'inventario/existencias',
  // «Cambiar estrategia →» of the reception, and a module turned off for the store.
  '/admin/settings/general/logistica?ajuste=costeo-inventario': 'inventario/costeo?ajuste=costeo-inventario',
  '/admin/settings/general/negocio?ajuste=modulos-tienda': 'equipo/modulos?ajuste=modulos-tienda',
  '/admin/settings/general/mesas?ajuste=impresion-comandas': 'industria/restaurante?ajuste=impresion-comandas',
  '/admin/settings/general/logistica#section-operations': 'ventas/tiempos-pedido#section-operations',
  '/admin/settings/general/logistica#section-membership': 'industria/gimnasio?ajuste=acceso-segundo-plano#section-membership',
  '/admin/settings/general/logistica#section-dispatch': 'industria/despachos?ajuste=flujo-despacho#section-dispatch',
  '/admin/settings/general/logistica#section-reparto': 'industria/despachos?ajuste=tarifa-repartidor#section-reparto',
  '/admin/settings/general/reservas': 'industria/reservas',
  '/admin/settings/general/mesas': 'industria/restaurante',
  '/admin/settings/general/mesas#section-kitchen': 'industria/restaurante?ajuste=modo-cocina#section-kitchen',
  '/admin/settings/general/hoteleria': 'industria/hoteleria',
  '/admin/settings/general/hoteleria#section-ical': 'industria/hoteleria?ajuste=calendarios-externos#section-ical',
  '/admin/settings/general/notificaciones': 'notificaciones/avisos-equipo',
  '/admin/settings/general/notificaciones?seccion=clientes': 'notificaciones/avisos-clientes?seccion=clientes',
  '/admin/settings/general/notificaciones#section-notifications': 'notificaciones/preferencias-avisos#section-notifications',
  '/admin/settings/users': 'equipo/usuarios',
  '/admin/settings/users?search=ana&page=2': 'equipo/usuarios?search=ana&page=2',
  '/admin/settings/roles': 'equipo/roles',
  '/admin/settings/security': 'seguridad/seguridad',
  '/admin/settings/payments': 'pagos/metodos-pago',
  '/admin/settings/templates': 'plantillas/plantillas-impresion',
  '/admin/settings/templates/email': 'plantillas/plantillas-correo',
  '/admin/settings/templates/whatsapp': 'plantillas/plantillas-whatsapp',
  '/admin/settings/ai-agents?tab=vex': 'ia/agentes?tab=vex',
  '/admin/settings/vexi': 'ia/agentes',
  '/admin/settings/bulk-uploads': 'datos/cargas',
  '/admin/settings/legal-documents': 'legal/documentos-legales',
  '/admin/settings/domains': 'legal/dominios',
};

describe('Direcciones viejas de Configuración (QUI-1228)', () => {
  const open = async (url: string, sections: readonly SettingsSectionDef[]): Promise<string> => {
    TestBed.resetTestingModule();
    const admin = storeAdminRoutes.find((route) => route.path === 'admin')?.children ?? storeAdminRoutes[0].children!;
    const settings = child(admin, 'settings');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          {
            path: 'admin',
            children: [
              { path: 'settings', canActivateChild: settings.canActivateChild, children: stubbed(settings.children!) },
              { path: '**', component: StubPage },
            ],
          },
        ]),
        { provide: AccessGateService, useValue: { ensureLoaded: async () => undefined } },
        { provide: SettingsCenterService, useValue: { loadAccess: async () => ({ sections, entries: [] }) } },
      ],
    });
    const router = TestBed.inject(Router);
    await router.navigateByUrl(url);
    return router.url;
  };

  it('cada una abre el mismo ajuste en su lugar nuevo, con sus filtros', async () => {
    for (const [from, to] of Object.entries(MOVED)) {
      expect(await open(from, SETTINGS_SECTIONS)).withContext(from).toBe(`/admin/configuracion/${to}`);
    }
  });

  it('todo ajuste que tenía dirección propia llega a su pestaña', async () => {
    const groups = SETTINGS_SECTIONS.flatMap((section) => section.groups.map((group) => ({ section, group })));
    const old = groups.filter(({ group }) => group.hosted && group.route.startsWith('/admin/settings/') && group.id !== 'envios');
    // These share the address of another one; it opens the main one.
    const together = new Set(['modulos', 'costeo', 'tiempos-cocina', 'voz']);
    for (const { section, group } of old.filter(({ group: { id } }) => !together.has(id))) {
      const url = await open(group.route + (group.fragment ? `#${group.fragment}` : ''), SETTINGS_SECTIONS);
      expect(url.split(/[?#]/)[0]).withContext(group.id).toBe(`/admin/configuracion/${section.id}/${group.tab?.id ?? group.id}`);
    }
  });

  it('los detalles y Métodos de envío (también de Despacho) siguen en su dirección', async () => {
    for (const url of [
      '/admin/settings/domains/7/setup',
      '/admin/settings/shipping',
      '/admin/settings/shipping/7',
      '/admin/settings/templates/email/7',
    ]) {
      expect(await open(url, SETTINGS_SECTIONS)).toBe(url);
    }
  });

  it('quien no puede abrir Configuración conserva la pantalla de siempre', async () => {
    expect(await open('/admin/settings/general/venta#section-tips', [])).toBe('/admin/settings/general/venta#section-tips');
    expect(await open('/admin/settings/general/logistica?ajuste=costeo-inventario', [])).toBe(
      '/admin/settings/general/logistica?ajuste=costeo-inventario',
    );
    expect(await open('/admin/settings/users', [])).toBe('/admin/settings/users');
  });

  it('un ajuste que esta tienda no tiene lleva a la lista de secciones', async () => {
    const retail = SETTINGS_SECTIONS.filter((section) => section.id !== 'industria');
    expect(await open('/admin/settings/general/mesas', retail)).toBe('/admin/configuracion');
  });
});
