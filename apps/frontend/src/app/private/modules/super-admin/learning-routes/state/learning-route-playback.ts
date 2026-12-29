import {
  learningContentText,
  learningReadingSeconds,
  type LearningSlideInput,
  type LearningVideo,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import type { PlayerCue } from '../../../store/help/learning-routes/components/learning-video.component';
import { slideAudio, type RouteMedia } from './learning-route-doc';

/** Un tramo de la diapositiva: la voz o el tiempo de leerla, y después cada video. */
export type SlideSegment =
  | { kind: 'voice'; url: string }
  | { kind: 'read'; seconds: number }
  | { kind: 'video'; video: LearningVideo };

/** Lo que la vista previa le pide a la diapositiva. */
export interface SlidePlayback {
  /** Video de turno; `null` durante la voz o la lectura. */
  videoId: number | null;
  playing: boolean;
  cue: PlayerCue;
}

/** Lo que avisa un video. `requested`: la persona lo reprodujo antes de su turno. */
export interface SlideVideoEvent {
  id: number;
  type: 'ended' | 'failed' | 'requested' | 'playing' | 'paused';
}

export const IDLE_PLAYBACK: SlidePlayback = { videoId: null, playing: false, cue: { at: 0, nonce: 0 } };

/** Mismo orden con el que el servidor cuenta la duración (`slideSeconds`) y reproduce el visor. */
export function slideSegments(slide: LearningSlideInput, media: RouteMedia, withVoice = true): SlideSegment[] {
  const ids = new Set(slide.kind === 'video' && slide.video_id ? [slide.video_id] : []);
  for (const block of slide.content.blocks) if (block.type === 'video') ids.add(block.video_id);
  const videos = [...ids].flatMap((id): SlideSegment[] => {
    const video = media.videos.get(id);
    return video ? [{ kind: 'video', video }] : [];
  });
  const audio = slideAudio(slide, media.audio);
  if (withVoice && audio.state === 'current' && audio.url) return [{ kind: 'voice', url: audio.url }, ...videos];
  if (slide.kind === 'video' && videos.length) return videos;
  const seconds = learningReadingSeconds(slide.script || learningContentText(slide.content));
  return [{ kind: 'read', seconds }, ...videos];
}
