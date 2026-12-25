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
    page.setDefaultTimeout(8000);
    await page.route((url) => !/^127\.0\.0\.1$|^fonts\./.test(url.hostname), (route) => route.abort());
    page.on('pageerror', (error) => console.log(name, 'error', error.message.slice(0, 200)));
    page.on('console', (m) => m.type() === 'error' && !m.text().includes('ERR_FAILED') && console.log(name, 'consola', m.text().slice(0, 200)));
    const shot = async (id) => {
      await page.waitForTimeout(350);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (wide > 0) console.log(name, id, 'desborda', wide);
      await page.screenshot({ path: `${out}/${id}-${name}.png` });
    };
    const tap = (id) => page.locator(`[data-testid="${id}"]`).first().click();
    const next = () => page.getByRole('button', { name: /Siguiente|Continuar/ }).first().click();
    const start = async (all = false, query = '') => {
      await page.goto('http://127.0.0.1:4799/?v=modal' + query);
      await page.waitForSelector('text=Vaso térmico');
      await page.getByText(all ? 'Seleccionar Todo' : 'Vaso térmico 500 ml').first().click();
      await page.getByText('Producto en mal estado').first().click();
    };
    const flows = {
      reponer: async () => {
        await start(true);
        await shot('1-productos');
        await next();
        await shot('2-decision');
        await tap('return-choice-replace');
        await tap('return-product-write_off');
        await shot('3-reponer');
        await next();
        await shot('4-resumen');
      },
      corto: async () => {
        await start(true, '&short=1');
        await next();
        await tap('return-choice-replace');
        await tap('return-product-write_off');
        await page.locator('[data-testid="return-short"]').last().scrollIntoViewIfNeeded();
        await shot('5-sin-existencias');
        await tap('return-per-product');
        await shot('6-por-producto');
      },
      pedido: async () => {
        await page.goto('http://127.0.0.1:4799/?v=card');
        await page.waitForSelector('[data-testid="return-decisions-card"]');
        await shot('7-pedido');
      },
      reporte: async () => {
        await page.goto('http://127.0.0.1:4799/?v=report');
        await page.waitForSelector('[data-testid="returns-without-refund"]');
        await shot('8-reporte');
      },
      parte: async () => {
        await start();
        await next();
        await tap('return-choice-refund');
        await tap('return-part');
        await tap('return-product-no_return');
        await shot('9-una-parte');
        await next();
        await page.locator('app-modal input').first().fill('10000');
        await tap('money-refund-method-cash');
        await page.waitForTimeout(600);
        await tap('money-refund-effect-discount');
        await shot('10-una-parte-pedido');
      },
      asume: async () => {
        await start();
        await next();
        await tap('return-choice-customer_assumes');
        await tap('return-product-no_return');
        await next();
        await shot('11-cliente-asume');
      },
      todo: async () => {
        await start();
        await next();
        await tap('return-choice-refund');
        await tap('return-product-restock');
        await shot('12-devolver-dinero');
        await next();
        await shot('13-devolver-dinero-confirmar');
      },
    };
    for (const [id, run] of Object.entries(flows)) {
      await run().catch(async (error) => {
        console.log(name, id, 'fallo', error.message.slice(0, 200));
        await page.screenshot({ path: `${out}/fallo-${id}-${name}.png` });
      });
    }
    await page.close();
  }
  await browser.close();
  server.close();
  console.log('capturas listas');
})().catch((error) => {
  console.log('fallo', error.message);
  process.exit(1);
});
