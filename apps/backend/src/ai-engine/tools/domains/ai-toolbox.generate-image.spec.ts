import { createAiToolboxTools } from './ai-toolbox.tools';
import { RegisteredTool } from '../interfaces/tool.interface';

/** QUI-1477 — Vex tells what an image spends before creating it. */
describe('ai_generate_image (QUI-1477)', () => {
  const args = { image_kind: 'product', prompt: 'una taza' };
  let toolbox: { imageCostText: jest.Mock; generateImage: jest.Mock };
  let s3: { uploadFile: jest.Mock; getPresignedUrl: jest.Mock };
  let charged: jest.Mock;
  let tool: RegisteredTool;
  const call = async (extra: Record<string, unknown> = {}) =>
    JSON.parse(await tool.handler!({ ...args, ...extra }, {}));

  beforeEach(() => {
    charged = jest.fn();
    toolbox = {
      imageCostText: jest.fn().mockResolvedValue('unos 2 mensajes'),
      generateImage: jest.fn(async ({ deliver }) => {
        await deliver('data:image/png;base64,QUJD');
        charged();
        return { app_key: 'x', imageBase64: 'QUJD', revisedPrompt: 'rp' };
      }),
    };
    s3 = {
      uploadFile: jest.fn().mockResolvedValue('k'),
      getPresignedUrl: jest.fn().mockResolvedValue('https://signed'),
    };
    tool = createAiToolboxTools({
      toolbox: toolbox as never,
      attachments: {} as never,
      s3: s3 as never,
    }).find((t) => t.name === 'ai_generate_image') as RegisteredTool;
  });

  it('first says how much it spends and creates nothing', async () => {
    const out = await call();
    expect(out).toMatchObject({ image_created: false });
    expect(out.cost).toContain('unos 2 mensajes');
    expect(toolbox.generateImage).not.toHaveBeenCalled();
  });

  it('once told, it creates and saves the image', async () => {
    const out = await call({ cost_told: true });
    expect(out.image_url).toBe('https://signed');
    expect(s3.uploadFile.mock.calls[0][0].toString()).toBe('ABC');
    expect(charged).toHaveBeenCalledTimes(1);
  });

  it('an image that could not be saved is not charged and says so', async () => {
    s3.uploadFile.mockRejectedValue(new Error('S3'));
    const out = await call({ cost_told: true });
    expect(out.error).toContain('No se descontó');
    expect(charged).not.toHaveBeenCalled();
  });

  it('a failure of the model keeps its own error', async () => {
    toolbox.generateImage.mockRejectedValue(new Error('sin saldo'));
    await expect(call({ cost_told: true })).rejects.toThrow('sin saldo');
  });
});
