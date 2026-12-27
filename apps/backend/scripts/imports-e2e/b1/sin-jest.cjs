// Corre un spec de medición en Node a secas, sin Jest: Jest guarda en memoria
// cada módulo transpilado y su registro, y esa memoria taparía la de la app.
//   node sin-jest.cjs --precalentar        deja transpilado src/ en B1_CACHE
//   node sin-jest.cjs <spec.ts>            lo corre leyendo solo de esa caché
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { createHash } = require('node:crypto');

const BACKEND = path.resolve(__dirname, '../../..');
const CACHE = path.join(process.env.B1_CACHE, 'sin-jest');
fs.mkdirSync(CACHE, { recursive: true });
let ts;
let fallosDeCache = 0;

function transpilar(archivo) {
  const fuente = fs.readFileSync(archivo, 'utf8');
  const destino = path.join(CACHE, `${createHash('sha1').update(archivo).update(fuente).digest('hex')}.js`);
  if (fs.existsSync(destino)) return fs.readFileSync(destino, 'utf8');
  fallosDeCache++;
  ts ??= require('typescript');
  const { options } = ts.parseJsonConfigFileContent(ts.readConfigFile(path.join(BACKEND, 'tsconfig.json'), ts.sys.readFile).config, { ...ts.sys, readDirectory: () => [] }, BACKEND);
  const { outputText } = ts.transpileModule(fuente, { fileName: archivo, compilerOptions: { ...options, sourceMap: false, declaration: false, incremental: false, isolatedModules: true } });
  fs.writeFileSync(destino, outputText);
  return outputText;
}

if (process.argv[2] === '--precalentar') {
  const recorrer = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const ruta = path.join(dir, e.name);
      if (e.isDirectory()) recorrer(ruta);
      else if (ruta.endsWith('.ts') && !/\.(d|spec|e2e-spec|test)\.ts$/.test(ruta)) transpilar(ruta);
    }
  };
  recorrer(path.join(BACKEND, 'src'));
  console.log(`Transpilados: ${fallosDeCache}`);
  process.exit(0);
}

Module._extensions['.ts'] = (modulo, archivo) => modulo._compile(transpilar(archivo), archivo);
const resolver = Module._resolveFilename;
Module._resolveFilename = function (pedido, ...resto) {
  let destino = pedido;
  if (pedido === '@prisma/client') destino = process.env.B1_PRISMA_CLIENT;
  else if (pedido.startsWith('src/')) destino = path.join(BACKEND, pedido);
  else if (pedido.startsWith('@common/')) destino = path.join(BACKEND, 'src/common', pedido.slice(8));
  return resolver.call(this, destino, ...resto);
};

const antes = [];
const despues = [];
const casos = [];
const { expect } = require('expect');
const it = (nombre, fn) => casos.push({ nombre, fn });
it.skip = () => undefined;
Object.assign(globalThis, {
  expect, it, test: it,
  describe: (_nombre, fn) => fn(),
  beforeAll: (fn) => antes.push(fn),
  afterAll: (fn) => despues.push(fn),
});

(async () => {
  require(path.resolve(process.argv[2]));
  let fallidos = 0;
  let montado = true;
  try {
    for (const fn of antes) await fn();
  } catch (error) {
    montado = false;
    fallidos++;
    console.error(error);
  }
  console.log(`Módulos fuera de la caché: ${fallosDeCache}`);
  for (const { nombre, fn } of montado ? casos : []) {
    expect.setState({ currentTestName: nombre });
    const inicio = Date.now();
    try {
      await fn();
      console.log(`    ✓ ${nombre} (${Date.now() - inicio} ms)`);
    } catch (error) {
      fallidos++;
      console.log(`    ✕ ${nombre} (${Date.now() - inicio} ms)\n${error?.stack ?? error}`);
    }
  }
  for (const fn of despues) await Promise.resolve(fn()).catch(console.error);
  console.log(`Tests: ${fallidos} failed, ${casos.length} total`);
  process.exit(fallidos ? 1 : 0);
})();
