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
 * Regenerate ONLY on purpose (never to hide a difference):
 *   PRINT_PARITY_UPDATE=1 npm run test:path -w apps/backend -- src/domains/store/print-formats/services/__tests__/print-output-parity.spec.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { Test, TestingModule } from '@nestjs/testing';
import { print_format_type_enum } from '@prisma/client';
import { SYSTEM_PRINT_TEMPLATES } from '../../../../../../prisma/seeds/print-templates.seed';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { allPrintFormatProviders } from '../../../../../testing/print-format-providers';
import {
  buildPrintSampleData,
  buildPrintVariableCatalog,
} from '../../../templates/variables/print-variables.catalog';
import type { PrintFormatDefinition, PrintPaperConfig } from '../../interfaces/print-format.interface';
import type { StandardPrintDataModel } from '../../interfaces/standard-print-data.model';
import { DocumentDataProviderRegistry } from '../../providers/document-data-provider.registry';
import { FiscalInvoicePdfRenderService } from '../fiscal-invoice-pdf-render.service';
import { PrintFiscalValidatorService } from '../print-fiscal-validator.service';
import { PrintGatewayService } from '../print-gateway.service';
import { PrintLayoutComposerService } from '../print-layout-composer.service';
import { PrintTemplateCompilerService } from '../print-template-compiler.service';

const FIXTURES_DIR = path.join(__dirname, '__fixtures__', 'print-output-parity');
const UPDATE = process.env.PRINT_PARITY_UPDATE === '1';
const STORE_ID = 10;
const DOCUMENT_ID = 501;
const STORE_LOGO = 'https://s3.test/stores/10/logo.png?X-Amz-Signature=fixed';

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

function factory(formatType: string): PrintFormatDefinition {
  const seed = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === formatType);
  if (!seed) throw new Error(`No factory template for ${formatType}`);
  return structuredClone(seed.definition) as unknown as PrintFormatDefinition;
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
  const providers = allPrintFormatProviders();
  const previousFrontendUrl = process.env.FRONTEND_URL;

  beforeAll(() => {
    process.env.FRONTEND_URL = 'https://vendix.test';
    if (UPDATE) fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  });

  afterAll(() => {
    if (previousFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = previousFrontendUrl;
  });

  function sampleData(formatType: print_format_type_enum, storeLogo: string | null): StandardPrintDataModel {
    const catalog = buildPrintVariableCatalog(formatType, providers.get(formatType)?.getAvailableTokens() ?? []);
    const data = buildPrintSampleData(catalog) as unknown as StandardPrintDataModel;
    const store = { ...data.store };
    if (storeLogo === null) delete store.logo_url;
    else store.logo_url = storeLogo;
    data.store = store;
    return data;
  }

  async function gatewayFor(c: ParityCase): Promise<PrintGatewayService> {
    const data = sampleData(c.formatType, c.storeLogo);
    const provider = {
      fetchDocumentData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
      getSampleData: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(data))),
    };
    const prisma = {
      stores: {
        findFirst: jest.fn().mockResolvedValue({
          organization_id: 7,
          name: 'Tienda de ejemplo',
          tax_id: '900123456-7',
          logo_url: null,
          addresses: [{ address_line1: 'Calle 1 # 2-3', city: 'Bogotá' }],
          organizations: { name: 'Org', legal_name: 'Org S.A.S.', logo_url: null },
        }),
      },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      store_print_format_configs: { findFirst: jest.fn().mockResolvedValue(null) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      print_templates: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrintGatewayService,
        PrintLayoutComposerService,
        PrintTemplateCompilerService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: DocumentDataProviderRegistry, useValue: { getProvider: () => provider } },
        { provide: PrintFiscalValidatorService, useValue: { assertFiscalCompliance: jest.fn() } },
        { provide: FiscalInvoicePdfRenderService, useValue: { renderBuffer: jest.fn() } },
      ],
    }).compile();
    const service = module.get(PrintGatewayService);
    const definition = structuredClone(c.definition);
    jest.spyOn(service, 'resolveEffectiveConfig').mockImplementation(async () => ({
      definition: structuredClone(definition),
      is_active: true,
      gateway_enabled: false,
      is_customized: false,
    }));
    jest.spyOn(service, 'resolveBaseDefinition').mockResolvedValue(structuredClone(definition));
    return service;
  }

  async function htmlFor(c: ParityCase): Promise<string> {
    const service = await gatewayFor(c);
    if (c.path === 'preview') {
      return (await service.preview(STORE_ID, c.formatType)).html;
    }
    const { html } = await service.renderDocument(STORE_ID, c.formatType, DOCUMENT_ID);
    if (html === undefined) throw new Error(`renderDocument returned no HTML for ${c.name}`);
    return html;
  }

  const cases = buildCases();

  it('covers the 17 factory formats', () => {
    const factoryCases = cases.filter((c) => c.name.startsWith('factory-'));
    expect(factoryCases).toHaveLength(17);
    expect(new Set(factoryCases.map((c) => c.formatType))).toEqual(new Set(providers.keys()));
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
