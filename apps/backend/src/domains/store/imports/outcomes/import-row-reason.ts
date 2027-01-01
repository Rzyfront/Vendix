import type { FieldSpec, FieldSpecType, ImportRowIssue } from '../contracts/imports-contract';
import {
  VIRTUAL_REF_PREFIX,
  compileLayout,
  entryRef,
  layoutRow,
  readColumnMap,
  readLayoutOps,
  readRaw,
  writtenTexts,
} from '../staging/staging-layout';
import { importRowFixText, importRowIssueText } from './import-row-outcomes.labels';

/**
 * Why ONE row did not load, for the person who has to fix it (u5-54): its
 * column, what the file says there and what to do. Built from the staging each
 * time it is asked for: no value of the file is stored with the result (D15).
 */

/** An issue as the staging keeps it; `stage: 'apply'` is one of the load. */
type StagedIssue = Partial<ImportRowIssue> & { stage?: string };

export interface StagedRowOfReason {
  row_ref: string;
  raw: unknown;
  data: unknown;
  errors: unknown;
}

export interface TableOfReason {
  column_map: unknown;
  layout_ops: unknown;
}

const VALUE_MAX_CHARS = 80;

const WRONG_TYPE: Partial<Record<FieldSpecType, readonly [what: string, fix: string]>> = {
  number: ['No es un número.', 'Escribe solo el número, sin letras.'],
  money: ['No es un valor en dinero.', 'Escribe solo el número, sin letras: 12000.'],
  percent: ['No es un porcentaje.', 'Escribe solo el número: 19.'],
  integer: ['No es un número entero.', 'Escribe un número sin decimales ni letras.'],
  boolean: ['No es «sí» ni «no».', 'Escribe «sí» o «no».'],
  date: ['No es una fecha que se entienda.', 'Escríbela como año-mes-día: 2026-01-31.'],
  email: ['No es un correo.', 'Escríbelo completo: nombre@correo.com.'],
  phone: ['No es un teléfono.', 'Escribe solo sus números.'],
  document: ['No es un documento.', 'Escribe solo su número.'],
};

/** The column a code is about, when the module did not say it. */
const COLUMN_OF_CODE: Readonly<Record<string, string>> = {
  barcode_in_use: 'barcode',
  email_in_use: 'email',
  sku_repeated_in_file: 'sku',
  customer_exists: 'document_number',
  document_repeated_in_file: 'document_number',
  tax_id_other_supplier: 'tax_id',
  tax_id_repeated_in_file: 'tax_id',
};
/** It only says that Revisar had marked the row: what it marked is the reason. */
const POINTS_TO_REVIEW = 'invalid_row';
/** Codes that say nothing of what happened: the module that saves explains it in its message. */
const GENERAL_CODES: ReadonlySet<string> = new Set(['writer_rejected', 'writer_failed', 'IMPORT_ROW_INVALID', 'invalid', 'not_found', 'reference_missing']);
const MESSAGE_MAX_CHARS = 400;
/** Of a program, not for a person: «Failed to create row», «Invalid `prisma.products.create()` invocation», «base_price». */
const INTERNAL_TEXT =
  /[\n`{}<>=]|\b(?!https?:)\w+:\/\/|\b\d{1,3}(\.\d{1,3}){3}\b|\w_\w|\b\w+\(\)|\berror interno\b|\bclave duplicada\b|\bparametros?\b|\b(json|uuid|payload|tenant|token|enum)\b|\bhas no\b|\b(prisma|constraint|exception|stack|timeout|undefined|null|the|is|are|was|of|for|to|in|with|not|and|or|failed|cannot|must|found|missing|invalid|unknown|required)\b/i;
/** The same, as a program writes them: with a capital inside the message («La marca Default») they are a name of the file. */
const INTERNAL_WORD = /\b(valid|empty|file|data|record|default|provider|provided|returned|available|configured|servidor|store|schema|request|query|string|boolean|array|object)\b|\b[Ee]l Servidor\b|^(Valid|Empty|File|Data|Record|Default|Provider|Servidor|Store|Schema|Request|Query|String|Boolean|Array|Object)\b/;
/** «productType», «quantity»: the name of a field, as a program writes it. In small letters only: «Price» may be a brand. */
const FIELD_NAME = /\b[a-z]{2,}[A-Z]\w*|\b(action|kind|type|state|status|key|filter|cursor|token|value|name|field|price|description|quantity|amount|date|code|phone|address)\b/;
/** «ECONNREFUSED», «ETIMEDOUT»: in capitals only, or it would be «empleado» and «existencias». */
const ERROR_NAME = /\bE(CONN|TIMEDOUT|HOST|NET|PIPE|ADDR|AI_|NOTFOUND|NOENT|ACCES|PROTO|SOCKET|CANCELED)[A-Z_]*\b/;
const SPANISH = /(^|[\s(])(el|la|los|las|un|una|de|del|que|ya|es|en|se|con|para|por|sin|no|su|esta?|ese|esa|deben?|mayor|menor|insuficiente|obligatori[oa]|(in)?v[aá]lid[oa]s?|incorrect[oa]s?|duplicad[oa]s?|repetid[oa]s?)(?=[\s,.:;)]|$)/i;

/** Data of the file a message names without quotes, by its shape: a mail, the code after «SKU», the number after «documento». */
const UNQUOTED_DATA: readonly RegExp[] = [
  /(?<![\w./:@+-])[\w.+-]+@[a-z\d-]+(\.[a-z\d-]+)*\.[a-z]{2,}(?![\w:/])/gi,
  // «CAF_01», not «TAX_ID», «productType», «fk_products_1» nor «products_sku_1»: those are names of a program.
  /(?<=\b(?:SKU|sku|[Rr]eferencia|[Cc][oó]digo de barras)(?: de la variante| del producto)?(?: (?:repetid|duplicad)[oa])?:? )(?:(?!(?:fk|uq|uk|pk|idx|ix|FK|UQ|UK|PK|IDX|IX)_|[a-z]+_[a-z]+_)(?=[\w-]*\d)\w[\w-]*|[A-Z][A-Za-z-]*(?!\w))/g,
  /(?<=\b(?:documento|c[eé]dula|nit|identificaci[oó]n|c\.?c\.?)(?: n[uú]mero| no\.?)?:? )\d{1,3}(\.\d{3}){3}(?![\d.:])/gi,
  // «La marca adiDas», not «La marca brandId»; «El producto Servidor HP», not «El Servidor no responde».
  /(?<=\b[Mm]arca )(?!\w*(?:Ids?|Type|Name|Key|Code|Slug|Status)\b)[a-z]+[A-Z][A-Za-z]*(?!\w)/g,
  /(?<=\b(?:[Pp]roducto|[Aa]rt[ií]culo|[Ss]ervicio|[Mm]arca|[Cc]ategor[ií]a) )Servidor\b/g,
];
/** «1.090.000.900» is a document or an amount: no address has a part over 255 or that starts with zero. */
const withoutBigNumbers = (text: string): string =>
  text.replace(/\b\d{1,3}(\.\d{3}){3}\b(?!:\d)/g, (number) => (number.split('.').some((part) => Number(part) > 255 || /^0\d/.test(part)) ? ' ' : number));

/** The message of a failed load when it is written for the person; what it quotes from the file does not count to tell. */
function personText(message: unknown): string | null {
  if (typeof message !== 'string') return null;
  const unquoted = message.replace(/«[^»]*»|"[^"\n]*"|“[^”\n]*”/g, ' ');
  const own = withoutBigNumbers(UNQUOTED_DATA.reduce((text, data) => text.replace(data, ' '), unquoted)).trim();
  // Without its accents: «país» does not end in «s» nor «encontró» in «encontr».
  const bare = own.normalize('NFD').replace(/\p{M}/gu, '');
  const internal = INTERNAL_TEXT.test(bare) || INTERNAL_WORD.test(bare) || FIELD_NAME.test(bare) || ERROR_NAME.test(bare);
  return message.length <= MESSAGE_MAX_CHARS && SPANISH.test(own) && !internal ? sentence(message) : null;
}
/** The text already says what to do: an order that opens a clause («…: corrígelo»), not «lo usa otro producto». */
export const SAYS_WHAT_TO_DO =
  /(^|[.;:,] | o | y )(corr[ií]ge|escr[ií]be|elige|cambia|agr[eé]ga|cr[eé]a|act[ií]va|deja|divide|usa|vuelve|rev[ií]sa)(l[oae]s?)?(?![a-záéíóúñ])/i;

const issuesOf = (errors: unknown): StagedIssue[] =>
  (Array.isArray(errors) ? errors : []).filter((issue): issue is StagedIssue => !!issue && typeof issue === 'object');

/** The issue the result of the row is about; the one that names its column, when the load only pointed to it. */
function issueOf(errors: unknown, code: string | null, outcome: 'error' | 'excluded'): StagedIssue | undefined {
  const all = issuesOf(errors);
  const same = all.filter((issue) => issue.code === code).at(-1);
  if (outcome === 'excluded') return same;
  const failed = all.filter((issue) => issue.severity !== 'warning');
  if (same && code !== POINTS_TO_REVIEW) return same;
  return failed.filter((issue) => issue.field && issue.code !== POINTS_TO_REVIEW).at(-1) ?? same ?? failed.at(-1);
}

/** The other columns with something wrong: said at once, not one per attempt. */
const othersToFix = (errors: unknown, field: string): string[] => [
  ...new Set(issuesOf(errors).flatMap((issue) => (issue.severity !== 'warning' && issue.stage !== 'apply' && issue.field && issue.field !== field ? [issue.field] : []))),
];

const shortened = (value: string): string => (value.length > VALUE_MAX_CHARS ? `${value.slice(0, VALUE_MAX_CHARS - 1).trimEnd()}…` : value);
const sentence = (text: string): string => (/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** Header of the column in the file, and the cell as the person wrote it. */
function cellOf(row: StagedRowOfReason, table: TableOfReason, field: string): { header: string | null; value: string } {
  const layout = compileLayout(readLayoutOps(table.layout_ops));
  const entry = readColumnMap(table.column_map).find((column) => column.field === field);
  const ref = entry ? entryRef(entry) : `${VIRTUAL_REF_PREFIX}${field}`;
  const raw = readRaw(row.raw);
  const read = ref ? layoutRow(row.row_ref, raw, layout)?.[ref] : undefined;
  const data = (row.data ?? {}) as Record<string, unknown>;
  const value = (ref ? writtenTexts(raw, layout)[ref] : undefined) ?? read ?? data[field];
  return {
    header: entry?.header ? String(entry.header) : null,
    value: value === null || value === undefined || typeof value === 'object' ? '' : String(value).trim(),
  };
}

/**
 * What is wrong and what to do. The words of a module count when it checked
 * the row; the ones of a failed load may be internal, so they count when its
 * code explains nothing and they are written for a person ({@link personText}).
 */
function explained(issue: StagedIssue, spec: FieldSpec | undefined): string {
  const code = issue.code ?? '';
  const fix = importRowFixText(code, !!issue.field);
  if (code === 'invalid_type' && spec && WRONG_TYPE[spec.type]) return WRONG_TYPE[spec.type]!.join(' ');
  if (code === 'invalid_enum' && spec?.enum_values?.length) return `No es una de las opciones permitidas. Escribe una de estas: ${spec.enum_values.join(', ')}.`;
  if (code === 'too_long' && spec?.max_length) return `Admite máximo ${spec.max_length} caracteres. Escríbelo más corto.`;
  if (code === 'required') return `Es obligatorio y está vacío. ${fix}`;
  const text = importRowIssueText(code);
  const message = issue.stage !== 'apply' ? issue.message && sentence(issue.message) : (!text || GENERAL_CODES.has(code)) && personText(issue.message);
  const said = message || (text ?? 'No se pudo guardar.');
  const todo = issue.suggestion ? sentence(issue.suggestion) : fix;
  return SAYS_WHAT_TO_DO.test(said) ? said : `${said} ${todo}`.trim();
}

/** `null` when the staging does not say it: the text of its code is left. */
export function importRowReason(
  row: StagedRowOfReason,
  table: TableOfReason,
  fields: readonly FieldSpec[],
  result: { outcome: 'error' | 'excluded'; code: string | null },
): string | null {
  const issue = issueOf(row.errors, result.code, result.outcome);
  if (!issue) return null;
  const guessed = COLUMN_OF_CODE[issue.code ?? ''];
  const field = issue.field ?? (fields.some((f) => f.key === guessed) ? guessed : undefined);
  const spec = fields.find((f) => f.key === field);
  const text = explained(issue, spec);
  if (!field) return text;
  const nameOf = (key: string) => cellOf(row, table, key).header ?? fields.find((f) => f.key === key)?.label;
  const { value } = cellOf(row, table, field);
  const column = nameOf(field);
  if (!column) return text;
  const more = result.outcome === 'error' ? othersToFix(row.errors, field).flatMap((key) => nameOf(key) ?? []) : [];
  const rest = more.length ? ` También hay que corregir ${more.map((name) => `«${name}»`).join(', ')}.` : '';
  if (!value) return issue.code === 'required' ? `«${column}»: ${text}${rest}` : `«${column}» está vacío. ${text}${rest}`;
  return `«${column}» dice «${shortened(value)}». ${text}${rest}`;
}
