import { detectImportFile, type DetectedImportFile } from '@common/ai-ingest/ingest-file.detector';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  IMPORT_ENABLED_SCOPE,
  IMPORT_TEXT_WITHOUT_COLUMNS_MESSAGE,
  importFileExtension,
  importFormatEnabled,
  importFormatOffMessage,
  importMovementEnabled,
  type ImportScopeRejection,
} from '../contracts/import-decisions';
import { importTargetEnabled } from '../contracts/imports-contract';

/**
 * The server side of the one gate of the importer (§16.1): every entry asks
 * here whether a format, a target, a movement, the AI or the undo is on in
 * this phase. The values live in the contract (`IMPORT_ENABLED_SCOPE`,
 * `IMPORT_DEFERRED_KINDS`); each refusal carries `details.reason`.
 */

const TARGET_OFF_MESSAGE = 'Se podrá cargar en la próxima versión. Tu archivo queda guardado.';
const MOVEMENT_OFF_MESSAGE =
  'Por ahora la importación solo crea registros nuevos; cambiar los que ya existen llega en una próxima versión.';
const AI_OFF_MESSAGE = 'La lectura con IA llega en una próxima versión. Sigue con las tablas de Excel o CSV.';
const VEX_OFF_MESSAGE = 'Todavía no se pueden traer archivos del chat de Vex. Descarga el archivo y súbelo aquí.';
const UNDO_OFF_MESSAGE = 'Deshacer una importación llega en una próxima versión.';

/** Text is read as a table whatever its extension says. */
const TEXT_TABLE_EXTENSIONS = ['csv', 'tsv', 'txt'] as const;
/** Extensions whose files only the AI reader understands. */
const AI_EXTENSIONS = ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'heic'] as const;

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-excel': 'xls',
  'text/csv': 'csv',
  'application/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'text/plain': 'txt',
};

/** Backups and databases of another system: never opened nor kept, alone or inside a ZIP (§18.1). */
const BACKUP_NAME = /\.(bak|sql|dbf|mdb)\s*$/i;
export const isImportBackupName = (fileName: string): boolean => BACKUP_NAME.test(fileName);
export const importBackupMessage = (fileName: string): string =>
  `«${fileName}» es una copia de seguridad o una base de datos y no la podemos abrir. Pide en tu otro sistema que la exporten a Excel o CSV y sube ese archivo.`;

export interface ImportFormatRefusal {
  reason: Extract<ImportScopeRejection, 'format_off' | 'text_without_columns'>;
  message: string;
}

const formatOff = (extension: string): ImportFormatRefusal => ({
  reason: 'format_off',
  message: importFormatOffMessage(extension),
});

/** What the announced name and type say: all there is before the bytes arrive. */
export function declaredFormatRefusal(fileName: string | undefined, mime: string): ImportFormatRefusal | null {
  // Whatever type it was announced with.
  if (fileName && isImportBackupName(fileName)) return { reason: 'format_off', message: importBackupMessage(fileName) };
  const type = mime.toLowerCase();
  // A PDF or a photo is one whatever its name says.
  const binary = type === 'application/pdf' ? 'pdf' : type.startsWith('image/') ? 'png' : null;
  if (binary && !importFormatEnabled(type === 'image/jpeg' ? 'jpg' : (type.split('/')[1] ?? binary))) return formatOff(binary);
  const extension = importFileExtension(fileName ?? '') || MIME_EXTENSIONS[type] || '';
  return importFormatEnabled(extension) ? null : formatOff(extension);
}

/** A cell that IS the name of a column («Nombre», «Precio de venta»), not a phrase that mentions one. */
const COLUMN_NAME =
  /^(nombres?|productos?|clientes?|proveedor(es)?|c[oó]digo|sku|ref(erencia)?|descripci[oó]n|precio|costo|cantidad|existencias?|stock|documento|nit|c[eé]dula|tel[eé]fono|celular|correo|email|direcci[oó]n|ciudad|categor[ií]a|marca|fecha|total|valor)( (del?|al?|la|el|los|las|completo|venta|compra|p[uú]blico|barras|unitario|producto|cliente|proveedor|electr[oó]nico|interno|principal|actual))*$/i;
/** How people write to somebody; no table is written like this. */
const CONVERSATION =
  /(^|[^\p{L}])(hola|gracias|saludos|buen[oa]s (d[ií]as|tardes|noches)|buenas|cordialmente|atentamente|por favor|porfa|necesito|quiero|quisiera|tengo|vendo|manejo|adjunto|env[ií]o|ay[uú]d[ae]n?me|ayuda|quedo atent[oa]|(te|les|le) (paso|escribo|mando|comparto|env[ií]o)|estos son|estas son|mis (productos|clientes|proveedores|datos))($|[^\p{L}])/iu;
const FIGURE_CELL = /^([$]?\s*-?\d[\d.\s]*%?|\S+@\S+)$/;
/** A phrase says something of its subject; the cells of a table only name things. */
const SENTENCE_VERB =
  /(^|[^\p{L}])(es|son|somos|soy|est[aá]n?|estamos|hay|cuestan?|valen?|tenemos|tienen?|abrimos|cerramos|vendemos|compramos|trabajamos|manejamos|llegaron|lleg[oó]|necesitamos|queremos|quieren?)($|[^\p{L}])/iu;
/** The end of a sentence, never «S.A.», «Ltda.» or «Cía.». */
const FULL_STOP = /\p{Ll}{3,}[.!?]$/u;
const COMPANY_END = /(^|[^\p{L}])(ltda|c[ií]a|hnos|asoc)\.$/iu;
/** «3 camisas azules»: an order dictated, one item per comma. */
const COUNTED_ITEM = /^\d+\s+\p{L}/u;
/** A chat copied with its time: «[10/12, 3:45] Juan: …». It starts like a JSON list. */
const CHAT_LINE = /^\s*\[\s*\d{1,4}[/.:-]\d/;

/**
 * «Hola, buenas tardes ⏎ Te paso la lista, gracias»: a comma (or a «;») per
 * line looks like two columns, but it is a message. A row of column names, or
 * cells that are only a figure, make it a table. Otherwise it is prose when
 * most of its lines read as such. One cell with «gracias» or «tengo» says
 * nothing while every row keeps the same columns: it may be a name.
 */
function isProseWithSeparators(detected: DetectedImportFile, buffer: Buffer): boolean {
  const { delimiter } = detected;
  if (detected.sheetFormat !== 'csv' || (delimiter !== ',' && delimiter !== ';')) return false;
  const lines = buffer.subarray(0, 4096).toString('utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  // The last line of a longer text may be cut.
  if (buffer.length > 4096 && lines.length > 2) lines.pop();
  // Quoted cells are written by a program.
  if (lines.filter((line) => line.includes(delimiter)).length * 2 < lines.length || lines.some((line) => line.includes('"'))) return false;
  const cells = lines.map((line) => line.split(delimiter).map((cell) => cell.trim()));
  if (lines.some((line, i) => cells[i].length > 1 && !CONVERSATION.test(line) && cells[i].some((cell) => COLUMN_NAME.test(cell)))) return false;
  if (cells.filter((row) => row.length > 1 && row.some((cell) => FIGURE_CELL.test(cell))).length * 2 > lines.length) return false;
  const most = (test: (line: string, i: number) => boolean) => lines.filter(test).length * 2 > lines.length;
  const stops = (line: string) => FULL_STOP.test(line) && !COMPANY_END.test(line);
  const talks = (line: string) => CONVERSATION.test(line);
  if (most((line, i) => talks(line) || SENTENCE_VERB.test(line) || stops(line) || (cells[i].length > 1 && cells[i].every((cell) => COUNTED_ITEM.test(cell))))) return true;
  if (new Set(cells.map((row) => row.length)).size === 1) return false;
  return lines.some(talks) || cells.some((row) => row.some((cell) => cell.split(/\s+/).length >= 4));
}

/** What the bytes say. `null` = the scope reads it (or nobody recognises it: the analysis says why). */
export function detectedFormatRefusal(detected: DetectedImportFile | null, buffer: Buffer): ImportFormatRefusal | null {
  if (!detected) return null;
  const withoutColumns: ImportFormatRefusal = { reason: 'text_without_columns', message: IMPORT_TEXT_WITHOUT_COLUMNS_MESSAGE };
  if (!IMPORT_ENABLED_SCOPE.free_text && isProseWithSeparators(detected, buffer)) return withoutColumns;
  if (!IMPORT_ENABLED_SCOPE.free_text && detected.detected_class === 'json' && CHAT_LINE.test(buffer.subarray(0, 64).toString('utf8'))) return withoutColumns;
  switch (detected.detected_class) {
    case 'text':
      return IMPORT_ENABLED_SCOPE.free_text ? null : withoutColumns;
    case 'sheet': {
      const format = detected.sheetFormat ?? 'csv';
      if (format !== 'csv') return importFormatEnabled(format) ? null : formatOff(format);
      return TEXT_TABLE_EXTENSIONS.some((ext) => importFormatEnabled(ext)) ? null : formatOff('csv');
    }
    case 'pdf_text':
    case 'pdf_scan':
      return importFormatEnabled('pdf') ? null : formatOff('pdf');
    case 'image': {
      const type = detected.mime.split('/')[1] ?? '';
      return importFormatEnabled(type === 'jpeg' ? 'jpg' : type) ? null : formatOff('png');
    }
    case 'bank': {
      const format = detected.bankFormat ?? 'ofx';
      return importFormatEnabled(format) ? null : formatOff(format);
    }
    default:
      return importFormatEnabled(detected.detected_class) ? null : formatOff(detected.detected_class);
  }
}

function refuseFormat(refusal: ImportFormatRefusal | null): void {
  if (refusal) {
    throw new VendixHttpException(ErrorCodes.DOCUMENT_TYPE_NOT_ALLOWED, refusal.message, { reason: refusal.reason });
  }
}

/** 415 for an announced file the scope does not read. */
export function assertDeclaredFormat(fileName: string | undefined, mime: string): void {
  refuseFormat(declaredFormatRefusal(fileName, mime));
}

/** 415 for bytes the scope does not read, whatever their name says. */
export function assertFileFormat(buffer: Buffer, fileName: string | undefined, mime: string): void {
  refuseFormat(detectedFormatRefusal(detectImportFile({ buffer, originalName: fileName, mimeType: mime }), buffer));
}

/** 422 when the module does not load in this phase. */
export function assertImportTargetOn(target: string): void {
  if (!importTargetEnabled(target)) {
    throw new VendixHttpException(ErrorCodes.IMPORT_ROW_INVALID, TARGET_OFF_MESSAGE, { reason: 'target_off', target });
  }
}

/** 422 when the movement would change records the store already has. */
export function assertImportMovementOn(movement: string): void {
  if (!importMovementEnabled(movement)) {
    throw new VendixHttpException(ErrorCodes.IMPORT_ROW_INVALID, MOVEMENT_OFF_MESSAGE, { reason: 'movement_off', movement });
  }
}

/** Something of this phase is read with AI. */
export function importAiReadOn(): boolean {
  return IMPORT_ENABLED_SCOPE.free_text || AI_EXTENSIONS.some((ext) => importFormatEnabled(ext));
}

/** 409 when nothing of this phase is read with AI. */
export function assertImportAiReadOn(): void {
  if (!importAiReadOn()) {
    throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, AI_OFF_MESSAGE, { reason: 'ai_off' });
  }
}

/**
 * 409 while Vex does not feed the importer (§18.4: it arrives in O5, the phase
 * that also reads free text, so both open with the same line of the scope).
 */
export function assertImportVexOn(): void {
  if (!IMPORT_ENABLED_SCOPE.free_text) {
    throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, VEX_OFF_MESSAGE, { reason: 'vex_off' });
  }
}

/** 409 while the phase has no undo. Every undo entry (u3-13) calls it first. */
export function assertImportUndoOn(): void {
  if (!IMPORT_ENABLED_SCOPE.undo) {
    throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, UNDO_OFF_MESSAGE, { reason: 'undo_off' });
  }
}

/** A table about to load: its module and every movement it would apply. */
export interface ImportScopedTable {
  target_key: string | null;
  movements: readonly string[];
}

/** Why a table that was going to load cannot in this phase, or `null`. */
export function importTableScopeRejection(
  table: ImportScopedTable,
): Extract<ImportScopeRejection, 'target_off' | 'movement_off'> | null {
  if (table.target_key && !importTargetEnabled(table.target_key)) return 'target_off';
  return table.movements.every((movement) => importMovementEnabled(movement)) ? null : 'movement_off';
}

/** 409 when a run (an old draft, a partial load) has tables this phase does not load. */
export function assertImportTablesInScope(tables: readonly ImportScopedTable[]): void {
  for (const table of tables) {
    const reason = importTableScopeRejection(table);
    if (!reason) continue;
    throw new VendixHttpException(
      ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
      reason === 'target_off' ? TARGET_OFF_MESSAGE : MOVEMENT_OFF_MESSAGE,
      { reason, target: table.target_key },
    );
  }
}
