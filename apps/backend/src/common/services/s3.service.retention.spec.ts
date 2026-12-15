import { DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { S3Service } from './s3.service';

describe('S3Service retention helpers (importador T0.6)', () => {
  const send = jest.fn();
  const service = Object.create(S3Service.prototype) as S3Service;
  Object.assign(service, {
    s3Client: { send },
    bucketName: 'bucket',
    logger: { error: jest.fn(), warn: jest.fn(), log: jest.fn() },
  });
  const lastCommand = () => send.mock.calls.at(-1)[0];

  beforeEach(() => send.mockReset());

  it('lists one page with LastModified and the next token', async () => {
    const at = new Date('2026-12-01T00:00:00Z');
    send.mockResolvedValue({
      Contents: [{ Key: 'tmp/bulk-products/1/a.xlsx', LastModified: at }, {}],
      IsTruncated: true,
      NextContinuationToken: 'tok-2',
    });
    await expect(service.listObjectsPage('tmp/bulk-products/')).resolves.toEqual({
      objects: [{ key: 'tmp/bulk-products/1/a.xlsx', last_modified: at }],
      next_token: 'tok-2',
    });
    expect(lastCommand()).toBeInstanceOf(ListObjectsV2Command);
    expect(lastCommand().input).toMatchObject({
      Bucket: 'bucket',
      Prefix: 'tmp/bulk-products/',
      MaxKeys: 1000,
    });
  });

  it('resumes after a key when there is no continuation token', async () => {
    send.mockResolvedValue({ Contents: [], IsTruncated: false });
    await expect(
      service.listObjectsPage('ai-scans/', { startAfter: 'ai-scans/9/x' }),
    ).resolves.toEqual({ objects: [], next_token: null });
    expect(lastCommand().input).toMatchObject({ StartAfter: 'ai-scans/9/x' });
    expect(lastCommand().input.ContinuationToken).toBeUndefined();
  });

  it('deletes in one call and returns the per-key failures apart', async () => {
    send.mockResolvedValue({
      Errors: [{ Key: 'imports/1/2/p/b', Code: 'AccessDenied', Message: 'no' }],
    });
    await expect(
      service.deleteObjects(['imports/1/2/p/a', 'imports/1/2/p/b']),
    ).resolves.toEqual({
      deleted: ['imports/1/2/p/a'],
      failed: [{ key: 'imports/1/2/p/b', message: 'AccessDenied: no' }],
    });
    expect(lastCommand()).toBeInstanceOf(DeleteObjectsCommand);
    expect(lastCommand().input.Delete.Objects).toEqual([
      { Key: 'imports/1/2/p/a' },
      { Key: 'imports/1/2/p/b' },
    ]);
  });

  it('does not call S3 for an empty list and refuses more than 1000 keys', async () => {
    await expect(service.deleteObjects([])).resolves.toEqual({ deleted: [], failed: [] });
    expect(send).not.toHaveBeenCalled();
    const many = Array.from({ length: 1001 }, (_, i) => `ai-scans/k${i}`);
    await expect(service.deleteObjects(many)).rejects.toThrow('at most 1000');
  });

  it('refuses a traversal key before calling S3', async () => {
    await expect(service.deleteObjects(['imports/../secret'])).rejects.toThrow(
      'Invalid S3 key',
    );
    expect(send).not.toHaveBeenCalled();
  });
});
