import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { IndustryPaywallService } from './industry-paywall.service';
import { MODULE_INDUSTRIES } from '../../shared/constants/module-industries';

/**
 * QUI-1001 — el paywall de industria explicaba SIEMPRE "Flujos y Documentos
 * son para empresas de administración", también cuando lo bloqueado era un
 * módulo de restaurante (Adiciones, Pedidos programados, Producción, KDS).
 * El texto debe salir de la key que abrió el paywall.
 */
describe('IndustryPaywallService — copy por industria (QUI-1001)', () => {
  const build = (): IndustryPaywallService => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    return TestBed.inject(IndustryPaywallService);
  };

  it('abre con la key y cierra al limpiarla', () => {
    const service = build();

    expect(service.isOpen()).toBe(false);
    service.show('flows');
    expect(service.isOpen()).toBe(true);
    expect(service.key()).toBe('flows');
    service.close();
    expect(service.isOpen()).toBe(false);
  });

  it('para un módulo de restaurante nombra restaurante, no administración', () => {
    const service = build();

    service.show('products_option_groups');

    expect(service.title()).toContain('restaurante');
    expect(service.body()).toContain('restaurante');
    expect(service.title()).not.toContain('administración');
    expect(service.body()).not.toContain('Administración');
  });

  it('Producción y KDS (QUI-1001) también hablan de restaurante', () => {
    const service = build();

    service.show('restaurant_ops_production');
    expect(service.body()).toContain('restaurante');

    service.show('restaurant_ops_kds');
    expect(service.title()).toContain('restaurante');
  });

  it('una regla vacía no pinta "tiendas de undefined" (revisión #1460)', () => {
    const table = MODULE_INDUSTRIES as Record<string, unknown>;
    table['__qui1001_empty__'] = [];
    try {
      const service = build();
      service.show('__qui1001_empty__');

      expect(service.title()).toBe('Módulo no disponible en tu industria');
      expect(service.body()).toBe('No disponible en tu industria.');
      expect(service.title()).not.toContain('undefined');
    } finally {
      delete table['__qui1001_empty__'];
    }
  });

  it('para Flujos sigue nombrando administración', () => {
    const service = build();

    service.show('flows');

    expect(service.body().toLowerCase()).toContain('administraci');
  });
});
