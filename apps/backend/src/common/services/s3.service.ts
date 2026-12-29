import { Injectable, Logger, BadRequestException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ObjectCannedACL,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  CopyObjectCommand,
  ListObjectVersionsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Upload } from '@aws-sdk/lib-storage';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import type { Readable } from 'stream';
const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- sharp 0.35 types are ESM-only (export default) but CJS runtime exports the function
import {
  ImageContext,
  IMAGE_PRESETS,
  MIN_PWA_SOURCE_PX,
  PWA_ICON_SPECS,
  PWA_ICON_VARIANTS,
  PwaIconSpec,
  PwaIconVariant,
} from '../config/image-presets';
import {
  extractS3KeyFromUrl,
  isS3Key,
  isSafeS3Key,
} from '../helpers/s3-url.helper';
import { ErrorCodes, VendixHttpException } from '../errors';
import { S3PathHelper, originalImageKey } from '../helpers/s3-path.helper';
import { classifyPublicImage } from '../public-images/public-image-policy';

/** Se emite al guardar una imagen optimizada: `{ key }`. */
export const S3_IMAGE_UPLOADED = 's3.image.uploaded';
/** Se emite al subir una foto que todavía no está guardada en ningún registro. */
export const S3_IMAGE_UNSAVED = 's3.image.unsaved';
/** Se emite al borrar un archivo: `{ key }`. */
export const S3_FILE_DELETED = 's3.file.deleted';

/** Lado mayor y calidad del original privado de las imágenes públicas. */
const ORIGINAL_MAX_PX = 2000;
const ORIGINAL_QUALITY = 90;

export interface UploadImageOptions {
  generateThumbnail?: boolean;
  context?: ImageContext;
  /**
   * La foto se sube antes de guardar el formulario: si nadie la guarda, la
   * limpieza nocturna la borra (ver `UnsavedImagesService`).
   */
  unsaved?: boolean;
}

/**
 * `true` only when S3 says the object does not exist (`NoSuchKey` on GET,
 * `NotFound` on HEAD, or HTTP 404). Any other failure (network, throttling,
 * 5xx, credentials) is a technical error, not a missing object.
 */
export function isS3NotFoundError(error: unknown): boolean {
  const e = error as {
    name?: unknown;
    Code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  return (
    e?.name === 'NoSuchKey' ||
    e?.name === 'NotFound' ||
    e?.Code === 'NoSuchKey' ||
    e?.$metadata?.httpStatusCode === 404
  );
}

/**
 * Raised when a PWA icon cannot be derived from a tenant logo
 * (missing/corrupt source, unreadable key, sharp failure).
 *
 * Callers MUST catch this and fall back to the Vendix brand icon instead of
 * serving an empty or broken image to the installed app.
 */
export class PwaIconDerivationError extends Error {
  readonly originalError?: unknown;

  constructor(message: string, originalError?: unknown) {
    super(message);
    this.name = 'PwaIconDerivationError';
    this.originalError = originalError;
    Object.setPrototypeOf(this, PwaIconDerivationError.prototype);
  }
}

@Injectable()
export class S3Service {
  private readonly s3Client: S3Client;
  /**
   * Client used ONLY to sign `PutObject` URLs. Same region and credentials as
   * `s3Client`, but with `requestChecksumCalculation: 'WHEN_REQUIRED'`: the
   * default (`WHEN_SUPPORTED`) makes the presigner add the CRC32 of an EMPTY
   * body (`x-amz-checksum-crc32=AAAAAA==`) to the URL, so S3 would refuse
   * every real upload. Kept apart so no existing call changes behaviour.
   */
  private readonly presignPutClient: S3Client;
  private readonly bucketName: string;
  private readonly logger = new Logger(S3Service.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly s3PathHelper: S3PathHelper,
    @Optional() private readonly events?: EventEmitter2,
  ) {
    const region = this.configService.get<string>('AWS_REGION') || 'us-east-1';
    const accessKeyId = this.configService.get<string>('AWS_ACCESS_KEY_ID');
    const secretAccessKey = this.configService.get<string>(
      'AWS_SECRET_ACCESS_KEY',
    );

    this.bucketName =
      this.configService.get<string>('AWS_S3_BUCKET') ||
      'vendix-assets-storage';

    const s3Config: any = {
      region,
    };

    // If keys are provided in env, use them. Otherwise, SDK will try to find credentials (IAM Role)
    if (accessKeyId && secretAccessKey) {
      s3Config.credentials = {
        accessKeyId,
        secretAccessKey,
      };
    }

    this.s3Client = new S3Client(s3Config);
    this.presignPutClient = new S3Client({
      ...s3Config,
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  }

  /** Bucket the keys of this service belong to. */
  getBucketName(): string {
    return this.bucketName;
  }

  /**
   * Optimizes and uploads an image to S3. Optionally generates a thumbnail.
   */
  async uploadImage(
    file: Buffer,
    key: string,
    options: UploadImageOptions = {},
  ): Promise<{ key: string; thumbKey?: string }> {
    try {
      const preset = IMAGE_PRESETS[options.context ?? ImageContext.DEFAULT];
      const mainKey = key.endsWith('.webp') ? key : `${key.split('.')[0]}.webp`;

      // Detect already-optimized images to avoid double compression
      if (preset.skipIfAlreadyOptimized) {
        const metadata = await sharp(file).metadata();
        const isAlreadyOptimal =
          metadata.format === 'webp' &&
          // Con EXIF se procesa: puede venir girada o traer la ubicación GPS.
          !metadata.exif &&
          (metadata.width ?? 0) <= preset.maxWidth &&
          (metadata.height ?? 0) <= preset.maxHeight;

        if (isAlreadyOptimal) {
          await this.uploadToS3(file, mainKey, 'image/webp');
          // La imagen guardada ya es la original: no hace falta otra copia.
          await this.deleteOriginal(mainKey);

          let thumbKey: string | undefined;
          if (options.generateThumbnail && preset.thumbnail) {
            thumbKey = await this.generateThumbnail(
              file,
              mainKey,
              preset.thumbnail,
            );
          }

          this.announceImage(mainKey, options);
          return { key: mainKey, thumbKey };
        }
      }

      // Optimize main image using context-specific preset
      // `rotate()` aplica la orientación EXIF: las fotos de celular salen derechas.
      const optimizedMain = await sharp(file)
        .rotate()
        .resize(preset.maxWidth, preset.maxHeight, {
          fit: preset.fit,
          withoutEnlargement: true,
        })
        .webp({ quality: preset.quality })
        .toBuffer();

      // En orden: si la principal falla, la foto anterior conserva su original.
      await this.uploadToS3(optimizedMain, mainKey, 'image/webp');
      await this.keepOriginal(file, mainKey);

      let thumbKey: string | undefined;
      if (options.generateThumbnail && preset.thumbnail) {
        thumbKey = await this.generateThumbnail(
          file,
          mainKey,
          preset.thumbnail,
        );
      }

      this.announceImage(mainKey, options);
      return { key: mainKey, thumbKey };
    } catch (error) {
      this.logger.error(`Error processing/uploading image: ${error.message}`);
      // Distingue una foto dañada o de formato no soportado de un fallo de S3.
      if (!(await this.canReadImage(file))) {
        throw new VendixHttpException(
          ErrorCodes.UPLOAD_IMAGE_UNREADABLE_001,
          'No pudimos leer esta foto. Guárdala como JPG o PNG y vuelve a intentarlo.',
        );
      }
      throw error;
    }
  }

  private async canReadImage(file: Buffer): Promise<boolean> {
    try {
      await sharp(file).resize(16).toBuffer();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Convierte a WebP una foto que el navegador no sabe leer (TIFF, algunos
   * HEIC), para recortarla antes de subirla. No guarda nada.
   */
  async convertForPreview(file: Buffer): Promise<Buffer> {
    try {
      return await sharp(file)
        .rotate()
        .resize(ORIGINAL_MAX_PX, ORIGINAL_MAX_PX, {
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: ORIGINAL_QUALITY, alphaQuality: 100 })
        .toBuffer();
    } catch {
      throw new VendixHttpException(ErrorCodes.UPLOAD_IMAGE_UNREADABLE_001);
    }
  }

  private announceImage(key: string, options: UploadImageOptions): void {
    this.events?.emit(S3_IMAGE_UPLOADED, { key });
    if (options.unsaved) this.events?.emit(S3_IMAGE_UNSAVED, { key });
  }

  /**
   * Apagado por defecto (`KEEP_ORIGINAL_IMAGES=on` lo enciende). Guarda, sin
   * publicarlo, un original de buena calidad de las imágenes que tienen tamaños
   * públicos: derecho y sin datos ocultos (ubicación GPS). Si falla o está
   * apagado, la subida sigue: los tamaños salen de la imagen principal.
   */
  private async keepOriginal(file: Buffer, mainKey: string): Promise<void> {
    if (!classifyPublicImage(mainKey)) return;
    if (this.configService.get<string>('KEEP_ORIGINAL_IMAGES') !== 'on') {
      // Si había uno en esta misma ruta, es de la foto que se está reemplazando
      // y los tamaños saldrían de ella.
      await this.deleteOriginal(mainKey);
      return;
    }
    try {
      const meta = await sharp(file).metadata();
      const clean =
        meta.format === 'webp' &&
        !meta.exif &&
        !meta.xmp &&
        !meta.iptc &&
        (meta.pages ?? 1) === 1 &&
        Math.max(meta.width ?? 0, meta.height ?? 0) <= ORIGINAL_MAX_PX;
      const original = clean
        ? file
        : await sharp(file)
            .rotate()
            .resize(ORIGINAL_MAX_PX, ORIGINAL_MAX_PX, {
              fit: 'inside',
              withoutEnlargement: true,
            })
            .webp({ quality: ORIGINAL_QUALITY, alphaQuality: 100 })
            .toBuffer();
      await this.uploadToS3(original, originalImageKey(mainKey), 'image/webp');
    } catch (error) {
      this.logger.warn(
        `Original not kept for ${mainKey}: ${this.describeError(error)}`,
      );
      // Uno anterior en la misma ruta sería de otra foto.
      await this.deleteOriginal(mainKey);
    }
  }

  /** Quita el original privado de una imagen. Nunca hace fallar la acción. */
  private async deleteOriginal(mainKey: string): Promise<void> {
    if (!classifyPublicImage(mainKey)) return;
    try {
      await this.s3Client.send(
        new DeleteObjectCommand({
          Bucket: this.bucketName,
          Key: originalImageKey(mainKey),
        }),
      );
    } catch (error) {
      this.logger.warn(
        `Original not deleted for ${mainKey}: ${this.describeError(error)}`,
      );
    }
  }

  /**
   * QUI-1131 · Email images must stay in a format every mail client shows
   * (Outlook for Windows does not render WebP). GIF is kept as is (animated
   * banners), PNG stays PNG, transparent images become PNG and the rest JPEG.
   * Wide images are reduced to 1200 px (twice the 600 px email width).
   */
  async uploadEmailImage(file: Buffer, key: string): Promise<{ key: string }> {
    const metadata = await sharp(file).metadata();
    const target = emailImageTarget(metadata.format, !!metadata.hasAlpha);
    const finalKey = `${key.replace(/\.[a-z0-9]+$/i, '')}.${target.ext}`;
    if (target.ext === 'gif') {
      await this.uploadToS3(file, finalKey, target.contentType);
      return { key: finalKey };
    }
    const pipeline = sharp(file).rotate().resize(1200, 4000, {
      fit: 'inside',
      withoutEnlargement: true,
    });
    const buffer =
      target.ext === 'png'
        ? await pipeline.png({ compressionLevel: 9 }).toBuffer()
        : await pipeline.jpeg({ quality: 85, mozjpeg: true }).toBuffer();
    await this.uploadToS3(buffer, finalKey, target.contentType);
    return { key: finalKey };
  }

  /**
   * Uploads an already-processed image without changing its original format.
   * Useful when pixel fidelity matters, e.g. QR overlays that must remain
   * scannable after composition.
   */
  async uploadProcessedImage(
    file: Buffer,
    key: string,
    contentType: string,
    options: { generateThumbnail?: boolean; context?: ImageContext } = {},
  ): Promise<{ key: string; thumbKey?: string }> {
    try {
      await this.uploadToS3(file, key, contentType);

      let thumbKey: string | undefined;
      const preset = IMAGE_PRESETS[options.context ?? ImageContext.DEFAULT];
      if (options.generateThumbnail && preset.thumbnail) {
        thumbKey = await this.generateThumbnail(file, key, preset.thumbnail);
      }

      return { key, thumbKey };
    } catch (error) {
      this.logger.error(
        `Error uploading processed image to ${key}: ${error.message}`,
      );
      throw error;
    }
  }

  /**
   * Guarda un tamaño público de una imagen (WebP). Solo acepta la carpeta que
   * lee el dominio de imágenes; el nombre lleva la huella del contenido, por
   * eso el navegador lo puede recordar un año.
   */
  async uploadPublicImage(key: string, body: Buffer): Promise<void> {
    if (!key.startsWith('public/img/') || !isSafeS3Key(key)) {
      throw new BadRequestException('Public images must live under public/img/');
    }
    await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        Body: body,
        ContentType: 'image/webp',
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
  }

  private async uploadToS3(
    file: Buffer,
    key: string,
    contentType: string,
  ): Promise<void> {
    const upload = new Upload({
      client: this.s3Client,
      params: {
        Bucket: this.bucketName,
        Key: key,
        Body: file,
        ContentType: contentType,
      },
    });
    await upload.done();
    this.logger.log(`File uploaded successfully to ${key}`);
  }

  private async generateThumbnail(
    file: Buffer,
    mainKey: string,
    thumbPreset: {
      width: number;
      height: number;
      quality: number;
      fit: 'inside' | 'cover' | 'contain';
    },
  ): Promise<string> {
    const optimizedThumb = await sharp(file)
      .rotate()
      .resize(thumbPreset.width, thumbPreset.height, { fit: thumbPreset.fit })
      .webp({ quality: thumbPreset.quality })
      .toBuffer();

    const pathParts = mainKey.split('/');
    const fileName = pathParts.pop();
    const thumbKey = [...pathParts, `thumb_${fileName}`].join('/');

    await this.uploadToS3(optimizedThumb, thumbKey, 'image/webp');
    return thumbKey;
  }

  /**
   * Uploads a base64 encoded image to S3
   */
  async uploadBase64(
    base64: string,
    key: string,
    contentType?: string,
    options: UploadImageOptions = {},
  ): Promise<{ key: string; thumbKey?: string }> {
    const matches = base64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);

    if (!matches || matches.length !== 3) {
      // If it doesn't match dataURI pattern, maybe it's raw base64
      const buffer = Buffer.from(base64, 'base64');
      return this.uploadImage(buffer, key, options);
    }

    const buffer = Buffer.from(matches[2], 'base64');

    // Use uploadImage to optimize it
    return this.uploadImage(buffer, key, options);
  }

  /**
   * Uploads a file to S3
   * @param file Buffer of the file
   * @param key Path/Name of the file in S3
   * @param contentType MIME type
   */
  async uploadFile(
    file: Buffer,
    key: string,
    contentType: string,
  ): Promise<string> {
    try {
      await this.uploadToS3(file, key, contentType);
      return key;
    } catch (error) {
      this.logger.error(`Error uploading file to S3: ${error.message}`);
      throw error;
    }
  }

  /**
   * Single `PutObject` with `ServerSideEncryption: 'AES256'` and an explicit
   * `ContentLength`, for objects that must be stored encrypted (importer
   * sources, §11.2). Returns the `VersionId` (null on an unversioned bucket).
   * `uploadFile` stays as it is for its current callers.
   */
  async putObjectEncrypted(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<{ versionId: string | null }> {
    this.validateS3Key(key);
    const res = await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        Body: body,
        ContentType: contentType,
        ContentLength: body.length,
        ServerSideEncryption: 'AES256',
      }),
    );
    return { versionId: res.VersionId ?? null };
  }

  /**
   * `putObjectEncrypted` from a file on disk, sent as it is read: for what is
   * too big to hold in memory.
   */
  async putFileEncrypted(key: string, path: string, contentType: string): Promise<{ size: number }> {
    this.validateS3Key(key);
    const { size } = await stat(path);
    await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        Body: createReadStream(path),
        ContentType: contentType,
        ContentLength: size,
        ServerSideEncryption: 'AES256',
      }),
    );
    return { size };
  }

  /** An object as it arrives, for whoever passes it on without holding it. */
  async downloadStream(key: string): Promise<{ body: Readable; size: number | null }> {
    this.validateS3Key(key);
    const response = await this.s3Client.send(new GetObjectCommand({ Bucket: this.bucketName, Key: key }));
    const body = response.Body as Readable | undefined;
    if (typeof body?.pipe !== 'function') throw new Error('S3 response body is not readable');
    return { body, size: response.ContentLength ?? null };
  }

  /**
   * Server-side copy inside the bucket (the bytes never pass through this
   * process), stored with `ServerSideEncryption: 'AES256'`. Content type and
   * metadata are copied from the source. Returns the new `VersionId`.
   */
  async copyObjectEncrypted(
    sourceKey: string,
    destinationKey: string,
  ): Promise<{ versionId: string | null }> {
    this.validateS3Key(sourceKey);
    this.validateS3Key(destinationKey);
    const res = await this.s3Client.send(
      new CopyObjectCommand({
        Bucket: this.bucketName,
        Key: destinationKey,
        CopySource: `${this.bucketName}/${sourceKey
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`,
        MetadataDirective: 'COPY',
        ServerSideEncryption: 'AES256',
      }),
    );
    return { versionId: res.VersionId ?? null };
  }

  /**
   * Reads an object back as a Buffer.
   *
   * Needed by anything that has to hand the bytes to something else in-process
   * — Vexi's vision tools re-read the document the user attached, and the API
   * bridge rebuilds a `multipart/form-data` request out of it. Signing a URL
   * and fetching it would work but pays a network round trip through the public
   * edge for a file this process can read directly.
   *
   * `validateS3Key` runs first for the same reason it does in `getPresignedUrl`:
   * the key can originate from a database row, and a traversal-shaped key must
   * never reach the client.
   */
  async downloadFile(key: string): Promise<Buffer> {
    this.validateS3Key(key);

    try {
      const response = await this.s3Client.send(
        new GetObjectCommand({ Bucket: this.bucketName, Key: key }),
      );

      const body = response.Body as
        | { transformToByteArray?: () => Promise<Uint8Array> }
        | undefined;

      if (!body?.transformToByteArray) {
        throw new Error('S3 response body is not readable');
      }

      return Buffer.from(await body.transformToByteArray());
    } catch (error: any) {
      this.logger.error(`Error downloading ${key} from S3: ${error.message}`);
      throw error;
    }
  }

  /**
   * The first `length` bytes of an object, and its whole size: what is shown of
   * a big file never brings the rest. An empty object answers no bytes.
   */
  async downloadHead(key: string, length: number): Promise<{ body: Buffer; size: number }> {
    this.validateS3Key(key);
    try {
      const response = await this.s3Client.send(
        new GetObjectCommand({ Bucket: this.bucketName, Key: key, Range: `bytes=0-${length - 1}` }),
      );
      const stream = response.Body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
      if (!stream?.transformToByteArray) throw new Error('S3 response body is not readable');
      const body = Buffer.from(await stream.transformToByteArray());
      const total = /\/(\d+)$/.exec(response.ContentRange ?? '')?.[1];
      return { body, size: total === undefined ? body.length : Number(total) };
    } catch (error) {
      // An empty object has no first byte to ask for.
      if ((error as { name?: string })?.name === 'InvalidRange') return { body: Buffer.alloc(0), size: 0 };
      throw error;
    }
  }

  /**
   * Starts a multipart upload (chunked public uploads). Returns the S3
   * `UploadId`; every part but the last must be at least 5 MiB.
   */
  async createMultipartUpload(key: string, contentType: string): Promise<string> {
    this.validateS3Key(key);
    const res = await this.s3Client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucketName,
        Key: key,
        ContentType: contentType,
      }),
    );
    if (!res.UploadId) throw new Error('S3 did not return an UploadId');
    return res.UploadId;
  }

  /** Uploads one part (1-based) and returns its ETag. */
  async uploadMultipartPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: Buffer,
  ): Promise<string> {
    this.validateS3Key(key);
    const res = await this.s3Client.send(
      new UploadPartCommand({
        Bucket: this.bucketName,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: body,
        ContentLength: body.length,
      }),
    );
    if (!res.ETag) throw new Error('S3 did not return an ETag for the part');
    return res.ETag;
  }

  /** Joins the parts (ordered by number) into the final object. */
  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>,
  ): Promise<void> {
    this.validateS3Key(key);
    await this.s3Client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucketName,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: [...parts]
            .sort((a, b) => a.partNumber - b.partNumber)
            .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      }),
    );
  }

  /** Drops an unfinished multipart upload (best effort: never throws). */
  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    try {
      this.validateS3Key(key);
      await this.s3Client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucketName,
          Key: key,
          UploadId: uploadId,
        }),
      );
    } catch (error: any) {
      this.logger.warn(`Could not abort multipart upload of ${key}: ${error?.message}`);
    }
  }

  /**
   * Streams an object and returns its sha256 and byte length without holding
   * it in memory (files assembled from parts are never hashed by the API).
   * With `versionId` it hashes exactly that version (the one a previous
   * `headObjectMeta` saw), so a later overwrite of the key cannot slip in
   * between the metadata check and the hash.
   */
  async hashObject(
    key: string,
    versionId?: string,
  ): Promise<{ sha256: string; size: number }> {
    this.validateS3Key(key);
    const res = await this.s3Client.send(
      new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        ...(versionId ? { VersionId: versionId } : {}),
      }),
    );
    const body = res.Body as Readable | undefined;
    if (!body || typeof (body as any)[Symbol.asyncIterator] !== 'function') {
      throw new Error('S3 response body is not readable');
    }
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buf.length;
      hash.update(buf);
    }
    return { sha256: hash.digest('hex'), size };
  }

  /**
   * Generates a presigned URL for viewing/downloading the file
   * @param key Path of the file in S3
   * @param expiresIn Expiration time in seconds (default 1 hour)
   */
  async getPresignedUrl(
    key: string,
    expiresIn = 3600,
    options?: { downloadName?: string },
  ): Promise<string> {
    try {
      this.validateS3Key(key);
      const command = new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        ...(options?.downloadName
          ? {
              ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(options.downloadName)}`,
            }
          : {}),
      });

      return await getSignedUrl(this.s3Client, command, { expiresIn });
    } catch (error) {
      this.logger.error(
        `Error generating presigned URL for ${key}: ${error.message}`,
      );
      throw error;
    }
  }

  /**
   * Presigned `PutObject` URL whose signature covers `Content-Type`,
   * `Content-Length` and `x-amz-server-side-encryption: AES256`: S3 refuses a
   * PUT with another type, another size or without encryption. The caller
   * must send exactly the returned `headers`. No checksum query parameters
   * are added (see `presignPutClient`). `expiresIn` in seconds.
   */
  async getPresignedPutUrl(
    key: string,
    opts: { contentType: string; contentLength: number; expiresIn: number },
  ): Promise<{ url: string; headers: Record<string, string> }> {
    this.validateS3Key(key);
    if (!Number.isSafeInteger(opts.contentLength) || opts.contentLength <= 0) {
      throw new BadRequestException('contentLength must be a positive integer');
    }
    if (!Number.isSafeInteger(opts.expiresIn) || opts.expiresIn <= 0) {
      throw new BadRequestException('expiresIn must be a positive integer');
    }
    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: key,
      ContentType: opts.contentType,
      ContentLength: opts.contentLength,
      ServerSideEncryption: 'AES256',
    });
    const url = await getSignedUrl(this.presignPutClient, command, {
      expiresIn: opts.expiresIn,
      // Keep these as signed HEADERS (not query parameters), so the browser
      // has to send them and S3 checks them against the signature.
      signableHeaders: new Set(['content-type', 'content-length']),
      unhoistableHeaders: new Set(['x-amz-server-side-encryption']),
    });
    return {
      url,
      headers: {
        'Content-Type': opts.contentType,
        'Content-Length': String(opts.contentLength),
        'x-amz-server-side-encryption': 'AES256',
      },
    };
  }

  /**
   * Deletes a file from S3
   * @param key Path of the file in S3
   * @param versionId Optional. Without it, on a versioned bucket S3 only adds a
   *   delete marker and the bytes stay; with it, that exact version (or delete
   *   marker) is removed for good. Pair it with `listObjectVersions` to purge.
   */
  async deleteFile(key: string, versionId?: string): Promise<void> {
    try {
      this.validateS3Key(key);
      const command = new DeleteObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        ...(versionId ? { VersionId: versionId } : {}),
      });

      await this.s3Client.send(command);
      this.logger.log(
        versionId
          ? `File version deleted successfully: ${key} (${versionId})`
          : `File deleted successfully: ${key}`,
      );
      if (!versionId) {
        await this.deleteOriginal(key);
        this.events?.emit(S3_FILE_DELETED, { key });
      }
    } catch (error) {
      this.logger.error(`Error deleting file from S3: ${error.message}`);
      throw error;
    }
  }

  /**
   * One page (up to 1000) of the objects under `prefix`, with their
   * `LastModified`. Used by retention sweeps that delete by age; pass the
   * returned `next_token` to read the next page (`null` when done), or
   * `startAfter` to resume after a key from an earlier listing.
   */
  async listObjectsPage(
    prefix: string,
    opts: { continuationToken?: string; startAfter?: string } = {},
  ): Promise<{
    objects: { key: string; last_modified: Date | null }[];
    next_token: string | null;
  }> {
    this.validateS3Key(prefix);
    const res = await this.s3Client.send(
      new ListObjectsV2Command({
        Bucket: this.bucketName,
        Prefix: prefix,
        ContinuationToken: opts.continuationToken,
        StartAfter: opts.continuationToken ? undefined : opts.startAfter,
        MaxKeys: 1000,
      }),
    );
    return {
      objects: (res.Contents ?? [])
        .filter((o): o is typeof o & { Key: string } => !!o.Key)
        .map((o) => ({ key: o.Key, last_modified: o.LastModified ?? null })),
      next_token: res.IsTruncated ? (res.NextContinuationToken ?? null) : null,
    };
  }

  /**
   * One page (up to 1000 entries) of every version AND delete marker under
   * `prefix`. On a versioned bucket a plain delete leaves the bytes behind;
   * purging means deleting each entry with `deleteFile(key, versionId)`.
   * Pass the returned markers to read the next page (both `null` when done).
   * On an unversioned bucket each object comes once with `version_id: 'null'`.
   */
  async listObjectVersions(
    prefix: string,
    opts: { keyMarker?: string; versionIdMarker?: string } = {},
  ): Promise<{
    versions: {
      key: string;
      version_id: string;
      is_latest: boolean;
      is_delete_marker: boolean;
      last_modified: Date | null;
    }[];
    next_key_marker: string | null;
    next_version_id_marker: string | null;
  }> {
    this.validateS3Key(prefix);
    const res = await this.s3Client.send(
      new ListObjectVersionsCommand({
        Bucket: this.bucketName,
        Prefix: prefix,
        KeyMarker: opts.keyMarker,
        VersionIdMarker: opts.keyMarker ? opts.versionIdMarker : undefined,
        MaxKeys: 1000,
      }),
    );
    type VersionEntry = {
      Key?: string;
      VersionId?: string;
      IsLatest?: boolean;
      LastModified?: Date;
    };
    const map = (entries: VersionEntry[] | undefined, isDeleteMarker: boolean) =>
      (entries ?? [])
        .filter((e) => !!e.Key)
        .map((e) => ({
          key: e.Key as string,
          version_id: e.VersionId ?? 'null',
          is_latest: e.IsLatest ?? false,
          is_delete_marker: isDeleteMarker,
          last_modified: e.LastModified ?? null,
        }));
    return {
      versions: [...map(res.Versions, false), ...map(res.DeleteMarkers, true)],
      next_key_marker: res.IsTruncated ? (res.NextKeyMarker ?? null) : null,
      next_version_id_marker: res.IsTruncated
        ? (res.NextVersionIdMarker ?? null)
        : null,
    };
  }

  /**
   * Deletes up to 1000 keys in one `DeleteObjects` call. Never throws for a
   * per-key failure: S3 reports them in `Errors` and they come back in
   * `failed`, so the caller keeps (and retries later) only what did not go.
   * A key that did not exist counts as deleted (S3 does not distinguish).
   */
  async deleteObjects(
    keys: string[],
  ): Promise<{ deleted: string[]; failed: { key: string; message: string }[] }> {
    if (keys.length === 0) return { deleted: [], failed: [] };
    if (keys.length > 1000) {
      throw new BadRequestException('deleteObjects accepts at most 1000 keys');
    }
    keys.forEach((key) => this.validateS3Key(key));
    const res = await this.s3Client.send(
      new DeleteObjectsCommand({
        Bucket: this.bucketName,
        Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: false },
      }),
    );
    const failed = (res.Errors ?? []).map((e) => ({
      key: e.Key ?? '',
      message: `${e.Code ?? 'Error'}: ${e.Message ?? ''}`.trim(),
    }));
    const failedKeys = new Set(failed.map((f) => f.key));
    return { deleted: keys.filter((k) => !failedKeys.has(k)), failed };
  }

  /**
   * Whether an object exists in the bucket. Never throws: an unreadable or
   * missing key is simply `false`, so callers can use it to pick between
   * candidates without wrapping every call in a try/catch.
   */
  async objectExists(key: string | null | undefined): Promise<boolean> {
    if (!key || !isSafeS3Key(key)) return false;

    try {
      await this.s3Client.send(
        new HeadObjectCommand({ Bucket: this.bucketName, Key: key }),
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Like `objectExists`, but only a real "not found" answer is `false`: any
   * other failure (network, throttling, 5xx, credentials) is rethrown, so the
   * caller can tell "the object is gone" from "S3 is unreachable".
   */
  async objectExistsStrict(key: string | null | undefined): Promise<boolean> {
    if (!key || !isSafeS3Key(key)) return false;

    try {
      await this.s3Client.send(
        new HeadObjectCommand({ Bucket: this.bucketName, Key: key }),
      );
      return true;
    } catch (error) {
      if (isS3NotFoundError(error)) return false;
      throw error;
    }
  }

  /**
   * Returns the `Content-Type` and `Content-Length` of an object via a HEAD
   * request, or `null` if the object does not exist / is unreachable.
   *
   * Use when the caller needs metadata without downloading the bytes — e.g.
   * `getPaymentReceiptUrl` decides whether the FE should preview an image or
   * render a PDF based on the MIME stored at upload time. Never throws on
   * missing objects: returns `null` so callers can branch on it cleanly.
   */
  async headObject(
    key: string | null | undefined,
  ): Promise<{ contentType: string | null; contentLength: number | null } | null> {
    if (!key || !isSafeS3Key(key)) return null;

    try {
      const response = await this.s3Client.send(
        new HeadObjectCommand({ Bucket: this.bucketName, Key: key }),
      );
      return {
        contentType: response.ContentType ?? null,
        contentLength:
          response.ContentLength !== undefined
            ? Number(response.ContentLength)
            : null,
      };
    } catch {
      return null;
    }
  }

  /**
   * HEAD with the fields an integrity check needs: type, length, `VersionId`
   * (null on an unversioned bucket), `ServerSideEncryption` and `ETag`.
   * Returns `null` only when S3 says the object does not exist; any other
   * failure (network, throttling, credentials) is rethrown, so the caller can
   * tell "not uploaded yet" from "S3 is unreachable". An unsafe key throws.
   * `headObject` keeps its current contract.
   */
  async headObjectMeta(key: string): Promise<{
    contentType: string | null;
    contentLength: number | null;
    versionId: string | null;
    serverSideEncryption: string | null;
    eTag: string | null;
  } | null> {
    this.validateS3Key(key);
    try {
      const response = await this.s3Client.send(
        new HeadObjectCommand({ Bucket: this.bucketName, Key: key }),
      );
      return {
        contentType: response.ContentType ?? null,
        contentLength:
          response.ContentLength !== undefined
            ? Number(response.ContentLength)
            : null,
        versionId: response.VersionId ?? null,
        serverSideEncryption: response.ServerSideEncryption ?? null,
        eTag: response.ETag ?? null,
      };
    } catch (error) {
      if (isS3NotFoundError(error)) return null;
      throw error;
    }
  }

  /**
   * Drops every derived PWA icon cached under a tenant's base path.
   *
   * `getOrCreatePwaIcon` treats an existing derived object as authoritative and
   * never re-renders it, so WITHOUT this the icon a tenant installed with is
   * frozen forever: changing the logo or the brand color has no visible effect.
   *
   * Deletes run CONCURRENTLY and without a preceding HeadObject: this sits in
   * the request path of a settings save, and four sequential head+delete pairs
   * would add eight S3 round-trips to a user-facing PUT. `DeleteObject` is
   * idempotent — deleting an object that was never derived is a no-op, so the
   * existence check bought nothing but latency.
   *
   * Best-effort: one failed delete must not abort the rest, nor fail the write
   * that triggered it.
   *
   * @returns how many deletes completed without error (an object that never
   *          existed counts as one — S3 does not distinguish)
   */
  async deleteDerivedPwaIcons(basePath: string): Promise<number> {
    const prefix = this.s3PathHelper.buildPwaIconPath(basePath);

    const results = await Promise.allSettled(
      PWA_ICON_VARIANTS.map((variant) =>
        this.deleteFile(`${prefix}/${variant}.png`),
      ),
    );

    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.warn(
          `Could not drop a derived PWA icon under ${prefix}: ` +
            `${this.describeError(result.reason)}`,
        );
      }
    }

    return results.filter((result) => result.status === 'fulfilled').length;
  }

  /**
   * Firma la miniatura (`thumb_<archivo>`) de una imagen, para listas pequeñas.
   *
   * No comprueba que exista: las fotos viejas o importadas pueden no tenerla y
   * preguntar a S3 por cada una frenaría la respuesta. Quien la muestra debe
   * caer a la imagen completa si no carga. Una URL externa no tiene miniatura:
   * devuelve `null`.
   */
  async signThumbnailUrl(
    keyOrUrl: string | null | undefined,
  ): Promise<string | null> {
    if (!keyOrUrl) return null;
    const key = extractS3KeyFromUrl(keyOrUrl, this.bucketName);
    if (!key || !isS3Key(key)) return null;
    return (await this.signUrl(key, true)) ?? null;
  }

  /**
   * Signs a URL for a given S3 key, optionally targeting a thumbnail.
   * If the URL is already an external HTTP(S) URL (not our bucket), returns it as is.
   */
  async signUrl(
    keyOrUrl: string | null | undefined,
    useThumbnail = false,
    expiresIn = 24 * 60 * 60,
  ): Promise<string | undefined> {
    if (!keyOrUrl) {
      return undefined;
    }

    // If it's an HTTP URL, check if it's an S3 URL targeting our bucket
    let targetKey = keyOrUrl;
    if (keyOrUrl.startsWith('http://') || keyOrUrl.startsWith('https://')) {
      const extractedKey = extractS3KeyFromUrl(keyOrUrl, this.bucketName);
      if (!extractedKey || extractedKey === keyOrUrl) {
        // External URL (not our S3 bucket) — return as-is
        return keyOrUrl;
      }
      // It was an S3 URL for our bucket (signed or unsigned) — use the extracted key
      targetKey = extractedKey;
    }

    if (useThumbnail) {
      const pathParts = targetKey.split('/');
      const fileName = pathParts.pop();
      const thumbKey = [...pathParts, `thumb_${fileName}`].join('/');

      try {
        return await this.getPresignedUrl(thumbKey, expiresIn);
      } catch {
        // Return original key signature as fallback
        return this.getPresignedUrl(targetKey, expiresIn);
      }
    }

    return this.getPresignedUrl(targetKey, expiresIn);
  }

  /**
   * Generates and uploads favicon files in multiple sizes from a logo buffer.
   * Creates 16x16, 32x32, and 192x192 PNG favicons optimized for browsers and PWA.
   *
   * @param logoBuffer - Buffer of the logo image
   * @param basePath - S3 base path for favicons (caller should use S3PathHelper)
   * @returns Object with favicon key and generated sizes, or null if failed
   */
  async generateAndUploadFaviconFromLogo(
    logoBuffer: Buffer,
    basePath: string,
  ): Promise<{ faviconKey: string; sizes: number[] } | null> {
    try {
      const sizes = [16, 32, 192];
      let mainFaviconKey: string | undefined;

      for (const size of sizes) {
        // Resize image to square using cover fit mode
        const resized = await sharp(logoBuffer)
          .resize(size, size, { fit: 'cover' })
          .png() // Use PNG format for better browser support
          .toBuffer();

        const fileName = `favicon-${size}.png`;
        const key = `${basePath}/${fileName}`;

        // Upload to S3
        await this.uploadToS3(resized, key, 'image/png');

        // Track the main favicon (16x16) for storage in domain config
        if (size === 16) {
          mainFaviconKey = key;
        }

        this.logger.log(`Favicon generated: ${key} (${size}x${size})`);
      }

      if (!mainFaviconKey) {
        throw new Error('Failed to generate main favicon');
      }

      return { faviconKey: mainFaviconKey, sizes };
    } catch (error) {
      this.logger.error(`Error generating favicon: ${error.message}`);
      return null;
    }
  }

  /**
   * Returns the PNG buffer of a PWA icon derived from the tenant logo.
   *
   * Reads `{buildPwaIconPath(basePath)}/{variant}.png` from S3 when it already
   * exists; otherwise derives it from `logoKey` with sharp, persists it under
   * that key and returns it.
   *
   * The binary is ALWAYS served by the backend: this never signs a URL and
   * never makes the derived object public.
   *
   * @param logoKey - S3 key (or legacy S3 URL) of the tenant logo
   * @param basePath - S3 base path of the tenant (see `S3PathHelper`)
   * @param variant - PWA icon variant to produce
   * @param backgroundColor - opaque hex background, e.g. '#2F6F4E'
   * @param version - PWA icon version (hash of logo + color). When given, the
   *   derived PNG lives under `branding/pwa/{version}/`, so a new logo can
   *   never reuse the PNG derived from the previous one.
   * @throws PwaIconDerivationError when the icon cannot be produced
   */
  async getOrCreatePwaIcon(
    logoKey: string,
    basePath: string,
    variant: PwaIconVariant,
    backgroundColor: string,
    version?: string,
  ): Promise<Buffer> {
    const spec: PwaIconSpec | undefined = PWA_ICON_SPECS[variant];
    if (!spec) {
      throw new PwaIconDerivationError(
        `Unsupported PWA icon variant: ${String(variant)}`,
      );
    }

    const background = this.normalizePwaBackground(backgroundColor);
    if (version !== undefined && !/^[a-z0-9]{1,32}$/.test(version)) {
      throw new PwaIconDerivationError(
        `Invalid PWA icon version for ${variant}`,
      );
    }
    const pwaPath = this.s3PathHelper.buildPwaIconPath(basePath);
    const derivedKey = version
      ? `${pwaPath}/${version}/${variant}.png`
      : `${pwaPath}/${variant}.png`;
    this.validateS3Key(derivedKey);

    const cached = await this.readCachedPwaIcon(derivedKey);
    if (cached) {
      return cached;
    }

    // Tolerate legacy rows that stored a full S3 URL instead of the key
    const sourceKey = extractS3KeyFromUrl(logoKey);
    if (!sourceKey || !isSafeS3Key(sourceKey)) {
      throw new PwaIconDerivationError(
        `Invalid source logo key for PWA icon ${variant}`,
      );
    }

    let logoBuffer: Buffer;
    try {
      logoBuffer = await this.downloadImage(sourceKey);
    } catch (error) {
      throw new PwaIconDerivationError(
        `Source logo "${sourceKey}" could not be read from S3`,
        error,
      );
    }

    if (!logoBuffer || logoBuffer.length === 0) {
      throw new PwaIconDerivationError(
        `Source logo "${sourceKey}" is empty; cannot derive PWA icon ${variant}`,
      );
    }

    await this.assertUsablePwaSource(logoBuffer, sourceKey, variant);

    let icon: Buffer;
    try {
      icon = await this.renderPwaIcon(logoBuffer, spec, background);
    } catch (error) {
      throw new PwaIconDerivationError(
        `Failed to derive PWA icon ${variant} from "${sourceKey}"`,
        error,
      );
    }

    if (icon.length === 0) {
      throw new PwaIconDerivationError(
        `Derived PWA icon ${variant} from "${sourceKey}" is empty`,
      );
    }

    // Caching is best-effort: a failed upload must not fail the request
    try {
      await this.uploadToS3(icon, derivedKey, 'image/png');
      this.logger.log(
        `PWA icon derived and cached: ${derivedKey} (${spec.size}x${spec.size})`,
      );
    } catch (error) {
      this.logger.warn(
        `PWA icon ${derivedKey} derived but could not be cached: ${this.describeError(error)}`,
      );
    }

    return icon;
  }

  /**
   * Rejects a source image too small to become a legible app icon.
   *
   * Throws `PwaIconDerivationError`, which `resolveIconBuffer` already degrades
   * to the Vendix brand icon, so the failure mode is a correct foreign mark
   * rather than an unreadable own one. Unreadable metadata is treated as a
   * rejection too: sharp could not measure it, so neither can we vouch for it.
   */
  private async assertUsablePwaSource(
    logoBuffer: Buffer,
    sourceKey: string,
    variant: PwaIconVariant,
  ): Promise<void> {
    let width: number | undefined;
    let height: number | undefined;

    try {
      ({ width, height } = await sharp(logoBuffer).metadata());
    } catch (error) {
      throw new PwaIconDerivationError(
        `Source "${sourceKey}" could not be measured for PWA icon ${variant}`,
        error,
      );
    }

    const shortestSide = Math.min(width ?? 0, height ?? 0);

    if (shortestSide < MIN_PWA_SOURCE_PX) {
      throw new PwaIconDerivationError(
        `Source "${sourceKey}" is ${width ?? '?'}x${height ?? '?'}, below the ` +
          `${MIN_PWA_SOURCE_PX}px floor for PWA icon ${variant}`,
      );
    }
  }

  /**
   * Reads an already-derived PWA icon. Returns null when it is not cached yet
   * (or is unreadable), so the caller falls back to derivation.
   */
  private async readCachedPwaIcon(key: string): Promise<Buffer | null> {
    try {
      await this.s3Client.send(
        new HeadObjectCommand({ Bucket: this.bucketName, Key: key }),
      );
    } catch {
      // Not generated yet — expected on first request per tenant/variant
      return null;
    }

    try {
      const cached = await this.downloadImage(key);
      return cached && cached.length > 0 ? cached : null;
    } catch (error) {
      this.logger.warn(
        `Cached PWA icon ${key} is unreadable, regenerating: ${this.describeError(error)}`,
      );
      return null;
    }
  }

  /**
   * Renders the square, OPAQUE PNG for a PWA icon spec.
   *
   * `inscribeRatio < 1` inscribes the logo inside the canvas so it survives
   * the Android adaptive-icon (maskable) safe-zone crop.
   */
  private async renderPwaIcon(
    logoBuffer: Buffer,
    spec: PwaIconSpec,
    background: string,
  ): Promise<Buffer> {
    const { size, inscribeRatio } = spec;

    if (inscribeRatio >= 1) {
      return sharp(logoBuffer)
        .resize(size, size, { fit: 'contain', background })
        .flatten({ background })
        .png()
        .toBuffer();
    }

    const inscribedSize = Math.max(1, Math.round(size * inscribeRatio));
    const inscribed = await sharp(logoBuffer)
      .resize(inscribedSize, inscribedSize, { fit: 'contain', background })
      .flatten({ background })
      .png()
      .toBuffer();

    const composed = await sharp({
      create: {
        width: size,
        height: size,
        channels: 3,
        background,
      },
    })
      .composite([{ input: inscribed, gravity: 'centre' }])
      .png()
      .toBuffer();

    // sharp applies `flatten` BEFORE `composite` within a single pipeline, so
    // the alpha channel introduced by the overlay must be dropped in a second
    // pass — otherwise Safari renders the remaining transparency as black.
    return sharp(composed).flatten({ background }).png().toBuffer();
  }

  /**
   * Ensures the PWA icon background is an opaque hex color usable by sharp.
   * Falls back to white instead of failing the whole icon.
   */
  private normalizePwaBackground(backgroundColor: string): string {
    const candidate = (backgroundColor ?? '').trim();

    if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(candidate)) {
      return candidate;
    }

    this.logger.warn(
      `Invalid PWA icon background "${backgroundColor}", falling back to #FFFFFF`,
    );
    return '#FFFFFF';
  }

  private describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * Splits a markdown image destination into its URL/key and optional trailing title
   * (e.g. `global/a.webp "Step 1"` or `<global/a.webp>`).
   */
  private parseMarkdownImageTarget(rawTarget: string): {
    url: string;
    wrapped: boolean;
    suffix: string;
  } {
    const trimmed = rawTarget.trim();
    if (trimmed.startsWith('<')) {
      const closeIndex = trimmed.indexOf('>');
      if (closeIndex > 1) {
        return {
          url: trimmed.slice(1, closeIndex).trim(),
          wrapped: true,
          suffix: trimmed.slice(closeIndex + 1),
        };
      }
    }

    const titleMatch = /^(\S+)(\s+["'][\s\S]*["'])$/.exec(trimmed);
    if (titleMatch) {
      return {
        url: titleMatch[1],
        wrapped: false,
        suffix: titleMatch[2],
      };
    }

    return { url: trimmed, wrapped: false, suffix: '' };
  }

  /**
   * Returns true only for safe, relative S3 object keys (excludes HTTP(S) URLs,
   * other URI schemes like `data:` / `javascript:`, root/protocol-relative paths,
   * and traversal patterns).
   */
  private isSignableMarkdownS3Key(value: string): boolean {
    if (!isS3Key(value)) return false;
    const trimmed = value.trim();
    if (!trimmed || trimmed.startsWith('/')) return false;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;
    return isSafeS3Key(trimmed);
  }

  /**
   * Sanitizes markdown content for storage by replacing own-bucket S3 URLs with S3 keys.
   * External URLs (including foreign S3 buckets) are preserved untouched.
   *
   * @param content - Markdown content potentially containing signed S3 URLs
   * @returns Content with own-bucket URLs replaced by S3 keys
   */
  sanitizeMarkdownContent(content: string): string {
    if (!content) {
      return content;
    }

    const markdownImageRegex = /!\[([^\]]*)\]\(([^)]+)\)/g;

    return content.replace(markdownImageRegex, (match, alt, rawTarget) => {
      const { url, wrapped, suffix } = this.parseMarkdownImageTarget(rawTarget);
      if (!url) return match;
      const key = extractS3KeyFromUrl(url, this.bucketName);
      if (!key || key === url) return match;
      const destination = wrapped ? `<${key}>` : key;
      return `![${alt}](${destination}${suffix})`;
    });
  }

  /**
   * Signs markdown content by replacing S3 keys (and expired/unsigned URLs of
   * our bucket) with fresh presigned URLs. External URLs and unsafe keys are
   * preserved without throwing.
   *
   * @param content - Markdown content potentially containing S3 keys or S3 URLs
   * @param expiresIn - Optional presigned URL TTL in seconds (defaults to 24h)
   * @returns Content with S3 keys replaced by fresh signed URLs
   */
  async signMarkdownContent(
    content: string,
    expiresIn?: number,
  ): Promise<string> {
    if (!content) {
      return content;
    }

    // First, sanitize: replace any signed/expired own-bucket S3 URLs with their S3 keys
    const sanitized = this.sanitizeMarkdownContent(content);

    const markdownImageRegex = /!\[([^\]]*)\]\(([^)]+)\)/g;
    const matches = [...sanitized.matchAll(markdownImageRegex)];

    if (matches.length === 0) {
      return sanitized;
    }

    // Deduplicate signing per unique S3 key in this document
    const signedByKey = new Map<string, Promise<string | undefined>>();
    const signKey = (key: string): Promise<string | undefined> => {
      let pending = signedByKey.get(key);
      if (!pending) {
        pending = (
          expiresIn !== undefined
            ? this.getPresignedUrl(key, expiresIn)
            : this.signUrl(key)
        ).catch((error) => {
          this.logger?.warn?.(
            `Could not sign markdown image key "${key}": ${this.describeError(error)}`,
          );
          return undefined;
        });
        signedByKey.set(key, pending);
      }
      return pending;
    };

    const parts: string[] = [];
    let cursor = 0;

    for (const match of matches) {
      const index = match.index ?? 0;
      const [fullMatch, alt, rawTarget] = match;
      parts.push(sanitized.slice(cursor, index));

      const { url, wrapped, suffix } = this.parseMarkdownImageTarget(rawTarget);
      if (this.isSignableMarkdownS3Key(url)) {
        const signedUrl = await signKey(url);
        if (signedUrl) {
          const destination = wrapped ? `<${signedUrl}>` : signedUrl;
          parts.push(`![${alt}](${destination}${suffix})`);
        } else {
          parts.push(fullMatch);
        }
      } else {
        parts.push(fullMatch);
      }

      cursor = index + fullMatch.length;
    }

    parts.push(sanitized.slice(cursor));
    return parts.join('');
  }

  /**
   * Sanitizes a URL or key for database storage.
   * Extracts the S3 key from signed URLs to prevent storing expiring URLs.
   *
   * IMPORTANT: Always use this method before saving image URLs to the database.
   * Signed URLs expire (typically 24 hours), causing images to become inaccessible.
   *
   * @param urlOrKey - A signed S3 URL, an S3 key, or null/undefined
   * @returns The S3 key suitable for storage, or null if input is null/undefined
   *
   * @example
   * // Before saving to database:
   * const keyToStore = this.s3Service.sanitizeForStorage(dto.image_url);
   * await prisma.products.update({ data: { image_url: keyToStore } });
   */
  sanitizeForStorage(urlOrKey: string | null | undefined): string | null {
    return extractS3KeyFromUrl(urlOrKey, this.bucketName);
  }

  /**
   * Downloads an image from S3 and returns it as a Buffer.
   * Useful for processing images that are already stored.
   *
   * @param key - S3 key of the image to download
   * @returns Buffer of the image data
   */
  async downloadImage(key: string): Promise<Buffer> {
    try {
      const command = new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });

      const response = await this.s3Client.send(command);

      // Convert stream to buffer
      const chunks: Uint8Array[] = [];
      const stream = response.Body as any;

      for await (const chunk of stream) {
        chunks.push(chunk);
      }

      return Buffer.concat(chunks);
    } catch (error) {
      this.logger.error(`Error downloading image from S3: ${error.message}`);
      throw error;
    }
  }

  /**
   * Validates that an S3 key does not contain path traversal sequences.
   * Defense-in-depth: called before any S3 read/delete operation.
   * @throws BadRequestException if the key contains path traversal patterns
   */
  private validateS3Key(key: string): void {
    if (!isSafeS3Key(key)) {
      throw new BadRequestException('Invalid S3 key: path traversal detected');
    }
  }
}

/** QUI-1131 · Email-safe output format of an uploaded image. */
export function emailImageTarget(
  format: string | undefined,
  hasAlpha: boolean,
): { ext: 'gif' | 'png' | 'jpg'; contentType: string } {
  if (format === 'gif') return { ext: 'gif', contentType: 'image/gif' };
  if (format === 'png' || hasAlpha) return { ext: 'png', contentType: 'image/png' };
  return { ext: 'jpg', contentType: 'image/jpeg' };
}
