import {
  MY_PANEL_SECTION_ENABLED,
  MY_PROFILE_SECTIONS,
  panelRootOf,
  resolveMyProfileSection,
  sectionOfLegacyLink,
  visibleMyProfileSections,
} from './my-profile-sections';

const ids = (appType: string | null, attendance = false) =>
  visibleMyProfileSections(appType, undefined, attendance).map((s) => s.id);

describe('QUI-1394 · secciones de «Mi perfil»', () => {
  it('la tienda las tiene todas; «Mi asistencia» solo si la lleva', () => {
    expect(ids('STORE_ADMIN')).toEqual(['datos', 'seguridad', 'notificaciones', 'apariencia']);
    expect(ids('STORE_ADMIN', true)).toEqual([
      'datos',
      'seguridad',
      'notificaciones',
      'apariencia',
      'asistencia',
    ]);
  });

  it('organización, súper administrador y aliados no ven lo que es de la tienda', () => {
    for (const appType of ['ORG_ADMIN', 'VENDIX_ADMIN', 'API_PARTNER_ADMIN', null]) {
      expect(ids(appType, true)).toEqual(['datos', 'seguridad', 'apariencia']);
    }
  });

  it('«Mi panel» está declarada pero oculta hasta QUI-1392', () => {
    expect(MY_PANEL_SECTION_ENABLED).toBeFalse();
    expect(MY_PROFILE_SECTIONS.find((s) => s.id === 'panel')?.label).toBe('Mi panel');
    expect(ids('STORE_ADMIN', true)).not.toContain('panel');
  });

  it('una sección desconocida, oculta o de otro panel abre Mis datos', () => {
    const store = visibleMyProfileSections('STORE_ADMIN');
    const org = visibleMyProfileSections('ORG_ADMIN');
    expect(resolveMyProfileSection('notificaciones', store)).toBe('notificaciones');
    expect(resolveMyProfileSection('notificaciones', org)).toBe('datos');
    expect(resolveMyProfileSection('panel', store)).toBe('datos');
    expect(resolveMyProfileSection('cualquiera', store)).toBe('datos');
    expect(resolveMyProfileSection(null, store)).toBe('datos');
  });

  it('cada pestaña de la ventana anterior tiene su sección', () => {
    expect(sectionOfLegacyLink('perfil')).toBe('datos');
    expect(sectionOfLegacyLink('notificaciones')).toBe('notificaciones');
    expect(sectionOfLegacyLink('preferencias')).toBe('apariencia');
    expect(sectionOfLegacyLink('asistencia')).toBe('asistencia');
    expect(sectionOfLegacyLink('mis-modulos')).toBe('datos');
    expect(sectionOfLegacyLink('')).toBe('datos');
  });

  it('reconoce el panel por la dirección', () => {
    expect(panelRootOf('/admin/pos?mesa=4')).toBe('/admin');
    expect(panelRootOf('/super-admin')).toBe('/super-admin');
    expect(panelRootOf('/super-admin/stores?page=2')).toBe('/super-admin');
    expect(panelRootOf('/super-administracion')).toBe('/admin');
  });
});
