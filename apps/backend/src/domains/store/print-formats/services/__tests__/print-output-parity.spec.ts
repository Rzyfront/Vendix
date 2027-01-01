/**
 * QUI-1200 (P2, S2, S3, D13) · Golden rule of printing: a format that does not
 * use images nor `logo.sizing` prints EXACTLY what it printed before QUI-1200.
 *
 * Characterization spec. The fixtures under `__fixtures__/print-output-parity`
 * were generated with the composer as it was BEFORE QUI-1200 touched it
 * (commit of this spec) and every later phase must keep them byte-identical.
 * The HTML goes through the real gateway (`renderDocument` and `preview`),
 * the real composer and the real template compiler, with fixed sample data,
 * a fixed timezone and a fixed `FRONTEND_URL` (default logo).
 *
 * Cases: the 17 factory formats on their own paper (with the store logo), the
 * POS ticket on 58 and 80 mm, the electronic invoice on letter, A4 and half
 * letter, the store without logo (default monochrome logo), a `custom_template`,
 * and two customized formats (logo `size_mm` 10 and 25, `position: full`,
 * opacity 60, roll and sheet; plus a fiscal header with `size_mm` 40).
 *
 * QUI-1442 changed on purpose ONE thing: a ticket (roll) with the store logo and
 * no chosen size prints it at 28 mm (20 mm on 58 mm paper). Sheets, the kitchen
 * ticket, chosen sizes and the Vendix fallback logo keep their old bytes.
 *
 * QUI-1455 changed on purpose the factory dispatch note: its shipping block, which
 * came out empty, now names the note, the customer, the address and the carrier.
 *
 * QUI-1508 changed on purpose the side margins of every roll: nothing prints closer
 * than 1.5 mm to the printable edge (content 69 mm on 80 mm paper, 45 mm on 58 mm),
 * and the values of the cash close are never clipped. Sheets keep their old bytes.
 *
 * QUI-1526 added on purpose the «DATOS DE ENVÍO» block to the POS ticket and the
 * sale invoices, whose sample data now carries an order with delivery. Every other
 * byte is the same, and a document without delivery does not print the block.
 *
 * QUI-1536 added on purpose the «Orden POS: #…» line to the electronic invoices that
 * come from an order. Every other byte is the same.
 *
 * Regenerate ONLY on purpose (never to hide a difference):
 *   PRINT_PARITY_UPDATE=1 npm run test:path -w apps/backend -- src/domains/store/print-formats/services/__tests__/print-output-parity.spec.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { print_format_type_enum } from '@prisma/client';
import { SYSTEM_PRINT_TEMPLATES } from '../../../../../../prisma/seeds/print-templates.seed';
import type { PrintFormatDefinition, PrintPaperConfig } from '../../interfaces/print-format.interface';
import {
  PARITY_FIXTURES_DIR as FIXTURES_DIR,
  STORE_LOGO,
  factoryDefinition as factory,
  printFormatProviderTypes,
  printHtml,
} from './print-output.harness';

const UPDATE = process.env.PRINT_PARITY_UPDATE === '1';

type Paper = PrintPaperConfig;

const PAPERS = {
  thermal_58: { format: 'thermal_58', width_mm: 58, is_roll: true, margin_mm: 1.5, copies: 1 },
  thermal_80: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 1.5, copies: 1 },
  letter: { format: 'letter', width_mm: 215.9, height_mm: 279.4, is_roll: false, margin_mm: 10, copies: 1 },
  a4: { format: 'a4', width_mm: 210, height_mm: 297, is_roll: false, margin_mm: 10, copies: 1 },
  half_letter: { format: 'half_letter', width_mm: 139.7, height_mm: 215.9, is_roll: false, margin_mm: 8, copies: 1 },
} satisfies Record<string, Paper>;

interface ParityCase {
  name: string;
  formatType: print_format_type_enum;
  definition: PrintFormatDefinition;
  storeLogo: string | null;
  /** `render` = reprint of a document; `preview` = editor preview with sample data. */
  path: 'render' | 'preview';
}

function withPaper(def: PrintFormatDefinition, paper: Paper): PrintFormatDefinition {
  return { ...def, paper: { ...paper } };
}

function buildCases(): ParityCase[] {
  const cases: ParityCase[] = SYSTEM_PRINT_TEMPLATES.map((t) => ({
    name: `factory-${t.format_type}`,
    formatType: t.format_type,
    definition: factory(t.format_type),
    storeLogo: STORE_LOGO,
    path: 'render' as const,
  }));

  const pos = 'pos_sale_ticket' as print_format_type_enum;
  const invoice = 'fiscal_electronic_invoice' as print_format_type_enum;
  const quotation = 'quotation' as print_format_type_enum;

  cases.push(
    { name: 'pos-ticket-thermal_58', formatType: pos, definition: withPaper(factory(pos), PAPERS.thermal_58), storeLogo: STORE_LOGO, path: 'render' },
    { name: 'pos-ticket-thermal_80', formatType: pos, definition: withPaper(factory(pos), PAPERS.thermal_80), storeLogo: STORE_LOGO, path: 'render' },
    { name: 'pos-ticket-preview', formatType: pos, definition: factory(pos), storeLogo: STORE_LOGO, path: 'preview' },
    { name: 'pos-ticket-without-logo', formatType: pos, definition: factory(pos), storeLogo: null, path: 'render' },
    { name: 'invoice-letter', formatType: invoice, definition: withPaper(factory(invoice), PAPERS.letter), storeLogo: STORE_LOGO, path: 'render' },
    { name: 'invoice-a4', formatType: invoice, definition: withPaper(factory(invoice), PAPERS.a4), storeLogo: STORE_LOGO, path: 'render' },
    { name: 'invoice-half_letter', formatType: invoice, definition: withPaper(factory(invoice), PAPERS.half_letter), storeLogo: STORE_LOGO, path: 'render' },
    { name: 'invoice-preview', formatType: invoice, definition: factory(invoice), storeLogo: STORE_LOGO, path: 'preview' },
    {
      name: 'custom-roll-logo-10mm-small',
      formatType: pos,
      definition: {
        ...withPaper(factory(pos), PAPERS.thermal_58),
        logo: { url: 'https://cdn.test/logo-small-40x20.png', position: 'center', size_mm: 10, opacity: 60 },
      } as PrintFormatDefinition,
      storeLogo: STORE_LOGO,
      path: 'render',
    },
    {
      name: 'custom-sheet-logo-25mm-full',
      formatType: quotation,
      definition: {
        ...withPaper(factory(quotation), PAPERS.letter),
        logo: { url: 'https://cdn.test/logo-large-2000x1000.png', position: 'full', size_mm: 25, opacity: 60 },
        styles: { font_size_base_pt: 11, primary_color: '#1d4ed8', header_alignment: 'left' },
      } as PrintFormatDefinition,
      storeLogo: STORE_LOGO,
      path: 'render',
    },
    {
      name: 'custom-fiscal-logo-40mm',
      formatType: invoice,
      definition: {
        ...factory(invoice),
        logo: { position: 'right', size_mm: 40, opacity: 100 },
      } as PrintFormatDefinition,
      storeLogo: STORE_LOGO,
      path: 'render',
    },
    {
      name: 'custom-template-roll',
      formatType: pos,
      definition: {
        ...factory(pos),
        custom_template:
          '<div class="t"><h1>{{store.name}}</h1><p>{{document.number}}</p><p>{{totals.grand_total_formatted}}</p></div>',
      } as PrintFormatDefinition,
      storeLogo: STORE_LOGO,
      path: 'render',
    },
  );
  return cases;
}

describe('Print output parity before/after QUI-1200 (P2)', () => {
  const previousFrontendUrl = process.env.FRONTEND_URL;

  beforeAll(() => {
    process.env.FRONTEND_URL = 'https://vendix.test';
    if (UPDATE) fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  });

  afterAll(() => {
    if (previousFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = previousFrontendUrl;
  });

  const htmlFor = (c: ParityCase) => printHtml(c.formatType, c.definition, c.path, c.storeLogo);

  const cases = buildCases();

  it('covers the 17 factory formats', () => {
    const factoryCases = cases.filter((c) => c.name.startsWith('factory-'));
    expect(factoryCases).toHaveLength(17);
    expect(new Set(factoryCases.map((c) => c.formatType))).toEqual(printFormatProviderTypes());
  });

  it.each(cases.map((c) => [c.name, c] as const))('%s prints byte-identical HTML', async (name, c) => {
    const html = await htmlFor(c);
    const fixture = path.join(FIXTURES_DIR, `${name}.html`);
    if (UPDATE) {
      fs.writeFileSync(fixture, html, 'utf8');
    }
    expect(fs.existsSync(fixture)).toBe(true);
    expect(html).toBe(fs.readFileSync(fixture, 'utf8'));
  });

  it('is deterministic: two renders of the same case give the same bytes', async () => {
    const c = cases.find((x) => x.name === 'custom-sheet-logo-25mm-full')!;
    expect(await htmlFor(c)).toBe(await htmlFor(c));
  });
});
