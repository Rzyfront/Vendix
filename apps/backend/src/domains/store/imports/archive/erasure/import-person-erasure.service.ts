import { Injectable, Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import { purgeS3Versions } from '../../cleanup/import-s3-purge';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { ImportArchiveAttachmentsRepository } from '../attachments/import-archive-attachments.repository';
import { ImportArchiveAttachmentsService, attachmentsOwner, importAttachmentsUploadPrefix } from '../attachments/import-archive-attachments.service';
import type { ImportPersonEraseDto, ImportPersonPreviewDto } from '../dto/import-archive-erasure.dto';
import { ImportArchiveExportService } from '../import-archive-export.service';
import { importArchiveSecret, importDocumentHmac, importNumberHmac, maskArchiveColumns } from '../import-archive-index';
import { IMPORT_ARCHIVE_AUDIT_ACTIONS, ImportArchiveQueryService, columnNames, importArchiveLabel, type ImportArchiveSet } from '../import-archive-query.service';
import { IMPORT_ORIGINAL_DELETE_WORD, ImportSourceArchiveService } from '../import-source-archive.service';
import { ImportArchiveContent, type ArchiveChunk } from './import-archive-content';
import { ImportArchiveErasureRepository, type NumberedRow } from './import-archive-erasure.repository';
import { ImportArchiveStoreLock } from './import-archive-store-lock';
import { IMPORT_ERASED_TEXT, ImportPersonDocument, ImportPersonRows, importNameKey, isWholeName } from './import-person-matcher';

/** A request ends before whoever waits for it (nginx, the browser) gives up: the rest goes in the next one. */
export const IMPORT_PERSON_BUDGET_MS = 15_000;
const SETS_PER_READ = 50;
/** Objects of S3 read or written at once. */
const CHUNKS_AT_ONCE = 8;
/** Names of the person shown to confirm the rows without a document. */
const MAX_NAMES = 20;
/** Rows without a name whose number is said, to look at them before confirming. */
const MAX_ROWS = 20;

const DOCUMENT_TEXT = 'Escribe el documento completo de la persona, con todos sus números.';
const SECRET_TEXT = 'No podemos buscar a una persona en este momento. Ya avisamos a soporte.';
const UNAVAILABLE_TEXT = 'No pudimos terminar. Lo que ya se borró queda borrado: repite la solicitud para completarla.';

const HIDDEN_LABEL = 'Datos que no tienes permiso para ver';

export interface ImportPersonSetImpact {
  /** `null`, as its import: the person who asks may not open that set. */
  archive_id: number | null;
  label: string;
  import_number: number | null;
  rows: number;
  /** Rows of somebody else that name them. */
  mentions: number;
}

/** Rows that may be theirs and stay, and what to confirm so that they go. */
export interface ImportPersonAskedSet extends ImportPersonSetImpact {
  /** The ones in those rows. */
  names: string[];
  /** How many have that document and say no name: they go with `sets` in the request. */
  unnamed: number;
  /** The first ones of those, by their number in the file. */
  unnamed_rows: number[];
}

/** A document that may be theirs and stays: somebody has to look at it. */
export interface ImportPersonKeptAttachment {
  id: number;
  archive_id: number | null;
  label: string;
  import_number: number | null;
  file_name: string | null;
}

/** What a request finds (`preview`) or erased, of the sets it got to. */
export interface ImportPersonImpact {
  /** Rows of the person: `by_index + by_content + same_invoice + same_name`. */
  rows: number;
  /** Found by the document in the index. */
  by_index: number;
  /** Found only in what the rows say: «CardCode», «Recibí de», a note. */
  by_content: number;
  /** Other lines of their invoices, which say nobody's document. */
  same_invoice: number;
  /** Rows of somebody else that name them: only that data goes. */
  mentions: number;
  /** Rows without a document and with one of the `names` of the request: none without them. */
  same_name: number;
  attachments: number;
  /** Which ones: a request by parts may find the same one twice. */
  attachment_ids: number[];
  /** Linked to a number that is also of somebody else, or of another import: they are not deleted. */
  kept: ImportPersonKeptAttachment[];
  /** Original files that have to be deleted whole. */
  originals: number;
  original_ids: number[];
  /** Of those, the ones that could not be read whole: what is only there goes too. */
  unread_original_ids: number[];
  sets: ImportPersonSetImpact[];
  /** Rows with that same figure as the number of a voucher or the code of something: they are not touched until somebody confirms them. */
  same_figure: ImportPersonAskedSet[];
  /** Other sets of the same import with lines of their invoices that say nobody: they stay. */
  same_number: ImportPersonSetImpact[];
  /** Rows with one of the `names` of the request in a column of somebody else («Vendedor») and without their document: they stay. */
  called: ImportPersonSetImpact[];
  /** What an attempt that was cut left: deleting again ends it. */
  unfinished: ImportPersonSetImpact[];
  /** How the person is called in the rows that are theirs. */
  names: string[];
  /**
   * Rows where nobody can tell whether they are of the person: their document is
   * where it does not say whose it is, or they share the number of one of their
   * invoices. They stay, without that document when it is there as one. A name
   * confirmed in the request: the row goes whole when that is its customer, and
   * only what it says of them when they served it.
   */
  doubtful: ImportPersonAskedSet[];
  /** How the previous system calls them: rows that only say that stay. */
  codes: string[];
  /** Sets with their document in the title: all of it may be about them. */
  about: ImportPersonSetImpact[];
  /** Sets with their data that cannot be touched yet: their import has not kept everything. */
  blocked: ImportPersonSetImpact[];
  /** `null`: there is nothing left to look at. */
  next: number | null;
  /** Only in the last answer: where nobody could look. */
  unseen: { open: number; failed: number; unread: number; unlinked: number; reviewing: number } | null;
}

/** What one set has of the person. */
interface Found {
  index: Set<number>;
  content: Set<number>;
  invoice: Set<number>;
  named: Set<number>;
  mentions: Map<number, number[]>;
  /** What the cells erased of each mention said. */
  said: Map<number, string[]>;
  /** Mentions whose name in the index is the one of the person. */
  unnamed: Set<number>;
  /** Mentions of a row that says nobody's name. */
  nameless: Set<number>;
  /** With the name they say. */
  figures: Map<number, string[]>;
  /** Of `doubts` and `figures`, the ones with the document and no name to ask about. */
  anonymous: Set<number>;
  /** Rows of others that say one of the names of the request. */
  called: Set<number>;
  /** Sets of the import with other lines of their invoices. */
  elsewhere: Map<number, { set: ImportArchiveSet; rows: number }>;
  /** Rows in doubt, with the names they say: the customer first, then whoever served them. */
  doubts: Map<number, string[]>;
  /** Rows in doubt whose document in the index is that one, and that stay whole. */
  indexed: Set<number>;
  /** {@link ImportPersonRows.seriesOf} of the rows of the person. */
  series: Map<number, string>;
  /** Rows already erased whose content an attempt that was cut left. */
  left: Set<number>;
  /** Objects to write again. */
  chunks: Set<number>;
  names: Map<string, string>;
  /** How the other system calls them: «CLI-1045». */
  codes: Set<string>;
  /** And in the «Código» of a list of customers: only to say it. */
  knownAs: Set<string>;
  /** What the names and the notes of their rows say. */
  written: Set<string>;
  hmacs: Set<string>;
  /** Of any set of the import. */
  attachments: { id: number; archive_id: number }[];
  kept: { id: number; file_name: string; set: ImportArchiveSet }[];
  unfinished: boolean;
  about: boolean;
  /** The file itself is called like them. */
  file: boolean;
}

/**
 * The request of a person to have their data deleted (§18.2, S20; u6-14).
 *
 * Como dueño de una tienda, quiero borrar los datos de una persona que me lo
 * pidió con solo escribir su documento, para cumplirle sin perder los de los
 * demás clientes.
 *
 * - The index does not know everybody (`document_hmac` is empty when the
 *   document came in «CardCode» or «Recibí de»), so every object of the store
 *   is also looked into, and the answer says how many rows each way found.
 * - A row goes only when the person is its third party. Where they sold, carried
 *   or signed it, only that data goes; in doubt the row stays, and it is said.
 * - Rows are never taken out: they stay empty, with «Dato eliminado a solicitud».
 * - The original cannot be edited, so it is deleted; while its import has not
 *   kept every row, that set waits (deleting it would lose everybody else's).
 * - It goes by parts and keeps nothing between them, because what it would keep
 *   is the document: `next` says where to go on. An attempt that is cut is
 *   repeated from the start and ends what was left.
 */
@Injectable()
export class ImportPersonErasureService {
  private readonly logger = new Logger(ImportPersonErasureService.name);
  private readonly content: ImportArchiveContent;
  /** For the tests. */
  budgetMs = IMPORT_PERSON_BUDGET_MS;

  constructor(
    private readonly repo: ImportArchiveErasureRepository,
    private readonly files: ImportArchiveAttachmentsRepository,
    private readonly attachments: ImportArchiveAttachmentsService,
    private readonly archive: ImportArchiveQueryService,
    private readonly originals: ImportSourceArchiveService,
    private readonly downloads: ImportArchiveExportService,
    private readonly access: ImportRunAccessService,
    private readonly lock: ImportArchiveStoreLock,
    private readonly s3: S3Service,
  ) {
    this.content = new ImportArchiveContent(s3);
  }

  /** Changes nothing: what {@link erase} would do. */
  async preview(dto: ImportPersonPreviewDto): Promise<ImportPersonImpact> {
    const person = this.personOf(dto);
    if (!dto.after) await this.archive.recordStore(IMPORT_ARCHIVE_AUDIT_ACTIONS.person_searched, {});
    return this.walk(dto.after ?? 0, async (set, impact) => {
      const found = await this.find(set, person);
      if (found.unfinished) impact.unfinished.push(impactOf(impact, set, found));
      const state = hasData(found) ? await this.stateOf(set) : 'none';
      if (state === 'waiting') return this.addBlocked(impact, set, found);
      await this.add(impact, set, found);
      if (state === 'ready') await this.countOriginal(impact, set);
    });
  }

  async erase(dto: ImportPersonEraseDto): Promise<ImportPersonImpact> {
    const person = this.personOf(dto);
    if (dto.typed_confirmation.trim().toUpperCase() !== IMPORT_ORIGINAL_DELETE_WORD) {
      throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, `Escribe ${IMPORT_ORIGINAL_DELETE_WORD} para confirmar.`);
    }
    const { store_id, organization_id } = this.access.context() as { store_id: number; organization_id: number };
    const owner = { store_id, organization_id };
    return this.lock.hold(store_id, async () => {
      let touched = !dto.after;
      try {
        if (!dto.after) await this.repo.forgetDocument(store_id, person.document.written());
        return await this.walk(dto.after ?? 0, async (set, impact) => {
          const found = await this.find(set, person);
          touched ||= found.unfinished || found.attachments.length > 0;
          const isWaiting = hasData(found) && (await this.stateOf(set)) === 'waiting';
          if (!hasData(found) || isWaiting) await this.eraseAttachments(set, found);
          if (isWaiting) return this.addBlocked(impact, set, found);
          if (hasData(found)) {
            touched = true;
            if (await this.eraseFrom(set, person, found)) await this.countOriginal(impact, set);
          }
          if (found.indexed.size > 0) await this.repo.unindex(set, [...found.indexed], person.hmacs);
          if (!(await this.finish(set))) impact.unfinished.push(impactOf(impact, set, found));
          await this.add(impact, set, found);
        });
      } catch (error) {
        throw this.unavailable(error);
      } finally {
        // Also when it was cut: an Excel made before has what is already erased.
        if (touched) await this.forgetCopies(owner);
      }
    });
  }

  // ─── Going through the store ────────────────────────────────────────────

  private async walk(after: number, look: (set: ImportArchiveSet, impact: Walked) => Promise<void>): Promise<ImportPersonImpact> {
    const store_id = this.access.context().store_id as number;
    const until = Date.now() + this.budgetMs;
    const impact: Walked = {
      rows: 0, by_index: 0, by_content: 0, same_invoice: 0, mentions: 0, same_name: 0, attachments: 0, attachment_ids: [], kept: [],
      originals: 0, original_ids: [], unread_original_ids: [], sets: [], same_figure: [], same_number: [], called: [], unfinished: [], names: [], doubtful: [], codes: [], about: [], blocked: [],
      next: null, unseen: null, open: new Map(), numbered: new Set(),
    };
    const answer = ({ open: _open, numbered: _numbered, ...rest }: Walked): ImportPersonImpact => ({
      ...rest,
      attachments: rest.attachment_ids.length,
      originals: rest.original_ids.length,
      // Theirs after all, in the set where their rows are.
      kept: rest.kept.filter((file) => !rest.attachment_ids.includes(file.id)),
    });
    let last = after;
    try {
      for (;;) {
        const sets = await this.repo.sets(store_id, last, SETS_PER_READ);
        await this.mayOpen(impact, sets);
        for (const set of sets) {
          await look(set, impact);
          last = set.id;
          // At least one goes in each request: it always ends.
          if (Date.now() >= until) return answer({ ...impact, next: last });
        }
        if (sets.length < SETS_PER_READ) break;
      }
      impact.unseen = { ...(await this.repo.incomplete(store_id)), ...(await this.repo.unknown(store_id)) };
      return answer(impact);
    } catch (error) {
      throw this.unavailable(error);
    }
  }

  private async mayOpen(impact: Walked, sets: readonly ImportArchiveSet[]): Promise<void> {
    const unknown = sets.filter((set) => !impact.open.has(set.id));
    if (unknown.length === 0) return;
    const open = await this.archive.openable(unknown);
    for (const set of unknown) impact.open.set(set.id, open.has(set.id));
  }

  private async countOriginal(impact: Walked, set: ImportArchiveSet): Promise<void> {
    const { id, unread } = await this.repo.originalOf(set);
    if (impact.original_ids.includes(id)) return;
    impact.original_ids.push(id);
    if (unread) impact.unread_original_ids.push(id);
  }

  /** Its rows wait for their import; the documents of the person do not. */
  private async addBlocked(impact: Walked, set: ImportArchiveSet, found: Found): Promise<void> {
    impact.blocked.push(impactOf(impact, set, found));
    await this.add(impact, set, { ...emptyFound(), attachments: found.attachments, kept: found.kept });
  }

  private async add(impact: Walked, set: ImportArchiveSet, found: Found): Promise<void> {
    await this.mayOpen(impact, found.kept.map((file) => file.set));
    const rows = rowsOf(found).size;
    impact.rows += rows;
    impact.by_index += found.index.size;
    impact.by_content += found.content.size;
    impact.same_invoice += found.invoice.size;
    impact.same_name += found.named.size;
    impact.mentions += found.mentions.size;
    impact.attachment_ids = [...new Set([...impact.attachment_ids, ...found.attachments.map((file) => file.id)])];
    for (const { id, file_name, set: where } of found.kept) {
      if (impact.kept.some((file) => file.id === id)) continue;
      const { archive_id, label, import_number } = impactOf(impact, where);
      impact.kept.push({ id, archive_id, label, import_number, file_name: archive_id === null ? null : file_name });
    }
    if (rows > 0 || found.mentions.size > 0 || found.attachments.length > 0) impact.sets.push(impactOf(impact, set, found));
    if (found.about) impact.about.push(impactOf(impact, set, found));
    await this.mayOpen(impact, [...found.elsewhere.values()].map((one) => one.set));
    for (const { set: where, rows: lines } of found.elsewhere.values()) {
      if (impact.numbered.has(where.id)) continue;
      impact.numbered.add(where.id);
      impact.same_number.push({ ...impactOf(impact, where), rows: lines });
    }
    if (found.called.size > 0) impact.called.push({ ...impactOf(impact, set), rows: found.called.size });
    const open = impact.open.get(set.id) === true;
    if (found.figures.size > 0) impact.same_figure.push(this.askedOf(impact, set, found, found.figures));
    if (found.doubts.size > 0) impact.doubtful.push(this.askedOf(impact, set, found, found.doubts));
    if (!open) return;
    impact.codes = [...new Set([...impact.codes, ...found.knownAs])].slice(0, MAX_NAMES);
    const known = new Set(impact.names.map(importNameKey));
    for (const [key, name] of found.names) if (!known.has(key) && impact.names.length < MAX_NAMES) impact.names.push(name);
  }

  /** What to ask about those rows; of a set that who asks may not open, only how many there are. */
  private askedOf(impact: Walked, set: ImportArchiveSet, found: Found, rows: ReadonlyMap<number, string[]>): ImportPersonAskedSet {
    const names = new Map<string, string>();
    for (const name of [...rows.values()].flat()) {
      const key = importNameKey(name);
      if (key !== '' && !names.has(key)) names.set(key, name);
    }
    const open = impact.open.get(set.id) === true;
    const unnamed = open ? [...rows.keys()].filter((row) => found.anonymous.has(row)).sort((a, b) => a - b) : [];
    return { ...impactOf(impact, set), rows: rows.size, names: open ? [...names.values()].slice(0, MAX_NAMES) : [], unnamed: unnamed.length, unnamed_rows: unnamed.slice(0, MAX_ROWS) };
  }

  /** Whether the import kept everything: only then its original may go. */
  private async stateOf(set: ImportArchiveSet): Promise<'none' | 'waiting' | 'ready'> {
    const run = await this.repo.run(set);
    // Being written right now: what is erased would come back.
    if (run.archive_status === 'pending' || run.archive_status === 'writing') return 'waiting';
    return this.originals.erasable(run, set.source_id);
  }

  // ─── Finding ────────────────────────────────────────────────────────────

  private async find(set: ImportArchiveSet, person: Person): Promise<Found> {
    const [chunks, indexed, erased, names, leftovers] = await Promise.all([
      this.repo.chunks(set),
      this.repo.byDocument(set, person.hmacs),
      this.repo.erased(set),
      this.files.names(attachmentsOwner(set)),
      this.repo.leftovers(set),
    ]);
    const found: Found = {
      ...emptyFound(), hmacs: new Set(person.hmacs), unfinished: leftovers.attachments > 0 || leftovers.original || leftovers.pending,
      file: person.document.isIn(set.source.file_name),
    };
    if (found.file) found.about = true;
    if (person.document.isIn(set.name) || columnNames(set.columns).some((name) => person.document.isIn(name))) found.about = true;
    const inIndex = new Map(indexed.map((row) => [row.row_number, row.chunk]));

    await atOnce(chunks, async (chunk) => {
      const text = await this.content.text(set, chunk);
      const mine = [...inIndex].filter(([, at]) => at === chunk).map(([row]) => row);
      // Lost: the index is all there is of those rows.
      if (text === null) return mine.forEach((row) => found.index.add(row));
      if (mine.length === 0 && person.names.size === 0 && erased.size === 0 && !person.document.maybeIn(text)) return;
      const { head, lines } = this.content.parse(text);
      const rows = new ImportPersonRows(head.columns, person.document);
      const maySayName = saysSomeName(text, person.names);
      if (isAbout(head, person.document)) {
        found.about = true;
        found.chunks.add(chunk);
      }
      for (const { n, c, r } of lines) {
        if (erased.has(n)) {
          if (c.length > 0 || r) {
            found.left.add(n);
            found.chunks.add(chunk);
          }
          continue;
        }
        const seen = rows.find(c, r);
        const name = rows.nameOf(c);
        const isSame = !seen && rows.isSameFigure(c, r);
        const inDoubt = seen ? seen.unsure === true : rows.isInDoubt(c, r);
        const { whole, near } = rows.askedOf(c, seen);
        // Next to their document a name alone is enough («Laura»); in any other row it has to be whole.
        const hasFigure = inDoubt || isSame;
        const isThem = hasFigure ? person.said.has(importNameKey(whole)) || person.names.has(importNameKey(rows.guessName(c))) : person.names.has(importNameKey(rows.guessName(c))) && !rows.hasAnotherCode(c);
        // A row of products with that figure as its code is of nobody.
        const isUnnamed = hasFigure && namesOf(whole, near).length === 0 && (inDoubt || !rows.isOfThings) && !rows.namesAnother(c);
        const isConfirmed = isUnnamed && person.sets.has(set.id);
        if (isUnnamed && !isConfirmed) found.anonymous.add(n);
        if (seen?.role !== 'party' && isThem && !rows.namesAnother(c)) {
          found.named.add(n);
          found.series.set(n, rows.seriesOf(c));
        } else if (seen?.role === 'mention' && !isConfirmed) {
          const served = seen.unsure ? near.filter((one) => person.said.has(importNameKey(one.name))) : [];
          const cells = [...new Set([...seen.cells, ...served.flatMap((one) => rows.ofTheSame(one.at))])];
          if (seen.unsure && served.length === 0) found.doubts.set(n, namesOf(whole, near));
          found.mentions.set(n, cells);
          found.said.set(n, cells.map((at) => (c[at] ?? '').trim()));
          if (name && rows.nameOf(c.map((cell, at) => (cells.includes(at) ? '' : cell))) !== name) found.unnamed.add(n);
          if (rows.isOfNobodyElse(c, new Set())) found.nameless.add(n);
          for (const at of cells) {
            // Their cédula under «Número» is in the index as a number.
            for (const hmacOf of [importDocumentHmac, importNumberHmac]) {
              const hmac = hmacOf(person.secret, set.run.store_id, c[at] ?? '');
              if (hmac) found.hmacs.add(hmac);
            }
          }
        } else if (seen || isConfirmed || (inIndex.has(n) && !isSame && !rows.namesAnother(c))) {
          (inIndex.has(n) ? found.index : found.content).add(n);
          found.series.set(n, rows.seriesOf(c));
          if (name && isWholeName(importNameKey(name))) found.names.set(importNameKey(name), name);
          for (const code of rows.codesOf(c)) found.codes.add(code);
          for (const code of rows.knownAs(c)) found.knownAs.add(code);
          for (const text of rows.saidIn(c)) found.written.add(text);
        } else {
          if (inDoubt) {
            found.doubts.set(n, namesOf(whole, near));
            if (inIndex.has(n)) found.indexed.add(n);
          } else if (isSame || inIndex.has(n)) found.figures.set(n, isSame ? namesOf(whole, near) : []);
          else if (maySayName && rows.saysAny(c, person.names)) found.called.add(n);
          continue;
        }
        found.chunks.add(chunk);
      }
    });
    found.unfinished ||= found.left.size > 0;
    const shared = await this.findInvoices(set, person, found);
    await this.findElsewhere(set, person, found);
    await this.findAttachments(set, person, found, shared);
    // «52123456.pdf»: unless that is the number of an invoice, or the file is of the one of somebody else.
    for (const file of names) {
      if (!person.document.isIn(file.file_name) || person.document.isIn(file.document_number) || found.attachments.some(({ id }) => id === file.id)) continue;
      if (file.document_number === null && !AN_INVOICE.test(file.file_name)) found.attachments.push({ id: file.id, archive_id: set.id });
      else if (!found.kept.some(({ id }) => id === file.id)) found.kept.push({ id: file.id, file_name: file.file_name, set });
    }
    return found;
  }

  /**
   * The PDFs of their invoices, in every set of the import: the one with the
   * products has the number and not the person, and once these rows are empty
   * nothing would relate them. One with a number that is also of somebody else,
   * or that is in another import, stays and is said.
   */
  private async findAttachments(set: ImportArchiveSet, person: Person, found: Found, shared: ReadonlySet<string>): Promise<void> {
    const owned = rowsOf(found);
    const looked = [...owned, ...found.nameless];
    if (looked.length === 0) return;
    const numbers = await this.repo.numbersOf(set, looked);
    const invoices = invoicesOf(numbers.filter((row) => owned.has(row.row_number)), found);
    const own = new Set([...invoices.keys()].filter((number) => !shared.has(number)));
    const files = await this.repo.numberedAttachments(set.run.store_id, numbers.map((row) => row.document_number).filter((n): n is string => n !== null));
    if (files.length === 0) return;
    const sets = new Map((await this.repo.setsOf(set.run.store_id, [...new Set(files.map((file) => file.archive_id))])).map((one) => [one.id, one]));
    for (const [archive_id, where] of sets) {
      const here = files.filter((file) => file.archive_id === archive_id);
      const sure = where.run.id === set.run.id ? here.filter((file) => own.has(file.document_number)) : [];
      const others = archive_id === set.id || sure.length === 0 ? new Set<string>() : (await this.numbersOfOthers(where, person, found, await this.repo.withNumbers(where, [...new Set(sure.map((file) => file.document_number))]), invoices)).others;
      for (const file of here) {
        if (sure.includes(file) && !others.has(file.document_number)) found.attachments.push({ id: file.id, archive_id });
        else found.kept.push({ id: file.id, file_name: file.file_name, set: where });
      }
    }
  }

  /**
   * Of those rows, the numbers that somebody else is in too. `apart`: the ones
   * of another invoice with the same number, of another day or series.
   */
  private async numbersOfOthers(set: ImportArchiveSet, person: Person, found: Found, rows: readonly NumberedRow[], invoices: Invoices, doubt?: (row: number) => void): Promise<{ others: Set<string>; apart: Set<number> }> {
    const names = new Set([...found.names.keys(), ...person.names]);
    const others = new Set<string>();
    const apart = new Set<number>();
    const byChunk = new Map<number | null, NumberedRow[]>();
    for (const row of rows) byChunk.set(row.chunk, [...(byChunk.get(row.chunk) ?? []), row]);
    await atOnce([...byChunk], async ([chunk, mine]) => {
      const text = chunk === null ? null : await this.content.text(set, chunk);
      if (text === null) return mine.forEach((row) => others.add(row.number));
      const { head, lines } = this.content.parse(text);
      const reader = new ImportPersonRows(head.columns, person.document);
      const cells = new Map(lines.map((line) => [line.n, line]));
      for (const row of mine) {
        const { c = [], r } = cells.get(row.row_number) ?? {};
        // The columns of another set are others (there is nobody to ask there): only the day counts.
        if (!isSameInvoice(row, doubt ? reader.seriesOf(c) : '', invoices.get(row.number) ?? [])) {
          apart.add(row.row_number);
          if (reader.isOfNobodyElse(c, names, found.codes, found.written)) doubt?.(row.row_number);
          continue;
        }
        if (reader.find(c, r)?.role === 'party' || reader.isOfNobodyElse(c, names, found.codes, found.written)) continue;
        others.add(row.number);
        if (!reader.namesAnother(c) && reader.mayNameAnother(c, names, found.written)) doubt?.(row.row_number);
      }
    });
    return { others, apart };
  }

  /**
   * The other lines of an invoice of the person, which only have its number.
   * Not when somebody else is in it too (a voucher with several third parties):
   * it answers those numbers.
   */
  private async findInvoices(set: ImportArchiveSet, person: Person, found: Found): Promise<Set<string>> {
    const mine = rowsOf(found);
    if (mine.size === 0) return new Set();
    const [rows, numbers] = await Promise.all([this.repo.sameNumber(set, [...mine]), this.repo.numbersOf(set, [...mine])]);
    const { others: shared, apart } = await this.numbersOfOthers(set, person, found, rows, invoicesOf(numbers, found), (row) => found.doubts.has(row) || found.doubts.set(row, []));
    for (const row of rows) {
      if (shared.has(row.number) || apart.has(row.row_number)) continue;
      found.invoice.add(row.row_number);
      found.mentions.delete(row.row_number);
      found.named.delete(row.row_number);
      found.figures.delete(row.row_number);
      found.doubts.delete(row.row_number);
      found.indexed.delete(row.row_number);
      found.chunks.add(row.chunk!);
    }
    // A PDF with that number may be of any of them.
    return new Set([...shared, ...rows.filter((row) => apart.has(row.row_number)).map((row) => row.number)]);
  }

  /** Other sets of the import with lines of their invoices («Detalle»), which say nobody: only to say it. */
  private async findElsewhere(set: ImportArchiveSet, person: Person, found: Found): Promise<void> {
    const mine = rowsOf(found);
    if (mine.size === 0) return;
    const invoices = invoicesOf(await this.repo.numbersOf(set, [...mine]), found);
    if (invoices.size === 0) return;
    const names = new Set([...found.names.keys(), ...person.names]);
    for (const where of await this.repo.othersOfRun(set)) {
      const byChunk = new Map<number, NumberedRow[]>();
      for (const row of await this.repo.withNumbers(where, [...invoices.keys()])) {
        if (row.chunk !== null && isSameInvoice(row, '', invoices.get(row.number) ?? [])) byChunk.set(row.chunk, [...(byChunk.get(row.chunk) ?? []), row]);
      }
      let rows = 0;
      await atOnce([...byChunk], async ([chunk, lines]) => {
        const text = await this.content.text(where, chunk);
        if (text === null) return;
        const { head, lines: all } = this.content.parse(text);
        const reader = new ImportPersonRows(head.columns, person.document);
        const cells = new Map(all.map((line) => [line.n, line]));
        for (const { row_number } of lines) {
          const { c = [], r } = cells.get(row_number) ?? {};
          if (!reader.find(c, r) && reader.isOfNobodyElse(c, names, found.codes, found.written)) rows += 1;
        }
      });
      if (rows > 0) found.elsewhere.set(where.id, { set: where, rows });
    }
  }

  // ─── Erasing ────────────────────────────────────────────────────────────

  /** Only the documents of the person: neither the rows nor the original of the set have them, or they have to wait. */
  private async eraseAttachments(set: ImportArchiveSet, found: Found): Promise<void> {
    if (found.attachments.length === 0) return;
    await this.repo.condemn(set, found.attachments.map((file) => file.id));
    await this.archive.record(set, IMPORT_ARCHIVE_AUDIT_ACTIONS.person_erased, { files: [{ sha256: set.source.sha256 }], attachments: found.attachments.length });
    await this.purgeAttachments(set, found);
  }

  private async purgeAttachments(set: ImportArchiveSet, found: Found): Promise<void> {
    for (const archive_id of new Set(found.attachments.map((file) => file.archive_id))) {
      await this.attachments.purgeCondemned({ ...attachmentsOwner(set), archive_id });
    }
  }

  /** Answers whether its original was deleted. */
  private async eraseFrom(set: ImportArchiveSet, person: Person, found: Found): Promise<boolean> {
    const run = await this.repo.run(set);
    const original = (await this.originals.erasable(run, set.source_id)) === 'ready';
    const mentions = [...found.mentions.keys()];
    const numbers = mentions.length > 0 ? await this.repo.numbersOf(set, mentions) : [];
    const columns = columnNames(set.columns);
    await this.repo.erase(set, {
      rows: [...rowsOf(found)],
      mentions,
      // The invoice of somebody else keeps its number, even when it is the same figure.
      unnumbered: numbers.filter((row) => row.document_number !== null && found.said.get(row.row_number)?.includes(row.document_number)).map((row) => row.row_number),
      unnamed: [...found.unnamed],
      hmacs: [...found.hmacs],
      attachments: found.attachments.map((file) => file.id),
      name: person.document.isIn(set.name) ? IMPORT_ERASED_TEXT : null,
      columns: columns.some((name) => person.document.isIn(name)) ? withoutPerson(columns, person.document).map((name) => ({ name })) : null,
      original,
    });
    // Before S3: if it is cut from here on, a new attempt does not find these rows to count them.
    await this.archive.record(set, IMPORT_ARCHIVE_AUDIT_ACTIONS.person_erased, {
      files: [{ sha256: set.source.sha256 }],
      by_index: found.index.size,
      by_content: found.content.size,
      same_invoice: found.invoice.size,
      same_name: found.named.size,
      mentions: found.mentions.size,
      attachments: found.attachments.length,
      original_requested: original,
    });
    // Only now: a transaction that fails must leave everything as it was. Somebody may have taken up its import again meanwhile: then it waits, marked.
    const gone = original && (await this.originals.erasable(await this.repo.run(set), set.source_id)) === 'ready';
    if (gone) await this.originals.erase(run, set.source_id);
    const blank = new Set([...rowsOf(found), ...found.left]);
    await atOnce([...found.chunks], async (chunk) => {
      const text = await this.content.text(set, chunk);
      if (text !== null) await this.content.write(set, chunk, cleaned(this.content.parse(text), person.document, blank, found.mentions));
    });
    await this.repo.touch(set);
    await this.purgeAttachments(set, found);
    // The last one: with it, a new attempt knows that this set is not done.
    if (found.file) await this.repo.renameOriginal(set, IMPORT_ERASED_TEXT);
    return gone;
  }

  /** Also in a set without the person: an attempt that was cut may have left this. `false`: its original still has to wait. */
  private async finish(set: ImportArchiveSet): Promise<boolean> {
    await this.content.forgetOldVersions(set);
    await this.repo.settled(set);
    await this.attachments.purgeCondemned(attachmentsOwner(set));
    if (!(await this.repo.leftovers(set)).original) return true;
    const run = await this.repo.run(set);
    if ((await this.originals.erasable(run, set.source_id)) !== 'ready') return false;
    await this.originals.erase(run, set.source_id);
    return true;
  }

  private async forgetCopies(owner: { store_id: number; organization_id: number }): Promise<void> {
    try {
      await this.downloads.forgetStore(owner);
      const { complete } = await purgeS3Versions(this.s3, importAttachmentsUploadPrefix(owner));
      if (!complete) throw new Error('versions of uploaded ZIPs left');
    } catch (error) {
      throw this.unavailable(error);
    }
  }

  // ─── ────────────────────────────────────────────────────────────────────

  private personOf(dto: ImportPersonPreviewDto): Person {
    const document = ImportPersonDocument.of(dto.document);
    if (!document) throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, DOCUMENT_TEXT);
    const secret = importArchiveSecret();
    if (!secret) {
      this.logger.error('IMPORT_ARCHIVE_SECRET is not set: nobody can be erased');
      throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, SECRET_TEXT);
    }
    const store_id = this.access.context().store_id as number;
    const hmacs = document.written().map((text) => importDocumentHmac(secret, store_id, text)).filter((hmac): hmac is string => hmac !== null);
    const said = (dto.names ?? []).map(importNameKey).filter((key) => key !== '');
    return { document, secret, hmacs, names: new Set(said.filter(isWholeName)), said: new Set(said), sets: new Set(dto.sets ?? []) };
  }

  private unavailable(error: unknown): VendixHttpException {
    if (error instanceof VendixHttpException) return error;
    this.logger.error(`Data of a person not erased: ${(error as Error)?.message ?? error}`);
    return new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, UNAVAILABLE_TEXT);
  }
}

interface Person {
  document: ImportPersonDocument;
  secret: string;
  hmacs: string[];
  /** {@link importNameKey} of the names somebody confirmed. */
  names: ReadonlySet<string>;
  /** Also the ones of one word alone («Laura»): only in a row with their document. */
  said: ReadonlySet<string>;
  /** Sets whose rows with the document and without a name somebody confirmed. */
  sets: ReadonlySet<number>;
}

/** `open`: whether who asks may open each set. */
type Walked = ImportPersonImpact & { open: Map<number, boolean>; /** Sets already in `same_number`. */ numbered: Set<number> };

/** «Factura 52123456.pdf», «FV-52123456.pdf»: the number of an invoice, not the document of a person. */
const AN_INVOICE = /^\s*(facturas?|fact|fac|fv|fe|fve|fev|fc|nc|nd|rm|oc|pos|recibo|comprobante|pedido|orden|remision)(\s*(no|nro|num)\.?)?[\s._#-]*\d[\d.,]*\s*(\(\d+\))?\.[a-z]+$/i;

/** Rows that are left empty. */
const rowsOf = (found: Found): Set<number> => new Set([...found.index, ...found.content, ...found.invoice, ...found.named]);

/** The set itself has something of the person, and so does its original. An attachment is a file of its own. */
const hasData = (found: Found): boolean => rowsOf(found).size > 0 || found.mentions.size > 0 || found.left.size > 0 || found.about;

const emptyFound = (): Found => ({
  index: new Set(), content: new Set(), invoice: new Set(), named: new Set(), mentions: new Map(), said: new Map(), unnamed: new Set(),
  nameless: new Set(), figures: new Map(), anonymous: new Set(), called: new Set(), elsewhere: new Map(), doubts: new Map(), indexed: new Set(), series: new Map(), left: new Set(), chunks: new Set(), names: new Map(), codes: new Set(), knownAs: new Set(),
  written: new Set(), hmacs: new Set(), attachments: [], kept: [], unfinished: false, about: false, file: false,
});

/** `false`: no row of that text says any of them, so there is no need to read its cells one by one. */
function saysSomeName(text: string, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false;
  const plain = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  return [...names].some((name) => name.split(' ').every((word) => plain.includes(word)));
}

const namesOf = (whole: string | null, near: readonly { name: string }[]): string[] => [...(whole === null ? [] : [whole]), ...near.map((one) => one.name)];

interface Invoice {
  entry_date: Date | null;
  series: string;
}
/** Of each number, the invoices of the person. */
type Invoices = ReadonlyMap<string, Invoice[]>;

function invoicesOf(rows: readonly { row_number: number; document_number: string | null; entry_date: Date | null }[], found: Found): Invoices {
  const invoices = new Map<string, Invoice[]>();
  for (const { row_number, document_number, entry_date } of rows) {
    if (document_number !== null) invoices.set(document_number, [...(invoices.get(document_number) ?? []), { entry_date, series: found.series.get(row_number) ?? '' }]);
  }
  return invoices;
}

/** What one of them does not say does not set them apart. */
function isSameInvoice(row: NumberedRow, series: string, invoices: readonly Invoice[]): boolean {
  const parts = series.split('|');
  return invoices.some((one) => {
    const isSameDay = !row.entry_date || !one.entry_date || row.entry_date.getTime() === one.entry_date.getTime();
    return isSameDay && one.series.split('|').every((part, at) => part === '' || !parts[at] || part === parts[at]);
  });
}

const impactOf = (impact: Walked, set: ImportArchiveSet, found?: Found): ImportPersonSetImpact => ({
  ...(impact.open.get(set.id)
    ? { archive_id: set.id, label: importArchiveLabel(set.kind), import_number: set.run.number }
    : { archive_id: null, label: HIDDEN_LABEL, import_number: null }),
  rows: found ? rowsOf(found).size : 0,
  mentions: found?.mentions.size ?? 0,
});

/** The title of the sheet or the names of its columns say the document. */
function isAbout({ columns, name, head }: ArchiveChunk['head'], document: ImportPersonDocument): boolean {
  return document.isIn(name) || columns.some((column) => document.isIn(column)) || !!head?.some(({ c, r }) => [...c, ...Object.values(r ?? {}).map(String)].some((cell) => document.isIn(cell)));
}

/**
 * Names of columns without the person. A document as a name means that the
 * first row of the data took the place of the header, so what is next to it is
 * also theirs («52123456 · Laura Gómez»): only known headers stay.
 */
function withoutPerson(columns: readonly string[], document: ImportPersonDocument): string[] {
  const masked = maskArchiveColumns(columns);
  return columns.map((name, at) => (document.isIn(name) || masked[at] !== name ? `Columna ${at + 1}` : name));
}

function cleaned({ head, lines }: ArchiveChunk, document: ImportPersonDocument, blank: ReadonlySet<number>, mentions: ReadonlyMap<number, number[]>): ArchiveChunk {
  const about = isAbout(head, document);
  return {
    head: about
      ? {
          columns: head.columns.some((name) => document.isIn(name)) ? withoutPerson(head.columns, document) : head.columns,
          // Whole: the name may be in the line above the document.
          ...(head.name === undefined ? {} : { name: document.isIn(head.name) ? IMPORT_ERASED_TEXT : head.name }),
        }
      : head,
    lines: lines.map((line) => {
      if (blank.has(line.n)) return { n: line.n, c: [] };
      const cells = mentions.get(line.n);
      if (!cells) return line;
      const { r, ...rest } = line;
      const raw = Object.entries(r ?? {}).filter(([at]) => !cells.includes(Number(at)));
      return { ...rest, c: line.c.map((cell, at) => (cells.includes(at) && cell !== '' ? IMPORT_ERASED_TEXT : cell)), ...(raw.length > 0 ? { r: Object.fromEntries(raw) } : {}) };
    }),
  };
}

/** A few at a time; the first failure is told once the ones on their way end. */
async function atOnce<T>(items: readonly T[], work: (item: T) => Promise<unknown>): Promise<void> {
  const left = [...items];
  const worker = async (): Promise<void> => {
    try {
      for (let next = left.shift(); next !== undefined; next = left.shift()) await work(next);
    } catch (error) {
      left.length = 0;
      throw error;
    }
  };
  const results = await Promise.allSettled(Array.from({ length: CHUNKS_AT_ONCE }, worker));
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed) throw failed.reason;
}
