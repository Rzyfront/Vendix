import { InjectionToken, type Signal, type Type } from '@angular/core';
import type { LearningRouteDraftInput } from './learning-routes.contract';

/**
 * Lo que el editor de rutas le ofrece a las piezas de IA (QUI-1503). Lo implementa
 * el editor; `rutas-ia` lo recibe con `inject(LearningEditorContext)`.
 */
export abstract class LearningEditorContext {
  abstract readonly routeId: Signal<number | null>;
  /** Lo que se ve en pantalla, guardado o no; `null` mientras carga. */
  abstract readonly draft: Signal<LearningRouteDraftInput | null>;
  abstract readonly selectedKey: Signal<string | null>;

  /** Pone una propuesta en el editor como un solo paso de «Deshacer». Nunca publica. */
  abstract applyDraft(draft: LearningRouteDraftInput): boolean;
  /** Guarda lo pendiente. `false` si no se pudo: la voz siempre lee el guion guardado. */
  abstract flush(): Promise<boolean>;
  /** Vuelve a leer voces y enlaces del servidor sin tocar lo que se está editando. */
  abstract refreshMedia(): Promise<void>;
  /** La voz guardada ya no dice el guion que se ve. */
  abstract voiceOutdated(slideKey: string): boolean;
  /** Pone una imagen ya subida como la principal de una diapositiva. */
  abstract useSlideImage(slideKey: string, image: { key: string; url: string | null; alt?: string }): void;
}

/** Piezas de IA. Cada una es un componente sin entradas que usa `LearningEditorContext`. */
export interface LearningEditorAi {
  /** Panel «Con IA». */
  panel?: Type<unknown>;
  /** Botón «Generar audio» / «Volver a generar» de la diapositiva elegida. */
  voiceActions?: Type<unknown>;
  /** Botón para crear la imagen principal de la diapositiva elegida. */
  imageActions?: Type<unknown>;
}

/** Sin proveedor, el editor oculta el panel y los botones. Se registra en `learning-routes.routes.ts`. */
export const LEARNING_EDITOR_AI = new InjectionToken<LearningEditorAi>('LEARNING_EDITOR_AI');
