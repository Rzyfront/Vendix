import { Readable } from 'stream';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';

/**
 * Test double of an S3 bucket (spec-only). It answers the commands
 * `S3Service` sends with the same observable behaviour as S3 for what the
 * importer relies on: versions and delete markers (`DeleteObject` without
 * `VersionId` only hides the object on a versioned bucket), server-side
 * encryption recorded per version, `ContentLength` checked against the body,
 * and `NotFound`/`NoSuchKey` errors. Install it on a real `S3Service` with
 * `installOn(service)`.
 */
interface StoredVersion {
  versionId: string;
  /** `null` = delete marker. */
  body: Buffer | null;
  contentType: string | null;
  sse: string | null;
  lastModified: Date;
}

export class InMemoryS3Double {
  private readonly objects = new Map<string, StoredVersion[]>();
  private counter = 0;
  /** Every key a command wrote (Put/Copy/presigned PUT), in order. */
  readonly writtenKeys: string[] = [];
  /** Every command `S3Service` sent, for assertions on the input. */
  readonly sent: Array<{ name: string; input: Record<string, unknown> }> = [];

  constructor(
    private readonly opts: { versioned?: boolean; bucket?: string } = {},
  ) {}

  get bucket(): string {
    return this.opts.bucket ?? 'test-bucket';
  }

  installOn(service: object): void {
    (service as { s3Client: unknown }).s3Client = {
      send: (command: unknown) => this.send(command),
    };
  }

  /** Seeds an object as if something else had uploaded it. */
  seed(key: string, body: Buffer, contentType = 'application/octet-stream'): void {
    this.store(key, body, contentType, null);
  }

  /**
   * What S3 does with a browser PUT to a URL signed with `Content-Length`,
   * `Content-Type` and `x-amz-server-side-encryption`: a body of another size
   * fails the signature; the stored version keeps the signed encryption.
   */
  presignedPut(key: string, headers: Record<string, string>, body: Buffer): void {
    if (Number(headers['Content-Length']) !== body.length) {
      throw Object.assign(new Error('SignatureDoesNotMatch'), {
        name: 'SignatureDoesNotMatch',
        $metadata: { httpStatusCode: 403 },
      });
    }
    this.store(
      key,
      body,
      headers['Content-Type'] ?? null,
      headers['x-amz-server-side-encryption'] ?? null,
    );
  }

  /** Live (latest, not deleted) keys. */
  liveKeys(): string[] {
    return [...this.objects.entries()]
      .filter(([, versions]) => versions[versions.length - 1]?.body !== null)
      .map(([key]) => key);
  }

  /** Every stored version or marker of `key` (empty if purged). */
  versionsOf(key: string): StoredVersion[] {
    return [...(this.objects.get(key) ?? [])];
  }

  async send(command: unknown): Promise<unknown> {
    const input = (command as { input: Record<string, any> }).input;
    this.sent.push({ name: (command as object).constructor.name, input });

    if (command instanceof PutObjectCommand) {
      // A file sent as it is read (`putFileEncrypted`).
      const body =
        input.Body instanceof Readable ? Buffer.concat(await input.Body.toArray()) : (input.Body as Buffer);
      if (input.ContentLength !== undefined && input.ContentLength !== body.length) {
        throw new Error('ContentLength does not match the body');
      }
      const versionId = this.store(
        input.Key,
        body,
        input.ContentType ?? null,
        input.ServerSideEncryption ?? null,
      );
      return { VersionId: this.exposedVersion(versionId) };
    }
    if (command instanceof CopyObjectCommand) {
      const raw = String(input.CopySource);
      const prefix = `${this.bucket}/`;
      if (!raw.startsWith(prefix)) throw new Error('CopySource of another bucket');
      const sourceKey = raw
        .slice(prefix.length)
        .split('/')
        .map(decodeURIComponent)
        .join('/');
      const source = this.latest(sourceKey);
      const versionId = this.store(
        input.Key,
        source.body as Buffer,
        source.contentType,
        input.ServerSideEncryption ?? null,
      );
      return { VersionId: this.exposedVersion(versionId) };
    }
    if (command instanceof GetObjectCommand) {
      const found = this.find(input.Key, input.VersionId);
      const whole = found.body as Buffer;
      const range = /^bytes=(\d+)-(\d+)$/.exec(input.Range ?? '');
      if (range && Number(range[1]) >= whole.length) {
        throw Object.assign(new Error('The requested range is not satisfiable'), { name: 'InvalidRange' });
      }
      const body = range ? whole.subarray(Number(range[1]), Number(range[2]) + 1) : whole;
      const stream = Readable.from([body]) as Readable & {
        transformToByteArray?: () => Promise<Uint8Array>;
      };
      stream.transformToByteArray = async () => new Uint8Array(body);
      return {
        Body: stream,
        ContentLength: body.length,
        VersionId: this.exposedVersion(found.versionId),
        ...(range ? { ContentRange: `bytes ${range[1]}-${Number(range[1]) + body.length - 1}/${whole.length}` } : {}),
      };
    }
    if (command instanceof HeadObjectCommand) {
      const found = this.find(input.Key, input.VersionId, true);
      return {
        ContentType: found.contentType ?? undefined,
        ContentLength: (found.body as Buffer).length,
        VersionId: this.exposedVersion(found.versionId),
        ServerSideEncryption: found.sse ?? undefined,
        ETag: `"etag-${found.versionId}"`,
      };
    }
    if (command instanceof DeleteObjectCommand) {
      const versions = this.objects.get(input.Key) ?? [];
      if (input.VersionId) {
        const left = versions.filter((v) => v.versionId !== input.VersionId);
        if (left.length) this.objects.set(input.Key, left);
        else this.objects.delete(input.Key);
      } else if (this.opts.versioned) {
        versions.push({
          versionId: this.nextVersion(),
          body: null,
          contentType: null,
          sse: null,
          lastModified: new Date(),
        });
        this.objects.set(input.Key, versions);
      } else {
        this.objects.delete(input.Key);
      }
      return {};
    }
    if (command instanceof ListObjectVersionsCommand) {
      const prefix = String(input.Prefix ?? '');
      const Versions: unknown[] = [];
      const DeleteMarkers: unknown[] = [];
      for (const [key, versions] of [...this.objects.entries()].sort()) {
        if (!key.startsWith(prefix)) continue;
        versions.forEach((v, i) => {
          const entry = {
            Key: key,
            VersionId: this.exposedVersion(v.versionId) ?? 'null',
            IsLatest: i === versions.length - 1,
            LastModified: v.lastModified,
          };
          (v.body === null ? DeleteMarkers : Versions).push(entry);
        });
      }
      return { Versions, DeleteMarkers, IsTruncated: false };
    }
    throw new Error(`InMemoryS3Double: unsupported command ${(command as object).constructor.name}`);
  }

  private store(
    key: string,
    body: Buffer,
    contentType: string | null,
    sse: string | null,
  ): string {
    const version: StoredVersion = {
      versionId: this.opts.versioned ? this.nextVersion() : 'null',
      body: Buffer.from(body),
      contentType,
      sse,
      lastModified: new Date(),
    };
    const versions = this.opts.versioned ? (this.objects.get(key) ?? []) : [];
    versions.push(version);
    this.objects.set(key, versions);
    this.writtenKeys.push(key);
    return version.versionId;
  }

  private find(key: string, versionId: string | undefined, head = false): StoredVersion {
    const versions = this.objects.get(key) ?? [];
    const found = versionId
      ? versions.find((v) => v.versionId === versionId)
      : versions[versions.length - 1];
    if (!found || found.body === null) {
      throw Object.assign(new Error(head ? 'NotFound' : 'NoSuchKey'), {
        name: head ? 'NotFound' : 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      });
    }
    return found;
  }

  private latest(key: string): StoredVersion {
    return this.find(key, undefined);
  }

  private nextVersion(): string {
    this.counter += 1;
    return `v${this.counter}`;
  }

  private exposedVersion(versionId: string): string | undefined {
    return this.opts.versioned ? versionId : undefined;
  }
}
