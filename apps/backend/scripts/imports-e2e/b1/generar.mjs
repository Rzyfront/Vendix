// generar.mjs <salida.xlsx> <hojas en JSON> — archivos grandes, en un proceso
// aparte para que hacerlos no cuente en la memoria que se mide.
import { createRequire } from 'node:module';
const require = createRequire(process.env.B1_BACKEND + '/package.json');
const ExcelJS = require('exceljs');
const [, , salida, crudas] = process.argv;
const hojas = JSON.parse(crudas);
const p = (n, l) => String(n).padStart(l, '0');
const TIPOS = {
  productos: [['Código', 'Nombre', 'Precio', 'Costo', 'Cantidad', 'Categoría'], (i, x) => [`${x}-${p(i, 5)}`, `Artículo ${x} ${i}`, 5000, 2000, 5, `Categoría ${i % 12}`]],
  catalogo: [['Código', 'Nombre', 'Precio', 'Costo'], (i, x) => [`${x}-${p(i, 5)}`, `Artículo ${x} ${i}`, 5000, 2000]],
  existencias: [['Código', 'Cantidad'], (i, x) => [`${x}-${p(i, 5)}`, 5]],
  ventas: [['Fecha', 'Número de factura', 'Cliente', 'NIT', 'Subtotal', 'IVA', 'Total factura', 'Forma de pago'], (i) => [`${p((i % 28) + 1, 2)}/03/2026`, `FV-${i}`, `Cliente ${i % 400}`, String(900100000 + (i % 400)), 100000 + i, 19000, 119000 + i, 'Contado']],
  clientes: [['Nombre completo', 'Documento', 'Correo', 'Celular'], (i, x) => [`Persona ${x} ${i}`, String(1_000_000_000 + i), `persona${i}@${x.toLowerCase()}.test`, `300${p(i, 7)}`]],
  proveedores: [['Nombre', 'NIT', 'Correo'], (i, x) => [`Distribuidora ${x} ${i}`, String(800_000_000 + i), `ventas${i}@${x.toLowerCase()}.test`]],
  largas: [['Dato'], (i) => [i]],
  minimas: [['Dato'], () => [1]],
};
const libro = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: salida, useSharedStrings: false });
for (const h of hojas) {
  const [cabecera, fila] = TIPOS[h.tipo];
  const hoja = libro.addWorksheet(h.nombre, h.oculta ? { state: 'hidden' } : {});
  hoja.addRow(cabecera).commit();
  for (let i = 1; i <= (h.tipo === 'minimas' ? 1 : h.filas); i++) hoja.addRow(fila(i, h.prefijo ?? 'X')).commit();
  hoja.commit();
}
await libro.commit();
// Hojas con el XML más corto posible (26 bytes por fila): es como más filas
// caben bajo los 128 MB descomprimidos que admite el lector.
if (hojas.some((h) => h.tipo === 'minimas')) {
  const JSZip = require('jszip');
  const { readFileSync, writeFileSync } = require('node:fs');
  const zip = await JSZip.loadAsync(readFileSync(salida));
  hojas.forEach((h, i) => {
    if (h.tipo !== 'minimas') return;
    zip.file(`xl/worksheets/sheet${i + 1}.xml`, `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${'<row><c><v>1</v></c></row>'.repeat(h.filas)}</sheetData></worksheet>`);
  });
  writeFileSync(salida, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}
