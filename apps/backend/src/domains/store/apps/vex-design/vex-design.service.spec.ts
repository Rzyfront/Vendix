jest.mock('../../settings/settings.service', () => ({
  SettingsService: class SettingsService {},
}));

import { VexDesignService } from './vex-design.service';
import { VEX_DESIGN_PRESETS } from './vex-design.presets';
import {
  APP_PAGE_SCHEMA_VERSION,
  AppPageDocument,
  validateAppPage,
} from '../shared/app-page.contract';
import { VEX_DESIGN_MAX_HISTORY } from './vex-design.types';
import {
  CRM_LANDING_SCHEMA_VERSION,
  CrmLandingDocument,
} from '../../crm/crm-blocks.contract';
import { RequestContextService } from '@common/context/request-context.service';
import { SettingsService } from '../../settings/settings.service';

function makeDraft(overrides: Partial<AppPageDocument> = {}): AppPageDocument {
  return {
    schema_version: APP_PAGE_SCHEMA_VERSION,
    hero: {
      title: 'Título original',
      subtitle: 'Subtítulo original',
      variant: 'centered',
    },
    blocks: [
      {
        id: 'benefits',
        type: 'benefits',
        enabled: true,
        props: { title: 'Beneficios' },
      },
      {
        id: 'faq',
        type: 'faq',
        enabled: true,
        props: { title: 'Preguntas frecuentes' },
      },
    ],
    ...overrides,
  };
}

describe('VexDesignService (F4 historial y contrato)', () => {
  const storeId = 10;
  const userId = 42;
  const conversationId = 500;

  let prisma: {
    store_apps: { findFirst: jest.Mock; update: jest.Mock; create: jest.Mock };
    store_app_media: { findFirst: jest.Mock; findMany: jest.Mock };
  };
  let service: VexDesignService;

  beforeEach(() => {
    prisma = {
      store_apps: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
        create: jest.fn(),
      },
      store_app_media: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    service = new VexDesignService(prisma as any);
  });

  it('QUI-1091: admite store_home con su portada base y rechaza apps sin chat', async () => {
    const session = await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'store_home',
      draft: makeDraft({ hero: { title: 'Bienvenidos' }, blocks: [] }),
    });
    expect(session.app_kind).toBe('store_home');
    await expect(
      service.initOrSyncSession({
        storeId,
        userId,
        conversationId: conversationId + 1,
        appKind: 'ecommerce',
        draft: makeDraft(),
      }),
    ).rejects.toThrow(/no admite el chat de diseño/i);
  });

  it('mantiene aislamiento por tienda y por app', async () => {
    await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: makeDraft(),
    });

    // Otra tienda no puede leer ni parchear la conversación.
    expect(await service.readDraft(999, conversationId)).toBeNull();
    const crossStorePatch = await service.patchDraft(999, conversationId, {
      op: 'set_theme',
      tokens: { surface_color: '#0F172A' },
    });
    expect(crossStorePatch.ok).toBe(false);

    // Misma tienda pero app distinta rechaza.
    const crossAppPatch = await service.patchDraft(
      storeId,
      conversationId,
      { op: 'set_theme', tokens: { surface_color: '#0F172A' } },
      'booking',
    );
    expect(crossAppPatch.ok).toBe(false);
  });

  it('aplica parches, permite descartar paso a paso y nunca persiste en store_apps', async () => {
    const initial = makeDraft();
    await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: initial,
    });

    const p1 = await service.patchDraft(storeId, conversationId, {
      op: 'set_theme',
      tokens: { surface_color: '#0F172A', text_color: '#F1F5F9' },
    });
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(p1.history_depth).toBe(1);
    expect(p1.document.theme?.surface_color).toBe('#0F172A');

    const p2 = await service.patchDraft(storeId, conversationId, {
      op: 'set_block_prop',
      block_id: 'hero',
      prop: 'title',
      value: 'Nuevo título oscuro',
    });
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    expect(p2.history_depth).toBe(2);
    expect(p2.touched_block_id).toBe('hero');
    expect(p2.document.hero?.title).toBe('Nuevo título oscuro');

    // Descarta p2 -> vuelve a p1
    const d1 = await service.discardLast(storeId, conversationId);
    expect(d1.ok).toBe(true);
    if (!d1.ok) return;
    expect(d1.history_depth).toBe(1);
    expect(d1.document.hero?.title).toBe('Título original');
    expect(d1.document.theme?.surface_color).toBe('#0F172A');

    // Descarta p1 -> vuelve al borrador inicial
    const d2 = await service.discardLast(storeId, conversationId);
    expect(d2.ok).toBe(true);
    if (!d2.ok) return;
    expect(d2.history_depth).toBe(0);
    expect(d2.can_discard).toBe(false);
    expect(d2.document.theme).toBeUndefined();

    // Pila vacía -> error legible
    const d3 = await service.discardLast(storeId, conversationId);
    expect(d3.ok).toBe(false);

    // Jamás guardó ni creó filas en store_apps
    expect(prisma.store_apps.update).not.toHaveBeenCalled();
    expect(prisma.store_apps.create).not.toHaveBeenCalled();
  });

  it('respeta el tope de 20 cambios en la pila de historial', async () => {
    await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: makeDraft(),
    });

    for (let i = 1; i <= 25; i++) {
      const res = await service.patchDraft(storeId, conversationId, {
        op: 'set_block_prop',
        block_id: 'hero',
        prop: 'title',
        value: `Título versión ${i}`,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.history_depth).toBe(Math.min(i, VEX_DESIGN_MAX_HISTORY));
      }
    }

    // Podemos descartar exactamente 20 veces.
    let discards = 0;
    while (true) {
      const res = await service.discardLast(storeId, conversationId);
      if (!res.ok) break;
      discards++;
    }
    expect(discards).toBe(VEX_DESIGN_MAX_HISTORY);
  });

  it('resetToInitial revierte al documento previo a toda la conversación', async () => {
    const initial = makeDraft();
    await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: initial,
    });

    await service.patchDraft(storeId, conversationId, {
      op: 'apply_preset',
      preset_id: 'dark_editorial',
    });
    await service.patchDraft(storeId, conversationId, {
      op: 'add_block',
      block_type: 'cta',
      props: { title: 'Compra ya' },
    });

    const reset = await service.resetToInitial(storeId, conversationId);
    expect(reset.ok).toBe(true);
    if (!reset.ok) return;
    expect(reset.history_depth).toBe(0);
    expect(reset.can_discard).toBe(false);
    expect(reset.document.theme).toBeUndefined();
    expect(reset.document.blocks).toHaveLength(2);
  });

  it('todos los presets por industria validan limpio contra validateAppPage', () => {
    for (const preset of VEX_DESIGN_PRESETS) {
      for (const kind of preset.applies_to) {
        const doc: AppPageDocument = {
          schema_version: APP_PAGE_SCHEMA_VERSION,
          theme: preset.theme,
          ...(preset.hero_defaults ? { hero: preset.hero_defaults } : {}),
          blocks: [],
        };
        const result = validateAppPage(kind, doc);
        expect({ preset: preset.id, kind, errors: result.errors }).toEqual({
          preset: preset.id,
          kind,
          errors: [],
        });
      }
    }
  });

  it('bloquea URLs externas dentro de subcampos de listas al usar add_block y set_block_prop', async () => {
    await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'service_page',
      draft: makeDraft({ blocks: [] }),
    });

    const addHighlightsWithUrl = await service.patchDraft(
      storeId,
      conversationId,
      {
        op: 'add_block',
        block_type: 'highlights',
        props: {
          title: 'Destacados',
          items: [
            {
              title: 'Rápido',
              text: 'Entrega inmediata',
              image_url: 'https://evil.example.com/img.jpg',
            },
          ],
        },
      },
    );
    expect(addHighlightsWithUrl.ok).toBe(false);
    if (!addHighlightsWithUrl.ok) {
      expect(addHighlightsWithUrl.error).toMatch(/set_block_media/i);
    }

    const addTeamWithPhotoUrl = await service.patchDraft(
      storeId,
      conversationId,
      {
        op: 'add_block',
        block_type: 'team',
        props: {
          title: 'Equipo',
          items: [
            {
              name: 'Ana',
              role: 'Estilista',
              photo_url: 'https://evil.example.com/ana.jpg',
            },
          ],
        },
      },
    );
    expect(addTeamWithPhotoUrl.ok).toBe(false);
    if (!addTeamWithPhotoUrl.ok) {
      expect(addTeamWithPhotoUrl.error).toMatch(/set_block_media/i);
    }

    // Sin URL en subcampos sí permite crear el bloque normalmente.
    const validTeam = await service.patchDraft(storeId, conversationId, {
      op: 'add_block',
      block_type: 'team',
      props: {
        title: 'Equipo',
        items: [{ name: 'Ana', role: 'Estilista' }],
      },
    });
    expect(validTeam.ok).toBe(true);
    if (!validTeam.ok) return;

    // También bloquea URL externa en `set_block_prop` sobre `team.items[].photo_url`.
    const setTeamPhotoUrl = await service.patchDraft(storeId, conversationId, {
      op: 'set_block_prop',
      block_id: validTeam.touched_block_id!,
      prop: 'items',
      value: [
        {
          name: 'Ana',
          role: 'Estilista',
          photo_url: 'https://evil.example.com/ana2.jpg',
        },
      ],
    });
    expect(setTeamPhotoUrl.ok).toBe(false);
    if (!setTeamPhotoUrl.ok) {
      expect(setTeamPhotoUrl.error).toMatch(/set_block_media/i);
    }
  });

  it('valida límites de item_index en gallery.image_urls sin hacer push silencioso', async () => {
    prisma.store_app_media.findFirst.mockResolvedValue({
      id: 55,
      public_token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      alt: 'Foto válida',
    });

    await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: makeDraft({
        blocks: [
          {
            id: 'gallery',
            type: 'gallery',
            enabled: true,
            props: {
              title: 'Galería',
              image_urls: ['https://api.vendix.online/api/public/apps/media/existing-1'],
            },
          },
        ],
      }),
      mediaBaseUrl: 'https://api.vendix.online/api',
    });

    const negativeIdx = await service.patchDraft(storeId, conversationId, {
      op: 'set_block_media',
      block_id: 'gallery',
      prop: 'image_urls',
      media_id: 55,
      item_index: -1,
    });
    expect(negativeIdx.ok).toBe(false);

    const outOfRangeIdx = await service.patchDraft(storeId, conversationId, {
      op: 'set_block_media',
      block_id: 'gallery',
      prop: 'image_urls',
      media_id: 55,
      item_index: 5,
    });
    expect(outOfRangeIdx.ok).toBe(false);

    // Índice válido reemplaza en sitio (mantiene largo 1).
    const replaceRes = await service.patchDraft(storeId, conversationId, {
      op: 'set_block_media',
      block_id: 'gallery',
      prop: 'image_urls',
      media_id: 55,
      item_index: 0,
    });
    expect(replaceRes.ok).toBe(true);
    if (replaceRes.ok) {
      const urls = replaceRes.document.blocks[0].props['image_urls'] as string[];
      expect(urls).toEqual([
        'https://api.vendix.online/api/public/apps/media/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ]);
    }

    // Sin item_index agrega al final (largo 2).
    const appendRes = await service.patchDraft(storeId, conversationId, {
      op: 'set_block_media',
      block_id: 'gallery',
      prop: 'image_urls',
      media_id: 55,
    });
    expect(appendRes.ok).toBe(true);
    if (appendRes.ok) {
      const urls = appendRes.document.blocks[0].props['image_urls'] as string[];
      expect(urls).toHaveLength(2);
    }
  });

  it('agrupa múltiples parches de un mismo turno en una sola entrada y los revierte juntos al descartar', async () => {
    await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: makeDraft(),
      turnId: 'turn-1',
    });

    const p1 = await service.patchDraft(storeId, conversationId, {
      op: 'set_theme',
      tokens: { surface_color: '#0F172A' },
    });
    const p2 = await service.patchDraft(storeId, conversationId, {
      op: 'set_block_prop',
      block_id: 'hero',
      prop: 'title',
      value: 'Título del turno 1',
    });

    expect(p1.ok && p2.ok).toBe(true);
    if (!p2.ok) return;
    // Dos parches en el mismo turno ocupan una única entrada en la pila.
    expect(p2.history_depth).toBe(1);

    // Un solo discardLast revierte ambos parches y registra el bloque tocado descartado.
    const d1 = await service.discardLast(storeId, conversationId);
    expect(d1.ok).toBe(true);
    if (!d1.ok) return;
    expect(d1.history_depth).toBe(0);
    expect(d1.touched_block_id).toBe('hero');
    expect(d1.document.theme).toBeUndefined();
    expect(d1.document.hero?.title).toBe('Título original');

    const latest = await service.getLatestState(storeId, conversationId, 'product_page');
    expect(latest?.last_discarded?.touched_block_id).toBe('hero');
  });

  it('reconcilia history en initOrSyncSession cuando el borrador sincronizado difiere del tope', async () => {
    const d0 = makeDraft();
    await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: d0,
      turnId: 'turn-1',
    });
    const p1 = await service.patchDraft(storeId, conversationId, {
      op: 'set_block_prop',
      block_id: 'hero',
      prop: 'title',
      value: 'Cambio turno 1',
    });
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    const d1 = p1.document;

    // Turno 2 produce d2 en Redis, pero el usuario nunca lo aplica en el editor.
    await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: d1,
      turnId: 'turn-2',
    });
    await service.patchDraft(storeId, conversationId, {
      op: 'set_block_prop',
      block_id: 'hero',
      prop: 'subtitle',
      value: 'Subtítulo no aplicado',
    });

    // Turno 3 sincroniza d1 (el borrador real del editor): trunca turno 2 y conserva turno 1.
    const syncedPrefix = await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: d1,
      turnId: 'turn-3',
    });
    expect(syncedPrefix.history).toHaveLength(1);
    expect(syncedPrefix.current_document.hero?.title).toBe('Cambio turno 1');
    expect(syncedPrefix.current_document.hero?.subtitle).toBe('Subtítulo original');

    // Si el dueño edita a mano algo distinto a cualquier snapshot, history se trunca a []
    // para que descartar jamás restaure un borrador obsoleto.
    const manualDraft = makeDraft({
      hero: { title: 'Editado a mano por el dueño', variant: 'centered' },
    });
    const syncedManual = await service.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: manualDraft,
      turnId: 'turn-4',
    });
    expect(syncedManual.history).toHaveLength(0);
    const discardRes = await service.discardLast(storeId, conversationId);
    expect(discardRes.ok).toBe(false);
  });

  it('persiste y recupera sesiones por la ruta real de Redis (TTL, lectura entre instancias y fallback)', async () => {
    const store = new Map<string, string>();
    const redisMock = {
      get: jest.fn(async (key: string) => store.get(key) ?? null),
      set: jest.fn(async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      }),
    };

    const writerService = new VexDesignService(prisma as any, redisMock as any);
    await writerService.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: makeDraft(),
      turnId: 'redis-turn-1',
    });
    await writerService.patchDraft(storeId, conversationId, {
      op: 'set_theme',
      tokens: { surface_color: '#111827' },
    });

    const expectedKey = `vex:design-session:${storeId}:${conversationId}`;
    expect(redisMock.set).toHaveBeenCalledWith(
      expectedKey,
      expect.any(String),
      'EX',
      7200,
    );
    expect(store.has(expectedKey)).toBe(true);

    // Una segunda instancia sin caché en memoria lee el estado completo desde Redis.
    const readerService = new VexDesignService(prisma as any, redisMock as any);
    const state = await readerService.getLatestState(
      storeId,
      conversationId,
      'product_page',
    );
    expect(state?.document.theme?.surface_color).toBe('#111827');
    expect(state?.history_depth).toBe(1);

    // Descartar desde la segunda instancia actualiza Redis y mantiene consistencia.
    const undone = await readerService.discardLast(storeId, conversationId);
    expect(undone.ok).toBe(true);
    const afterUndo = await writerService.getLatestState(
      storeId,
      conversationId,
      'product_page',
    );
    expect(afterUndo?.history_depth).toBe(0);
    expect(afterUndo?.document.theme).toBeUndefined();

    // Si Redis falla al leer, degrada al respaldo en memoria sin romper la sesión.
    redisMock.get.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const fallbackState = await readerService.getLatestState(
      storeId,
      conversationId,
      'product_page',
    );
    expect(fallbackState?.app_kind).toBe('product_page');
  });

  it('no revive la sesión de memoria cuando la clave venció en Redis', async () => {
    const store = new Map<string, string>();
    const redisMock = {
      get: jest.fn(async (key: string) => store.get(key) ?? null),
      set: jest.fn(async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      }),
    };

    const writerService = new VexDesignService(prisma as any, redisMock as any);
    await writerService.initOrSyncSession({
      storeId,
      userId,
      conversationId,
      appKind: 'product_page',
      draft: makeDraft(),
    });

    // Simula el vencimiento del TTL: Redis deja de devolver la clave.
    store.clear();

    // La memoria no debe revivirla: el TTL de la sesión se respeta.
    const state = await writerService.getLatestState(
      storeId,
      conversationId,
      'product_page',
    );
    expect(state).toBeNull();
  });

  describe('QUI-1091: contexto de tienda, set_brand, video y enlaces', () => {
    const LOGO_TOKEN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    async function open(kind: 'product_page' | 'service_page' = 'product_page') {
      await service.initOrSyncSession({
        storeId,
        userId,
        conversationId,
        appKind: kind,
        draft: makeDraft(),
      });
    }

    function mockStoreContext() {
      (prisma as any).stores = {
        findFirst: jest.fn().mockResolvedValue({
          name: 'Tienda Aurora',
          logo_url: 'logo.png',
          store_type: 'physical',
          industries: ['retail'],
        }),
      };
      (prisma as any).store_settings = {
        findFirst: jest.fn().mockResolvedValue({
          settings: {
            branding: {
              primary_color: '#112233',
              secondary_color: '#445566',
              accent_color: '#778899',
              logo_url: 'k/logo.png',
            },
          },
        }),
      };
      const catalog = (rows: any[]) => ({
        count: jest.fn().mockResolvedValue(rows.length),
        findMany: jest.fn().mockResolvedValue(rows),
      });
      const products = {
        count: jest.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(where.product_type.in.includes('service') ? 1 : 2),
        ),
        findMany: jest.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(
            where.product_type.in.includes('service')
              ? [{ name: 'Corte', base_price: '30000', product_images: [] }]
              : [
                  { name: 'Camisa', base_price: '50000', product_images: [{ id: 1 }] },
                  { name: 'Pantalón', base_price: '80000', product_images: [] },
                ],
          ),
        ),
      };
      void catalog;
      (prisma as any).products = products;
      return products;
    }

    it('el prompt incluye branding, nicho y resumen de catálogo de ESTA tienda, y la regla de colores', async () => {
      await open();
      const products = mockStoreContext();
      const context = await service.buildPromptContext(storeId, conversationId);
      expect(context).toContain('CONTEXTO DE LA TIENDA');
      expect(context).toContain('Tienda Aurora');
      expect(context).toContain('retail');
      expect(context).toContain('principal #112233');
      expect(context).toContain('secundario #445566');
      expect(context).toContain('acento #778899');
      expect(context).toContain('Camisa');
      expect(context).toContain('Corte');
      expect(context).toContain('los colores de mi tienda');
      expect((prisma as any).stores.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: storeId } }),
      );
      expect(products.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 15,
          where: expect.objectContaining({ store_id: storeId, state: 'active' }),
        }),
      );
    });

    it('sin branding configurado el prompt lo declara y no inventa colores', async () => {
      await open();
      mockStoreContext();
      (prisma as any).store_settings.findFirst.mockResolvedValue({ settings: {} });
      const context = await service.buildPromptContext(storeId, conversationId);
      expect(context).toContain('SIN colores de marca configurados');
    });

    it('los colores de fábrica cuentan como no configurados (QUI-1091 r1)', async () => {
      await open();
      mockStoreContext();
      (prisma as any).store_settings.findFirst.mockResolvedValue({
        settings: {
          branding: { primary_color: '#7ED7A5', secondary_color: '#2f6f4e', accent_color: '#FFFFFF' },
        },
      });
      const context = await service.buildPromptContext(storeId, conversationId);
      expect(context).toContain('SIN colores de marca configurados');
      expect(context).not.toContain('#7ED7A5');
    });

    it('un color propio se conserva aunque los demás sean de fábrica', async () => {
      await open();
      mockStoreContext();
      (prisma as any).store_settings.findFirst.mockResolvedValue({
        settings: { branding: { primary_color: '#AA0000', secondary_color: '#2F6F4E' } },
      });
      const context = await service.buildPromptContext(storeId, conversationId);
      expect(context).toContain('principal #AA0000');
      expect(context).not.toContain('#2F6F4E');
    });

    it('los productos del contexto incluyen los platos preparados (restaurantes)', async () => {
      await open();
      const products = mockStoreContext();
      await service.buildPromptContext(storeId, conversationId);
      expect(products.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ product_type: { in: ['physical', 'prepared'] } }),
        }),
      );
      expect(products.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ product_type: { in: ['service'] } }) }),
      );
    });

    it('si la tienda no se puede leer, el prompt sigue construyéndose y lo dice', async () => {
      await open();
      const context = await service.buildPromptContext(storeId, conversationId);
      expect(context).toContain('no se pudo leer la configuración de la tienda');
      expect(context).toContain('video');
    });

    it('set_brand aplica logo de la galería y colores solo en document.brand', async () => {
      await open();
      prisma.store_app_media.findFirst.mockResolvedValue({
        id: 7,
        public_token: LOGO_TOKEN,
        alt: 'Logo',
      });
      const res = await service.patchDraft(storeId, conversationId, {
        op: 'set_brand',
        logo_media_id: 7,
        primary_color: '#112233',
        secondary_color: '#AABBCC',
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.document.brand?.logo_url).toContain(LOGO_TOKEN);
      expect(res.document.brand?.primary_color).toBe('#112233');
      expect(res.document.brand?.secondary_color).toBe('#AABBCC');
      expect(prisma.store_app_media.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 7, store_id: storeId, kind: 'image' }),
        }),
      );
      expect(prisma.store_apps.update).not.toHaveBeenCalled();
    });

    it('set_brand rechaza una imagen ajena o inexistente, colores malos y una operación vacía', async () => {
      await open();
      const foreign = await service.patchDraft(storeId, conversationId, {
        op: 'set_brand',
        logo_media_id: 999,
      });
      expect(foreign.ok).toBe(false);
      if (!foreign.ok) expect(foreign.error).toMatch(/No encontré la imagen #999/);

      const badColor = await service.patchDraft(storeId, conversationId, {
        op: 'set_brand',
        primary_color: 'rojo',
      });
      expect(badColor.ok).toBe(false);
      if (!badColor.ok) expect(badColor.error).toMatch(/#RRGGBB/);

      const empty = await service.patchDraft(storeId, conversationId, {
        op: 'set_brand',
      });
      expect(empty.ok).toBe(false);

      const state = await service.getLatestState(storeId, conversationId);
      expect(state?.document.brand).toBeUndefined();
      expect(state?.history_depth).toBe(0);
    });

    it('set_block_prop acepta video_url y link_url https, pero sigue bloqueando URLs de imagen', async () => {
      await open();
      const added = await service.patchDraft(storeId, conversationId, {
        op: 'add_block',
        block_type: 'video',
        id: 'video',
        props: { video_url: 'https://www.youtube.com/watch?v=abc' },
      });
      expect(added.ok).toBe(true);

      const video = await service.patchDraft(storeId, conversationId, {
        op: 'set_block_prop',
        block_id: 'video',
        prop: 'video_url',
        value: 'https://vimeo.com/123456',
      });
      expect(video.ok).toBe(true);

      const insecure = await service.patchDraft(storeId, conversationId, {
        op: 'set_block_prop',
        block_id: 'video',
        prop: 'video_url',
        value: 'http://vimeo.com/123456',
      });
      expect(insecure.ok).toBe(false);

      await service.patchDraft(storeId, conversationId, {
        op: 'add_block',
        block_type: 'testimonials',
        id: 'refs',
      });
      const link = await service.patchDraft(storeId, conversationId, {
        op: 'set_block_prop',
        block_id: 'refs',
        prop: 'items',
        value: [{ name: 'Ana', quote: 'Genial', link_url: 'https://instagram.com/p/x' }],
      });
      expect(link.ok).toBe(true);

      const image = await service.patchDraft(storeId, conversationId, {
        op: 'set_block_prop',
        block_id: 'hero',
        prop: 'background_image_url',
        value: 'https://externo.com/foto.jpg',
      });
      expect(image.ok).toBe(false);
    });

    it('la galería ignora ids de fotos de otra tienda aunque el usuario los anuncie', async () => {
      await open();
      const rows = [
        { id: 90, store_id: storeId, alt: 'Propia', app_kind: null, kind: 'image', deleted_at: null },
        { id: 777, store_id: storeId + 1, alt: 'Ajena', app_kind: null, kind: 'image', deleted_at: null },
      ];
      prisma.store_app_media.findMany.mockImplementation(({ where }: any) =>
        Promise.resolve(
          rows
            .filter((r) => r.store_id === where.store_id && r.kind === where.kind && r.deleted_at === null)
            .filter((r) => (where.id ? where.id.in.includes(r.id) : true))
            .map(({ id, alt, app_kind }) => ({ id, alt, app_kind })),
        ),
      );
      const context = await service.buildPromptContext(storeId, conversationId, {
        uploadedMediaIds: [777],
      });
      expect(context).toContain('media_id=90');
      expect(context).not.toContain('media_id=777');
      expect(context).not.toContain('Ajena');
    });

    it('las fotos recién subidas se anuncian, se filtran a la tienda y siempre aparecen en la galería', async () => {
      await open();
      prisma.store_app_media.findMany.mockImplementation(({ where }: any) =>
        Promise.resolve(
          where.id
            ? [{ id: 55, alt: 'Fachada', app_kind: null }]
            : [{ id: 90, alt: null, app_kind: null }],
        ),
      );
      const context = await service.buildPromptContext(storeId, conversationId, {
        uploadedMediaIds: [55, 12345],
      });
      expect(context).toContain('Fotos que el usuario acaba de subir');
      expect(context).toContain('media_id=55 (Fachada)');
      expect(context).not.toContain('media_id=12345');
      expect(context).toContain('- media_id=55');
      expect(prisma.store_app_media.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: { in: [55, 12345] },
            store_id: storeId,
            kind: 'image',
            deleted_at: null,
          }),
        }),
      );
    });
  });
  describe('QUI-1091: logo de la tienda en línea (propone → confirma)', () => {
    const OWN_MEDIA = { id: 31, store_id: storeId, alt: 'Logo nuevo', s3_key: 'stores/10/apps/logo.png', public_token: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
    const FOREIGN_MEDIA = { id: 77, store_id: storeId + 1, alt: 'Ajeno', s3_key: 'stores/11/apps/x.png', public_token: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };
    let updateSettings: jest.Mock;
    let moduleRef: { get: jest.Mock };
    let logoService: VexDesignService;

    const inStore = <T>(fn: () => Promise<T>) =>
      RequestContextService.run({ store_id: storeId, user_id: userId } as any, fn);

    beforeEach(async () => {
      prisma.store_app_media.findFirst.mockImplementation(async ({ where }: any) => {
        const row = [OWN_MEDIA, FOREIGN_MEDIA].find(
          (r) => r.id === where.id && r.store_id === where.store_id,
        );
        if (!row) return null;
        if (where.kind !== undefined && where.kind !== 'image') return null;
        return row;
      });
      (prisma as any).stores = { findFirst: jest.fn().mockResolvedValue({ logo_url: 'old/logo.png' }) };
      updateSettings = jest.fn().mockResolvedValue({});
      moduleRef = {
        get: jest.fn((token: unknown) => (token === SettingsService ? { updateSettings } : null)),
      };
      logoService = new VexDesignService(prisma as any, undefined, moduleRef as any);
      await logoService.initOrSyncSession({
        storeId,
        userId,
        conversationId,
        appKind: 'store_home',
        draft: makeDraft({ hero: { title: 'Bienvenidos' }, blocks: [] }),
        mediaBaseUrl: 'https://api.vendix.online/api',
      });
    });

    it('propone una imagen de la galería de la tienda sin escribir nada', async () => {
      const res = await logoService.proposeStoreLogo(storeId, conversationId, OWN_MEDIA.id);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.proposal.media_id).toBe(OWN_MEDIA.id);
      expect(res.proposal.preview_url).toContain(OWN_MEDIA.public_token);
      expect(await logoService.getPendingStoreLogo(storeId, conversationId)).toEqual(res.proposal);
      expect(updateSettings).not.toHaveBeenCalled();
      expect(moduleRef.get).not.toHaveBeenCalled();
    });

    it('al confirmar, cambia el logo de la tienda con la clave S3 de la imagen (un solo uso)', async () => {
      const res = await logoService.proposeStoreLogo(storeId, conversationId, OWN_MEDIA.id);
      if (!res.ok) throw new Error(res.error);
      const confirmed = await inStore(() =>
        logoService.confirmStoreLogo({ storeId, userId, conversationId, proposalId: res.proposal.proposal_id }),
      );
      expect(confirmed).toEqual(expect.objectContaining({ ok: true, media_id: OWN_MEDIA.id }));
      expect(updateSettings).toHaveBeenCalledTimes(1);
      expect(updateSettings).toHaveBeenCalledWith({ app: { logo_url: OWN_MEDIA.s3_key } });
      expect(await logoService.getPendingStoreLogo(storeId, conversationId)).toBeNull();

      const again = await inStore(() =>
        logoService.confirmStoreLogo({ storeId, userId, conversationId, proposalId: res.proposal.proposal_id }),
      );
      expect(again.ok).toBe(false);
      expect(updateSettings).toHaveBeenCalledTimes(1);
    });

    it('rechaza una imagen de otra tienda o inexistente y no deja propuesta', async () => {
      const foreign = await logoService.proposeStoreLogo(storeId, conversationId, FOREIGN_MEDIA.id);
      expect(foreign).toEqual({ ok: false, error: expect.stringMatching(/galería de esta tienda/) });
      const external = await logoService.proposeStoreLogo(storeId, conversationId, 'https://x.com/logo.png');
      expect(external.ok).toBe(false);
      expect(await logoService.getPendingStoreLogo(storeId, conversationId)).toBeNull();
      expect(updateSettings).not.toHaveBeenCalled();
    });

    it('sin confirmar no aplica: sin propuesta, con otro id o de otro usuario no escribe', async () => {
      const none = await inStore(() =>
        logoService.confirmStoreLogo({ storeId, userId, conversationId, proposalId: 'x' }),
      );
      expect(none.ok).toBe(false);

      const res = await logoService.proposeStoreLogo(storeId, conversationId, OWN_MEDIA.id);
      if (!res.ok) throw new Error(res.error);
      const wrongId = await inStore(() =>
        logoService.confirmStoreLogo({ storeId, userId, conversationId, proposalId: 'otra' }),
      );
      expect(wrongId.ok).toBe(false);
      const otherUser = await inStore(() =>
        logoService.confirmStoreLogo({ storeId, userId: userId + 1, conversationId, proposalId: res.proposal.proposal_id }),
      );
      expect(otherUser.ok).toBe(false);
      const otherStore = await inStore(() =>
        logoService.confirmStoreLogo({ storeId: storeId + 1, userId, conversationId, proposalId: res.proposal.proposal_id }),
      );
      expect(otherStore.ok).toBe(false);
      expect(updateSettings).not.toHaveBeenCalled();
    });

    it('revalida la imagen al confirmar: si ya no está en la galería, no escribe', async () => {
      const res = await logoService.proposeStoreLogo(storeId, conversationId, OWN_MEDIA.id);
      if (!res.ok) throw new Error(res.error);
      prisma.store_app_media.findFirst.mockResolvedValue(null);
      const confirmed = await inStore(() =>
        logoService.confirmStoreLogo({ storeId, userId, conversationId, proposalId: res.proposal.proposal_id }),
      );
      expect(confirmed.ok).toBe(false);
      expect(updateSettings).not.toHaveBeenCalled();
    });
  });
  describe('QUI-1091 Fase B: landing', () => {
    const GALLERY_TOKEN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    function landingDraft(): CrmLandingDocument {
      return {
        schema_version: CRM_LANDING_SCHEMA_VERSION,
        theme: { primary_color: '#112233' },
        blocks: [
          { id: 'hero', type: 'hero', props: { title: 'Hola' } },
          { id: 'faq', type: 'faq', props: { title: 'Preguntas' } },
          { id: 'contact', type: 'contact', props: { title: 'Escríbenos' } },
        ],
      };
    }

    async function openLanding(
      draft: unknown = landingDraft(),
      mediaBaseUrl?: string,
    ) {
      (prisma as any).crm_landing_pages = {
        findFirst: jest.fn().mockResolvedValue(null),
      };
      await service.initOrSyncSession({
        storeId,
        userId,
        conversationId,
        appKind: 'landing',
        draft,
        mediaBaseUrl,
      });
    }

    const patch = (op: any) => service.patchDraft(storeId, conversationId, op);

    it('lee el borrador inicial de crm_landing_pages.content_json de ESTA tienda cuando el editor no envía uno', async () => {
      const stored = landingDraft();
      (prisma as any).crm_landing_pages = {
        findFirst: jest.fn().mockResolvedValue({ content_json: stored }),
      };
      const session = await service.initOrSyncSession({
        storeId,
        userId,
        conversationId,
        appKind: 'landing',
      });
      expect((prisma as any).crm_landing_pages.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { store_id: storeId } }),
      );
      expect(session.current_document).toEqual(stored);
      // Nunca toca store_apps ni escribe en crm_landing_pages.
      expect(prisma.store_apps.findFirst).not.toHaveBeenCalled();
      expect(prisma.store_apps.update).not.toHaveBeenCalled();
    });

    it('sin contenido guardado arranca con una landing vacía', async () => {
      (prisma as any).crm_landing_pages = {
        findFirst: jest.fn().mockResolvedValue({ content_json: null }),
      };
      const session = await service.initOrSyncSession({
        storeId,
        userId,
        conversationId,
        appKind: 'landing',
      });
      expect(session.current_document).toEqual({
        schema_version: CRM_LANDING_SCHEMA_VERSION,
        blocks: [],
      });
    });

    it('rechaza un borrador inicial que no cumple validateCrmLandingDocument', async () => {
      await expect(
        service.initOrSyncSession({
          storeId,
          userId,
          conversationId,
          appKind: 'landing',
          draft: { schema_version: 1, blocks: [{ id: 'x', type: 'nope', props: {} }] },
        }),
      ).rejects.toThrow(/borrador inicial no es válido/i);
    });

    it('rechaza ecommerce (registrada pero apagada)', async () => {
      for (const appKind of ['ecommerce']) {
        await expect(
          service.initOrSyncSession({
            storeId,
            userId,
            conversationId,
            appKind,
            draft: landingDraft(),
          }),
        ).rejects.toThrow(/no admite el chat de diseño/i);
      }
    });

    it('add_block de contact dos veces: la segunda se rechaza por ser sección única', async () => {
      await openLanding({
        schema_version: CRM_LANDING_SCHEMA_VERSION,
        blocks: [],
      });
      const first = await patch({ op: 'add_block', block_type: 'contact' });
      expect(first.ok).toBe(true);
      const second = await patch({ op: 'add_block', block_type: 'contact' });
      expect(second.ok).toBe(false);
      if (second.ok) return;
      expect(second.error).toMatch(/solo puede aparecer una vez/i);
      const read = await service.readDraft(storeId, conversationId);
      expect(read?.blocks.filter((b) => b.type === 'contact')).toHaveLength(1);
    });

    it('add_block de un tipo exclusivo de las páginas se rechaza con "no está disponible"', async () => {
      await openLanding();
      const res = await patch({ op: 'add_block', block_type: 'complements' });
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error).toMatch(/no está disponible/i);
    });

    it('add_block respeta el tope de 20 secciones del registro', async () => {
      await openLanding({
        schema_version: CRM_LANDING_SCHEMA_VERSION,
        blocks: Array.from({ length: 20 }, (_, i) => ({
          id: `about-${i}`,
          type: 'about',
          props: {},
        })),
      });
      const res = await patch({ op: 'add_block', block_type: 'about' });
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error).toMatch(/máximo permitido de 20/i);
    });

    it('reorder_blocks mueve el formulario antes de las preguntas frecuentes', async () => {
      await openLanding();
      const res = await patch({
        op: 'reorder_blocks',
        block_ids: ['hero', 'contact', 'faq'],
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const doc = res.document as unknown as CrmLandingDocument;
      expect(doc.blocks.map((b) => b.id)).toEqual(['hero', 'contact', 'faq']);
      const bad = await patch({ op: 'reorder_blocks', block_ids: ['hero', 'contact'] });
      expect(bad.ok).toBe(false);
    });

    it('set_block_prop hidden oculta y muestra la sección sin dejar basura', async () => {
      await openLanding();
      const hide = await patch({
        op: 'set_block_prop',
        block_id: 'contact',
        prop: 'hidden',
        value: true,
      });
      expect(hide.ok).toBe(true);
      if (!hide.ok) return;
      let doc = hide.document as unknown as CrmLandingDocument;
      expect(doc.blocks.find((b) => b.id === 'contact')?.hidden).toBe(true);
      expect((await service.readDraft(storeId, conversationId))?.blocks[2].enabled).toBe(false);

      const show = await patch({
        op: 'set_block_prop',
        block_id: 'contact',
        prop: 'hidden',
        value: false,
      });
      expect(show.ok).toBe(true);
      if (!show.ok) return;
      doc = show.document as unknown as CrmLandingDocument;
      expect('hidden' in doc.blocks[2]).toBe(false);

      const notBool = await patch({
        op: 'set_block_prop',
        block_id: 'contact',
        prop: 'hidden',
        value: 'sí',
      });
      expect(notBool.ok).toBe(false);
    });

    it('set_block_prop valida props del catálogo y apariencia (spacing, velo de 5 en 5)', async () => {
      await openLanding();
      const ok = await patch({
        op: 'set_block_prop',
        block_id: 'contact',
        prop: 'spacing',
        value: 'spacious',
      });
      expect(ok.ok).toBe(true);
      const veil = await patch({
        op: 'set_block_prop',
        block_id: 'hero',
        prop: 'overlay_opacity',
        value: 35,
      });
      expect(veil.ok).toBe(true);
      for (const bad of [
        { block_id: 'contact', prop: 'spacing', value: 'enorme' },
        { block_id: 'hero', prop: 'overlay_opacity', value: 37 },
        { block_id: 'hero', prop: 'overlay_opacity', value: 85 },
        { block_id: 'hero', prop: 'variant', value: 'diagonal' },
        { block_id: 'contact', prop: 'inventada', value: 'x' },
        { block_id: 'faq', prop: 'background_image_url', value: 'https://evil.example/a.png' },
      ]) {
        const res = await patch({ op: 'set_block_prop', ...bad });
        expect(res.ok).toBe(false);
      }
    });

    it('set_theme acepta claves de la landing, valida valores y rechaza las de las páginas', async () => {
      await openLanding();
      const ok = await patch({
        op: 'set_theme',
        tokens: {
          primary_color: '#AA00BB',
          font_heading: 'poppins',
          border_radius: 'rounded-2xl',
          enable_whatsapp_float: true,
        },
      });
      expect(ok.ok).toBe(true);
      if (!ok.ok) return;
      expect((ok.document as unknown as CrmLandingDocument).theme).toMatchObject({
        primary_color: '#AA00BB',
        font_heading: 'poppins',
        border_radius: 'rounded-2xl',
        enable_whatsapp_float: true,
      });
      for (const tokens of [
        { surface_color: '#000000' },
        { primary_color: 'rojo' },
        { font_body: 'comic' },
        { logo_url: 'https://evil.example/logo.png' },
      ]) {
        expect((await patch({ op: 'set_theme', tokens })).ok).toBe(false);
      }
    });

    it('apply_preset y set_brand se rechazan con un mensaje claro y no cambian nada', async () => {
      await openLanding();
      const before = await service.getLatestState(storeId, conversationId);
      for (const op of [
        { op: 'apply_preset', preset_id: 'moderno' },
        { op: 'set_brand', primary_color: '#112233' },
      ]) {
        const res = await patch(op);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.error).toMatch(/landing/i);
      }
      const after = await service.getLatestState(storeId, conversationId);
      expect(after?.document).toEqual(before?.document);
      expect(after?.history_depth).toBe(0);
    });

    it('set_block_media pone fotos de la galería de la tienda (hero, carrusel, galería, fondo, logo)', async () => {
      await openLanding(
        {
          schema_version: CRM_LANDING_SCHEMA_VERSION,
          blocks: [
            { id: 'hero', type: 'hero', props: {} },
            { id: 'store-gallery', type: 'store_gallery', props: {} },
            { id: 'faq', type: 'faq', props: {} },
          ],
        },
        'https://api.vendix.online/api',
      );
      prisma.store_app_media.findFirst.mockResolvedValue({
        id: 77,
        public_token: GALLERY_TOKEN,
        alt: 'Fachada',
      });
      const url = `https://api.vendix.online/api/public/apps/media/${GALLERY_TOKEN}`;

      const hero = await patch({ op: 'set_block_media', block_id: 'hero', media_id: 77 });
      expect(hero.ok).toBe(true);
      const carousel = await patch({
        op: 'set_block_media',
        block_id: 'hero',
        media_id: 77,
        prop: 'images',
      });
      expect(carousel.ok).toBe(true);
      const gallery = await patch({
        op: 'set_block_media',
        block_id: 'store-gallery',
        media_id: 77,
      });
      expect(gallery.ok).toBe(true);
      const bg = await patch({
        op: 'set_block_media',
        block_id: 'faq',
        media_id: 77,
      });
      expect(bg.ok).toBe(true);
      const logo = await patch({
        op: 'set_block_media',
        block_id: 'theme',
        media_id: 77,
      });
      expect(logo.ok).toBe(true);
      if (!logo.ok) return;
      const doc = logo.document as unknown as CrmLandingDocument;
      expect(doc.blocks[0].props).toMatchObject({ image_url: url, images: [{ url }] });
      expect(doc.blocks[1].props['images']).toEqual([{ url }]);
      expect(doc.blocks[2].props['background_image_url']).toBe(url);
      expect(doc.theme?.logo_url).toBe(url);

      // Una URL externa o una propiedad sin imágenes se rechazan.
      expect(
        (await patch({ op: 'set_block_media', block_id: 'hero', media_id: 77, url: 'https://x.y/z.png' })).ok,
      ).toBe(false);
      expect(
        (await patch({ op: 'set_block_media', block_id: 'faq', media_id: 77, prop: 'title' })).ok,
      ).toBe(false);
    });

    it('un id duplicado se rechaza y deja la sesión intacta (el borrador siempre pasa validateCrmLandingDocument)', async () => {
      await openLanding();
      // El contrato exige id único: forzamos un duplicado con un id explícito repetido.
      const dup = await patch({ op: 'add_block', block_type: 'about', id: 'faq' });
      expect(dup.ok).toBe(false);
      const after = await service.getLatestState(storeId, conversationId);
      expect(after?.history_depth).toBe(0);
      expect(after?.document).toEqual(landingDraft());
    });

    it('el prompt describe las secciones de la landing con etiquetas, apariencia y reglas, sin presets', async () => {
      await openLanding();
      const context = (await service.buildPromptContext(storeId, conversationId)) ?? '';
      expect(context).toContain('Landing page (landing)');
      expect(context).toContain('contact (Formulario de contacto [único])');
      expect(context).toContain('store_gallery (Galería del local');
      expect(context).toContain('variant(grid|carousel|mosaic)');
      expect(context).toContain('variant(centered|image_right|background)');
      expect(context).toContain('spacing(compact|normal|spacious)');
      expect(context).toContain('overlay_opacity(0..80 de 5 en 5)');
      expect(context).toContain('background_image_url(media_via_set_block_media)');
      expect(context).toContain('images(lista[url],max:6)');
      expect(context).not.toContain('PRESETS POR INDUSTRIA');
      expect(context).not.toContain('complements');
    });

    it('las páginas siguen igual: un tipo exclusivo de la landing no se puede agregar a una página', async () => {
      await service.initOrSyncSession({
        storeId,
        userId,
        conversationId,
        appKind: 'product_page',
        draft: makeDraft(),
      });
      const contact = await patch({ op: 'add_block', block_type: 'contact' });
      expect(contact.ok).toBe(false);
      if (contact.ok) return;
      expect(contact.error).toMatch(/no está disponible/i);
    });
  });
});
