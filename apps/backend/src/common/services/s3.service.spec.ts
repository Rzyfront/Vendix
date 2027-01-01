import { createHash } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { S3Service } from './s3.service';
import { S3PathHelper } from '../helpers/s3-path.helper';
import { InMemoryS3Double } from '../../domains/store/imports/ingest/testing/in-memory-s3.double';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function makeService(): S3Service {
  const env: Record<string, string> = {
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'AKIATESTKEY',
    AWS_SECRET_ACCESS_KEY: 'test-secret',
    AWS_S3_BUCKET: 'test-bucket',
  };
  const config = { get: (k: string) => env[k] } as unknown as ConfigService;
  return new S3Service(config, new S3PathHelper());
}

const KEY = `imports/1/2/0b7f8c1e-2a8f-4a6e-9a43-6d5d3c8f9e10/${'a'.repeat(64)}`;

describe('S3Service · importer additions (u1-03)', () => {
  describe('getPresignedPutUrl', () => {
    it('signs Content-Type, Content-Length and AES256 as headers, 10 min, without checksum params', async () => {
      const service = makeService();
      const { url, headers } = await service.getPresignedPutUrl(KEY, {
        contentType: 'text/csv',
        contentLength: 30 * 1024 * 1024,
        expiresIn: 600,
      });
      const parsed = new URL(url);
      expect(parsed.pathname).toContain(KEY);
      expect(parsed.searchParams.get('X-Amz-Expires')).toBe('600');
      expect(parsed.searchParams.get('X-Amz-SignedHeaders')!.split(';')).toEqual(
        expect.arrayContaining([
          'content-length',
          'content-type',
          'host',
          'x-amz-server-side-encryption',
        ]),
      );
      // A checksum of the empty body in the URL would make S3 refuse the PUT.
      const params = [...parsed.searchParams.keys()].map((k) => k.toLowerCase());
      expect(params.some((k) => k.startsWith('x-amz-checksum'))).toBe(false);
      expect(params).not.toContain('x-amz-sdk-checksum-algorithm');
      // Encryption travels as a header the client must send, never as a query param.
      expect(params).not.toContain('x-amz-server-side-encryption');
      expect(headers).toEqual({
        'Content-Type': 'text/csv',
        'Content-Length': String(30 * 1024 * 1024),
        'x-amz-server-side-encryption': 'AES256',
      });
    });

    it('rejects an unsafe key and a non-positive length before signing', async () => {
      const service = makeService();
      await expect(
        service.getPresignedPutUrl('imports/../x', {
          contentType: 'text/csv',
          contentLength: 10,
          expiresIn: 600,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.getPresignedPutUrl(KEY, { contentType: 'text/csv', contentLength: 0, expiresIn: 600 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  it('putObjectEncrypted stores with AES256 and explicit ContentLength', async () => {
    const service = makeService();
    const bucket = new InMemoryS3Double({ versioned: true });
    bucket.installOn(service);
    const body = Buffer.from('a,b\n1,2\n');
    const res = await service.putObjectEncrypted(KEY, body, 'text/csv');
    expect(res.versionId).toBe('v1');
    expect(bucket.sent[0]).toEqual({
      name: 'PutObjectCommand',
      input: expect.objectContaining({
        Key: KEY,
        ContentLength: body.length,
        ServerSideEncryption: 'AES256',
        ContentType: 'text/csv',
      }),
    });
    expect(bucket.versionsOf(KEY)[0].sse).toBe('AES256');
  });

  it('copyObjectEncrypted copies server-side into an AES256 object', async () => {
    const service = makeService();
    const bucket = new InMemoryS3Double();
    bucket.installOn(service);
    const source = 'ai-attachments/7/factura de junio.pdf';
    bucket.seed(source, Buffer.from('%PDF-1.4'), 'application/pdf');
    await service.copyObjectEncrypted(source, KEY);
    expect(bucket.sent[0].input.CopySource).toBe(
      'test-bucket/ai-attachments/7/factura%20de%20junio.pdf',
    );
    const copy = bucket.versionsOf(KEY)[0];
    expect(copy.sse).toBe('AES256');
    expect(copy.contentType).toBe('application/pdf');
    expect(copy.body!.toString()).toBe('%PDF-1.4');
  });

  describe('headObjectMeta / headObject', () => {
    it('headObjectMeta returns VersionId and the encryption', async () => {
      const service = makeService();
      const bucket = new InMemoryS3Double({ versioned: true });
      bucket.installOn(service);
      await service.putObjectEncrypted(KEY, Buffer.from('x'), 'text/plain');
      await expect(service.headObjectMeta(KEY)).resolves.toEqual({
        contentType: 'text/plain',
        contentLength: 1,
        versionId: 'v1',
        serverSideEncryption: 'AES256',
        eTag: '"etag-v1"',
      });
    });

    it('headObjectMeta is null only for a missing object and rethrows other failures', async () => {
      const service = makeService();
      const bucket = new InMemoryS3Double();
      bucket.installOn(service);
      await expect(service.headObjectMeta(KEY)).resolves.toBeNull();
      (service as unknown as { s3Client: unknown }).s3Client = {
        send: () => Promise.reject(Object.assign(new Error('SlowDown'), { $metadata: { httpStatusCode: 503 } })),
      };
      await expect(service.headObjectMeta(KEY)).rejects.toThrow('SlowDown');
      await expect(service.headObjectMeta('a/../b')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('headObject keeps its contract: only type and length, null when missing or failing', async () => {
      const service = makeService();
      const bucket = new InMemoryS3Double({ versioned: true });
      bucket.installOn(service);
      await service.putObjectEncrypted(KEY, Buffer.from('xyz'), 'text/plain');
      await expect(service.headObject(KEY)).resolves.toEqual({
        contentType: 'text/plain',
        contentLength: 3,
      });
      await expect(service.headObject('imports/none')).resolves.toBeNull();
      await expect(service.headObject('a/../b')).resolves.toBeNull();
    });
  });

  describe('deleteFile / listObjectVersions on a versioned bucket', () => {
    it('deleteFile without versionId sends no VersionId (current callers unchanged) and only hides the bytes', async () => {
      const service = makeService();
      const bucket = new InMemoryS3Double({ versioned: true });
      bucket.installOn(service);
      await service.putObjectEncrypted(KEY, Buffer.from('x'), 'text/plain');
      await service.deleteFile(KEY);
      const del = bucket.sent.find((c) => c.name === 'DeleteObjectCommand')!;
      expect(del.input).toEqual({ Bucket: 'test-bucket', Key: KEY });
      expect(bucket.liveKeys()).toEqual([]);
      const listed = await service.listObjectVersions('imports/1/2/');
      expect(listed.versions).toHaveLength(2); // the data version + the delete marker
    });

    it('listing every version and deleting each with its versionId leaves the prefix empty', async () => {
      const service = makeService();
      const bucket = new InMemoryS3Double({ versioned: true });
      bucket.installOn(service);
      const prefix = 'imports/1/2/0b7f8c1e-2a8f-4a6e-9a43-6d5d3c8f9e10/';
      await service.putObjectEncrypted(KEY, Buffer.from('v1'), 'text/plain');
      await service.putObjectEncrypted(KEY, Buffer.from('v2'), 'text/plain');
      await service.putObjectEncrypted(`${prefix}pages/1-1.txt`, Buffer.from('t'), 'text/plain');
      await service.deleteFile(KEY); // delete marker
      await service.putObjectEncrypted('imports/1/3/other', Buffer.from('o'), 'text/plain');

      const listed = await service.listObjectVersions(prefix);
      expect(listed.next_key_marker).toBeNull();
      expect(listed.next_version_id_marker).toBeNull();
      expect(listed.versions).toHaveLength(4);
      expect(listed.versions.filter((v) => v.is_delete_marker)).toHaveLength(1);
      expect(listed.versions.every((v) => v.key.startsWith(prefix))).toBe(true);

      for (const v of listed.versions) await service.deleteFile(v.key, v.version_id);
      const deletes = bucket.sent.filter((c) => c.name === 'DeleteObjectCommand' && c.input.VersionId);
      expect(deletes).toHaveLength(4);

      await expect(service.listObjectVersions(prefix)).resolves.toEqual({
        versions: [],
        next_key_marker: null,
        next_version_id_marker: null,
      });
      // Other prefixes are untouched.
      expect(bucket.liveKeys()).toEqual(['imports/1/3/other']);
    });

    it('listObjectVersions forwards the pagination markers and validates the prefix', async () => {
      const service = makeService();
      const send = jest.fn().mockResolvedValue({
        Versions: [{ Key: 'imports/a', VersionId: 'v9', IsLatest: true }],
        IsTruncated: true,
        NextKeyMarker: 'imports/a',
        NextVersionIdMarker: 'v9',
      });
      (service as unknown as { s3Client: unknown }).s3Client = { send };
      const page = await service.listObjectVersions('imports/', { keyMarker: 'imports/0', versionIdMarker: 'v1' });
      expect(send.mock.calls[0][0].input).toEqual(
        expect.objectContaining({ Prefix: 'imports/', KeyMarker: 'imports/0', VersionIdMarker: 'v1', MaxKeys: 1000 }),
      );
      expect(page.next_key_marker).toBe('imports/a');
      expect(page.next_version_id_marker).toBe('v9');
      await expect(service.listObjectVersions('../')).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  it('downloadHead asks only for the first bytes and says the whole size; an empty object has none', async () => {
    const service = makeService();
    const bucket = new InMemoryS3Double({ versioned: true });
    bucket.installOn(service);
    await service.putObjectEncrypted(KEY, Buffer.from('0123456789'), 'text/plain');
    await expect(service.downloadHead(KEY, 4)).resolves.toEqual({ body: Buffer.from('0123'), size: 10 });
    expect(bucket.sent.at(-1)).toEqual({ name: 'GetObjectCommand', input: expect.objectContaining({ Key: KEY, Range: 'bytes=0-3' }) });
    await expect(service.downloadHead(KEY, 50)).resolves.toEqual({ body: Buffer.from('0123456789'), size: 10 });
    await service.putObjectEncrypted(KEY, Buffer.alloc(0), 'text/plain');
    await expect(service.downloadHead(KEY, 4)).resolves.toEqual({ body: Buffer.alloc(0), size: 0 });
    await expect(service.downloadHead(`${KEY}x`, 4)).rejects.toMatchObject({ name: 'NoSuchKey' });
    await expect(service.downloadHead('../x', 4)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('hashObject hashes the requested version, or the latest without one', async () => {
    const service = makeService();
    const bucket = new InMemoryS3Double({ versioned: true });
    bucket.installOn(service);
    const first = Buffer.from('first');
    const second = Buffer.from('second!');
    await service.putObjectEncrypted(KEY, first, 'text/plain');
    await service.putObjectEncrypted(KEY, second, 'text/plain');
    await expect(service.hashObject(KEY, 'v1')).resolves.toEqual({ sha256: sha(first), size: first.length });
    await expect(service.hashObject(KEY)).resolves.toEqual({ sha256: sha(second), size: second.length });
    const gets = bucket.sent.filter((c) => c.name === 'GetObjectCommand');
    expect(gets[1].input).toEqual({ Bucket: 'test-bucket', Key: KEY });
  });
});
