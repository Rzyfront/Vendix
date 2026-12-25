import * as ExcelJS from 'exceljs';
import * as iconv from 'iconv-lite';
import * as XLSX from 'xlsx';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Archivo } from './tienda';

/** Archivos de la aceptación, con los encabezados que escribe cada sistema. Todo dato es inventado. */

export type Celda = string | number | Date | null;
export interface Hoja {
  nombre: string;
  filas: Celda[][];
  oculta?: boolean;
}

export async function excel(nombre: string, hojas: Hoja[]): Promise<Archivo> {
  const libro = new ExcelJS.Workbook();
  for (const h of hojas) {
    const hoja = libro.addWorksheet(h.nombre, h.oculta ? { state: 'hidden' } : {});
    for (const fila of h.filas) hoja.addRow(fila);
  }
  return { nombre, contenido: Buffer.from(await libro.xlsx.writeBuffer()) };
}

/** Texto con separador, como lo guarda Excel: en Windows, «;» y Windows-1252 (tildes, «ñ» y «–» de un solo byte). */
export function delimitado(nombre: string, filas: string[][], separador = ';', codificacion: 'win1252' | 'utf8' = 'win1252'): Archivo {
  const celda = (c: string): string => (c.includes(separador) || c.includes('"') ? `"${c.replace(/"/g, '""')}"` : c);
  return { nombre, contenido: iconv.encode(filas.map((f) => f.map(celda).join(separador)).join('\r\n') + '\r\n', codificacion) };
}

/** Libro de Excel 97-2003 (BIFF8), que lee otro analizador que el del `.xlsx`. */
export function excelViejo(nombre: string, hoja: string, filas: Celda[][]): Archivo {
  const libro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(libro, XLSX.utils.aoa_to_sheet(filas), hoja);
  return { nombre, contenido: XLSX.write(libro, { type: 'buffer', bookType: 'biff8' }) as Buffer };
}

/** Lee un Excel descargado: hoja → filas de texto. */
export async function leerExcel(contenido: Buffer): Promise<Record<string, string[][]>> {
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(contenido as unknown as ExcelJS.Buffer);
  return Object.fromEntries(
    libro.worksheets.map((h) => {
      const filas: string[][] = [];
      h.eachRow((r) => filas.push((r.values as unknown[]).slice(1).map((v) => (v == null ? '' : String(v)))));
      return [h.name, filas];
    }),
  );
}

const relleno = (n: number, largo: number): string => String(n).padStart(largo, '0');

/** Dígito de verificación de la DIAN. */
export function dv(nit: string): string {
  const pesos = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
  const resto = [...nit].reverse().reduce((s, d, i) => s + Number(d) * pesos[i], 0) % 11;
  return String(resto > 1 ? 11 - resto : resto);
}

export const CABECERA_SIIGO = [
  'Tipo de producto', 'Categoría de inventarios o servicios', 'Código del producto', 'Nombre del producto o servicio', 'Inventariable',
  'Referencia de fábrica', 'Código de barras', 'Unidad de medida DIAN', 'Precio de venta 1', 'Costo promedio', 'Marca', 'Descripción larga',
];

/** «Gestión de productos» de Siigo Nube: dos filas de título antes del encabezado. */
export const productosSiigo = (n: number, prefijo = 'SG', nombreArchivo = 'productos-siigo.xlsx'): Promise<Archivo> =>
  excel(nombreArchivo, [
    {
      nombre: 'Productos',
      filas: [
        ['EMPRESA DEMO S.A.S.'],
        ['Gestión de productos y servicios'],
        CABECERA_SIIGO,
        ...Array.from({ length: n }, (_, i): Celda[] => [
          'Producto', ['Abarrotes', 'Aseo', 'Bebidas'][i % 3], `${prefijo}-${relleno(i + 1, 4)}`, `Producto Siigo ${prefijo} ${i + 1}`, 'Sí',
          `FAB-${prefijo}-${i + 1}`, '', 'Unidad', '4.500,50', '3.100,25', 'Granero', `Detalle del producto ${i + 1}`,
        ]),
      ],
    },
  ]);

/** «Contactos» de Alegra, todos clientes. */
export const clientesAlegra = (n: number, base = 901_000_000): Promise<Archivo> =>
  excel('contactos-alegra.xlsx', [
    {
      nombre: 'Contactos',
      filas: [
        ['Tipo de identificación', 'Número de identificación', 'DV', 'Nombre o razón social', 'Tipo de persona', 'Correo', 'Teléfono 1', 'Celular', 'Dirección', 'Municipio', 'Departamento', 'Tipo de contacto'],
        ...Array.from({ length: n }, (_, i): Celda[] => {
          const nit = String(base + i);
          return ['NIT', nit, dv(nit), `Comercial Alegra ${i + 1} SAS`, 'Persona jurídica', `compras${nit}@alegra.test`, '', `300${relleno(i + 1, 7)}`, `Cl ${i + 1} # 10-20`, 'Bogotá', 'Cundinamarca', 'Cliente'];
        }),
      ],
    },
  ]);

/** Clientes de un Excel propio: personas, con documento, correo y celular. */
export const clientesPropios = (n: number, base = 1_050_000_000): Promise<Archivo> =>
  excel('clientes.xlsx', [
    {
      nombre: 'Clientes',
      filas: [
        ['Nombre completo', 'Documento', 'Correo', 'Celular'],
        ...Array.from({ length: n }, (_, i): Celda[] => [`Cliente Propio ${i + 1}`, String(base + i), `propio${base + i}@correo.test`, `311${relleno(i + 1, 7)}`]),
      ],
    },
  ]);

export const hojaVentas = (n: number, nombre = 'Ventas'): Hoja => ({
  nombre,
  filas: [
    ['Fecha', 'Número de factura', 'Cliente', 'NIT', 'Subtotal', 'IVA', 'Total factura', 'Forma de pago'],
    ...Array.from({ length: n }, (_, i): Celda[] => [
      `${relleno((i % 28) + 1, 2)}/03/2026`, `FV-${i + 1}`, `Cliente ${(i % 40) + 1}`, String(900_100_000 + (i % 40)), 100_000 + i, 19_000, 119_000 + i, 'Contado',
    ]),
  ],
});

export const hojaProductos = (filas: Celda[][], cabecera: string[] = ['Código', 'Nombre', 'Precio', 'Costo', 'Cantidad'], nombre = 'Productos'): Hoja => ({
  nombre,
  filas: [cabecera, ...filas],
});

/** Productos propios con costo y cantidad: `[código, nombre, precio, costo, cantidad]`. */
export const filasProducto = (n: number, prefijo: string, costo = 2_000, cantidad = 5): Celda[][] =>
  Array.from({ length: n }, (_, i) => [`${prefijo}-${relleno(i + 1, 5)}`, `Artículo ${prefijo} ${i + 1}`, 5_000, costo, cantidad]);

export const hojaProveedores = (n: number, base = 800_000_000, cabecera = ['Nombre', 'NIT']): Hoja => ({
  nombre: 'Hoja1',
  filas: [cabecera, ...Array.from({ length: n }, (_, i): Celda[] => [`Distribuidora Prov ${base + i} SAS`, String(base + i)])],
});

/** Texto que no se deja comprimir: lleva un .xlsx real por encima de 5 MB. */
export const ruido = (bytes: number): string => randomBytes(Math.ceil((bytes * 3) / 4)).toString('base64').replace(/[+/=]/g, 'x').slice(0, bytes);

export interface HojaGrande {
  nombre: string;
  tipo: 'productos' | 'catalogo' | 'existencias' | 'ventas' | 'clientes' | 'proveedores' | 'largas' | 'minimas';
  filas: number;
  prefijo?: string;
  oculta?: boolean;
}

/** Libro grande hecho por `generar.mjs` en otro proceso. */
export function excelGrande(nombre: string, hojas: HojaGrande[]): Archivo {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b1-grande-'));
  try {
    const salida = path.join(dir, 'a.xlsx');
    execFileSync(process.execPath, [path.join(__dirname, 'generar.mjs'), salida, JSON.stringify(hojas)], {
      env: { ...process.env, B1_BACKEND: path.resolve(__dirname, '../../..'), NODE_OPTIONS: '' },
    });
    return { nombre, contenido: fs.readFileSync(salida) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
