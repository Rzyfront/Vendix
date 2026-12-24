import { VEXI_REFRESH_ACTIONS } from '../../../../../core/store/vexi/vexi-refresh.map';
import { arrivedAt } from './settings-center.constant';
import { settingsTabRoute } from './settings-link';

/** QUI-1228 — Vexi opens an old address of Configuración and lands in the new one. */
describe('arrivedAt', () => {
  it('una dirección vieja que abre en la nueva Configuración cuenta como llegada', () => {
    expect(arrivedAt('/admin/settings/users', '/admin/configuracion/equipo/usuarios')).toBeTrue();
    expect(arrivedAt('/admin/settings/general', '/admin/configuracion')).toBeTrue();
  });

  it('la misma dirección sigue contando, y un desvío a otra parte no', () => {
    expect(arrivedAt('/admin/pos', '/admin/pos?mesa=2')).toBeTrue();
    expect(arrivedAt('/admin/settings/users', '/admin/dashboard')).toBeFalse();
    expect(arrivedAt('/admin/pos', '/admin/configuracion')).toBeFalse();
  });

  it('Vexi refresca los usuarios en su nueva pestaña', () => {
    expect(VEXI_REFRESH_ACTIONS['users'].routeFragment).toBe(settingsTabRoute('equipo', 'usuarios'));
  });
});
