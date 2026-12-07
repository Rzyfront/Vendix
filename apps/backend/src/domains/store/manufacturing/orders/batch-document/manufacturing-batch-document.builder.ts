// pdfkit's CJS module exports the PDFDocument class directly; same import
// fallback as dispatch-notes/pdf/dispatch-note-pdf.builder.ts.
import * as PDFKitNs from 'pdfkit';
const PDFDocument: typeof import('pdfkit') =
  ((PDFKitNs as unknown as { default?: typeof import('pdfkit') }).default ??
    PDFKitNs) as typeof import('pdfkit');

/** One input of the formula as it was planned and consumed. */
export interface BatchDocumentLine {
  name: string;
  sku?: string | null;
  unit?: string | null;
  planned_qty: number;
  consumed_qty: number;
  /** Input lot; `null` while the plant does not record input lots. */
  lot?: string | null;
  unit_cost?: number | null;
  total_cost?: number | null;
}

/** One delivery (partial or total) of finished product. */
export interface BatchDocumentOutput {
  produced_at: string;
  produced_qty: number;
  actual_cost?: number | null;
}

export interface BatchDocumentData {
  // Business
  company_name: string;
  company_nit: string;
  company_address?: string;
  company_phone?: string;
  company_email?: string;
  company_logo_buffer?: Buffer;
  store_name?: string;
  plant_name?: string;
  input_location_name?: string;
  output_location_name?: string;

  // Order and lot
  order_number: string;
  status: string;
  batch_number?: string;
  manufacturing_date?: string;
  expiration_date?: string;

  // Dates (already formatted in the store timezone)
  created_at?: string;
  started_at?: string;
  produced_at?: string;
  due_date?: string;

  // Finished product
  product_name: string;
  product_sku?: string | null;
  product_unit?: string | null;
  planned_qty: number;
  produced_qty: number;

  // Formula
  formula_label?: string;

  lines: BatchDocumentLine[];
  outputs: BatchDocumentOutput[];

  /** `false` hides every money column and total (user without cost access). */
  show_costs: boolean;
  planned_cost?: number | null;
  actual_cost?: number | null;
  unit_cost?: number | null;

  created_by_name?: string;
  notes?: string;
  generated_at: string;
}

const COP = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

const MARGIN = 28;
const PAGE_WIDTH = 612; // Letter; fits A4 width when printed "fit to page".
const PAGE_HEIGHT = 792;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;

export const BATCH_DOCUMENT_STATUS_LABELS: Record<string, string> = {
  draft: 'BORRADOR',
  released: 'LANZADA',
  in_progress: 'EN PROCESO',
  partially_completed: 'PARCIALMENTE COMPLETADA',
  completed: 'COMPLETADA',
  cancelled: 'CANCELADA',
};

/**
 * Visible mark of a document whose order is not finished. `null` for a
 * completed order: its batch record is final.
 */
export function batchDocumentWatermark(status: string): string | null {
  if (status === 'completed') return null;
  if (status === 'draft') return 'BORRADOR';
  if (status === 'cancelled') return 'CANCELADA';
  return 'EN PROCESO';
}

export class ManufacturingBatchDocumentBuilder {
  /** Batch record (documentación del lote) of one production order. */
  static async generate(data: BatchDocumentData): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      try {
        const doc = new PDFDocument({
          size: 'LETTER',
          margin: MARGIN,
          bufferPages: true,
        });
        const chunks: Buffer[] = [];
        doc.on('data', (chunk: Buffer) => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        this.drawHeader(doc, data);
        this.drawTitle(doc, data);
        this.hr(doc);
        this.drawGeneral(doc, data);
        this.hr(doc);
        this.drawProduct(doc, data);
        this.hr(doc);
        this.drawLines(doc, data);
        if (data.outputs.length > 0) {
          this.hr(doc);
          this.drawOutputs(doc, data);
        }
        if (data.show_costs) {
          this.hr(doc);
          this.drawCosts(doc, data);
        }
        if (data.notes) {
          this.hr(doc);
          this.drawNotes(doc, data.notes);
        }
        this.drawSignatures(doc);
        this.drawPageDecorations(doc, data);

        doc.end();
      } catch (err) {
        reject(err);
      }
    });
  }

  // ─── Sections ───────────────────────────────────────────────────

  private static drawHeader(doc: PDFKit.PDFDocument, data: BatchDocumentData): void {
    const header_y = MARGIN;
    if (data.company_logo_buffer) {
      try {
        doc.image(data.company_logo_buffer, MARGIN, header_y, { fit: [60, 60] });
      } catch {
        // A logo that cannot be rendered never blocks the document.
      }
    }
    const text_x = data.company_logo_buffer ? MARGIN + 70 : MARGIN;
    doc
      .font('Helvetica-Bold')
      .fontSize(14)
      .fillColor('#000000')
      .text(data.company_name, text_x, header_y);
    doc.font('Helvetica').fontSize(9).text(`NIT: ${data.company_nit}`, text_x, doc.y + 2);
    if (data.store_name) doc.text(`Tienda: ${data.store_name}`, text_x, doc.y + 1);
    if (data.company_address) doc.text(data.company_address, text_x, doc.y + 1);
    const contact: string[] = [];
    if (data.company_phone) contact.push(`Tel: ${data.company_phone}`);
    if (data.company_email) contact.push(data.company_email);
    if (contact.length > 0) doc.text(contact.join('  |  '), text_x, doc.y + 1);
    if (data.company_logo_buffer && doc.y < header_y + 65) doc.y = header_y + 65;
  }

  private static drawTitle(doc: PDFKit.PDFDocument, data: BatchDocumentData): void {
    doc.moveDown(0.5);
    doc
      .font('Helvetica-Bold')
      .fontSize(15)
      .text('DOCUMENTACIÓN DEL LOTE', MARGIN, doc.y, {
        align: 'center',
        width: CONTENT_WIDTH,
      });
    doc
      .fontSize(11)
      .text(`Orden de producción ${data.order_number}`, MARGIN, doc.y + 2, {
        align: 'center',
        width: CONTENT_WIDTH,
      });
    const status = BATCH_DOCUMENT_STATUS_LABELS[data.status] ?? data.status.toUpperCase();
    doc
      .font('Helvetica')
      .fontSize(9)
      .text(
        `Estado: ${status}  |  Lote: ${data.batch_number || 'Sin lote registrado'}`,
        MARGIN,
        doc.y + 3,
        { align: 'center', width: CONTENT_WIDTH },
      );
    doc.moveDown(0.4);
  }

  private static drawGeneral(doc: PDFKit.PDFDocument, data: BatchDocumentData): void {
    const half = CONTENT_WIDTH / 2;
    const start_y = doc.y;
    this.sectionTitle(doc, 'PLANTA', MARGIN, half);
    this.field(doc, 'Planta', data.plant_name, MARGIN, half);
    this.field(doc, 'Bodega de insumos', data.input_location_name, MARGIN, half);
    this.field(doc, 'Bodega de producto terminado', data.output_location_name, MARGIN, half);
    this.field(doc, 'Creada por', data.created_by_name, MARGIN, half);
    const left_end = doc.y;

    doc.y = start_y;
    const right_x = MARGIN + half;
    this.sectionTitle(doc, 'FECHAS', right_x, half);
    this.field(doc, 'Creación', data.created_at, right_x, half);
    this.field(doc, 'Fecha objetivo', data.due_date, right_x, half);
    this.field(doc, 'Inicio de producción', data.started_at, right_x, half);
    this.field(doc, 'Fin de producción', data.produced_at, right_x, half);
    this.field(doc, 'Fabricación del lote', data.manufacturing_date, right_x, half);
    this.field(doc, 'Vencimiento del lote', data.expiration_date, right_x, half);
    doc.y = Math.max(left_end, doc.y);
    doc.moveDown(0.3);
  }

  private static drawProduct(doc: PDFKit.PDFDocument, data: BatchDocumentData): void {
    this.sectionTitle(doc, 'PRODUCTO TERMINADO');
    const unit = data.product_unit ? ` ${data.product_unit}` : '';
    const difference = data.produced_qty - data.planned_qty;
    const name = data.product_sku
      ? `${data.product_name} (Ref. ${data.product_sku})`
      : data.product_name;
    this.field(doc, 'Producto', name);
    if (data.formula_label) this.field(doc, 'Fórmula', data.formula_label);
    this.field(doc, 'Cantidad planeada', `${this.qty(data.planned_qty)}${unit}`);
    this.field(doc, 'Cantidad real producida', `${this.qty(data.produced_qty)}${unit}`);
    this.field(doc, 'Diferencia (real - planeada)', `${this.signedQty(difference)}${unit}`);
    doc.moveDown(0.3);
  }

  private static drawLines(doc: PDFKit.PDFDocument, data: BatchDocumentData): void {
    this.sectionTitle(doc, 'INSUMOS DE LA FÓRMULA');
    const headers = ['Insumo', 'Unidad', 'Teórica', 'Real', 'Diferencia', 'Lote'];
    const widths = data.show_costs
      ? [150, 46, 56, 56, 60, 66, 60, 62]
      : [210, 56, 70, 70, 70, 80];
    if (data.show_costs) headers.push('Costo unit.', 'Costo total');
    const aligns: Array<'left' | 'right' | 'center'> = [
      'left',
      'center',
      'right',
      'right',
      'right',
      'center',
      'right',
      'right',
    ];

    let y = this.tableHeader(doc, headers, widths, aligns);
    doc.font('Helvetica').fontSize(8);
    if (data.lines.length === 0) {
      doc.text('La orden no tiene insumos registrados.', MARGIN, y);
      doc.y = doc.y + 4;
      return;
    }
    for (const line of data.lines) {
      const name = line.sku ? `${line.name}\nRef. ${line.sku}` : line.name;
      const values = [
        name,
        line.unit || '—',
        this.qty(line.planned_qty),
        this.qty(line.consumed_qty),
        this.signedQty(line.consumed_qty - line.planned_qty),
        line.lot || '—',
      ];
      if (data.show_costs) {
        values.push(this.money(line.unit_cost), this.money(line.total_cost));
      }
      y = this.tableRow(doc, values, widths, aligns, y, headers);
    }
    doc.y = y;
    doc
      .font('Helvetica-Oblique')
      .fontSize(7)
      .fillColor('#555555')
      .text(
        'Real = cantidad descontada del inventario al producir. Diferencia = merma (+) o ahorro (-) frente a la fórmula.',
        MARGIN,
        doc.y + 2,
        { width: CONTENT_WIDTH },
      );
    doc.fillColor('#000000');
    doc.moveDown(0.3);
  }

  private static drawOutputs(doc: PDFKit.PDFDocument, data: BatchDocumentData): void {
    this.sectionTitle(doc, 'ENTREGAS DE PRODUCTO TERMINADO');
    const headers = ['#', 'Fecha', 'Cantidad'];
    const widths = data.show_costs ? [30, 200, 150, 176] : [30, 250, 276];
    if (data.show_costs) headers.push('Costo real');
    const aligns: Array<'left' | 'right' | 'center'> = ['center', 'left', 'right', 'right'];
    let y = this.tableHeader(doc, headers, widths, aligns);
    doc.font('Helvetica').fontSize(8);
    data.outputs.forEach((output, i) => {
      const values = [String(i + 1), output.produced_at, this.qty(output.produced_qty)];
      if (data.show_costs) values.push(this.money(output.actual_cost));
      y = this.tableRow(doc, values, widths, aligns, y, headers);
    });
    doc.y = y;
    doc.moveDown(0.3);
  }

  private static drawCosts(doc: PDFKit.PDFDocument, data: BatchDocumentData): void {
    this.sectionTitle(doc, 'COSTOS DEL LOTE');
    this.field(doc, 'Costo planeado', this.money(data.planned_cost));
    this.field(doc, 'Costo total real del lote', this.money(data.actual_cost));
    this.field(doc, 'Costo por unidad producida', this.money(data.unit_cost));
    if (data.planned_cost != null && data.actual_cost != null) {
      const diff = data.actual_cost - data.planned_cost;
      this.field(
        doc,
        'Diferencia (real - planeado)',
        `${diff > 0 ? '+' : diff < 0 ? '-' : ''}${COP.format(Math.abs(diff))}`,
      );
    }
    doc.moveDown(0.3);
  }

  private static drawNotes(doc: PDFKit.PDFDocument, notes: string): void {
    this.sectionTitle(doc, 'OBSERVACIONES');
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor('#333333')
      .text(notes, MARGIN, doc.y, { width: CONTENT_WIDTH });
    doc.fillColor('#000000');
    doc.moveDown(0.3);
  }

  private static drawSignatures(doc: PDFKit.PDFDocument): void {
    if (doc.y > PAGE_HEIGHT - 130) doc.addPage();
    doc.moveDown(1.5);
    const y = doc.y;
    const col_width = PAGE_WIDTH / 2 - MARGIN - 20;
    const cols = [MARGIN, PAGE_WIDTH / 2 + 10];
    const titles = ['Produjo', 'Revisó'];
    cols.forEach((x, i) => {
      doc.moveTo(x, y + 40).lineTo(x + col_width, y + 40).stroke();
      doc
        .font('Helvetica-Bold')
        .fontSize(9)
        .text(titles[i], x, y + 44, { width: col_width, align: 'center' });
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor('#555555')
        .text('Nombre: ____________________\nCargo: ____________________\nFecha: ____________________', x, y + 58, {
          width: col_width,
        });
      doc.fillColor('#000000');
    });
  }

  /** Watermark (unfinished orders) and footer on every page. */
  private static drawPageDecorations(doc: PDFKit.PDFDocument, data: BatchDocumentData): void {
    const watermark = batchDocumentWatermark(data.status);
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const prev_bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      if (watermark) {
        doc.save();
        doc.rotate(-35, { origin: [PAGE_WIDTH / 2, PAGE_HEIGHT / 2] });
        doc
          .font('Helvetica-Bold')
          .fontSize(72)
          .fillColor('#d9d9d9')
          .fillOpacity(0.5)
          .text(watermark, 0, PAGE_HEIGHT / 2 - 36, {
            width: PAGE_WIDTH,
            align: 'center',
            lineBreak: false,
          });
        doc.restore();
        doc.fillOpacity(1);
      }
      doc.font('Helvetica').fontSize(8).fillColor('#666666');
      doc.text(
        `${data.order_number} — Generado el ${data.generated_at} — Página ${i + 1} de ${range.count}`,
        MARGIN,
        PAGE_HEIGHT - 20,
        { width: CONTENT_WIDTH, align: 'center', lineBreak: false },
      );
      doc.fillColor('#000000');
      doc.page.margins.bottom = prev_bottom;
    }
  }

  // ─── Helpers ────────────────────────────────────────────────────

  private static tableHeader(
    doc: PDFKit.PDFDocument,
    headers: string[],
    widths: number[],
    aligns: Array<'left' | 'right' | 'center'>,
  ): number {
    const y = doc.y;
    doc.save().rect(MARGIN, y - 2, CONTENT_WIDTH, 16).fill('#f2f2f2').restore();
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#000000');
    let x = MARGIN;
    headers.forEach((h, i) => {
      doc.text(h, x + 2, y, { width: widths[i] - 4, align: aligns[i] });
      x += widths[i];
    });
    return y + 18;
  }

  /** Draws one row (wrapping cells) and returns the next row's y. */
  private static tableRow(
    doc: PDFKit.PDFDocument,
    values: string[],
    widths: number[],
    aligns: Array<'left' | 'right' | 'center'>,
    y: number,
    headers: string[],
  ): number {
    const height = Math.max(
      12,
      ...values.map((v, i) => doc.heightOfString(v, { width: widths[i] - 4 })),
    );
    if (y + height > PAGE_HEIGHT - 60) {
      doc.addPage();
      doc.y = MARGIN;
      y = this.tableHeader(doc, headers, widths, aligns);
      doc.font('Helvetica').fontSize(8);
    }
    let x = MARGIN;
    values.forEach((v, i) => {
      doc.text(v, x + 2, y, { width: widths[i] - 4, align: aligns[i] });
      x += widths[i];
    });
    const next = y + height + 4;
    this.hr(doc, next - 2);
    return next;
  }

  private static sectionTitle(
    doc: PDFKit.PDFDocument,
    title: string,
    x = MARGIN,
    width = CONTENT_WIDTH,
  ): void {
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#000000').text(title, x, doc.y, { width });
    doc.moveDown(0.2);
  }

  private static field(
    doc: PDFKit.PDFDocument,
    label: string,
    value: string | undefined | null,
    x = MARGIN,
    width = CONTENT_WIDTH,
  ): void {
    doc
      .font('Helvetica-Bold')
      .fontSize(9)
      .text(`${label}: `, x, doc.y + 1, { width: width - 8, continued: true })
      .font('Helvetica')
      .text(value || '—');
  }

  private static hr(doc: PDFKit.PDFDocument, y?: number): void {
    const y_pos = y ?? doc.y;
    doc
      .moveTo(MARGIN, y_pos)
      .lineTo(PAGE_WIDTH - MARGIN, y_pos)
      .strokeColor('#cccccc')
      .lineWidth(0.5)
      .stroke();
    doc.strokeColor('#000000').lineWidth(1);
    if (y === undefined) doc.moveDown(0.3);
  }

  private static qty(value: number): string {
    if (Number.isInteger(value)) return value.toString();
    return Number(value.toFixed(4)).toString();
  }

  private static signedQty(value: number): string {
    const rounded = Number(value.toFixed(4));
    if (rounded === 0) return '0';
    return `${rounded > 0 ? '+' : '-'}${this.qty(Math.abs(rounded))}`;
  }

  private static money(value: number | null | undefined): string {
    return value == null ? '—' : COP.format(value);
  }
}
