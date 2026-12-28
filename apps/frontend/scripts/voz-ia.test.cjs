'use strict';
// QUI-1466 — nada habla con IA (y gasta saldo) sin que alguien lo active.
//
// La voz de siempre es la del dispositivo. Cada lugar que puede generar voz con IA
// está en voz-ia.permitidos.json con el motivo: quién la activa. Si agregas algo que
// habla en el panel, léelo con `PanelMessageReadoutService`, que respeta la elección.
//
// `veces`: cuántas veces pide voz. `revisa`: cuántas veces mira si la voz elegida es la
// del dispositivo. Quitar una de esas revisiones también falla.
//
//   node --test apps/frontend/scripts/voz-ia.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '../../..');
const PERMITIDOS = require('./voz-ia.permitidos.json');

const PANEL = [
  // Direcciones que devuelven audio hecho con IA.
  /\/(?:vex|vexi|ai-chat)\/speech\b/g,
  /\bvexBase\}\/speech\b/g,
  /\/kds\/voice[`'"]/g,
  /\/warm[`'"]/g,
  // Pedirle al servidor que hable, o llamar a quien lo hace.
  // Cualquier valor que no sea `false`: `speak: true`, `speak: this.on()`, `{ speak }`.
  // Una lista o un texto (`speak: ['text']`) es el paso «Voz» de Flujos, no un pedido.
  /(?<!case ['"])\bspeak['"]?\s*:(?!\s*(?:false|boolean|undefined)\b)(?!\s*['"[])/g,
  /(?<=[{,]\s*)\bspeak\b(?=\s*[,}])/g,
  /\bappend\(\s*['"]speak['"]/g,
  /\.synthesizeSpeech\s*(?:\?\.)?\(/g,
  /\.warm\s*(?:\?\.)?\(/g,
];
// Mirar si la voz elegida es la gratis antes de pedir audio.
const REVISION = [/\b(?:mode(?:\(\))?|voiceMode)\s*[!=]==\s*'device'/g];
const SERVIDOR = [
  /\.(?:runSpeech|generateSpeech|synthesize|synthesizeText|synthesizeVexiSpeech|warmFillers|speak)\s*\(/g,
];

const files = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [full] : [];
  });

const withoutComments = (code) =>
  code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

const count = (code, patterns) =>
  patterns.reduce((sum, re) => sum + [...withoutComments(code).matchAll(re)].length, 0);

const read = (file) => fs.readFileSync(path.join(REPO, file), 'utf8');

test('reconoce lo que genera voz con IA', () => {
  assert.equal(count('this.http.post(`${environment.apiUrl}/store/vex/speech`, {});', PANEL), 1);
  assert.equal(count("this.http.post('/store/kds/voice', { text });", PANEL), 1);
  assert.equal(count('this.api.stream(id, { speak: true });', PANEL), 1);
  assert.equal(count("form.append('speak', 'true');", PANEL), 1);
  assert.equal(count('this.api.stream(id, { speak: this.on() });', PANEL), 1);
  assert.equal(count('this.api.stream(id, { text, speak });', PANEL), 1);
  assert.equal(count("interface A { speak?: boolean }\nconst b = { speak: ['text'] };", PANEL), 0);
  assert.equal(count('void this.voice.warm();', PANEL), 1);
  assert.equal(count('void this.voice.warm?.();', PANEL), 1);
  assert.equal(count('// this.voice.warm();\nspeak: false', PANEL), 0);
  assert.equal(count("await this.ai.runSpeech('voz', { text });", SERVIDOR), 1);
});

test('cada lugar que habla con IA dice quién lo activa', () => {
  const found = {};
  for (const [dir, patterns] of [
    ['apps/frontend/src/app', PANEL],
    ['apps/backend/src', SERVIDOR],
  ]) {
    for (const file of files(path.join(REPO, dir))) {
      const total = count(fs.readFileSync(file, 'utf8'), patterns);
      if (total) found[path.relative(REPO, file).split(path.sep).join('/')] = total;
    }
  }
  const extra = Object.entries(found)
    .filter(([file, total]) => total > (PERMITIDOS[file]?.veces ?? 0))
    .map(([file, total]) => `  ${file}: ${total} (permitidas: ${PERMITIDOS[file]?.veces ?? 0})`);
  assert.equal(
    extra.length,
    0,
    'Hay algo nuevo que puede hablar con IA y gastar saldo:\n' +
      `${extra.join('\n')}\n` +
      'La voz de siempre es la del dispositivo: usa PanelMessageReadoutService o revisa `mode()` antes de pedir audio.\n' +
      'Si solo suena cuando alguien activó la Voz de Vendix, agrégalo con su motivo a apps/frontend/scripts/voz-ia.permitidos.json.',
  );
  const stale = Object.keys(PERMITIDOS).filter((file) => (found[file] ?? 0) !== PERMITIDOS[file].veces);
  assert.deepEqual(stale, [], 'La lista de permitidos ya no coincide con el código: actualízala.');
  const unchecked = Object.entries(PERMITIDOS)
    .filter(([file]) => file.startsWith('apps/frontend/'))
    .map(([file, { revisa = 0 }]) => [file, count(read(file), REVISION), revisa])
    .filter(([, checks, expected]) => checks !== expected)
    .map(([file, checks, expected]) => `  ${file}: ${checks} (en la lista: ${expected})`);
  assert.equal(
    unchecked.length,
    0,
    'Cambió cuántas veces se mira si la voz elegida es la del dispositivo antes de pedir audio:\n' +
      `${unchecked.join('\n')}\n` +
      'Si quitaste una revisión, esa voz gastaría saldo sin que nadie la activara. Si agregaste una, actualiza `revisa`.',
  );
  for (const [file, { motivo }] of Object.entries(PERMITIDOS)) assert.ok(motivo?.trim(), `${file}: falta el motivo`);
});

test('la voz de siempre es la del dispositivo', () => {
  assert.match(
    read('apps/frontend/src/app/core/services/voice-readout.types.ts'),
    /DEFAULT_VOICE_MODE\s*:\s*VoiceReadoutMode\s*=\s*'device'/,
  );
  assert.match(
    read('apps/backend/src/domains/store/settings/defaults/default-store-settings.ts'),
    /voice:\s*\{\s*default_mode:\s*'device',?\s*\}/,
  );
  // Ninguna otra parte del panel decide por su cuenta empezar en una voz que gasta.
  const own = files(path.join(REPO, 'apps/frontend/src/app')).filter((file) =>
    /signal<VoiceReadoutMode>\(\s*['"](?:vendix|auto)['"]|\bmode\w*\(?\)?\s*(?:\?\?|\|\|)\s*['"](?:vendix|auto)['"]/.test(
      withoutComments(fs.readFileSync(file, 'utf8')),
    ),
  );
  assert.deepEqual(own.map((file) => path.relative(REPO, file)), []);
});
