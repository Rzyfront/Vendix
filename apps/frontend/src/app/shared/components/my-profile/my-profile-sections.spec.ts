import {
  MY_MODULES_SECTION_ENABLED,
  MY_PROFILE_SECTIONS,
  resolveMyProfileSection,
  visibleMyProfileSections,
} from './my-profile-sections';
import { isMyProfilePath } from '../global-user-modals/global-user-modals.component';

describe('QUI-1214 · secciones de «Mi perfil»', () => {
  it('en la tienda muestra Perfil, Notificaciones y Preferencias, en ese orden', () => {
    expect(visibleMyProfileSections('STORE_ADMIN').map((s) => s.label)).toEqual([
      'Perfil',
      'Notificaciones',
      'Preferencias',
    ]);
  });

  it('QUI-1375: «Mi asistencia» aparece solo en la tienda que la lleva', () => {
    const labels = (appType: string, on: boolean) =>
      visibleMyProfileSections(appType, undefined, on).map((s) => s.label);
    expect(labels('STORE_ADMIN', true)).toContain('Mi asistencia');
    expect(labels('STORE_ADMIN', false)).not.toContain('Mi asistencia');
    expect(labels('ORG_ADMIN', true)).not.toContain('Mi asistencia');
  });

  it('en organización y super admin no aparece Notificaciones (es de la tienda)', () => {
    for (const appType of ['ORG_ADMIN', 'SUPER_ADMIN', null]) {
      expect(visibleMyProfileSections(appType).map((s) => s.id)).toEqual([
        'perfil',
        'preferencias',
      ]);
    }
  });

  it('«Mis módulos» está declarada pero oculta hasta QUI-1213 capa 2', () => {
    expect(MY_MODULES_SECTION_ENABLED).toBeFalse();
    const declared = MY_PROFILE_SECTIONS.find((s) => s.id === 'mis-modulos');
    expect(declared?.label).toBe('Mis módulos');
    expect(declared?.enabled).toBeFalse();
    expect(visibleMyProfileSections('STORE_ADMIN').some((s) => s.id === 'mis-modulos')).toBeFalse();
  });

  it('agregar una sección es una entrada en la lista', () => {
    const extended = [
      ...MY_PROFILE_SECTIONS,
      { id: 'seguridad' as never, label: 'Seguridad', icon: 'lock', enabled: true },
    ];
    expect(visibleMyProfileSections('ORG_ADMIN', extended).map((s) => s.label)).toEqual([
      'Perfil',
      'Preferencias',
      'Seguridad',
    ]);
  });

  it('el valor de la URL elige la pestaña; uno desconocido u oculto cae en Perfil', () => {
    const store = visibleMyProfileSections('STORE_ADMIN');
    const org = visibleMyProfileSections('ORG_ADMIN');
    expect(resolveMyProfileSection('notificaciones', store)).toBe('notificaciones');
    expect(resolveMyProfileSection('preferencias', org)).toBe('preferencias');
    expect(resolveMyProfileSection('notificaciones', org)).toBe('perfil');
    expect(resolveMyProfileSection('mis-modulos', store)).toBe('perfil');
    expect(resolveMyProfileSection('cualquiera', store)).toBe('perfil');
    expect(resolveMyProfileSection('', store)).toBe('perfil');
  });

  it('solo se abre en los paneles administrativos, no en el storefront', () => {
    expect(isMyProfilePath('/admin')).toBeTrue();
    expect(isMyProfilePath('/admin/pos')).toBeTrue();
    expect(isMyProfilePath('/super-admin/dashboard')).toBeTrue();
    expect(isMyProfilePath('/')).toBeFalse();
    expect(isMyProfilePath('/account')).toBeFalse();
    expect(isMyProfilePath('/administracion')).toBeFalse();
  });
});
