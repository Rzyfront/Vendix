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
