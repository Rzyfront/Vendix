import { gunzipSync, gzipSync } from 'node:zlib';
import { S3Service, isS3NotFoundError } from '@common/services/s3.service';
import { importRunArchivePrefix } from '../../cleanup/import-archive-key';
import { importArchiveChunkKey } from '../import-archive-writer.service';
import type { ImportArchiveSet } from '../import-archive-query.service';

/** First line of an object of the archive (`import-archive-writer.service.ts`). */
export interface ChunkHead {
  columns: string[];
  name?: string;
  head?: { n: number; c: string[]; r?: Record<string, unknown> }[];
}

export interface ChunkLine {
  n: number;
  c: string[];
  r?: Record<string, unknown>;
  p?: number;
}

export interface ArchiveChunk {
  head: ChunkHead;
  lines: ChunkLine[];
}

/** Versions deleted at once. */
const DELETES = 10;

/** Where the objects of a set are, and nothing else. */
export const importArchiveSetPrefix = (set: ImportArchiveSet): string => `${importRunArchivePrefix(set.run)}tables/${set.source_id}/${set.table_key}/`;

/** The rows of a set in S3, to look into them and to write them again without somebody. */
export class ImportArchiveContent {
  constructor(private readonly s3: S3Service) {}

  /** `null`: the object is not there any more. */
  async text(set: ImportArchiveSet, chunk: number): Promise<string | null> {
    try {
      return gunzipSync(await this.s3.downloadFile(this.key(set, chunk))).toString('utf8');
    } catch (error) {
      if (isS3NotFoundError(error)) return null;
      throw error;
    }
  }

  parse(text: string): ArchiveChunk {
    const [head, ...lines] = text.split('\n').filter((line) => line !== '');
    return { head: JSON.parse(head) as ChunkHead, lines: lines.map((line) => JSON.parse(line) as ChunkLine) };
  }

  async write(set: ImportArchiveSet, chunk: number, { head, lines }: ArchiveChunk): Promise<void> {
    const body = [head, ...lines].map((line) => `${JSON.stringify(line)}\n`).join('');
    await this.s3.putObjectEncrypted(this.key(set, chunk), gzipSync(Buffer.from(body, 'utf8')), 'application/gzip');
  }

  /** What each object of the set said before it was written again: in a bucket with versions it is still there. */
  async forgetOldVersions(set: ImportArchiveSet): Promise<void> {
    let page: { keyMarker?: string; versionIdMarker?: string } = {};
    for (;;) {
      const listed = await this.s3.listObjectVersions(importArchiveSetPrefix(set), page);
      const old = listed.versions.filter((version) => !version.is_latest);
      for (let i = 0; i < old.length; i += DELETES) {
        await Promise.all(old.slice(i, i + DELETES).map((version) => this.s3.deleteFile(version.key, version.version_id)));
      }
      if (!listed.next_key_marker) return;
      page = { keyMarker: listed.next_key_marker, versionIdMarker: listed.next_version_id_marker ?? undefined };
    }
  }

  /** An attempt that was cut left what its objects said before. */
  async hasOldVersions(set: ImportArchiveSet): Promise<boolean> {
    let page: { keyMarker?: string; versionIdMarker?: string } = {};
    for (;;) {
      const listed = await this.s3.listObjectVersions(importArchiveSetPrefix(set), page);
      if (listed.versions.some((version) => !version.is_latest)) return true;
      if (!listed.next_key_marker) return false;
      page = { keyMarker: listed.next_key_marker, versionIdMarker: listed.next_version_id_marker ?? undefined };
    }
  }

  private key(set: ImportArchiveSet, chunk: number): string {
    return importArchiveChunkKey(set.run, set.source_id, set.table_key, chunk);
  }
}
