import { AiExtractionError } from '../../../../common/ai-ingest/extraction/ai-extraction.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import type { LearningAiRequestDto } from './dto/learning-ai.dto';
import { DESIGNER_ERRORS, LearningRouteDesignerService } from './learning-route-designer.service';

const KEY = '00000000-0000-4000-8000-000000000001';
const request = (over: Partial<LearningAiRequestDto> = {}): LearningAiRequestDto => ({
  instruction: 'Hazla más corta',
  slide_key: null,
  history: [{ role: 'user', text: 'Antes' }],
  draft: {
    revision: 1,
    title: 'Meseros',
    summary: '',
    description: '',
    thumbnail_key: null,
    industries: [],
    roles: [],
    slides: [
      {
        key: KEY,
        kind: 'text',
        title: 'Hola',
        content: { version: 1, theme: 'brand_dark', blocks: [{ id: 't', type: 'title', text: 'Hola' }] },
        layout: 'text_only',
        effect: 'fade',
        advance: 'auto',
        image_key: null,
        image_alt: '',
        video_id: null,
        script: 'Hola.',
      },
    ],
    exam: { enabled: false, questions: [] },
  } as unknown as LearningAiRequestDto['draft'],
  ...over,
});
const good = { message: 'Listo', slides: [{ ref: 's1', script: 'Corto.' }] };
const invented = { message: 'Listo', slides: [{ ref: 's1', kind: 'video', video_id: 999 }] };

describe('Vex propone rutas (QUI-1503)', () => {
  const extract = jest.fn();
  const queue = { add: jest.fn(), getJob: jest.fn() };
  // Solo lectura: si el servicio intentara guardar o publicar, no tendría con qué.
  const prisma = {
    video_series: { findFirst: jest.fn() },
    videos: { findMany: jest.fn() },
  };
  const service = new LearningRouteDesignerService(queue as never, prisma as never, { extract } as never);
  const propose = () => service.propose({ route_id: 7, user_id: 3, request: request() });

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.video_series.findFirst.mockResolvedValue({ id: 7 });
    prisma.videos.findMany.mockResolvedValue([{ id: 10, title: 'V', summary: '', duration_seconds: 30 }]);
  });

  it('entrega la propuesta usando solo los videos publicados, sin fijar modelo', async () => {
    extract.mockResolvedValue(good);
    const result = await propose();
    expect(result).toMatchObject({ ok: true, proposal: { changed_slides: [KEY] } });
    expect(prisma.videos.findMany.mock.calls[0][0].where).toEqual({ status: 'PUBLISHED' });
    expect(Object.keys(extract.mock.calls[0][0]).sort()).toEqual(['appKey', 'messages', 'schema']);
  });

  it('le pide corregir una vez cuando inventa un video', async () => {
    extract.mockResolvedValueOnce(invented).mockResolvedValueOnce(good);
    expect(await propose()).toMatchObject({ ok: true });
    expect(extract).toHaveBeenCalledTimes(2);
    expect(extract.mock.calls[1][0].messages.at(-1).content).toContain('el video 999 no existe');
  });

  it('si insiste en inventar, no hay propuesta', async () => {
    extract.mockResolvedValue(invented);
    expect(await propose()).toEqual({ ok: false, error: DESIGNER_ERRORS.invalid });
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it.each([
    [new AiExtractionError('truncated', 'x'), DESIGNER_ERRORS.too_long],
    [new AiExtractionError('ai_failed', 'x'), DESIGNER_ERRORS.unavailable],
    [new VendixHttpException(ErrorCodes.AI_CONFIG_001), DESIGNER_ERRORS.not_configured],
    [new Error('secreto interno'), DESIGNER_ERRORS.unavailable],
  ])('un fallo se cuenta en palabras claras (%#)', async (error, message) => {
    extract.mockRejectedValue(error);
    expect(await propose()).toEqual({ ok: false, error: message });
  });

  it('no encola si la ruta no existe o la diapositiva ya no está', async () => {
    await expect(service.enqueue(7, 3, request({ slide_key: '00000000-0000-4000-8000-000000000009' }))).rejects.toThrow(
      VendixHttpException,
    );
    prisma.video_series.findFirst.mockResolvedValue(null);
    await expect(service.enqueue(7, 3, request())).rejects.toThrow(VendixHttpException);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('solo quien la pidió ve su propuesta, y en su ruta', async () => {
    queue.getJob.mockResolvedValue({
      name: 'propose',
      data: { route_id: 7, user_id: 3 },
      getState: async () => 'completed',
      returnvalue: { ok: true, proposal: { message: 'Listo' } },
    });
    expect(await service.status(7, 3, '1')).toMatchObject({ status: 'ready' });
    expect(await service.status(7, 4, '1')).toEqual({ status: 'failed', proposal: null, error: DESIGNER_ERRORS.lost });
    expect(await service.status(8, 3, '1')).toMatchObject({ status: 'failed', proposal: null });
  });
});
