import * as AdmZip from 'adm-zip';
import * as XLSX from 'xlsx';

/**
 * QUI-1330 — extractos SINTÉTICOS. Personas, cuentas y valores inventados: no
 * salen de ningún extracto real. Solo imitan la forma de la tabla.
 */

export interface SyntheticText {
  text: string;
  x: number;
  y: number;
}

/** PDF con cada texto en su lugar; con `password` sale cifrado. */
export function syntheticPdf(
  pages: SyntheticText[][],
  password?: string,
): Promise<Buffer> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      autoFirstPage: false,
      ...(password && { userPassword: password }),
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    for (const items of pages) {
      doc.addPage({ size: 'A4', margin: 0 });
      doc.fontSize(10);
      for (const { text, x, y } of items) {
        doc.text(text, x, y, { lineBreak: false });
      }
    }
    doc.end();
  });
}

export interface SyntheticRow {
  date: string;
  description: string;
  value: string;
  balance: string;
  /** Segundo renglón de la descripción. */
  more?: string;
}

export const SYNTHETIC_ACCOUNT = '3000000001';

/** Abre en $1.000, entran $500 y $20.000, salen $300; cierra en $21.200. */
export const SYNTHETIC_ROWS: SyntheticRow[] = [
  {
    date: '03/11/2026',
    description: 'De PERSONA INVENTADA',
    value: '$500.00',
    balance: '$1,500.00',
  },
  {
    date: '10/11/2026',
    description: 'Pago en COMERCIO DE PRUEBA:',
    value: '$-300.00',
    balance: '$1,200.00',
    more: 'SEDE FICTICIA',
  },
  {
    date: '28/11/2026',
    description: 'Recarga de ejemplo',
    value: '$20,000.00',
    balance: '$21,200.00',
  },
];

const tableHeader = (y: number): SyntheticText[] => [
  { text: 'Fecha del movimiento', x: 64, y },
  { text: 'Descripción', x: 232, y },
  { text: 'Valor', x: 386, y },
  { text: 'Saldo', x: 481, y },
];

const tableRow = (row: SyntheticRow, y: number): SyntheticText[] => [
  { text: row.date, x: 91, y },
  { text: row.description, x: 181, y },
  { text: row.value, x: 393, y },
  { text: row.balance, x: 477, y },
  ...(row.more ? [{ text: row.more, x: 181, y: y + 12 }] : []),
];

/** Forma del extracto de Nequi: resumen, tabla y repetición del título. */
export function walletStatementPages(
  rows: SyntheticRow[] = SYNTHETIC_ROWS,
  options: { account?: string; period?: string; summary?: boolean } = {},
): SyntheticText[][] {
  const [first, ...rest] = rows;
  return [
    [
      { text: 'NEQUI - DOCUMENTO SINTÉTICO DE PRUEBA', x: 180, y: 180 },
      {
        text: `Número de cuenta de ahorro: ${options.account ?? SYNTHETIC_ACCOUNT}`,
        x: 56,
        y: 250,
      },
      {
        text: `Estado de cuenta para el período de: ${options.period ?? '2026/11/01 a 2026/11/30'}`,
        x: 144,
        y: 290,
      },
      ...(options.summary === false
        ? []
        : [
            { text: 'Saldo anterior', x: 61, y: 340 },
            { text: '$1,000.00', x: 225, y: 340 },
            { text: 'Total abonos', x: 61, y: 360 },
            { text: '$20,500.00', x: 225, y: 360 },
            { text: 'Total cargos', x: 61, y: 380 },
            { text: '$300.00', x: 225, y: 380 },
            { text: 'Saldo actual', x: 61, y: 400 },
            { text: '$21,200.00', x: 225, y: 400 },
          ]),
      ...tableHeader(444),
      ...tableRow(first, 464),
    ],
    [
      ...tableHeader(144),
      ...rest.flatMap((row, index) => tableRow(row, 164 + index * 20)),
      {
        text: 'Este documento es una prueba. El saldo no existe.',
        x: 55,
        y: 578,
      },
    ],
  ];
}

export interface MonthlyRow {
  day: string;
  month: string;
  value: string;
  /** Impreso aparte, después del valor. */
  sign: string;
  doc: string;
  description: string;
}

/** Abre en 1.000; entran 500 y 20.000, salen 300; cierra en 21.200. */
export const MONTHLY_ROWS: MonthlyRow[] = [
  { day: '03', month: '11', value: '500.00', sign: '+', doc: '0101', description: 'Abono' },
  { day: '10', month: '11', value: '300.00', sign: '-', doc: '0102', description: 'Compra en comercio de prueba' },
  { day: '28', month: '11', value: '20,000.00', sign: '+', doc: '0103', description: 'Consignación de ejemplo' },
];

/**
 * Forma del extracto mensual de Davivienda: día y mes sin año, signo aparte y
 * «Clase de Movimiento» centrado sobre una columna alineada a la izquierda.
 */
export function monthlyStatementPages(
  rows: MonthlyRow[] = MONTHLY_ROWS,
  options: { title?: string; extra?: string } = {},
): SyntheticText[][] {
  return [
    [
      { text: 'BANCO DAVIVIENDA - DOCUMENTO SINTÉTICO', x: 60, y: 40 },
      { text: options.title ?? 'INFORME DEL MES: NOVIEMBRE /2026', x: 60, y: 60 },
      { text: `Cuenta de ahorros No. ${SYNTHETIC_ACCOUNT}`, x: 60, y: 80 },
      ...(options.extra ? [{ text: options.extra, x: 60, y: 95 }] : []),
      { text: 'Saldo Anterior', x: 60, y: 110 },
      { text: '$1,000.00', x: 200, y: 110 },
      { text: 'Nuevo Saldo', x: 60, y: 130 },
      { text: '$21,200.00', x: 200, y: 130 },
      { text: 'Fecha', x: 40, y: 170 },
      { text: 'Valor', x: 120, y: 170 },
      { text: 'Doc.', x: 200, y: 170 },
      { text: 'Clase de Movimiento', x: 310, y: 170 },
      { text: 'Oficina', x: 480, y: 170 },
      ...rows.flatMap((row, index) => {
        const y = 190 + index * 15;
        return [
          { text: row.day, x: 36, y },
          { text: row.month, x: 54, y },
          { text: '$', x: 90, y },
          // Alineado a la derecha, como los bancos.
          { text: row.value, x: 157 - row.value.length * 5, y },
          { text: row.sign, x: 163, y },
          { text: row.doc, x: 198, y },
          { text: row.description, x: 240, y },
          { text: 'Principal', x: 480, y },
        ];
      }),
    ],
  ];
}

export function syntheticWorkbook(
  rows: unknown[][],
  bookType: 'xlsx' | 'xls' = 'xlsx',
  extra_sheets: unknown[][][] = [],
): Buffer {
  const book = XLSX.utils.book_new();
  [rows, ...extra_sheets].forEach((data, index) =>
    XLSX.utils.book_append_sheet(
      book,
      // Con hora fija para que el día no dependa de la zona del equipo.
      XLSX.utils.aoa_to_sheet(data, { dateNF: 'm/d/yy' }),
      `Hoja${index + 1}`,
    ),
  );
  return XLSX.write(book, { type: 'buffer', bookType }) as Buffer;
}

export function syntheticZip(files: Record<string, Buffer>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, content);
  }
  return zip.toBuffer();
}
