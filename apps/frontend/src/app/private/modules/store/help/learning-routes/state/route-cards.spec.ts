import type { LearningRouteCard } from '../../../../../../shared/learning-routes/learning-routes.contract';
import { cardFromRoute, cardFromSeries, nextRoute, routeSections } from './route-cards';

const card = (
  id: number,
  status: LearningRouteCard['progress']['status'] = 'not_started',
  updated_at: string | null = null,
): LearningRouteCard => ({
  id,
  slug: `ruta-${id}`,
  title: `Ruta ${id}`,
  summary: '',
  thumbnail_url: null,
  industries: ['restaurant'],
  roles: ['waiter'],
  slide_count: 6,
  duration_seconds: 540,
  has_exam: false,
  published_at: '2026-12-29T00:00:00.000Z',
  rating: { average: null, count: 0 },
  progress: {
    status,
    resume:
      status === 'not_started' ? null : { slide_key: 'k', position: 3, title: 'Tres', seconds: 0 },
    remaining_seconds: status === 'in_progress' ? 270 : 540,
    finished_at: null,
    updated_at,
  },
});
const series = (id: number, completed_count: number) => ({
  id,
  title: `Serie ${id}`,
  slug: `serie-${id}`,
  summary: null,
  module: null,
  thumbnail_url: null,
  video_count: 2,
  completed_count,
});

describe('Tarjetas de rutas (QUI-1503)', () => {
  it('dice cuánto dura, por dónde va y para quién es', () => {
    const view = cardFromRoute(card(1, 'in_progress'));
    expect(view.tags).toEqual(['Restaurante', 'Mesero']);
    expect(view.meta).toBe('6 diapositivas · 9 min');
    expect(view.percent).toBe(50);
    expect(view.progress).toBe('Vas en la 3 de 6 · te quedan 5 min');
    expect(view.rating).toBeNull();
  });

  it('lo empezado va primero, lo más reciente adelante, y no se repite', () => {
    const sections = routeSections(
      {
        for_you: [card(1), card(2, 'in_progress', '2026-12-01T00:00:00.000Z')],
        your_industry: [card(3, 'in_progress', '2026-12-20T00:00:00.000Z')],
        others: [card(4)],
      },
      [series(8, 1), series(9, 0)],
    );
    const ids = (cards: Array<{ id: string }>) => cards.map(({ id }) => id);
    expect(ids(sections.started)).toEqual(['route-3', 'route-2', 'series-8']);
    expect(ids(sections.forYou)).toEqual(['route-1']);
    expect(ids(sections.industry)).toEqual([]);
    expect(ids(sections.videos)).toEqual(['series-9']);
    expect(ids(sections.others)).toEqual(['route-4']);
  });

  it('una serie con el primer video a medias ya está empezada', () => {
    const view = cardFromSeries({ ...series(8, 0), started: true });
    expect(view.state).toBe('started');
    expect(view.progress).toBe('Ya la empezaste');
    expect(cardFromSeries(series(9, 0)).state).toBe('new');
  });

  it('sugiere lo suyo que falta, nunca la misma ni una terminada', () => {
    const sections = routeSections(
      { for_you: [card(1), card(2, 'finished'), card(5)], your_industry: [], others: [card(4)] },
      [],
    );
    expect(nextRoute(sections, '/admin/help/learning-routes/1')?.id).toBe('route-5');
    const alone = routeSections({ for_you: [card(1)], your_industry: [], others: [card(4)] }, []);
    expect(nextRoute(alone, '/admin/help/learning-routes/1')).toBeNull();
  });
});
