import {
  LEARNING_ROLES,
  type LearningRatingSummary,
  type LearningRouteCard,
  type LearningRouteList,
} from '../../../../../../shared/learning-routes/learning-routes.contract';
import { INDUSTRY_METADATA } from '../../../../../../shared/constants/industry-modules.constant';
import type { LearningPathSummary } from '../../learning-paths/models/learning-path.model';
import { minutesLabel } from './player-route';

export const LEARNING_ROUTES_URL = '/admin/help/learning-routes';

/** Una tarjeta de la pantalla, sea de una ruta nueva o de una serie anterior. */
export interface RouteCardView {
  id: string;
  link: string;
  title: string;
  summary: string;
  thumbnail_url: string | null;
  tags: string[];
  meta: string;
  /** De 0 a 100. */
  percent: number;
  state: 'new' | 'started' | 'finished';
  progress: string;
  rating: LearningRatingSummary | null;
}

export interface RouteSections {
  started: RouteCardView[];
  forYou: RouteCardView[];
  industry: RouteCardView[];
  videos: RouteCardView[];
  others: RouteCardView[];
}

const ROLE_LABELS: ReadonlyMap<string, string> = new Map(
  LEARNING_ROLES.map((role) => [role.key, role.label]),
);
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function cardFromRoute(route: LearningRouteCard): RouteCardView {
  const { status, remaining_seconds, resume } = route.progress;
  const state = status === 'finished' ? 'finished' : status === 'in_progress' ? 'started' : 'new';
  const done = route.duration_seconds
    ? (1 - remaining_seconds / route.duration_seconds) * 100
    : 0;
  return {
    id: `route-${route.id}`,
    link: `${LEARNING_ROUTES_URL}/${route.id}`,
    title: route.title,
    summary: route.summary,
    thumbnail_url: route.thumbnail_url,
    tags: [
      ...route.industries.map((key) => INDUSTRY_METADATA[key].label),
      ...route.roles.map((key) => ROLE_LABELS.get(key) ?? key),
    ],
    meta: `${plural(route.slide_count, 'diapositiva', 'diapositivas')} · ${minutesLabel(route.duration_seconds)}`,
    percent: state === 'finished' ? 100 : state === 'new' ? 0 : Math.min(99, Math.max(2, done)),
    state,
    progress:
      state === 'finished'
        ? 'Terminada'
        : state === 'started' && resume
          ? `Vas en la ${resume.position} de ${route.slide_count} · te quedan ${minutesLabel(remaining_seconds)}`
          : '',
    rating: route.rating.count ? route.rating : null,
  };
}

export function cardFromSeries(series: LearningPathSummary): RouteCardView {
  const finished = series.video_count > 0 && series.completed_count >= series.video_count;
  const state = finished ? 'finished' : series.completed_count > 0 || series.started ? 'started' : 'new';
  return {
    id: `series-${series.id}`,
    link: `${LEARNING_ROUTES_URL}/videos/${series.id}`,
    title: series.title,
    summary: series.summary ?? '',
    thumbnail_url: series.thumbnail_url,
    tags: [],
    meta: plural(series.video_count, 'video', 'videos'),
    percent: series.video_count ? (series.completed_count / series.video_count) * 100 : 0,
    state,
    progress: finished
      ? 'Terminada'
      : state === 'started'
        ? series.completed_count
          ? `${series.completed_count} de ${series.video_count} videos completados`
          : 'Ya la empezaste'
        : '',
    rating: null,
  };
}

/** Lo empezado va primero y no se repite más abajo; lo último que se vio, adelante. */
export function routeSections(
  list: LearningRouteList,
  series: readonly LearningPathSummary[],
): RouteSections {
  const started = [...list.for_you, ...list.your_industry, ...list.others]
    .filter((route) => route.progress.status === 'in_progress')
    .sort((a, b) => (b.progress.updated_at ?? '').localeCompare(a.progress.updated_at ?? ''));
  const rest = (routes: LearningRouteCard[]) =>
    routes.filter((route) => route.progress.status !== 'in_progress').map(cardFromRoute);
  const seriesCards = series.map(cardFromSeries);
  return {
    started: [
      ...started.map(cardFromRoute),
      ...seriesCards.filter((card) => card.state === 'started'),
    ],
    forYou: rest(list.for_you),
    industry: rest(list.your_industry),
    videos: seriesCards.filter((card) => card.state !== 'started'),
    others: rest(list.others),
  };
}

/** Qué sugerir al terminar: lo que falta, primero lo suyo. */
export function nextRoute(sections: RouteSections, currentLink: string): RouteCardView | null {
  return (
    [...sections.forYou, ...sections.started, ...sections.industry, ...sections.videos].find(
      (card) => card.state !== 'finished' && card.link !== currentLink,
    ) ?? null
  );
}
