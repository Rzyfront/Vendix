import { buildImportHandoffUrl, importHandoffFrom, isImportHandoffUrl } from './import-handoff-url';

/**
 * u5-12a (§10.4). Como dueño de tienda en Vex, quiero que el enlace me abra la
 * importación correcta y me deje volver a mi conversación.
 */
describe('buildImportHandoffUrl', () => {
  it('con una importación: su página, quién la manda y la conversación', () => {
    expect(buildImportHandoffUrl({ public_id: 'a1-b2', from: 'vexi', conversation_id: 77 })).toBe(
      '/admin/settings/imports/a1-b2?from=vexi&conversation=77',
    );
    expect(buildImportHandoffUrl({ public_id: 'a/../b?x=1', from: 'vex' })).toBe('/admin/settings/imports/a%2F..%2Fb%3Fx%3D1?from=vex');
  });

  it('sin importación: una nueva con su módulo; un módulo desconocido no aparece', () => {
    expect(buildImportHandoffUrl({ context: 'inventory_adjustments', from: 'vex' })).toBe(
      '/admin/settings/imports/new?context=inventory_adjustments&from=vex',
    );
    for (const context of ['inventado', 'customers&from=x', '', null, undefined]) {
      expect(buildImportHandoffUrl({ context, from: 'vex' })).toBe('/admin/settings/imports/new?from=vex');
    }
  });

  it('una conversación que no es un id no viaja', () => {
    for (const conversation_id of [0, -1, 1.5, Number.NaN, null]) {
      expect(buildImportHandoffUrl({ from: 'vex', conversation_id })).toBe('/admin/settings/imports/new?from=vex');
    }
  });

  it('`from` sale del agente que invoca', () => {
    expect([importHandoffFrom('vexi'), importHandoffFrom('vex'), importHandoffFrom('agent'), importHandoffFrom(undefined)]).toEqual(['vexi', 'vex', 'vex', 'vex']);
  });

  it('reconoce lo que arma, y nada más', () => {
    for (const input of [
      { public_id: 'a1-b2', from: 'vexi', conversation_id: 77 }, { public_id: 'a/../b?x=1', from: 'vex' },
      { context: 'inventory_adjustments', from: 'vex' }, { from: 'vex' },
    ] as const) {
      expect(isImportHandoffUrl(buildImportHandoffUrl(input))).toBe(true);
    }
    for (const url of [
      'https://otro.sitio/admin/settings/imports/a?from=vex', '//otro.sitio?from=vex', '/admin/settings/imports/a/../../roles?from=vex',
      '/admin/settings/imports/a?from=vex&next=https://x.co', 'javascript:alert(1)', '', null, undefined, 7,
    ]) {
      expect(isImportHandoffUrl(url)).toBe(false);
    }
  });
});
