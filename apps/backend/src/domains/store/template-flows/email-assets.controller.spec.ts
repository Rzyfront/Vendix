jest.mock('@common/services/s3.service', () => ({ S3Service: class {} }));
jest.mock('sharp', () => () => ({ png: () => ({ toBuffer: async () => Buffer.from('png') }) }));

import { EmailAssetsController } from './email-assets.controller';

// QUI-1131 · Logos and product images are stored as WebP: emails get a PNG
// copy so Outlook for desktop shows them.
describe('EmailAssetsController (QUI-1131)', () => {
  const KEY = 'organizations/1/stores/2/logos/logo.webp';

  function build(options: { exists?: boolean; download?: jest.Mock } = {}) {
    const s3 = {
      objectExists: jest.fn().mockResolvedValue(options.exists ?? false),
      downloadFile: options.download ?? jest.fn().mockResolvedValue(Buffer.from('webp')),
      uploadFile: jest.fn().mockResolvedValue('ok'),
      signUrl: jest.fn(async (key: string) => `https://s3/${key}`),
    };
    const urls = { verify: jest.fn().mockReturnValue(true) };
    const res = { setHeader: jest.fn(), redirect: jest.fn() };
    return { controller: new EmailAssetsController(urls as never, s3 as never), s3, urls, res };
  }

  it('serves a WebP image from a PNG copy, created once', async () => {
    const { controller, s3, res } = build();
    await controller.redirect(KEY, 'sig', res as never);
    expect(s3.uploadFile).toHaveBeenCalledWith(
      Buffer.from('png'),
      'organizations/1/stores/2/logos/logo.email.png',
      'image/png',
    );
    expect(res.redirect).toHaveBeenCalledWith(
      302,
      'https://s3/organizations/1/stores/2/logos/logo.email.png',
    );
  });

  it('reuses the PNG copy when it already exists', async () => {
    const { controller, s3, res } = build({ exists: true });
    await controller.redirect(KEY, 'sig', res as never);
    expect(s3.downloadFile).not.toHaveBeenCalled();
    expect(s3.uploadFile).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(302, expect.stringMatching(/logo\.email\.png$/));
  });

  it('PNG and JPEG keys are served as they are', async () => {
    const { controller, s3, res } = build();
    await controller.redirect('organizations/1/stores/2/marketing/a.png', 'sig', res as never);
    expect(s3.objectExists).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(302, 'https://s3/organizations/1/stores/2/marketing/a.png');
  });

  it('if the conversion fails it still serves the original image', async () => {
    const { controller, res } = build({ download: jest.fn().mockRejectedValue(new Error('gone')) });
    await controller.redirect(KEY, 'sig', res as never);
    expect(res.redirect).toHaveBeenCalledWith(302, `https://s3/${KEY}`);
  });

  it('an invalid signature is a 404 and nothing is converted', async () => {
    const { controller, urls, s3, res } = build();
    urls.verify.mockReturnValue(false);
    await expect(controller.redirect(KEY, 'bad', res as never)).rejects.toBeDefined();
    expect(s3.downloadFile).not.toHaveBeenCalled();
  });
});
