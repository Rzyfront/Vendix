import { ConfigService } from '@nestjs/config';
import { S3Service } from './s3.service';
import { S3PathHelper } from '../helpers/s3-path.helper';

const env: Record<string, string> = {
  AWS_REGION: 'us-east-1',
  AWS_ACCESS_KEY_ID: 'AKIATESTKEY',
  AWS_SECRET_ACCESS_KEY: 'test-secret',
  AWS_S3_BUCKET: 'test-bucket',
};
const service = new S3Service(
  { get: (k: string) => env[k] } as unknown as ConfigService,
  new S3PathHelper(),
);

describe('S3Service.signThumbnailUrl', () => {
  it('firma `thumb_<archivo>` en la misma carpeta', async () => {
    const url = new URL((await service.signThumbnailUrl('org/1/productos/torta.webp'))!);
    expect(url.pathname).toMatch(/\/org\/1\/productos\/thumb_torta\.webp$/);
    expect(url.searchParams.has('X-Amz-Signature')).toBe(true);
  });

  it('acepta un enlace firmado del mismo bucket', async () => {
    const signed = await service.signUrl('org/1/productos/torta.webp');
    const url = new URL((await service.signThumbnailUrl(signed))!);
    expect(url.pathname).toMatch(/thumb_torta\.webp$/);
  });

  it('sin foto o con una URL externa no hay miniatura', async () => {
    expect(await service.signThumbnailUrl(null)).toBeNull();
    expect(await service.signThumbnailUrl('')).toBeNull();
    expect(await service.signThumbnailUrl('https://otro.com/foto.jpg')).toBeNull();
  });
});
