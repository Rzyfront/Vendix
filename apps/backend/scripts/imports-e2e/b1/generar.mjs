// generar.mjs <salida.xlsx> <hojas en JSON> — archivos grandes, en un proceso
// aparte para que hacerlos no cuente en la memoria que se mide.
import { createRequire } from 'node:module';
const ExcelJS = createRequire(process.env.B1_BACKEND + '/package.json')('exceljs');
const [, , salida, hojas] = process.argv;
const p = (n, l) => String(n).padStart(l, '0');
const TIPOS = {
  productos: [['Código', 'Nombre', 'Precio', 'Costo', 'Cantidad', 'Categoría'], (i, x) => [`${x}-${p(i, 5)}`, `Artículo ${x} ${i}`, 5000, 2000, 5, `Categoría ${i % 12}`]],
  ventas: [['Fecha', 'Número de factura', 'Cliente', 'NIT', 'Subtotal', 'IVA', 'Total factura', 'Forma de pago'], (i) => [`${p((i % 28) + 1, 2)}/03/2026`, `FV-${i}`, `Cliente ${i % 400}`, String(900100000 + (i % 400)), 100000 + i, 19000, 119000 + i, 'Contado']],
  clientes: [['Nombre completo', 'Documento', 'Correo', 'Celular'], (i, x) => [`Persona ${x} ${i}`, String(1_000_000_000 + i), `persona${i}@${x.toLowerCase()}.test`, `300${p(i, 7)}`]],
  proveedores: [['Nombre', 'NIT', 'Ciudad'], (i, x) => [`Distribuidora ${x} ${i}`, String(800_000_000 + i), 'Cali']],
  largas: [['Dato'], (i) => [i]],
};
const libro = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: salida, useSharedStrings: false });
for (const h of JSON.parse(hojas)) {
  const [cabecera, fila] = TIPOS[h.tipo];
  const hoja = libro.addWorksheet(h.nombre, h.oculta ? { state: 'hidden' } : {});
  hoja.addRow(cabecera).commit();
  for (let i = 1; i <= h.filas; i++) hoja.addRow(fila(i, h.prefijo ?? 'X')).commit();
  hoja.commit();
}
await libro.commit();
