import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { RegisteredTool } from './interfaces/tool.interface';
import { searchableDescription } from './tool-catalog';
import { collectToolCatalog } from './tool-catalog.test-helper';
import {
  DOMAIN_NEXT_STEPS,
  TOOL_ERROR_NEXT_STEPS,
} from './tool-error-guide';

/**
 * What every tool tells the model, checked over the WHOLE catalog: a new tool
 * that skips the sheet, copies another one or makes the catalog heavier fails
 * here, with its name.
 */

/**
 * Characters of every sheet plus its parameters. Growing more than 2 % fails:
 * trim other sheets first, or raise this number in the same PR saying why.
 * 590_200: set_prices, create_purchase_orders and create_recipes do a whole
 * list in one approval (they replace dozens of one-by-one calls); plus 25 lists
 * that Vex could only ask the person for, and 19 tools that create and edit up
 * to 100 entries of them in one approval.
 * 603_800: the four tools of the importer (import_start, import_status,
 * import_resolve, import_confirm), which replace the bulk_ tools as the way
 * Vex loads a file, now with the whole sheet of the others.
 * 614_000: the ten tools of the loyalty card (about 10_200), a whole area Vex
 * did not have. They only reach the stores where Vendix offers it.
 * 624_000: the ten workflows tools (about 10_000) that let an external AI set up,
 * publish and diagnose a flow without opening the screen.
 */
const CATALOG_WEIGHT_BASE = 624_000;
const MAX_GROWTH = 0.02;

/** Shared words (4+ letters) over all words of two sheets. */
const MAX_LIKENESS = 0.7;
/** Twins on purpose: the same job over another kind of record. */
const KNOWN_ALIKE = [
  /^attach_document_to_/,
  /^list_(?:categories|brands)$/,
  /^vex_(?:email|print_template)_discard$/,
];

/** The most used and the most confused ones also show one good call. */
const NEED_EXAMPLE = [
  'adjust_stock',
  'create_order',
  'create_pos_payment',
  'create_product',
  'create_stock_transfer',
  'get_sales_report',
  'preview_refund',
  'propose_write_batch',
  'refund_order',
  'update_product',
  'update_product_price',
];

/** Real codes a person knows (RUT box 53), not internal plan numbers. */
const PUBLIC_CODES = new Set(['O-13', 'O-15', 'O-23', 'O-47', 'O-48', 'O-49']);
const INTERNAL_CODE = /\b(?:F|O|T|QUI|DT|HU|S)-\d{1,4}\b/g;
const INTERNAL_WORD = /\b(?:tenant|handler|drift|playbook)\b/i;
const TOOL_NAME = /\b[a-z]+(?:_[a-z0-9]+)+\b/g;

let tools: RegisteredTool[];
let names: Set<string>;

const sheetText = (tool: RegisteredTool) =>
  `${tool.description} ${JSON.stringify(tool.parameters ?? {})}`;
const failing = (bad: (tool: RegisteredTool) => boolean) =>
  tools.filter(bad).map((tool) => tool.name);

beforeAll(() => {
  Logger.overrideLogger(false);
  const byName = new Map<string, RegisteredTool>();
  for (const { tool } of collectToolCatalog())
    if (!byName.has(tool.name)) byName.set(tool.name, tool);
  tools = [...byName.values()];
  names = new Set(byName.keys());
});

afterAll(() => Logger.overrideLogger(undefined as never));

describe('tool sheets', () => {
  it('reads the whole catalog', () => {
    expect(tools.length).toBeGreaterThan(400);
  });

  it.each([
    ['for what a person says it is used', /Úsal[ao]\b/],
    ['when not to use it', /No l[ao] uses\b/],
    ['what it needs first', /Requiere|No tiene requisitos/],
    ['what it returns', /Devuelve/],
  ])('every sheet says %s', (_what, pattern) => {
    expect(failing((tool) => !pattern.test(tool.description))).toEqual([]);
  });

  it('the first lines, all that search_tools shows, already say when to use it', () => {
    expect(
      failing((tool) => !/Úsal[ao]\b/.test(tool.description.slice(0, 240))),
    ).toEqual([]);
  });

  it('no sheet carries internal codes or jargon', () => {
    expect(
      failing((tool) => {
        const text = sheetText(tool);
        const codes = text.match(INTERNAL_CODE) ?? [];
        return (
          codes.some((code) => !PUBLIC_CODES.has(code)) ||
          INTERNAL_WORD.test(tool.description)
        );
      }),
    ).toEqual([]);
  });

  it('«No la uses para…» only points to tools that exist', () => {
    // A pointer may also be a field or an option, of this tool or of another.
    const fields = JSON.stringify(tools.map((tool) => tool.parameters ?? {}));
    const wrong = tools.flatMap((tool) => {
      const limits =
        tool.description.match(/No l[ao] uses.*?\.(?=\s|$)/s)?.[0] ?? '';
      return (limits.match(TOOL_NAME) ?? [])
        .filter((name) => !names.has(name) && !fields.includes(`"${name}"`))
        .map((name) => `${tool.name} → ${name}`);
    });
    expect(wrong).toEqual([]);
  });

  it('every way out of an error names a tool that exists', () => {
    // «get_cash_session_status (view=open_session)» also names an option.
    const fields = JSON.stringify(tools.map((tool) => tool.parameters ?? {}));
    const wrong = Object.entries({
      ...TOOL_ERROR_NEXT_STEPS,
      ...DOMAIN_NEXT_STEPS,
    }).flatMap(([key, step]) =>
      (step.match(TOOL_NAME) ?? [])
        .filter((name) => !names.has(name) && !fields.includes(`"${name}"`))
        .map((name) => `${key} → ${name}`),
    );
    expect(wrong).toEqual([]);
  });

  it('the most used ones show an example', () => {
    expect(NEED_EXAMPLE.filter((name) => !names.has(name))).toEqual([]);
    expect(
      failing(
        (tool) =>
          NEED_EXAMPLE.includes(tool.name) && !/Ejemplo/.test(tool.description),
      ),
    ).toEqual([]);
  });

  it('a note that hands a file over names the arguments vex_render_file takes', () => {
    const accepted = Object.keys(
      tools.find((tool) => tool.name === 'vex_render_file')!.parameters
        .properties,
    );
    const dir = join(__dirname, 'domains');
    const notes = readdirSync(dir)
      .filter((file) => /\.tools\.ts$/.test(file))
      .flatMap((file) =>
        [
          ...readFileSync(join(dir, file), 'utf8').matchAll(
            /vex_render_file pasando (\w+) y (\w+)/g,
          ),
        ].map(([, first, second]) => ({ file, args: [first, second] })),
      );
    expect(new Set(notes.map((note) => note.file)).size).toBeGreaterThanOrEqual(6);
    expect(
      notes.filter((note) => note.args.some((arg) => !accepted.includes(arg))),
    ).toEqual([]);
  });

  it('no two sheets are nearly the same', () => {
    const words = tools.map((tool) => ({
      name: tool.name,
      words: new Set(
        tool.description.toLowerCase().match(/[\p{L}_]{4,}/gu) ?? [],
      ),
    }));
    const alike: string[] = [];
    words.forEach((a, i) =>
      words.slice(i + 1).forEach((b) => {
        let shared = 0;
        a.words.forEach((word) => b.words.has(word) && shared++);
        const likeness = shared / (a.words.size + b.words.size - shared);
        const twins = KNOWN_ALIKE.some(
          (pair) => pair.test(a.name) && pair.test(b.name),
        );
        if (likeness > MAX_LIKENESS && !twins)
          alike.push(`${a.name} ≈ ${b.name} (${likeness.toFixed(2)})`);
      }),
    );
    expect(alike).toEqual([]);
  });

  it('the catalog does not grow more than 2 % without saying so', () => {
    const weight = tools.reduce((n, tool) => n + sheetText(tool).length, 0);
    expect(weight).toBeLessThanOrEqual(
      Math.floor(CATALOG_WEIGHT_BASE * (1 + MAX_GROWTH)),
    );
  });
});

describe('searchableDescription', () => {
  it('keeps what the tool is for and leaves out its limits', () => {
    expect(
      searchableDescription(
        'Cierra la caja. Úsala para «cierra mi caja». No la uses para egresos (record_cash_movement). Requiere una caja abierta. Devuelve la diferencia.',
      ),
    ).toBe(
      'Cierra la caja. Úsala para «cierra mi caja». Devuelve la diferencia.',
    );
  });

  it('leaves out «No tiene requisitos» and keeps a sheet without sections whole', () => {
    expect(searchableDescription('Lista cajas. No tiene requisitos.')).toBe(
      'Lista cajas.',
    );
    expect(searchableDescription('Lista las cajas de la tienda.')).toBe(
      'Lista las cajas de la tienda.',
    );
  });
});
