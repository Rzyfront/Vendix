'use strict';
// Pruebas de la puerta editorial de claims (SEO-TECH-15): `node scripts/seo/claims-gate.test.cjs`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { evaluate, inScope } = require('./claims-gate.cjs');

const FILE = 'apps/frontend/src/app/public/landing/vendix-landing/vendix-landing.component.html';
const REGISTRY = {
  claims: [
    { id: 'C22', claim: '0 % comisión', nuevo_uso: 'permitido', firmas: [{ re: '\\b0\\s?%\\s*(de\\s+)?comisi', flags: 'i' }] },
    { id: 'C10', claim: 'Habilitación DIAN en menos de 24 horas', nuevo_uso: 'prohibido', firmas: [{ re: '24 horas', flags: 'i' }] },
    { id: 'C19', claim: 'Prueba de 14 días', nuevo_uso: 'revisar', firmas: [{ re: '14 d[ií]as', flags: 'i' }] },
  ],
  revisiones: [
    { texto: 'Soporte en menos de 2 horas hábiles', claim: 'nuevo', revisor: 'Adel', fecha: '2026-12-09' },
    { archivo: 'apps/frontend/src/app/public/comparisons/comparison-page.content.ts', revisor: 'Adel', fecha: '2026-12-03', vence: '2027-01-03' },
  ],
};
const html = (...lines) => lines.map((l) => `<p>${l}</p>`).join('\n');
const run = (baseLines, headLines, file = FILE, today = '2026-12-09') =>
  evaluate([{ file, src: html(...baseLines) }], [{ file, src: html(...headLines) }], REGISTRY, today);

test('sin texto nuevo no hay nada que revisar, aunque lo ya publicado tenga claims', () => {
  const r = run(['Emite tus facturas en menos de 24 horas'], ['Emite tus facturas en menos de 24 horas']);
  assert.equal(r.findings.length, 0);
  assert.equal(r.failures, 0);
});

test('texto nuevo sin forma de claim pasa sin mirarse', () => {
  const r = run([], ['Organiza tu restaurante con comandas claras']);
  assert.equal(r.findings.length, 0);
});

test('claim nuevo sin fila en el registro falla', () => {
  const r = run([], ['Aumenta tus ventas un 40 % el primer mes']);
  assert.equal(r.failures, 1);
  assert.match(r.findings[0].reason, /sin fila/);
});

test('un claim retirado no puede volver', () => {
  const r = run([], ['Quedas facturando en 24 horas']);
  assert.equal(r.failures, 1);
  assert.match(r.findings[0].reason, /retirado: C10/);
});

test('un claim sin prueba necesita revisión', () => {
  const r = run([], ['Pruébalo 14 días']);
  assert.equal(r.failures, 1);
  assert.match(r.findings[0].reason, /necesita revisión: C19/);
});

test('un claim confirmado pasa', () => {
  const r = run([], ['Sin letra pequeña: 0 % comisión por venta']);
  assert.equal(r.failures, 0);
  assert.deepEqual(r.findings[0].claims, ['C22']);
});

test('el texto exacto con revisión registrada pasa', () => {
  const r = run([], ['Soporte en   menos de 2 horas hábiles']);
  assert.equal(r.failures, 0);
  assert.match(r.findings[0].reason, /revisión registrada/);
});

test('«DIAN» como nomenclatura no es claim; la promesa sobre la DIAN sí', () => {
  assert.equal(run([], ['Factura electrónica DIAN desde el POS']).findings.length, 0);
  const r = run([], ['Software habilitado y certificado por la DIAN']);
  assert.equal(r.failures, 1);
});

test('la revisión de página cubre su archivo mientras está vigente, nunca un claim retirado', () => {
  const file = 'apps/frontend/src/app/public/comparisons/comparison-page.content.ts';
  const ts = (s) => `export const X = ['${s}'];`;
  const ev = (txt, today) => evaluate([{ file, src: ts('base fija') }], [{ file, src: ts(txt) }], REGISTRY, today);
  assert.equal(ev('350 al mes (ilimitadas con costo adicional)', '2026-12-20').failures, 0);
  assert.equal(ev('350 al mes (ilimitadas con costo adicional)', '2027-01-04').failures, 1, 'vencida');
  assert.equal(ev('Activa la factura en 24 horas', '2026-12-20').failures, 1, 'prohibido');
});

test('el alcance es la web comercial, no las tiendas ni las pruebas', () => {
  assert.ok(inScope('apps/frontend/src/app/public/pricing/pricing.component.html'));
  assert.ok(inScope('apps/frontend/src/index.html'));
  assert.ok(!inScope('apps/frontend/src/app/public/pricing/pricing.component.spec.ts'));
  assert.ok(!inScope('apps/frontend/src/app/public/store-home/store-home.component.html'));
});

test('el registro del repo es válido: firmas que compilan y usos conocidos', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '../../scripts/seo/claims-revisados.json'), 'utf8'));
  assert.ok(doc.claims.length >= 33);
  for (const c of doc.claims) {
    assert.ok(['permitido', 'revisar', 'prohibido'].includes(c.nuevo_uso), `${c.id} nuevo_uso`);
    assert.ok(c.firmas.length, `${c.id} sin firmas`);
    for (const f of c.firmas) new RegExp(f.re, f.flags);
  }
  for (const r of doc.revisiones) {
    assert.ok(r.revisor && r.fecha, 'revisión sin revisor o fecha');
    assert.ok(r.texto || (r.archivo && /^\d{4}-\d{2}-\d{2}$/.test(r.vence)), 'revisión sin texto ni archivo con vence');
  }
});

test('un claim permitido no tapa a otro sin revisar en el mismo texto', () => {
  const r = run([], ['0 % comisión y aumenta tus ventas un 80 %']);
  assert.equal(r.failures, 1);
  assert.match(r.findings[0].reason, /además de C22/);
  assert.equal(run([], ['0 % comisión por venta realizada']).failures, 0);
});

// Un ejemplo por cada claim «prohibido» del registro real: si se agrega otro, la prueba exige su ejemplo.
const EJEMPLOS_PROHIBIDOS = {
  C06: 'Sigue facturando sin internet',
  C10: 'Habilitación en 24 horas',
  C13: 'Control de acceso con huella',
  C24: 'Migración gratuita de tu catálogo',
  C25: 'El equipo técnico migra tus datos',
  C31: 'El onboarding nos migró 4.000 repuestos',
};

test('cada claim prohibido del registro real falla, aunque no tenga forma de claim', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, 'claims-revisados.json'), 'utf8'));
  const prohibidos = doc.claims.filter((c) => c.nuevo_uso === 'prohibido').map((c) => c.id);
  assert.deepEqual(Object.keys(EJEMPLOS_PROHIBIDOS).sort(), prohibidos.sort());
  for (const [id, texto] of Object.entries(EJEMPLOS_PROHIBIDOS)) {
    const r = evaluate([{ file: FILE, src: '<p>base</p>' }], [{ file: FILE, src: `<p>${texto}</p>` }], doc, '2026-12-14');
    assert.equal(r.failures, 1, `${id}: «${texto}» debió fallar`);
    assert.match(r.findings[0].reason, new RegExp(`retirado: .*${id}`), id);
  }
});

test('el registro público no expone el estado interno de cada claim', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, 'claims-revisados.json'), 'utf8'));
  for (const c of doc.claims) assert.ok(!('estado' in c), `${c.id} trae estado`);
});
