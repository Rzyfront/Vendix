#!/usr/bin/env node
/* eslint-disable */
/**
 * Golden set of E2 (plan §7.5, u4-01): 30+ synthetic PDF documents with native
 * text, each with the tables and the document header it must produce.
 *
 * Every value is synthetic (fake companies, NITs, names, phones): no real
 * document or person. Layouts follow what Colombian SMEs upload: price lists,
 * exports of other systems (catalogs, inventories, customers, chart of
 * accounts), bank statements, supplier invoices with irregular lines, POS
 * receipts, delivery notes, letters, a 2-page invoice whose 2nd page is
 * `text+image`, and a mixed PDF with a scanned page.
 *
 * Regenerate (from apps/backend):
 *   node test/fixtures/imports/golden/build-golden.js
 * It rewrites `NN-*.pdf` and `golden.manifest.json` in this folder.
 */
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const { createCanvas } = require('@napi-rs/canvas');

const OUT = __dirname;
const FONT = 'Helvetica';

// ─── deterministic data ─────────────────────────────────────────────────────
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const PRODUCTS = [
  'Arroz blanco 500 g', 'Aceite girasol 1 L', 'Azúcar morena 1 kg', 'Café molido 250 g', 'Lenteja 500 g',
  'Fríjol rojo 1 kg', 'Pasta spaghetti 250 g', 'Sal refinada 1 kg', 'Harina de trigo 1 kg', 'Avena hojuelas 400 g',
  'Leche entera 1 L', 'Queso campesino 500 g', 'Mantequilla 250 g', 'Huevos AA x 30', 'Chocolate de mesa 500 g',
  'Galletas saladas x 6', 'Atún en aceite 170 g', 'Salsa de tomate 400 g', 'Mayonesa 200 g', 'Jabón de barra x 3',
  'Detergente 1 kg', 'Papel higiénico x 4', 'Crema dental 100 ml', 'Champú 400 ml', 'Desodorante 150 ml',
  'Gaseosa 1,5 L', 'Agua sin gas 600 ml', 'Jugo de naranja 1 L', 'Cerveza lata 330 ml', 'Vino tinto 750 ml',
  'Tornillo drywall 6x1', 'Martillo de uña 16 oz', 'Cinta aislante 18 m', 'Pintura vinilo galón', 'Brocha 2 pulgadas',
  'Bombillo LED 9 W', 'Extensión eléctrica 3 m', 'Candado 40 mm', 'Silicona transparente', 'Lija de agua 220',
];
const FIRST = ['Laura', 'Andrés', 'Camila', 'Julián', 'Valentina', 'Mateo', 'Sofía', 'Santiago', 'Mariana', 'Felipe', 'Daniela', 'Tomás'];
const LAST = ['Gómez', 'Rodríguez', 'Martínez', 'López', 'Herrera', 'Castro', 'Rojas', 'Vargas', 'Moreno', 'Ortiz', 'Ríos', 'Parra'];
const CITIES = ['Bogotá', 'Medellín', 'Cali', 'Barranquilla', 'Bucaramanga', 'Pereira', 'Manizales', 'Pasto'];
const money = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const pick = (r, list) => list[Math.floor(r() * list.length)];
const nit = (r) => `9${String(Math.floor(r() * 1e8)).padStart(8, '0')}`.replace(/^(\d{3})(\d{3})(\d{3})$/, '$1.$2.$3') + `-${Math.floor(r() * 10)}`;
const phone = (r) => `3${Math.floor(r() * 10)}${Math.floor(r() * 10)} ${String(Math.floor(r() * 1e7)).padStart(7, '0')}`;

// ─── drawing model ──────────────────────────────────────────────────────────
// A page: { size: [w, h], fontSize, lines: [{ y, cells: [{ x, t, right?: true }] }], images: [] }
// Expected per page: { layout: 'grid'|'raw'|null, tables: [{ headers, rows }] }
// For raw pages the expected rows are derived from the drawn lines.

function gridLines(spec) {
  const { cols, header, rows, y0, pitch = 16 } = spec;
  const lines = [];
  const all = header ? [header, ...rows] : rows;
  all.forEach((cells, i) => {
    lines.push({
      y: y0 + i * pitch,
      cells: cells
        .map((t, c) => ({ x: cols[c].x, t, right: !!cols[c].right }))
        .filter((c) => c.t !== ''),
    });
  });
  return lines;
}

// Raw pages: `rows` holds the drawn texts of each line in reading order (the
// values the raw table must carry, whatever their column). `aligned_rows`
// holds, for each line whose cells all declare the logical column `col` they
// were drawn in, the exact row the raw table must have (blank where the line
// prints nothing); `null` for lines without a declared column (titles, form
// lines, footers). Both come from the drawing model, not from the extractor.
function rawRows(lines) {
  const sorted = [...lines].sort((a, b) => a.y - b.y);
  const rows = sorted.map((l) => [...l.cells].sort((a, b) => a.x - b.x).map((c) => c.t));
  const width = Math.max(...rows.map((r) => r.length));
  return rows.map((r) => [...r, ...Array(width - r.length).fill('')]);
}

function alignedRows(lines) {
  const sorted = [...lines].sort((a, b) => a.y - b.y);
  const width = Math.max(...sorted.map((l) => l.cells.length));
  return sorted.map((l) => {
    if (!l.cells.every((c) => Number.isInteger(c.col))) return null;
    const row = Array(width).fill('');
    for (const c of l.cells) row[c.col] = c.t;
    return row;
  });
}

const docs = [];
function add(doc) {
  docs.push(doc);
}

const LETTER = [612, 792];

function textLines(y0, x, texts, pitch = 14) {
  return texts.map((t, i) => ({ y: y0 + i * pitch, cells: [{ x, t }] }));
}

// ── 01 price list, 3 columns ──
{
  const r = rng(1);
  const rows = PRODUCTS.slice(0, 15).map((p, i) => [`P-${String(101 + i)}`, p, `$ ${money(1500 + r() * 40000)}`]);
  const cols = [{ x: 60 }, { x: 160 }, { x: 520, right: true }];
  const header = ['Código', 'Producto', 'Precio'];
  add({
    id: '01-lista-precios-3-columnas',
    pages: [{
      lines: [
        { y: 50, cells: [{ x: 60, t: 'Lista de precios diciembre 2026' }] },
        ...gridLines({ cols, header, rows, y0: 90 }),
        { y: 360, cells: [{ x: 60, t: 'Precios con IVA incluido. Sujetos a cambio sin previo aviso.' }] },
      ],
      expect: { layout: 'grid', tables: [{ headers: header, rows }] },
    }],
    header: {},
  });
}

// ── 02 catalog export (another system), 6 columns ──
{
  const r = rng(2);
  const header = ['Código', 'Nombre', 'Referencia', 'Unidad', 'Costo', 'Precio venta'];
  const rows = PRODUCTS.slice(5, 30).map((p, i) => {
    const cost = 1000 + r() * 30000;
    return [String(2001 + i), p, `REF-${String(Math.floor(r() * 9000) + 1000)}`, pick(r, ['UND', 'KG', 'CAJA', 'PAQ']), money(cost), money(cost * 1.3)];
  });
  const cols = [{ x: 40 }, { x: 90 }, { x: 250 }, { x: 330 }, { x: 450, right: true }, { x: 560, right: true }];
  add({
    id: '02-catalogo-exportado-6-columnas',
    pages: [{ fontSize: 8, lines: [{ y: 40, cells: [{ x: 40, t: 'Informe de productos' }] }, ...gridLines({ cols, header, rows, y0: 70, pitch: 13 })], expect: { layout: 'grid', tables: [{ headers: header, rows }] } }],
    header: {},
  });
}

// ── 03 inventory count ──
{
  const r = rng(3);
  const header = ['SKU', 'Producto', 'Bodega', 'Cantidad'];
  const rows = PRODUCTS.slice(10, 30).map((p, i) => [`SKU-${3100 + i}`, p, pick(r, ['Principal', 'Norte', 'Sur']), String(Math.floor(r() * 300))]);
  const cols = [{ x: 50 }, { x: 140 }, { x: 330 }, { x: 540, right: true }];
  add({ id: '03-conteo-inventario', pages: [{ lines: [{ y: 40, cells: [{ x: 50, t: 'Conteo físico de inventario' }] }, ...gridLines({ cols, header, rows, y0: 80 })], expect: { layout: 'grid', tables: [{ headers: header, rows }] } }], header: {} });
}

// ── 04 customers (fake people) ──
{
  const r = rng(4);
  const header = ['Documento', 'Nombre', 'Teléfono', 'Correo', 'Ciudad'];
  const rows = Array.from({ length: 18 }, (_, i) => {
    const f = pick(r, FIRST);
    const l = pick(r, LAST);
    return [String(10000000 + Math.floor(r() * 89999999)), `${f} ${l}`, phone(r), `${f.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')}.${i}@correo.test`, pick(r, CITIES)];
  });
  const cols = [{ x: 40 }, { x: 115 }, { x: 225 }, { x: 315 }, { x: 490 }];
  add({ id: '04-clientes', pages: [{ fontSize: 8.5, lines: gridLines({ cols, header, rows, y0: 60, pitch: 14 }), expect: { layout: 'grid', tables: [{ headers: header, rows }] } }], header: {} });
}

// ── 05 suppliers: header row starts with «Razón social» (a header key) ──
{
  const r = rng(5);
  const header = ['Razón social', 'NIT', 'Ciudad', 'Teléfono'];
  const names = ['Distribuidora Norte SAS', 'Lácteos La Pradera Ltda', 'Ferretería Central SAS', 'Aseo Total SAS', 'Bebidas del Sur SA', 'Granos Andinos SAS', 'Papelería Alfa SAS', 'Carnes Selectas SAS', 'Frutas del Campo SAS', 'Empaques Rápidos SAS'];
  const rows = names.map((n) => [n, nit(r), pick(r, CITIES), phone(r)]);
  const cols = [{ x: 50 }, { x: 230 }, { x: 340 }, { x: 450 }];
  add({ id: '05-proveedores', pages: [{ lines: [{ y: 40, cells: [{ x: 50, t: 'Directorio de proveedores' }] }, ...gridLines({ cols, header, rows, y0: 80 })], expect: { layout: 'grid', tables: [{ headers: header, rows }] } }], header: {} });
}

// ── 06 chart of accounts ──
{
  const header = ['Código', 'Nombre de la cuenta', 'Naturaleza'];
  const accounts = [['1', 'Activo', 'Débito'], ['11', 'Efectivo y equivalentes', 'Débito'], ['1105', 'Caja', 'Débito'], ['110505', 'Caja general', 'Débito'], ['1110', 'Bancos', 'Débito'], ['13', 'Deudores', 'Débito'], ['1305', 'Clientes', 'Débito'], ['14', 'Inventarios', 'Débito'], ['2', 'Pasivo', 'Crédito'], ['22', 'Proveedores', 'Crédito'], ['2205', 'Nacionales', 'Crédito'], ['24', 'Impuestos por pagar', 'Crédito'], ['3', 'Patrimonio', 'Crédito'], ['4', 'Ingresos', 'Crédito'], ['4135', 'Comercio al por mayor y menor', 'Crédito'], ['5', 'Gastos', 'Débito'], ['6', 'Costos de ventas', 'Débito']];
  const cols = [{ x: 60 }, { x: 150 }, { x: 420 }];
  add({ id: '06-plan-de-cuentas', pages: [{ lines: [{ y: 40, cells: [{ x: 60, t: 'Plan de cuentas exportado' }] }, ...gridLines({ cols, header, rows: accounts, y0: 80 })], expect: { layout: 'grid', tables: [{ headers: header, rows: accounts }] } }], header: {} });
}

// ── 07 bank statement as a grid (empty debit/credit cells) ──
{
  const r = rng(7);
  const header = ['Fecha', 'Descripción', 'Referencia', 'Débito', 'Crédito', 'Saldo'];
  let balance = 5000000;
  const rows = Array.from({ length: 16 }, (_, i) => {
    const debit = r() < 0.5;
    const amount = Math.round(20000 + r() * 800000);
    balance += debit ? -amount : amount;
    return [`2026-11-${String(i + 1).padStart(2, '0')}`, debit ? pick(r, ['Pago proveedor', 'Retiro cajero', 'Comisión manejo', 'Pago servicios']) : pick(r, ['Consignación', 'Transferencia recibida', 'Abono intereses']), String(700000 + Math.floor(r() * 99999)), debit ? money(amount) : '', debit ? '' : money(amount), money(balance)];
  });
  const cols = [{ x: 40 }, { x: 110 }, { x: 250 }, { x: 390, right: true }, { x: 470, right: true }, { x: 565, right: true }];
  add({
    id: '07-extracto-bancario-grid',
    pages: [{ fontSize: 8.5, lines: [
      { y: 40, cells: [{ x: 40, t: 'Banco de Ejemplo S.A.' }] },
      { y: 56, cells: [{ x: 40, t: 'Cuenta de ahorros 001-123456-78' }] },
      { y: 72, cells: [{ x: 40, t: 'Periodo: noviembre de 2026' }] },
      ...gridLines({ cols, header, rows, y0: 110, pitch: 14 }),
    ], expect: { layout: 'grid', tables: [{ headers: header, rows }] } }],
    header: {},
  });
}

// ── 08 two-page price list ──
{
  const r = rng(8);
  const header = ['Referencia', 'Descripción', 'Precio unitario'];
  const all = Array.from({ length: 45 }, (_, i) => [`R${String(8000 + i)}`, PRODUCTS[i % PRODUCTS.length], money(800 + r() * 90000)]);
  const cols = [{ x: 60 }, { x: 150 }, { x: 540, right: true }];
  const p1 = all.slice(0, 30);
  const p2 = all.slice(30);
  add({
    id: '08-lista-precios-dos-paginas',
    pages: [
      { lines: [{ y: 40, cells: [{ x: 60, t: 'Lista mayorista' }] }, ...gridLines({ cols, header, rows: p1, y0: 80, pitch: 18 })], expect: { layout: 'grid', tables: [{ headers: header, rows: p1 }] } },
      { lines: [...gridLines({ cols, header, rows: p2, y0: 60, pitch: 18 }), { y: 400, cells: [{ x: 60, t: 'Página 2 de 2' }] }], expect: { layout: 'grid', tables: [{ headers: header, rows: p2 }] } },
    ],
    header: {},
  });
}

// ── 09 table without header (first row is data) ──
{
  const r = rng(9);
  const rows = Array.from({ length: 12 }, (_, i) => [String(900 + i), PRODUCTS[(i * 3) % PRODUCTS.length], money(1000 + r() * 50000)]);
  const cols = [{ x: 70 }, { x: 140 }, { x: 500, right: true }];
  add({ id: '09-tabla-sin-encabezado', pages: [{ lines: gridLines({ cols, header: null, rows, y0: 60 }), expect: { layout: 'grid', tables: [{ headers: ['Columna 1', 'Columna 2', 'Columna 3'], rows }] } }], header: {} });
}

// ── 10 grid with wrapped description cells ──
{
  const header = ['Código', 'Descripción', 'Cantidad', 'Valor'];
  const cols = [{ x: 50 }, { x: 120 }, { x: 380, right: true }, { x: 520, right: true }];
  const items = [
    ['A-01', 'Silla plástica blanca apilable', '12', '420.000'],
    ['A-02', 'Mesa plegable rectangular', '3', '510.000', 'de 1,80 m'],
    ['A-03', 'Mantel antifluido', '10', '180.000'],
    ['A-04', 'Carpa 3x3 con paredes', '1', '650.000', 'laterales y bolsa'],
    ['A-05', 'Vasos desechables x 50', '20', '96.000'],
  ];
  const lines = [{ y: 60, cells: header.map((t, c) => ({ x: cols[c].x, t, right: !!cols[c].right })) }];
  let y = 76;
  const rows = [];
  for (const [code, desc, qty, val, wrap] of items) {
    lines.push({ y, cells: [{ x: 50, t: code }, { x: 120, t: desc }, { x: 380, t: qty, right: true }, { x: 520, t: val, right: true }] });
    y += 13;
    if (wrap) {
      lines.push({ y, cells: [{ x: 120, t: wrap }] });
      y += 13;
    }
    rows.push([code, wrap ? `${desc} ${wrap}` : desc, qty, val]);
    y += 3;
  }
  add({ id: '10-celdas-envueltas', pages: [{ lines, expect: { layout: 'grid', tables: [{ headers: header, rows }] } }], header: {} });
}

// ── 11 restaurant supplies ──
{
  const r = rng(11);
  const header = ['Insumo', 'Unidad', 'Costo unitario', 'Stock mínimo'];
  const supplies = ['Harina', 'Queso mozzarella', 'Tomate chonto', 'Cebolla cabezona', 'Pechuga de pollo', 'Carne molida', 'Aceite', 'Papa pastusa', 'Lechuga crespa', 'Pan brioche', 'Tocineta', 'Salsa BBQ'];
  const rows = supplies.map((s) => [s, pick(r, ['kg', 'g', 'L', 'und']), money(500 + r() * 30000), String(1 + Math.floor(r() * 40))]);
  const cols = [{ x: 60 }, { x: 230 }, { x: 420, right: true }, { x: 530, right: true }];
  add({ id: '11-insumos-restaurante', pages: [{ lines: gridLines({ cols, header, rows, y0: 70 }), expect: { layout: 'grid', tables: [{ headers: header, rows }] } }], header: {} });
}

// ── 12 delivery note: clean grid + form header ──
{
  const header = ['Ítem', 'Producto', 'Cantidad'];
  const rows = PRODUCTS.slice(0, 8).map((p, i) => [String(i + 1), p, String((i + 2) * 3)]);
  const cols = [{ x: 60 }, { x: 110 }, { x: 500, right: true }];
  add({
    id: '12-remision-grid-con-encabezado',
    pages: [{ lines: [
      { y: 40, cells: [{ x: 60, t: 'REMISIÓN R-00123' }] },
      { y: 58, cells: [{ x: 60, t: 'Fecha: 05/12/2026' }] },
      { y: 74, cells: [{ x: 60, t: 'NIT: 900.456.789-1' }] },
      { y: 90, cells: [{ x: 60, t: 'Cliente: Tienda La Esquina' }] },
      ...gridLines({ cols, header, rows, y0: 130 }),
      { y: 300, cells: [{ x: 60, t: 'Recibido por: ____________________' }] },
    ], expect: { layout: 'grid', tables: [{ headers: header, rows }] } }],
    header: { nit: '900.456.789-1', date: '05/12/2026' },
  });
}

// Irregular invoice lines: descriptions of very different lengths cross the
// quantity column, so the page has no rectangular block (raw).
function irregularItems(r, n, y0, pitch = 15) {
  const lines = [];
  for (let i = 0; i < n; i++) {
    const long = i % 3 === 1;
    const desc = long ? `${PRODUCTS[(i * 7) % PRODUCTS.length]} presentación institucional caja` : PRODUCTS[(i * 7) % PRODUCTS.length];
    const qty = 1 + Math.floor(r() * 24);
    const unit = 1000 + Math.floor(r() * 40000);
    const cells = [{ x: 50, t: String(i + 1) }, { x: 75, t: desc }];
    if (long) cells.push({ x: 360, t: `${qty} und` });
    else cells.push({ x: 300, t: String(qty) });
    cells.push({ x: 450, t: money(unit), right: true });
    cells.push({ x: 560, t: money(unit * qty), right: true });
    lines.push({ y: y0 + i * pitch, cells });
  }
  return lines;
}

// ── 13 supplier invoice, irregular lines (raw) ──
{
  const r = rng(13);
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'DISTRIBUIDORA ANDINA S.A.S.' }] },
    { y: 56, cells: [{ x: 50, t: 'NIT: 900.123.456-7' }] },
    { y: 72, cells: [{ x: 50, t: 'Factura electrónica de venta N.º FE-10234' }] },
    { y: 88, cells: [{ x: 50, t: 'Fecha de emisión: 03/12/2026' }, { x: 330, t: 'Fecha de vencimiento: 02/01/2027' }] },
    { y: 104, cells: [{ x: 50, t: 'Cliente: Tienda Ejemplo' }, { x: 330, t: 'NIT: 901.555.222-1' }] },
    { y: 130, cells: [{ x: 50, t: '#' }, { x: 70, t: 'Descripción' }, { x: 300, t: 'Cant.' }, { x: 450, t: 'V. unitario', right: true }, { x: 560, t: 'V. total', right: true }] },
    ...irregularItems(r, 9, 148),
    { y: 300, cells: [{ x: 380, t: 'Subtotal' }, { x: 560, t: '1.000.000', right: true }] },
    { y: 316, cells: [{ x: 380, t: 'IVA 19%' }, { x: 560, t: '190.000', right: true }] },
    { y: 332, cells: [{ x: 380, t: 'Total a pagar' }, { x: 560, t: '$ 1.190.000', right: true }] },
  ];
  add({ id: '13-factura-proveedor-lineas-irregulares', pages: [{ lines, expect: { layout: 'raw' } }], header: { nit: '900.123.456-7', invoice_number: 'FE-10234', date: '03/12/2026', total: '$ 1.190.000' } });
}

// ── 14 invoice: N.I.T., Factura No., TOTAL:, Razón social ──
{
  const r = rng(14);
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'Razón social: Lácteos del Valle Ltda' }] },
    { y: 56, cells: [{ x: 50, t: 'N.I.T. 805.333.444-2' }] },
    { y: 72, cells: [{ x: 50, t: 'Factura No. 4567' }, { x: 380, t: 'Fecha: 2026-12-01' }] },
    ...irregularItems(r, 7, 110),
    { y: 260, cells: [{ x: 400, t: 'TOTAL: 845.300' }] },
  ];
  add({ id: '14-factura-nit-con-puntos', pages: [{ lines, expect: { layout: 'raw' } }], header: { supplier: 'Lácteos del Valle Ltda', nit: '805.333.444-2', invoice_number: '4567', date: '2026-12-01', total: '845.300' } });
}

// ── 15 invoice: Nit No., No. Factura, Fecha factura, Valor total, Proveedor ──
{
  const r = rng(15);
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'Proveedor: Ferretería El Tornillo' }] },
    { y: 56, cells: [{ x: 50, t: 'Nit No. 800.200.300-1' }] },
    { y: 72, cells: [{ x: 50, t: 'No. Factura: A-998' }] },
    { y: 88, cells: [{ x: 50, t: 'Fecha factura 10-dic-2026' }] },
    ...irregularItems(r, 6, 120),
    { y: 260, cells: [{ x: 360, t: 'Valor total' }, { x: 560, t: '$ 2.345.678,50', right: true }] },
  ];
  add({ id: '15-factura-variantes-de-clave', pages: [{ lines, expect: { layout: 'raw' } }], header: { supplier: 'Ferretería El Tornillo', nit: '800.200.300-1', invoice_number: 'A-998', date: '10-dic-2026', total: '$ 2.345.678,50' } });
}

// ── 16 2-page invoice: 2nd page has 80 characters and a stamp (text+image) ──
{
  const r = rng(16);
  const p1 = [
    { y: 40, cells: [{ x: 50, t: 'COMERCIALIZADORA DEL LLANO S.A.S.' }] },
    { y: 56, cells: [{ x: 50, t: 'NIT 900.888.111-4' }] },
    { y: 72, cells: [{ x: 50, t: 'Factura de venta N.º FV-5521' }] },
    { y: 88, cells: [{ x: 50, t: 'Fecha: 06/12/2026' }] },
    ...irregularItems(r, 20, 120, 14),
  ];
  const secondText = ['Total a pagar: $ 3.456.000', 'Gracias por su compra. Firma y sello del proveedor.'];
  const p2 = textLines(60, 50, secondText, 18);
  const chars = secondText.join(' ').length;
  if (chars < 70 || chars > 90) throw new Error(`page 2 must have ~80 characters, has ${chars}`);
  add({
    id: '16-factura-dos-paginas-segunda-text-image',
    pages: [
      { lines: p1, expect: { layout: 'raw', mode: 'text' } },
      { lines: p2, image: { x: 300, y: 120, w: 160, h: 90 }, expect: { layout: 'raw', mode: 'text+image' } },
    ],
    header: { nit: '900.888.111-4', invoice_number: 'FV-5521', date: '06/12/2026', total: '$ 3.456.000' },
    total_page: 2,
  });
}

// ── 17 invoice of a natural person: cédula NIT, long date ──
{
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'Factura N° 15' }] },
    { y: 56, cells: [{ x: 50, t: 'Andrea Pérez Quintero' }] },
    { y: 72, cells: [{ x: 50, t: 'NIT 1.020.345.678-9' }] },
    { y: 88, cells: [{ x: 50, t: 'Fecha 7 de diciembre de 2026' }] },
    ...textLines(120, 50, ['Por concepto de servicios de diseño gráfico prestados durante', 'el mes de noviembre, según cotización aprobada.']),
    { y: 170, cells: [{ x: 50, t: 'Diseño de logotipo' }, { x: 400, t: '300.000' }] },
    { y: 186, cells: [{ x: 50, t: 'Piezas para redes sociales (10)' }, { x: 400, t: '150.000' }] },
    { y: 210, cells: [{ x: 50, t: 'Total' }, { x: 400, t: '$ 450.000' }] },
  ];
  add({ id: '17-factura-persona-natural', pages: [{ lines, expect: { layout: 'raw' } }], header: { nit: '1.020.345.678-9', invoice_number: '15', date: '7 de diciembre de 2026', total: '$ 450.000' } });
}

// ── 18 irregular delivery note (no total) ──
{
  const r = rng(18);
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'Remisión de mercancía' }] },
    { y: 56, cells: [{ x: 50, t: 'NIT: 830.222.333-5' }, { x: 330, t: 'Fecha: 04/12/2026' }] },
    ...irregularItems(r, 8, 90),
    { y: 230, cells: [{ x: 50, t: 'Entregado por: Conductor ruta 4' }] },
  ];
  add({ id: '18-remision-irregular', pages: [{ lines, expect: { layout: 'raw' } }], header: { nit: '830.222.333-5', date: '04/12/2026' } });
}

// ── 19 traps: due date before issue date, Total IVA, Subtotal ──
{
  const r = rng(19);
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'Aseo Integral S.A.S.' }, { x: 330, t: 'NIT: 901.010.020-3' }] },
    { y: 56, cells: [{ x: 50, t: 'Fecha de vencimiento: 30/12/2026' }] },
    { y: 72, cells: [{ x: 50, t: 'Fecha de emisión: 01/12/2026' }] },
    { y: 88, cells: [{ x: 50, t: 'Factura N.º AI-332' }] },
    ...irregularItems(r, 6, 120),
    { y: 230, cells: [{ x: 380, t: 'Subtotal' }, { x: 560, t: '500.000', right: true }] },
    { y: 246, cells: [{ x: 380, t: 'Total IVA' }, { x: 560, t: '95.000', right: true }] },
    { y: 262, cells: [{ x: 380, t: 'Total' }, { x: 560, t: '595.000', right: true }] },
  ];
  add({ id: '19-trampas-vencimiento-y-total-iva', pages: [{ lines, expect: { layout: 'raw' } }], header: { nit: '901.010.020-3', invoice_number: 'AI-332', date: '01/12/2026', total: '595.000' } });
}

// ── 20 two NITs (supplier first) and «Total» before «Total a pagar» ──
{
  const r = rng(20);
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'Bebidas del Sur S.A.' }] },
    { y: 56, cells: [{ x: 50, t: 'NIT: 890.300.400-6' }] },
    { y: 72, cells: [{ x: 50, t: 'Factura electrónica N.º BS-7781' }, { x: 350, t: 'Fecha: 09/12/2026' }] },
    { y: 88, cells: [{ x: 50, t: 'Adquiriente: Minimercado El Ahorro' }, { x: 350, t: 'NIT: 901.444.555-0' }] },
    ...irregularItems(r, 8, 120),
    { y: 260, cells: [{ x: 380, t: 'Total' }, { x: 560, t: '1.100.000', right: true }] },
    { y: 276, cells: [{ x: 380, t: 'Retención en la fuente' }, { x: 560, t: '27.500', right: true }] },
    { y: 292, cells: [{ x: 380, t: 'Total a pagar' }, { x: 560, t: '$ 1.072.500', right: true }] },
  ];
  add({ id: '20-dos-nit-y-total-a-pagar', pages: [{ lines, expect: { layout: 'raw' } }], header: { nit: '890.300.400-6', invoice_number: 'BS-7781', date: '09/12/2026', total: '$ 1.072.500' } });
}

// ── 21 narrow POS receipt (80 mm) ──
{
  const lines = [
    { y: 20, cells: [{ x: 15, t: 'PANADERÍA LA ESPIGA' }] },
    { y: 34, cells: [{ x: 15, t: 'NIT 900.777.888-0' }] },
    { y: 48, cells: [{ x: 15, t: 'Fecha: 12/12/2026 10:31' }] },
    { y: 62, cells: [{ x: 15, t: 'Factura POS N.º P-88812' }] },
    { y: 84, cells: [{ x: 15, t: 'Pan blandito x2' }, { x: 210, t: '5.000', right: true }] },
    { y: 98, cells: [{ x: 15, t: 'Café con leche' }, { x: 210, t: '3.500', right: true }] },
    { y: 112, cells: [{ x: 15, t: 'Almojábana x3 rellena de queso' }, { x: 210, t: '6.500', right: true }] },
    { y: 134, cells: [{ x: 15, t: 'TOTAL' }, { x: 210, t: '15.000', right: true }] },
    { y: 156, cells: [{ x: 15, t: 'Gracias por su visita' }] },
  ];
  add({ id: '21-tirilla-pos', pages: [{ size: [226, 320], fontSize: 8, lines, expect: { layout: 'raw' } }], header: { nit: '900.777.888-0', invoice_number: 'P-88812', date: '12/12/2026', total: '15.000' } });
}

// ── 22 invoice with a clean item grid + header outside it ──
{
  const r = rng(22);
  const header = ['Código', 'Descripción', 'Cant.', 'V. unitario', 'V. total'];
  let sum = 0;
  const rows = PRODUCTS.slice(20, 30).map((p, i) => {
    const q = 1 + Math.floor(r() * 12);
    const u = 1000 + Math.floor(r() * 20000);
    sum += q * u;
    return [`C-${400 + i}`, p, String(q), money(u), money(q * u)];
  });
  const cols = [{ x: 50 }, { x: 110 }, { x: 330, right: true }, { x: 440, right: true }, { x: 560, right: true }];
  add({
    id: '22-factura-con-tabla-limpia',
    pages: [{ lines: [
      { y: 40, cells: [{ x: 50, t: 'Proveedor: Aseo Total SAS' }] },
      { y: 56, cells: [{ x: 50, t: 'NIT: 901.234.567-8' }] },
      { y: 72, cells: [{ x: 50, t: 'Factura N.º AT-2045' }] },
      { y: 88, cells: [{ x: 50, t: 'Fecha de emisión: 11/12/2026' }] },
      ...gridLines({ cols, header, rows, y0: 130 }),
      { y: 330, cells: [{ x: 380, t: `Total a pagar: $ ${money(sum)}` }] },
    ], expect: { layout: 'grid', tables: [{ headers: header, rows }] } }],
    header: { supplier: 'Aseo Total SAS', nit: '901.234.567-8', invoice_number: 'AT-2045', date: '11/12/2026', total: `$ ${money(sum)}` },
  });
}

// ── 23 purchase order export (another system) ──
{
  const r = rng(23);
  const header = ['Item', 'Producto', 'Cantidad', 'Costo', 'Subtotal'];
  const rows = PRODUCTS.slice(30, 40).map((p, i) => {
    const q = 1 + Math.floor(r() * 50);
    const c = 500 + Math.floor(r() * 15000);
    return [String(i + 1), p, String(q), money(c), money(q * c)];
  });
  const cols = [{ x: 50 }, { x: 90 }, { x: 330, right: true }, { x: 440, right: true }, { x: 560, right: true }];
  add({ id: '23-orden-compra-exportada', pages: [{ lines: [{ y: 40, cells: [{ x: 50, t: 'Orden de compra OC-3321' }] }, { y: 56, cells: [{ x: 50, t: 'Estado: aprobada' }] }, ...gridLines({ cols, header, rows, y0: 100 })], expect: { layout: 'grid', tables: [{ headers: header, rows }] } }], header: {} });
}

// ── 24 irregular statement (raw) ──
{
  const r = rng(24);
  const lines = [{ y: 40, cells: [{ x: 50, t: 'Movimientos de la cuenta corriente' }] }];
  for (let i = 0; i < 12; i++) {
    const y = 70 + i * 15;
    const amount = money(10000 + r() * 500000);
    if (i % 4 === 0) lines.push({ y, cells: [{ x: 50, t: `2026-12-${String(i + 1).padStart(2, '0')}` }, { x: 120, t: 'Transferencia a terceros por pago de nómina quincenal' }, { x: 520, t: amount }] });
    else lines.push({ y, cells: [{ x: 50, t: `2026-12-${String(i + 1).padStart(2, '0')}` }, { x: 120, t: pick(r, ['Compra', 'Abono', 'Retiro', 'Pago PSE']) }, { x: 300, t: `Ref ${100000 + i}` }, { x: 460, t: amount }] });
  }
  add({ id: '24-movimientos-irregulares', pages: [{ lines, expect: { layout: 'raw' } }], header: {} });
}

// ── 25 letter of running text → one-column raw ──
{
  const lines = textLines(60, 60, [
    'Bogotá, 2 de diciembre de 2026',
    'Señores',
    'Tienda Ejemplo',
    'Ciudad',
    'Asunto: actualización de condiciones comerciales',
    'Cordial saludo. Por medio de la presente les informamos que a partir del',
    'próximo mes las entregas se realizarán los martes y viernes en horario de',
    'la mañana. Agradecemos confirmar la recepción de este comunicado.',
    'Atentamente,',
    'Departamento comercial',
  ], 18);
  add({ id: '25-carta-texto-corrido', pages: [{ lines, expect: { layout: 'raw' } }], header: {} });
}

// ── 26 two pages of terms (prose) ──
{
  const para = (n) => Array.from({ length: n }, (_, i) => `Cláusula ${i + 1}. El proveedor se obliga a entregar la mercancía en buen estado y en el plazo pactado.`);
  add({
    id: '26-condiciones-dos-paginas',
    pages: [
      { fontSize: 9, lines: textLines(50, 50, para(20), 16), expect: { layout: 'raw' } },
      { fontSize: 9, lines: textLines(50, 50, para(8).map((t) => t.replace('Cláusula', 'Parágrafo')), 16), expect: { layout: 'raw' } },
    ],
    header: {},
  });
}

// ── 27 mixed PDF: grid page + scanned page (image only) ──
{
  const r = rng(27);
  const header = ['Código', 'Producto', 'Precio'];
  const rows = PRODUCTS.slice(0, 10).map((p, i) => [String(2700 + i), p, money(1000 + r() * 9000)]);
  const cols = [{ x: 60 }, { x: 140 }, { x: 520, right: true }];
  add({
    id: '27-mixto-tabla-y-escaneo',
    pages: [
      { lines: gridLines({ cols, header, rows, y0: 60 }), expect: { layout: 'grid', tables: [{ headers: header, rows }] } },
      { lines: [], image: { x: 40, y: 40, w: 530, h: 700 }, expect: { layout: null, mode: 'image' } },
    ],
    header: {},
  });
}

// ── 28 two grids on one page ──
{
  const r = rng(28);
  const h1 = ['Producto', 'Precio'];
  const t1 = PRODUCTS.slice(0, 6).map((p) => [p, money(1000 + r() * 9000)]);
  const h2 = ['Sede', 'Dirección', 'Teléfono'];
  const t2 = [['Centro', 'Calle 10 # 5-20', phone(r)], ['Norte', 'Carrera 15 # 120-08', phone(r)], ['Sur', 'Avenida 1 de Mayo # 30-45', phone(r)]];
  add({
    id: '28-dos-tablas-en-una-pagina',
    pages: [{ lines: [
      { y: 40, cells: [{ x: 60, t: 'Precios de temporada' }] },
      ...gridLines({ cols: [{ x: 60 }, { x: 400, right: true }], header: h1, rows: t1, y0: 70 }),
      { y: 220, cells: [{ x: 60, t: 'Nuestras sedes' }] },
      ...gridLines({ cols: [{ x: 60 }, { x: 160 }, { x: 400 }], header: h2, rows: t2, y0: 250 }),
    ], expect: { layout: 'grid', tables: [{ headers: h1, rows: t1 }, { headers: h2, rows: t2 }] } }],
    header: {},
  });
}

// ── 29 tight columns (gap ≈ 1.3 em) ──
{
  const r = rng(29);
  const header = ['Cód', 'Und', 'Cant', 'Valor'];
  const rows = Array.from({ length: 14 }, (_, i) => [`K${10 + i}`, pick(r, ['kg', 'lb', 'und']), String(1 + Math.floor(r() * 99)), money(100 + r() * 9000)]);
  const cols = [{ x: 100 }, { x: 128 }, { x: 175, right: true }, { x: 220, right: true }];
  add({ id: '29-columnas-estrechas', pages: [{ fontSize: 9, lines: gridLines({ cols, header, rows, y0: 60, pitch: 13 }), expect: { layout: 'grid', tables: [{ headers: header, rows }] } }], header: {} });
}

// ── 30 uppercase variants ──
{
  const r = rng(30);
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'FACTURA ELECTRÓNICA DE VENTA' }] },
    { y: 56, cells: [{ x: 50, t: 'RAZÓN SOCIAL: GRANOS ANDINOS S.A.S.' }] },
    { y: 72, cells: [{ x: 50, t: 'N.I.T. 830.111.222-3' }] },
    { y: 88, cells: [{ x: 50, t: 'FACTURA DE VENTA N.º FV-2231' }, { x: 330, t: 'FECHA DE EMISIÓN 2026/12/02' }] },
    ...irregularItems(r, 7, 120),
    { y: 250, cells: [{ x: 380, t: 'TOTAL A PAGAR' }, { x: 560, t: '$ 980.400', right: true }] },
  ];
  add({ id: '30-variantes-en-mayusculas', pages: [{ lines, expect: { layout: 'raw' } }], header: { supplier: 'GRANOS ANDINOS S.A.S.', nit: '830.111.222-3', invoice_number: 'FV-2231', date: '2026/12/02', total: '$ 980.400' } });
}

// ── 31 price list with category subtitles inside the grid (review u4-01) ──
{
  const r = rng(31);
  const header = ['Código', 'Producto', 'Precio'];
  const cols = [{ x: 60 }, { x: 160 }, { x: 520, right: true }];
  const sections = [
    ['GRANOS', PRODUCTS.slice(0, 4)],
    ['LÁCTEOS', PRODUCTS.slice(10, 14)],
    ['BEBIDAS', PRODUCTS.slice(25, 29)],
  ];
  const lines = [{ y: 40, cells: [{ x: 60, t: 'Lista de precios por categoría' }] }];
  lines.push({ y: 70, cells: header.map((t, c) => ({ x: cols[c].x, t, right: !!cols[c].right })) });
  const rows = [];
  let y = 86;
  let n = 0;
  for (const [title, products] of sections) {
    lines.push({ y, cells: [{ x: 160, t: title }] });
    rows.push(['', title, '']);
    y += 16;
    for (const p of products) {
      const row = [`C-${String(201 + n++)}`, p, `$ ${money(1500 + r() * 40000)}`];
      lines.push({ y, cells: row.map((t, c) => ({ x: cols[c].x, t, right: !!cols[c].right })) });
      rows.push(row);
      y += 16;
    }
  }
  add({ id: '31-lista-precios-con-subtitulos', pages: [{ lines, expect: { layout: 'grid', tables: [{ headers: header, rows }] } }], header: {} });
}

// ── 32 invoice with the buyer above the supplier (review u4-01) ──
{
  const r = rng(32);
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'Cliente: Minimercado La Esquina NIT: 900.111.222-3' }] },
    { y: 56, cells: [{ x: 50, t: 'Proveedor: Distribuidora Andina S.A.S. NIT: 800.999.888-1' }] },
    { y: 72, cells: [{ x: 50, t: 'Factura N.º DA-5512' }, { x: 350, t: 'Fecha: 07/12/2026' }] },
    ...irregularItems(r, 6, 104),
    { y: 230, cells: [{ x: 380, t: 'Total a pagar' }, { x: 560, t: '$ 642.000', right: true }] },
  ];
  add({ id: '32-factura-cliente-antes-que-proveedor', pages: [{ lines, expect: { layout: 'raw' } }], header: { supplier: 'Distribuidora Andina S.A.S.', nit: '800.999.888-1', invoice_number: 'DA-5512', date: '07/12/2026', total: '$ 642.000' } });
}

// ── 33 customer list of only text, without header (review u4-01) ──
// Header and first record cannot be told apart: the page is raw, so the first
// record is never swallowed as a header and Revisar assigns the header row.
{
  const r = rng(33);
  const rows = Array.from({ length: 8 }, (_, i) => [`${FIRST[i % FIRST.length]} ${LAST[(i * 5) % LAST.length]}`, pick(r, CITIES), `Calle ${10 + i} # ${5 + i}-${20 + i}`, `cliente${i + 1}@correo.co`]);
  const cols = [{ x: 50 }, { x: 180 }, { x: 290 }, { x: 430 }];
  add({ id: '33-clientes-solo-texto-sin-encabezado', pages: [{ fontSize: 9, lines: gridLines({ cols, header: null, rows, y0: 60 }), expect: { layout: 'raw' } }], header: {} });
}

// ── 34 text header over columns of only text (review u4-01) ──
{
  const r = rng(34);
  const header = ['Nombre', 'Ciudad', 'Dirección', 'Correo'];
  const rows = Array.from({ length: 6 }, (_, i) => [`${FIRST[(i + 3) % FIRST.length]} ${LAST[(i * 7) % LAST.length]}`, pick(r, CITIES), `Carrera ${20 + i} # ${8 + i}-${11 + i}`, `contacto${i + 1}@correo.co`]);
  const cols = [{ x: 50 }, { x: 180 }, { x: 290 }, { x: 430 }];
  add({ id: '34-encabezado-texto-sobre-columnas-texto', pages: [{ fontSize: 9, lines: gridLines({ cols, header, rows, y0: 60 }), expect: { layout: 'raw' } }], header: {} });
}

// ── 35 invoice: buyer block above, prefix with a space, a count «Total: 3» (review u4-01) ──
{
  const r = rng(35);
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'ADQUIRIENTE' }] },
    { y: 56, cells: [{ x: 50, t: 'Razón social: Minimercado La Esquina' }] },
    { y: 72, cells: [{ x: 50, t: 'NIT: 900.111.222-3' }] },
    { y: 96, cells: [{ x: 50, t: 'EMISOR' }] },
    { y: 112, cells: [{ x: 50, t: 'Razón social: Café de la Sierra S.A.S.' }] },
    { y: 128, cells: [{ x: 50, t: 'NIT: 811.222.333-4' }] },
    { y: 144, cells: [{ x: 50, t: 'Factura electrónica de venta N.º SETP 990000001' }, { x: 380, t: 'Fecha: 08/12/2026' }] },
    ...irregularItems(r, 3, 176),
    { y: 230, cells: [{ x: 380, t: 'Total' }, { x: 560, t: '$ 512.000', right: true }] },
    { y: 246, cells: [{ x: 50, t: 'Total: 3' }] },
  ];
  add({ id: '35-factura-adquiriente-arriba-y-prefijo', pages: [{ lines, expect: { layout: 'raw' } }], header: { supplier: 'Café de la Sierra S.A.S.', nit: '811.222.333-4', invoice_number: 'SETP 990000001', date: '08/12/2026', total: '$ 512.000' } });
}

// ── 36 irregular invoice with blank middle cells; «Vendedor» on the customer line (review u4-01) ──
// Freight and service lines print no quantity (and freight no unit price):
// their values must stay under «V. unitario» / «V. total», not slide left.
// The issuer heading has no label; the customer line carries the
// salesperson code «Vendedor: 01», so its NIT is still the buyer's.
{
  const r = rng(36);
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'COMERCIALIZADORA DEL LLANO S.A.S.' }, { x: 330, t: 'NIT: 900.444.555-6' }] },
    { y: 56, cells: [{ x: 50, t: 'Factura electrónica de venta N.º CL-7781' }] },
    { y: 72, cells: [{ x: 50, t: 'Fecha: 06/12/2026' }] },
    { y: 88, cells: [{ x: 50, t: 'Señores: Mi Tienda' }, { x: 250, t: 'NIT: 800.111.222-3' }, { x: 430, t: 'Vendedor: 01' }] },
    { y: 114, cells: [{ x: 50, t: '#', col: 0 }, { x: 70, t: 'Descripción', col: 1 }, { x: 300, t: 'Cant.', col: 2 }, { x: 450, t: 'V. unitario', right: true, col: 3 }, { x: 560, t: 'V. total', right: true, col: 4 }] },
  ];
  let y = 132;
  for (let i = 0; i < 8; i++) {
    const long = i % 3 === 1;
    const desc = long ? `${PRODUCTS[(i * 5) % PRODUCTS.length]} presentación institucional caja` : PRODUCTS[(i * 5) % PRODUCTS.length];
    const qty = 1 + Math.floor(r() * 24);
    const unit = 1000 + Math.floor(r() * 40000);
    const cells = [{ x: 50, t: String(i + 1), col: 0 }, { x: 75, t: desc, col: 1 }];
    cells.push(long ? { x: 360, t: `${qty} und`, col: 2 } : { x: 300, t: String(qty), col: 2 });
    cells.push({ x: 450, t: money(unit), right: true, col: 3 });
    cells.push({ x: 560, t: money(unit * qty), right: true, col: 4 });
    lines.push({ y, cells });
    y += 15;
  }
  lines.push({ y, cells: [{ x: 50, t: '9', col: 0 }, { x: 75, t: 'Servicio de instalación', col: 1 }, { x: 450, t: '85.000', right: true, col: 3 }, { x: 560, t: '85.000', right: true, col: 4 }] });
  y += 15;
  lines.push({ y, cells: [{ x: 50, t: '10', col: 0 }, { x: 75, t: 'Flete', col: 1 }, { x: 560, t: '50.000', right: true, col: 4 }] });
  y += 26;
  lines.push({ y, cells: [{ x: 380, t: 'Total a pagar' }, { x: 560, t: '$ 2.418.300', right: true }] });
  add({ id: '36-factura-celdas-intermedias-vacias-y-vendedor', pages: [{ lines, expect: { layout: 'raw' } }], header: { nit: '900.444.555-6', invoice_number: 'CL-7781', date: '06/12/2026', total: '$ 2.418.300' } });
}

// ── 37 invoice: clean item grid with a «Subtotal │ IVA» footer of two cells (review u4-01) ──
// The footer is not a table and must not turn the good grid into raw.
{
  const r = rng(37);
  const header = ['Código', 'Producto', 'Cant.', 'Valor'];
  const rows = PRODUCTS.slice(4, 10).map((p, i) => [`R-${300 + i}`, p, String(1 + Math.floor(r() * 30)), money(2000 + r() * 90000)]);
  const cols = [{ x: 50 }, { x: 120 }, { x: 380 }, { x: 560, right: true }];
  const lines = [
    { y: 40, cells: [{ x: 50, t: 'Proveedor: Surtidora La Montaña S.A.S.' }] },
    { y: 56, cells: [{ x: 50, t: 'NIT: 830.777.666-5' }, { x: 350, t: 'Factura N.º SM-2044' }] },
    { y: 72, cells: [{ x: 50, t: 'Fecha: 11/12/2026' }] },
    ...gridLines({ cols, header, rows, y0: 104 }),
    { y: 240, cells: [{ x: 380, t: 'Subtotal' }, { x: 560, t: '1.000.000', right: true }] },
    { y: 256, cells: [{ x: 380, t: 'IVA 19%' }, { x: 560, t: '190.000', right: true }] },
    { y: 272, cells: [{ x: 380, t: 'Total a pagar: $ 1.190.000' }] },
  ];
  add({ id: '37-factura-grilla-con-pie-subtotal-iva', pages: [{ lines, expect: { layout: 'grid', tables: [{ headers: header, rows }] } }], header: { supplier: 'Surtidora La Montaña S.A.S.', nit: '830.777.666-5', invoice_number: 'SM-2044', date: '11/12/2026', total: '$ 1.190.000' } });
}

// ─── render ─────────────────────────────────────────────────────────────────
function stampPng(w, h) {
  const canvas = createCanvas(Math.round(w), Math.round(h));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f4f4f4';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#2b4c7e';
  ctx.lineWidth = 6;
  ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16);
  for (let i = 0; i < 30; i++) {
    ctx.beginPath();
    ctx.moveTo(10 + i * 7, 20 + ((i * 13) % 50));
    ctx.lineTo(30 + i * 5, 60 + ((i * 7) % 30));
    ctx.stroke();
  }
  return canvas.toBuffer('image/png');
}

function render(doc) {
  return new Promise((resolve) => {
    const first = doc.pages[0];
    const pdf = new PDFDocument({ size: first.size ?? LETTER, margin: 0, autoFirstPage: false, compress: true, info: { Title: doc.id, Producer: 'golden', Creator: 'golden', CreationDate: new Date(Date.UTC(2026, 11, 1)) } });
    const chunks = [];
    pdf.on('data', (c) => chunks.push(c));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    for (const page of doc.pages) {
      pdf.addPage({ size: page.size ?? LETTER, margin: 0 });
      pdf.font(FONT).fontSize(page.fontSize ?? 10);
      for (const line of page.lines) {
        for (const cell of line.cells) {
          const x = cell.right ? cell.x - pdf.widthOfString(cell.t) : cell.x;
          pdf.text(cell.t, x, line.y, { lineBreak: false });
        }
      }
      if (page.image) pdf.image(stampPng(page.image.w, page.image.h), page.image.x, page.image.y, { width: page.image.w, height: page.image.h });
    }
    pdf.end();
  });
}

(async () => {
  for (const f of fs.readdirSync(OUT)) if (/^\d\d-.*\.pdf$/.test(f)) fs.unlinkSync(path.join(OUT, f));
  const manifest = [];
  for (const doc of docs) {
    fs.writeFileSync(path.join(OUT, `${doc.id}.pdf`), await render(doc));
    manifest.push({
      id: doc.id,
      file: `${doc.id}.pdf`,
      pages: doc.pages.map((page, i) => {
        const e = page.expect;
        const aligned = alignedRows(page.lines);
        const tables =
          e.layout === 'raw'
            ? [{ headers: null, rows: rawRows(page.lines), ...(aligned.some(Boolean) ? { aligned_rows: aligned } : {}) }]
            : e.layout === 'grid'
              ? e.tables
              : [];
        return { page: i + 1, layout: e.layout, ...(e.mode ? { mode: e.mode } : {}), tables };
      }),
      header: doc.header,
      ...(doc.total_page ? { total_page: doc.total_page } : {}),
    });
  }
  if (manifest.length < 30) throw new Error(`golden set must have at least 30 documents, has ${manifest.length}`);
  fs.writeFileSync(path.join(OUT, 'golden.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`golden: ${manifest.length} documents`);
})();
