import { MessageEvent } from '@nestjs/common';
import { Observable, Subject } from 'rxjs';
import {
  MarketingAdCreativesService,
  SSE_HEARTBEAT_INTERVAL_MS,
  withSseHeartbeat,
} from './marketing-ad-creatives.service';
import { computeQrOverlayGeometry } from './marketing-ad-qr-overlay';
const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- sharp 0.35 types are ESM-only

describe('withSseHeartbeat', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const collect = (src: Observable<MessageEvent>) => {
    const events: any[] = [];
    let completed = false;
    src.subscribe({
      next: (e) => events.push(JSON.parse(e.data as string)),
      complete: () => (completed = true),
    });
    return { events, isCompleted: () => completed };
  };

  it('emits a heartbeat every 15 s without data and stops after completion', () => {
    const source = new Subject<MessageEvent>();
    const { events, isCompleted } = collect(
      withSseHeartbeat(source.asObservable()),
    );

    jest.advanceTimersByTime(SSE_HEARTBEAT_INTERVAL_MS - 1);
    expect(events).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(events).toEqual([{ type: 'heartbeat' }]);
    jest.advanceTimersByTime(SSE_HEARTBEAT_INTERVAL_MS);
    expect(events).toHaveLength(2);

    source.next({ data: JSON.stringify({ type: 'done' }) } as MessageEvent);
    source.complete();
    expect(isCompleted()).toBe(true);
    const count = events.length;
    jest.advanceTimersByTime(SSE_HEARTBEAT_INTERVAL_MS * 4);
    expect(events).toHaveLength(count);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stops heartbeats when the source errors', () => {
    const source = new Subject<MessageEvent>();
    const errors: unknown[] = [];
    withSseHeartbeat(source.asObservable()).subscribe({
      error: (e) => errors.push(e),
    });
    source.error(new Error('x'));
    expect(errors).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});

// QUI-458: the image AI must keep the real QR overlay corner clean and never
// draw a QR; a QR that is only available (not selected) is never requested
// inside the image.
describe('MarketingAdCreativesService QR instructions (QUI-458)', () => {
  // Private methods under test, exposed through a narrow typed view.
  interface QrTestService {
    buildVariables(
      creative: Record<string, unknown>,
      correction?: string,
    ): Record<string, string>;
    buildMarketingTextVariables(
      dto: Record<string, unknown>,
      products: unknown[],
      creativeImages: unknown[],
      selectedSourceTypes?: string[],
      target?: 'prompt_suggestion' | 'post_copy',
    ): Promise<Record<string, string>>;
    composeQrOverlayIfNeeded(
      imageBase64: string,
      creative: Record<string, unknown>,
    ): Promise<Buffer | null>;
  }

  const build = (deps: Record<string, unknown> = {}): QrTestService => {
    const service: unknown = Object.create(
      MarketingAdCreativesService.prototype,
    );
    Object.assign(service as object, deps);
    return service as QrTestService;
  };

  const creative = (overrides: Record<string, unknown> = {}) => ({
    title: 'Huawei Watch GT',
    description: 'Reloj inteligente',
    prompt: 'Anuncio vertical del reloj con fondo oscuro',
    format: 'story',
    creative_products: [],
    creative_images: [],
    ...overrides,
  });

  describe('image generation variables', () => {
    it('with a selected QR, pins the overlay to the bottom-right corner from the overlay geometry and forbids drawn QR and text there', () => {
      const vars = build().buildVariables(
        creative({
          creative_images: [{ source_type: 'store_qr', image_url: 'k' }],
        }),
      );
      const geometry = computeQrOverlayGeometry(1024, 1536);
      const widthPct = Math.ceil((geometry.reservedWidth / 1024) * 100);
      const heightPct = Math.ceil((geometry.reservedHeight / 1536) * 100);

      for (const text of [
        vars.available_resources_inventory,
        vars.qr_context,
      ]) {
        expect(text).toContain('ESQUINA INFERIOR DERECHA');
        expect(text).toContain(`~${geometry.boxSize} px`);
        expect(text).toContain(`${widthPct}% del ancho`);
        expect(text).toContain(`${heightPct}% del alto`);
        expect(text).toMatch(/PROHIBIDO poner ahi texto, precio, logo, CTA/);
        expect(text).toMatch(/NO dibujes ningun codigo QR/);
        expect(text).toMatch(/escanea aqui/);
      }
      expect(vars.available_resources_inventory).toContain(
        '- QR de la tienda: SELECCIONADO',
      );
    });

    it('without a selected QR but with a QR request in the prompt, tells the image AI not to draw any QR', () => {
      const vars = build().buildVariables(
        creative({ prompt: 'Incluye el QR de la tienda para escanear' }),
      );
      expect(vars.available_resources_inventory).toContain(
        'SIN QR EN ESTA PIEZA',
      );
      expect(vars.available_resources_inventory).toMatch(
        /NO dibujes ningun codigo QR/,
      );
      expect(vars.available_resources_inventory).not.toContain(
        'ESQUINA INFERIOR DERECHA',
      );
      expect(vars.qr_context).toBe('Sin QR seleccionado');
    });

    it('without any QR, the variables stay as before', () => {
      const vars = build().buildVariables(creative());
      expect(vars.qr_context).toBe('Sin QR seleccionado');
      expect(vars.available_resources_inventory).toBe(
        [
          '- Logo de la tienda: NO',
          '- Slider/banner ecommerce: NO',
          '- QR de la tienda: NO',
          '- QR de productos: NO',
          '- Imagenes de producto seleccionadas: NO',
          '- Recursos cargados por el usuario: NO',
          '- Productos seleccionados (cantidad): 0',
        ].join('\n'),
      );
    });
  });

  describe('prompt suggestion and post copy variables', () => {
    const textService = (ecommerceGeneral: Record<string, unknown>) =>
      build({
        getContext: () => ({ store_id: 1 }),
        getStoreForAssets: () =>
          Promise.resolve({
            name: 'Tienda',
            logo_url: null,
            store_settings: {
              settings: { ecommerce: { general: ecommerceGeneral } },
            },
          }),
      });

    it('with a QR only DISPONIBLE, the suggestion does not ask for the QR inside the image', async () => {
      const vars = await textService({
        qr_code_url: 'qr.png',
      }).buildMarketingTextVariables(
        { format: 'square' },
        [],
        [],
        ['logo'],
        'prompt_suggestion',
      );
      expect(vars.available_resources_inventory).toContain(
        '- QR de la tienda: DISPONIBLE (no seleccionado: no va dentro de la imagen',
      );
      expect(vars.qr_context).toMatch(
        /NO debe pedir un QR dentro de la imagen/,
      );
      expect(vars.qr_context).not.toMatch(/ESQUINA INFERIOR DERECHA/);
    });

    it('with a selected QR, the suggestion pins the clean bottom-right corner', async () => {
      const vars = await textService({
        qr_code_url: 'qr.png',
      }).buildMarketingTextVariables(
        { format: 'square' },
        [],
        [],
        ['store_qr'],
        'prompt_suggestion',
      );
      expect(vars.available_resources_inventory).toContain(
        '- QR de la tienda: SELECCIONADO',
      );
      expect(vars.qr_context).toContain('ESQUINA INFERIOR DERECHA');
      expect(vars.qr_context).toMatch(/NO dibuje ningun QR/);
    });

    it('the post copywriter keeps mentioning an available QR as before', async () => {
      const vars = await textService({
        qr_code_url: 'qr.png',
      }).buildMarketingTextVariables({ format: 'square' }, [], []);
      expect(vars.qr_context).toBe(
        'La tienda tiene QR disponible (configurado en ajustes o en productos). El post puede mencionarlo como mecanismo de compra/contacto si encaja con la intencion, sin asumir descuentos no indicados.',
      );
    });
  });

  describe('composeQrOverlayIfNeeded', () => {
    it('pastes the white QR panel at the bottom-right corner given by the shared geometry', async () => {
      const width = 400;
      const height = 600;
      const base = await sharp({
        create: {
          width,
          height,
          channels: 3,
          background: { r: 255, g: 0, b: 0 },
        },
      })
        .png()
        .toBuffer();
      const qr = await sharp({
        create: {
          width: 50,
          height: 50,
          channels: 3,
          background: { r: 0, g: 0, b: 0 },
        },
      })
        .png()
        .toBuffer();
      const service = build({
        s3Service: {
          sanitizeForStorage: (key: string) => key,
          downloadImage: jest.fn().mockResolvedValue(qr),
        },
      });

      const out = await service.composeQrOverlayIfNeeded(
        base.toString('base64'),
        { creative_images: [{ source_type: 'store_qr', image_url: 'qr.png' }] },
      );
      if (!out) throw new Error('expected a composed image');

      // Same numbers the overlay used before the extraction.
      const g = computeQrOverlayGeometry(width, height);
      expect(g).toMatchObject({
        qrSize: 128,
        padding: 15,
        boxSize: 158,
        margin: 28,
      });
      expect([g.left, g.top]).toEqual([214, 414]);

      const { data, info } = await sharp(out)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const px = (x: number, y: number) => {
        const i = (y * info.width + x) * info.channels;
        return [data[i], data[i + 1], data[i + 2]];
      };
      expect([info.width, info.height]).toEqual([width, height]);
      // Panel padding (white-ish) just inside the panel's top-left corner.
      expect(px(g.left + 2, g.top + 2)[1]).toBeGreaterThan(200);
      // QR pixels (black) inside the panel.
      expect(px(g.left + g.padding + 10, g.top + g.padding + 10)).toEqual([
        0, 0, 0,
      ]);
      // Outside the panel the base image is untouched.
      expect(px(g.left - 2, g.top - 2)).toEqual([255, 0, 0]);
      expect(px(10, 10)).toEqual([255, 0, 0]);
    });
  });
});
