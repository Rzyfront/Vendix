const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const root = process.argv[2];
const out = process.argv[3];
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const shell = fs.existsSync(path.join(root, 'index.html')) ? 'index.html' : 'index.csr.html';
const server = http.createServer((req, res) => {
  const file = path.join(root, decodeURIComponent(req.url.split('?')[0]));
  const found = file.startsWith(root) && fs.existsSync(file) && fs.statSync(file).isFile();
  const target = found ? file : path.join(root, shell);
  res.writeHead(200, { 'content-type': types[path.extname(target)] || 'application/octet-stream' });
  fs.createReadStream(target).pipe(res);
});
const sizes = { computador: [1366, 860], tableta: [820, 1180], celular: [390, 844] };

(async () => {
  fs.mkdirSync(out, { recursive: true });
  await new Promise((ready) => server.listen(4799, '127.0.0.1', ready));
  const browser = await chromium.launch({ channel: 'chrome' });
  for (const [name, [width, height]] of Object.entries(sizes)) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1.5 });
    page.on('pageerror', (error) => console.log(name, 'error', error.message.slice(0, 200)));
    page.on('console', (m) => m.type() === 'error' && console.log(name, 'consola', m.text().slice(0, 200)));
    const shot = async (id) => {
      await page.waitForTimeout(350);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (wide > 0) console.log(name, id, 'desborda', wide);
      await page.screenshot({ path: `${out}/${id}-${name}.png` });
    };
    const tap = (id) => page.locator(`[data-testid="${id}"]`).first().click();
    const next = () => page.getByRole('button', { name: /Siguiente|Continuar/ }).first().click();
    await page.goto('http://127.0.0.1:4799/?v=modal');
    await page.waitForSelector('text=Vaso térmico', { timeout: 15000 });
    await page.getByText(/Seleccionar todo|Todos/).first().click().catch(() => console.log(name, 'sin seleccionar todo'));
    await page.getByText('Producto en mal estado').first().click();
    await shot('1-productos');
    await next();
    await shot('2-decision');
    await tap('return-choice-replace');
    await tap('return-product-write_off');
    await shot('3-reponer');
    await next();
    await shot('4-resumen');
    await page.goto('http://127.0.0.1:4799/?v=modal&short=1');
    await page.waitForSelector('text=Vaso térmico');
    await page.getByText(/Seleccionar todo|Todos/).first().click().catch(() => undefined);
    await page.getByText('Producto en mal estado').first().click();
    await next();
    await tap('return-choice-replace');
    await tap('return-product-write_off');
    await shot('5-sin-existencias');
    await tap('return-per-product');
    await shot('6-por-producto');
    const start = async () => {
      await page.goto('http://127.0.0.1:4799/?v=modal');
      await page.waitForSelector('text=Vaso térmico');
      await page.getByText('Vaso térmico 500 ml').first().click();
      await page.getByText('Producto en mal estado').first().click();
      await next();
    };
    await start();
    await tap('return-choice-refund');
    await tap('return-part');
    await tap('return-product-no_return');
    await shot('9-una-parte');
    await next();
    await page.getByRole('textbox', { name: /Valor a devolver/ }).first().fill('10000').catch(() => console.log(name, 'sin valor'));
    await tap('money-refund-method-cash');
    await page.waitForTimeout(600);
    await tap('money-refund-effect-discount');
    await shot('10-una-parte-pedido');
    await start();
    await tap('return-choice-customer_assumes');
    await tap('return-product-no_return');
    await next();
    await shot('11-cliente-asume');
    await page.goto('http://127.0.0.1:4799/?v=card');
    await page.waitForSelector('[data-testid="return-decisions-card"]');
    await shot('7-pedido');
    await page.goto('http://127.0.0.1:4799/?v=report');
    await page.waitForSelector('[data-testid="returns-without-refund"]');
    await shot('8-reporte');
    await page.close();
  }
  await browser.close();
  server.close();
  console.log('capturas listas');
})().catch((error) => {
  console.log('fallo', error.message);
  process.exit(1);
});
