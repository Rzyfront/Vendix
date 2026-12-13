/**
 * QUI-1199 (S7, D11) · Finds the variables of a template that do not exist.
 *
 * One rule per engine, mirroring what each renderer accepts:
 *  - print: `PrintTemplateCompilerService` tags (`{{path}}`, `{{{path}}}`,
 *    `{{money path}}`, `{{#if path}}`, `{{#each list}}`), with row fields
 *    valid only inside the `{{#each}}` of their list;
 *  - email: `{{group.field}}` or `{{group.field|alternativo}}` of the email
 *    catalog (`renderEmailTemplateText`);
 *  - WhatsApp: the business data bound to each parameter.
 *
 * A template saved before with an unknown variable keeps rendering as before
 * (D11); these checks only run when it is saved again.
 */
import { Logger } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { normalizeWaBindingToken } from '../../customers/crm/templates/whatsapp-templates';
import {
  buildEmailVariableCatalog,
  buildWhatsappVariableCatalog,
  catalogKeys,
  type MessageVariableScope,
} from './message-variables.catalog';
import { PRINT_FORMAT_DATA_PREFIX } from './print-variables.catalog';
import type {
  TemplateTextField,
  TemplateVariableCatalog,
  TemplateVariableChannel,
  TemplateVariableIssue,
} from './template-variables.types';

const logger = new Logger('TemplateVariables');

const TAG = /\{\{(\{?)([^{}]*)\}?\}\}/g;
const PATH = /^[@a-zA-Z0-9_.]+$/;
const HELPER = /^(money|date|upper|lower|raw)\s+(\S+)$/;
/**
 * Paths that hold HTML-safe content by design (the system builds it: it is not
 * typed by a customer), the only ones `{{{path}}}` and `{{raw path}}` accept
 * (D96). Any other path would print unescaped data.
 */
export const SAFE_HTML_PRINT_PATHS: ReadonlySet<string> = new Set(['fiscal.qr_code_png_base64']);

export function unescapedVariableMessage(key: string): string {
  return `La variable «${key}» no se puede imprimir sin escapar: escríbela como {{${key}}}.`;
}

const ROW_SELF = new Set(['this', 'item', '@index', '@number']);

const CHANNEL_NOUN: Record<TemplateVariableChannel, string> = {
  print: 'este formato',
  email: 'las plantillas de correo',
  whatsapp: 'las plantillas de WhatsApp',
};

export const NESTED_EACH_MESSAGE =
  'No se puede poner un bloque {{#each}} dentro de otro {{#each}}: al imprimir no se anidan. Usa un solo bloque por lista.';
export const NESTED_IF_MESSAGE =
  'No se puede poner un bloque {{#if}} dentro de otro {{#if}}: al imprimir no se anidan. Usa condiciones separadas, una después de otra.';

export const IF_ROW_COUNTER_MESSAGE = (key: string) =>
  `«${key}» no se puede usar como condición de {{#if}}: solo sirve para imprimir el número de la fila, como {{${key}}}.`;

export function unknownVariableMessage(channel: TemplateVariableChannel, key: string): string {
  return `La variable «${key}» no existe para ${CHANNEL_NOUN[channel]}.`;
}

/** True for an issue built with `unknownVariableMessage` (a variable not in the catalog). */
function isUnknownVariableIssue(item: TemplateVariableIssue): boolean {
  return /^La variable «[\s\S]*» no existe para /.test(item.message);
}

/**
 * Line starts of the text being validated, computed once per text and
 * searched in O(log n) per issue. Slicing the text up to each issue made a
 * 512 KB body full of `{{a}}` quadratic (seconds of blocked event loop).
 */
let lineStartsOf: { text: string; starts: number[] } | null = null;

function lineStarts(text: string): number[] {
  if (lineStartsOf?.text === text) return lineStartsOf.starts;
  const starts = [0];
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
  lineStartsOf = { text, starts };
  return starts;
}

function position(text: string, index: number): { line: number; column: number } {
  const starts = lineStarts(text);
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= index) low = middle;
    else high = middle - 1;
  }
  return { line: low + 1, column: index - starts[low] + 1 };
}

function issue(field: string, text: string, index: number, key: string, message: string): TemplateVariableIssue {
  return { key, field, index, ...position(text, index), message };
}

/** Print scope of a `{{#each}}` block: the fields of its rows, or open when unknown. */
interface PrintScope {
  fields: Set<string> | null;
}

interface PrintIndex {
  /** Roots of `custom_variables.<root>` the format's provider fills. */
  customRoots: Set<string>;
  values: Set<string>;
  lists: Set<string>;
  rows: Map<string, Set<string>>;
  /** Every parent path of a value or list (`custom_variables.credit`): a valid `{{#if}}`. */
  objects: Set<string>;
}

function indexPrintCatalog(catalog: TemplateVariableCatalog): PrintIndex {
  const values = new Set<string>();
  const lists = new Set<string>();
  const rows = new Map<string, Set<string>>();
  const customRoots = new Set<string>();
  const objects = new Set<string>();
  for (const variable of catalog.groups.flatMap((group) => group.variables)) {
    if (!variable.collection) {
      const parts = variable.key.split('.');
      for (let size = 1; size < parts.length; size++) objects.add(parts.slice(0, size).join('.'));
    }
    if (variable.key.startsWith(PRINT_FORMAT_DATA_PREFIX)) {
      customRoots.add(customRootOf(variable.key));
    }
    if (variable.collection) {
      const fields = rows.get(variable.collection) ?? new Set<string>();
      fields.add(variable.key);
      rows.set(variable.collection, fields);
    } else if (variable.kind === 'list') {
      lists.add(variable.key);
    } else {
      values.add(variable.key);
    }
  }
  return { customRoots, values, lists, rows, objects };
}

/** `custom_variables.stops[0].x` and `custom_variables.stops.length` -> `stops`. */
function customRootOf(path: string): string {
  return path.slice(PRINT_FORMAT_DATA_PREFIX.length).split(/[.[]/)[0];
}

/**
 * Roots of `custom_variables` whose inner paths are not catalogued one by one:
 * the cash close report is an aggregate its own section draws (D140), so a
 * path below it is accepted as before. Every other root is checked whole:
 * `custom_variables.refunds.totals.typo` prints empty and is marked.
 */
const OPEN_CUSTOM_ROOTS: ReadonlySet<string> = new Set(['cash_report']);

function isGlobalPrintPath(index: PrintIndex, path: string): boolean {
  if (index.values.has(path) || index.lists.has(path)) return true;
  if (path.startsWith(PRINT_FORMAT_DATA_PREFIX) && path.length > PRINT_FORMAT_DATA_PREFIX.length) {
    const root = customRootOf(path);
    if (OPEN_CUSTOM_ROOTS.has(root) && index.customRoots.has(root)) return true;
  }
  const lengthOf = /^(.+)\.length$/.exec(path);
  return Boolean(lengthOf && index.lists.has(lengthOf[1]));
}

/**
 * An object of the data that holds catalog variables (`custom_variables.credit`,
 * `custom_variables.credit.last_payment`): it is a valid `{{#if}}` condition
 * (does the ticket carry it?) but prints nothing useful as a value.
 */
function isObjectNode(index: PrintIndex, path: string): boolean {
  return index.objects.has(path);
}

function isPrintPathInScope(index: PrintIndex, scopes: PrintScope[], path: string): boolean {
  if (isGlobalPrintPath(index, path)) return true;
  const scope = scopes[scopes.length - 1];
  if (!scope) return false;
  if (!scope.fields) return true;
  if (ROW_SELF.has(path)) return true;
  const bare = path.replace(/^(this|item)\./, '');
  return scope.fields.has(bare.split('.')[0]);
}

/** Opens the scope of `{{#each list}}`: known row fields or open for an unknown list. */
function eachScope(index: PrintIndex, scopes: PrintScope[], list: string): PrintScope {
  // A list with catalogued rows accepts only those fields; a provider
  // list without them (inside the open cash report) and the nested lists of a
  // row (`modifiers`, `addons`) render whatever their rows carry.
  const known = index.rows.get(list);
  if (known) return { fields: known };
  if (list.startsWith(PRINT_FORMAT_DATA_PREFIX)) return { fields: null };
  return { fields: scopes.length ? null : new Set() };
}

export function unclosedBlockMessage(kind: 'if' | 'each', tag: string): string {
  return `El bloque «${tag}» no está cerrado: agrega {{/${kind}}} donde termina.`;
}

export const STRAY_ELSE_MESSAGE =
  'Sobra un {{else}}: solo puede ir una vez dentro de un {{#if}} abierto (en una lista {{#each}} no tiene efecto).';

export function strayCloseMessage(kind: 'if' | 'each'): string {
  return `Sobra un {{/${kind}}}: no hay un {{#${kind}}} abierto que cierre.`;
}

export const UNTERMINATED_TAG_MESSAGE = 'Hay una etiqueta «{{» sin cerrar: termínala con }}.';

/** `{{` that no tag closes (between two tags or after the last one): printing rejects it. */
function reportUnterminatedTags(
  field: string,
  text: string,
  from: number,
  to: number,
  issues: TemplateVariableIssue[],
): void {
  const at = text.slice(from, to).indexOf('{{');
  if (at === -1) return;
  const start = from + at;
  issues.push(issue(field, text, start, text.slice(start, Math.min(to, start + 20)), UNTERMINATED_TAG_MESSAGE));
}

/** Invalid variables of one print text (`custom_template`, a section's `custom_content`). */
export function findInvalidPrintVariables(
  catalog: TemplateVariableCatalog,
  field: string,
  text: string | null | undefined,
): TemplateVariableIssue[] {
  if (!text) return [];
  const index = indexPrintCatalog(catalog);
  const issues: TemplateVariableIssue[] = [];
  const scopes: PrintScope[] = [];
  // The compiler resolves blocks with non-greedy regexes: `{{#each}}` inside
  // `{{#each}}` and `{{#if}}` inside `{{#if}}` do not nest. An `{{#if}}` inside an
  // `{{#each}}` (or the other way round) is supported.
  // Every block must be closed in order, as `validateSyntax` demands at
  // print time: what saves here always compiles.
  const blocks: { kind: 'if' | 'each'; at: number; tag: string; hasElse?: boolean }[] = [];
  let openEach = 0;
  const ifOpenInCurrentEach = (): boolean => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i].kind === 'each') return false;
      if (blocks[i].kind === 'if') return true;
    }
    return false;
  };
  const unclosed = (block: { kind: 'if' | 'each'; at: number; tag: string }) =>
    issues.push(issue(field, text, block.at, block.tag, unclosedBlockMessage(block.kind, block.tag)));
  const check = (path: string, at: number): boolean => {
    if (PATH.test(path) && isPrintPathInScope(index, scopes, path)) return true;
    issues.push(issue(field, text, at, path, unknownVariableMessage('print', path)));
    return false;
  };

  let cursor = 0;
  for (const match of text.matchAll(TAG)) {
    const at = match.index ?? 0;
    reportUnterminatedTags(field, text, cursor, at, issues);
    cursor = at + match[0].length;
    const triple = match[1] === '{';
    const body = match[2].trim();
    if (triple) {
      if (check(body, at) && !SAFE_HTML_PRINT_PATHS.has(body)) issues.push(issue(field, text, at, body, unescapedVariableMessage(body)));
      continue;
    }
    if (body === 'else') {
      // The compiler reads `{{else}}` only as the one branch of an `{{#if}}`;
      // anywhere else it prints as an empty variable (`{{#each}}…{{else}}` would
      // print the fallback after every row).
      const open = blocks[blocks.length - 1];
      if (open?.kind === 'if' && !open.hasElse) open.hasElse = true;
      else issues.push(issue(field, text, at, match[0], STRAY_ELSE_MESSAGE));
      continue;
    }
    if (body === '/if') {
      if (blocks[blocks.length - 1]?.kind === 'if') blocks.pop();
      else issues.push(issue(field, text, at, match[0], strayCloseMessage('if')));
      continue;
    }
    if (body === '/each') {
      if (openEach === 0) {
        issues.push(issue(field, text, at, match[0], strayCloseMessage('each')));
        continue;
      }
      // An `{{#if}}` still open inside the list closes with it in the compiler's
      // eyes: report it so the person closes it where they meant to.
      while (blocks[blocks.length - 1].kind === 'if') unclosed(blocks.pop()!);
      blocks.pop();
      scopes.pop();
      openEach--;
      continue;
    }
    const each = /^#each\s+(\S+)$/.exec(body);
    if (each) {
      const list = each[1];
      if (scopes.length > 0) {
        issues.push(issue(field, text, at, match[0], NESTED_EACH_MESSAGE));
      }
      const valid = PATH.test(list) && isPrintPathInScope(index, scopes, list);
      if (!valid) issues.push(issue(field, text, at, list, unknownVariableMessage('print', list)));
      scopes.push(eachScope(index, scopes, list));
      blocks.push({ kind: 'each', at, tag: match[0] });
      openEach++;
      continue;
    }
    // `(?:!\s*)?`, not `!?\s*`: the spaces after `#if` must not be readable two
    // ways, or a blank condition costs O(n^2) (QUI-1199).
    const condition = /^#if\s+(?:!\s*)?(\S+)$/.exec(body);
    if (condition) {
      if (ifOpenInCurrentEach()) {
        issues.push(issue(field, text, at, match[0], NESTED_IF_MESSAGE));
      }
      blocks.push({ kind: 'if', at, tag: match[0] });
      // The compiler's `{{#if}}` reads data paths only; `@index` and
      // `@number` print as text but are not conditions (it would print the tag).
      if (condition[1].startsWith('@')) {
        issues.push(issue(field, text, at, condition[1], IF_ROW_COUNTER_MESSAGE(condition[1])));
      } else if (!(scopes.length === 0 && isObjectNode(index, condition[1]))) {
        check(condition[1], at);
      }
      continue;
    }
    const helper = HELPER.exec(body);
    if (helper) {
      if (check(helper[2], at) && helper[1] === 'raw' && !SAFE_HTML_PRINT_PATHS.has(helper[2])) {
        issues.push(issue(field, text, at, helper[2], unescapedVariableMessage(helper[2])));
      }
      continue;
    }
    if (PATH.test(body)) {
      check(body, at);
      continue;
    }
    issues.push(
      issue(field, text, at, match[0], `La etiqueta «${match[0]}» no es una variable válida: escribe {{ruta}} con una variable del catálogo.`),
    );
  }
  reportUnterminatedTags(field, text, cursor, text.length, issues);
  blocks.forEach(unclosed);
  return issues;
}

/** Invalid variables of a print definition: its `custom_template` and each section's `custom_content`. */
export function findInvalidPrintDefinitionVariables(
  catalog: TemplateVariableCatalog,
  definition: Record<string, unknown> | null | undefined,
): TemplateVariableIssue[] {
  if (!definition || typeof definition !== 'object') return [];
  const issues = findInvalidPrintVariables(
    catalog,
    'custom_template',
    typeof definition.custom_template === 'string' ? definition.custom_template : null,
  );
  const sections = Array.isArray(definition.sections) ? definition.sections : [];
  sections.forEach((section: unknown, position) => {
    const content = (section as Record<string, unknown> | null)?.custom_content;
    if (typeof content === 'string') {
      issues.push(...findInvalidPrintVariables(catalog, `sections[${position}].custom_content`, content));
    }
  });
  return issues;
}

/**
 * Same pattern as `renderEmailTemplateText` (`{{key}}` or `{{key|alternativo}}`).
 * Sticky: it matches at `lastIndex` without copying the rest of the text.
 */
const EMAIL_VARIABLE = /\{\{\s*([a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*)\s*(?:\|[^{}]*)?\}\}/iy;

/**
 * A variable of the catalog that the use does not fill (an `order.*`
 * in a booking reminder) would always send its fallback text.
 */
export function outOfScopeVariableMessage(key: string): string {
  return `La variable «${key}» no se llena en este uso: al enviarse saldría su texto alternativo. Usa una variable de los grupos del panel.`;
}

/**
 * Problem of a message variable, or '': unknown to the channel, or outside the
 * use (`scope`). `shown` is how the person wrote it (WhatsApp's legacy form).
 */
function messageKeyProblem(
  channel: 'email' | 'whatsapp',
  key: string,
  keys: Set<string>,
  scoped: Set<string> | null,
  shown = key,
): string {
  if (!keys.has(key)) return unknownVariableMessage(channel, shown);
  if (scoped && !scoped.has(key)) return outOfScopeVariableMessage(shown);
  return '';
}

/**
 * Invalid variables of email texts (subject, HTML, plain text). With the use
 * (`scope`) known, a variable that use never fills is reported too.
 */
export function findInvalidEmailVariables(
  fields: TemplateTextField[],
  scope?: MessageVariableScope,
): TemplateVariableIssue[] {
  const keys = catalogKeys(buildEmailVariableCatalog());
  const scoped = scope ? catalogKeys(buildEmailVariableCatalog(scope)) : null;
  const issues: TemplateVariableIssue[] = [];
  for (const { field, text } of fields) {
    if (!text) continue;
    let from = text.indexOf('{{');
    // The next `}}` only moves forward: found once, reused until passed.
    let close = -2;
    while (from !== -1) {
      EMAIL_VARIABLE.lastIndex = from;
      const match = EMAIL_VARIABLE.exec(text);
      if (!match) {
        if (close !== -1 && close < from) close = text.indexOf('}}', from);
        const tag = text.slice(from, close === -1 ? from + 20 : close + 2);
        issues.push(
          issue(field, text, from, tag, `La etiqueta «${tag}» está mal escrita: usa {{grupo.dato}} o {{grupo.dato|texto alternativo}}.`),
        );
        from = text.indexOf('{{', from + 2);
        continue;
      }
      const key = match[1].toLowerCase();
      const problem = messageKeyProblem('email', key, keys, scoped);
      if (problem) issues.push(issue(field, text, from, key, problem));
      from = text.indexOf('{{', from + match[0].length);
    }
  }
  return issues;
}

/**
 * Business data bound to WhatsApp parameters that is not in the catalog.
 * `''` (fixed text) and the legacy `{first_name}` style stay valid.
 */
export function findInvalidWhatsappBindings(
  tokens: { field: string; token: string }[],
  scope?: MessageVariableScope,
): TemplateVariableIssue[] {
  const keys = catalogKeys(buildWhatsappVariableCatalog());
  const scoped = scope ? catalogKeys(buildWhatsappVariableCatalog(scope)) : null;
  return tokens
    .filter(({ token }) => token !== '')
    .map(({ field, token }) => ({
      field,
      token,
      problem: messageKeyProblem('whatsapp', normalizeWaBindingToken(token), keys, scoped, token),
    }))
    .filter(({ problem }) => problem !== '')
    .map(({ field, token, problem }) => ({ key: token, field, index: 0, line: 1, column: 1, message: problem }));
}

/**
 * Marks as `legacy` every issue that the saved content (the baseline)
 * already had: same variable and same problem. Only new issues may block a save.
 */
export function markLegacyIssues(
  issues: TemplateVariableIssue[],
  baseline: TemplateVariableIssue[],
): TemplateVariableIssue[] {
  if (!baseline.length) return issues;
  const known = new Set(baseline.map((item) => `${item.key}\u0000${item.message}`));
  return issues.map((item) => (known.has(`${item.key}\u0000${item.message}`) ? { ...item, legacy: true } : item));
}

/**
 * Most issues one answer carries. A text full of broken tags would
 * otherwise return hundreds of thousands of them; `issues_total` tells how
 * many there are, and the person fixes the first ones and validates again.
 */
export const MAX_REPORTED_ISSUES = 50;

/** Variables named in the 422 message; the rest is «y N más». */
const MAX_NAMED_KEYS = 10;

/** The first `MAX_REPORTED_ISSUES`, blocking ones first, and how many there were. */
export function capIssues(issues: TemplateVariableIssue[]): { issues: TemplateVariableIssue[]; issues_total: number } {
  if (issues.length <= MAX_REPORTED_ISSUES) return { issues, issues_total: issues.length };
  const ordered = [...issues.filter((item) => !item.legacy), ...issues.filter((item) => item.legacy)];
  return { issues: ordered.slice(0, MAX_REPORTED_ISSUES), issues_total: issues.length };
}

function namedKeys(keys: string[]): string {
  if (keys.length <= MAX_NAMED_KEYS) return keys.join(', ');
  return `${keys.slice(0, MAX_NAMED_KEYS).join(', ')} y ${keys.length - MAX_NAMED_KEYS} más`;
}

/**
 * 422 `TEMPLATE_VARIABLE_INVALID_001` with the list (capped) when
 * anything NEW is invalid. Legacy issues (already in the saved content)
 * are only logged.
 */
export function assertTemplateVariablesValid(allIssues: TemplateVariableIssue[]): void {
  const legacy = allIssues.filter((item) => item.legacy);
  if (legacy.length) {
    logger.warn(`Saving with ${legacy.length} legacy invalid variable(s): ${namedKeys([...new Set(legacy.map((item) => item.key))])}`);
  }
  const issues = allIssues.filter((item) => !item.legacy);
  if (!issues.length) return;
  const keys = [...new Set(issues.map((item) => item.key))];
  let message: string;
  if (issues.length === 1) {
    message = issues[0].message;
  } else if (issues.every(isUnknownVariableIssue)) {
    message = `Hay ${keys.length === 1 ? 'una variable que no existe' : `${keys.length} variables que no existen`}: ${namedKeys(keys)}. Corrígelas antes de guardar.`;
  } else {
    // Unclosed blocks, stray tags… are not "variables that do not exist".
    message = `Hay ${issues.length} problemas en las variables. El primero: ${issues[0].message} Corrígelos antes de guardar.`;
  }
  throw new VendixHttpException(ErrorCodes.TEMPLATE_VARIABLE_INVALID_001, message, capIssues(issues));
}
