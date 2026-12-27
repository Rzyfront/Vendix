import { PDFDocument } from '@common/pdf/pdfkit';
import type { NoticeContent } from '../../notifications/external/notice-provider.registry';
import { escapeHtml } from '../../notifications/external/notice-messages';
import {
  buildBlindCloseEmail,
  closeSales,
  formatBlindCloseMoney,
  type BlindCloseEmailInput,
} from '../sessions/blind-close-email.template';

/** Renglón del cierre: título de sección, dato con su valor, o texto suelto. */
export type CloseLine =
  | { kind: 'section'; text: string }
  | { kind: 'value'; label: string; value: string }
  | { kind: 'text'; text: string };

/**
 * Las líneas del cierre, listas para pintar. Salen de `buildBlindCloseEmail`,
 * el único generador del contenido: lo que se agregue allí llega solo al
 * correo, al PDF y al detalle del enlace.
 */
export function closeLines(lines: readonly string[]): CloseLine[] {
  return lines
    .map((line, index): CloseLine | null => {
      if (!line) return null;
      if (lines[index - 1] === '' && line === line.toUpperCase() && !/\d/.test(line)) {
        return { kind: 'section', text: line };
      }
      const at = line.indexOf(': ');
      if (at > 0 && !line.slice(0, at).includes(' · ')) {
        return { kind: 'value', label: line.slice(0, at), value: line.slice(at + 2) };
      }
      return { kind: 'text', text: line };
    })
    .filter((line): line is CloseLine => line !== null);
}

export async function buildCloseNotice(input: BlindCloseEmailInput): Promise<NoticeContent> {
  const { report } = input;
  const email = buildBlindCloseEmail({ ...input, title: 'Cierre de caja' });
  const money = (value: number) => formatBlindCloseMoney(value, report.currency?.symbol || '$');
  const { declared, difference, expected } = report.cash;

  const register = report.session.register?.name ?? 'Caja';
  const closed_by = report.session.closed_by?.name ?? report.session.opened_by?.name ?? 'Sin registro';
  const sales = money(closeSales(report).grand_total);
  const counted = declared == null ? 'Sin registro' : money(declared);
  const gap =
    difference == null
      ? 'Sin registro'
      : difference === 0
        ? money(0)
        : `${difference > 0 ? 'Sobrante' : 'Faltante'} ${money(Math.abs(difference))}`;

  // El título ya va en el encabezado de cada canal.
  const [title, ...body] = email.lines;
  const lines = closeLines(body);
  return {
    subject: email.subject,
    summary_html: rowsHtml([
      ['Caja', register],
      ['Cerró', closed_by],
      ['Cierre', input.closedAt ?? 'Sin registro'],
      ['Ventas', sales],
      ['Esperado', money(expected)],
      ['Contado', counted],
      ['Diferencia', gap],
    ]),
    text: email.text,
    attachments: [
      {
        filename: `cierre-caja-${report.session.id}.pdf`,
        content: await closePdf(title, lines),
        contentType: 'application/pdf',
      },
    ],
    whatsapp_variables: [register, closed_by, sales, counted, gap],
    detail_html: linesHtml(lines),
  };
}

const rowHtml = (label: string, value: string): string =>
  `<tr><td style="padding:6px 12px 6px 0;color:#6b7280">${escapeHtml(label)}</td><td style="padding:6px 0;text-align:right;font-weight:600">${escapeHtml(value)}</td></tr>`;

const tableHtml = (rows: string): string =>
  `<table role="presentation" style="width:100%;border-collapse:collapse;font-size:15px">${rows}</table>`;

const rowsHtml = (rows: [string, string][]): string =>
  tableHtml(rows.map(([label, value]) => rowHtml(label, value)).join(''));

function linesHtml(lines: CloseLine[]): string {
  return tableHtml(
    lines
      .map((line) => {
        if (line.kind === 'value') return rowHtml(line.label, line.value);
        const style =
          line.kind === 'section' ? 'padding:20px 0 4px;font-size:13px;font-weight:700' : 'padding:6px 0';
        return `<tr><td colspan="2" style="${style}">${escapeHtml(line.text)}</td></tr>`;
      })
      .join(''),
  );
}

const MARGIN = 50;

export function closePdf(title: string, lines: CloseLine[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'LETTER', margin: MARGIN, info: { Title: title } });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const width = doc.page.width - MARGIN * 2;
      const half = width / 2;
      const room = (height: number) => {
        if (doc.y + height > doc.page.height - MARGIN) doc.addPage();
      };

      doc.font('Helvetica-Bold').fontSize(16).text(title, MARGIN, MARGIN, { width });
      doc.moveDown(0.5);
      for (const line of lines) {
        if (line.kind === 'section') {
          room(44);
          doc.moveDown(0.8);
          doc.font('Helvetica-Bold').fontSize(11).text(line.text, MARGIN, doc.y, { width });
          doc.moveDown(0.2);
          continue;
        }
        doc.font('Helvetica').fontSize(10);
        if (line.kind === 'text') {
          room(doc.heightOfString(line.text, { width }));
          doc.text(line.text, MARGIN, doc.y, { width });
          doc.moveDown(0.2);
          continue;
        }
        const height = Math.max(
          doc.heightOfString(line.label, { width: half }),
          doc.heightOfString(line.value, { width: half }),
        );
        room(height);
        const y = doc.y;
        doc.text(line.label, MARGIN, y, { width: half });
        doc.text(line.value, MARGIN + half, y, { width: half, align: 'right' });
        doc.y = y + height + 3;
      }
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}
