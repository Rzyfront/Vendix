import { ErrorCodes } from '@common/errors';
import { enqueueSupportDocumentScan } from './support-document-scan-files.util';

const file = (mimetype: string): Express.Multer.File =>
  ({ mimetype, originalname: 'doc', buffer: Buffer.from('x'), size: 1 }) as Express.Multer.File;

const deps = () => ({
  scanner: { assertReady: jest.fn().mockResolvedValue(undefined) },
  aiScanJobs: { enqueue: jest.fn().mockResolvedValue({ job_id: '42' }) },
});

describe('enqueueSupportDocumentScan', () => {
  it('encola archivos y texto con su contexto', async () => {
    const d = deps();
    const files = [file('application/pdf')];
    await expect(
      enqueueSupportDocumentScan(d, files, '  fachada ', 'platform'),
    ).resolves.toEqual({ job_id: '42' });
    expect(d.aiScanJobs.enqueue).toHaveBeenCalledWith('support_document_draft', files, {
      text: 'fachada',
      context: 'platform',
    });
  });

  it('acepta solo texto', async () => {
    const d = deps();
    await enqueueSupportDocumentScan(d, undefined, 'fachada', 'store');
    expect(d.aiScanJobs.enqueue).toHaveBeenCalledWith('support_document_draft', [], {
      text: 'fachada',
      context: 'store',
    });
  });

  it.each([
    ['sin nada', [], ' ', ErrorCodes.SUPPORT_DOCUMENT_SCAN_NO_INPUT.code],
    [
      'más de 3 archivos',
      Array.from({ length: 4 }, () => file('image/png')),
      '',
      ErrorCodes.SUPPORT_DOCUMENT_SCAN_TOO_MANY_FILES.code,
    ],
    ['Word', [file('application/msword')], '', ErrorCodes.SUPPORT_DOCUMENT_SCAN_UNSUPPORTED_TYPE.code],
  ])('rechaza %s sin encolar', async (_name, files, text, errorCode) => {
    const d = deps();
    await expect(
      enqueueSupportDocumentScan(d, files, text, 'store'),
    ).rejects.toMatchObject({ errorCode });
    expect(d.aiScanJobs.enqueue).not.toHaveBeenCalled();
  });
});
