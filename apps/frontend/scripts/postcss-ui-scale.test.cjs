const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const postcss = require('postcss');
const uiScale = require('./postcss-ui-scale.cjs');

const run = async (css) =>
  (await postcss([uiScale()]).process(css, { from: undefined })).css;

test('las medidas en px siguen la escala', async () => {
  assert.equal(
    await run('.a{padding:8px 16px;margin:-12px}'),
    '.a{padding:calc(8px*var(--ui-scale,1)) calc(16px*var(--ui-scale,1));margin:calc(-12px*var(--ui-scale,1))}',
  );
  assert.equal(
    await run('.a{height:calc(100vh - 64px)}'),
    '.a{height:calc(100vh - calc(64px*var(--ui-scale,1)))}',
  );
});

test('líneas finas, pastillas, sombras, bordes y url() no cambian', async () => {
  const css =
    '.a{gap:2px;border-radius:9999px;border:4px solid red;box-shadow:0 4px 8px red;background:url("x-12px.png");color:#123}';
  assert.equal(await run(css), css);
});

test('los puntos de quiebre y la impresión no cambian', async () => {
  const css = '@media print{.a{width:300px;font-size:12px}}@page{margin:10px}';
  assert.equal(await run(css), css);
  assert.match(await run('@media (max-width:639px){.a{width:160px}}'), /^@media \(max-width:639px\)/);
});

test('la letra tiene piso y nunca crece por él', async () => {
  assert.equal(
    await run('.a{font-size:10px}'),
    '.a{font-size:max(min(10px,var(--ui-font-min,0px)),calc(10px*var(--ui-scale,1)))}',
  );
  assert.equal(
    await run('.a{font-size:0.75rem}'),
    '.a{font-size:max(min(12px,var(--ui-font-min,0px)),0.75rem)}',
  );
  assert.equal(await run('.a{font-size:1.5rem}'), '.a{font-size:1.5rem}');
  // «Más pequeño» (0.75): 15 px quedaría en 11,25 px; también lleva piso.
  assert.equal(
    await run('.a{font-size:15px}'),
    '.a{font-size:max(min(15px,var(--ui-font-min,0px)),calc(15px*var(--ui-scale,1)))}',
  );
  assert.equal(await run('.a{font-size:16px}'), '.a{font-size:calc(16px*var(--ui-scale,1))}');
  // Valores compuestos: el piso toma la menor medida escrita.
  assert.equal(
    await run('.a{font-size:clamp(11px, 1vw, 14px)}'),
    '.a{font-size:max(min(11px,var(--ui-font-min,0px)),clamp(calc(11px*var(--ui-scale,1)), 1vw, calc(14px*var(--ui-scale,1))))}',
  );
  assert.equal(
    await run('.a{font-size:clamp(1rem, 2vw, 2rem)}'),
    '.a{font-size:clamp(1rem, 2vw, 2rem)}',
  );
});

test('los controles de 44 px o más conservan el mínimo táctil', async () => {
  assert.equal(
    await run('.a{min-height:44px;height:2.75rem}'),
    '.a{min-height:max(var(--ui-touch-min,0px),calc(44px*var(--ui-scale,1)));height:max(var(--ui-touch-min,0px),2.75rem)}',
  );
  // En «Más pequeño» (0.75) 56 px bajaría a 42 px: también lleva piso.
  assert.equal(
    await run('.a{height:56px}'),
    '.a{height:max(var(--ui-touch-min,0px),calc(56px*var(--ui-scale,1)))}',
  );
  assert.equal(await run('.a{height:4rem}'), '.a{height:4rem}');
});

test('una hoja con ui-scale: off queda en su tamaño original', async () => {
  assert.equal(
    await run('/*! ui-scale: off */.a{width:150px;padding:0.5rem}'),
    '/*! ui-scale: off */.a{width:150px;padding:8px}',
  );
});

test('Tailwind se ejecuta y sus clases arbitrarias también escalan', async () => {
  const css = await run('.a{@apply p-3 text-[10px];}');
  assert.match(css, /padding: 0\.75rem/);
  assert.match(css, /font-size: max\(min\(10px,var\(--ui-font-min,0px\)\),calc\(10px\*var\(--ui-scale,1\)\)\)/);
});

test('la ruta de postcss.config.json resuelve desde @angular/build', () => {
  const config = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'postcss.config.json'), 'utf8'),
  );
  const factory = path.join(
    path.dirname(require.resolve('@angular/build/package.json')),
    'src/tools/esbuild/stylesheets',
  );
  assert.ok(fs.existsSync(factory));
  assert.equal(
    fs.realpathSync(path.resolve(factory, config.plugins[0][0])),
    fs.realpathSync(path.join(__dirname, 'postcss-ui-scale.cjs')),
  );
});
