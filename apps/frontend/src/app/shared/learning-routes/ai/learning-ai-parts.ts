import type { LearningEditorAi } from '../learning-editor-ai';
import { LearningImageActionsComponent, LearningVoiceActionsComponent } from './learning-ai-actions.component';
import { LearningAiPanelComponent } from './learning-ai-panel.component';

/**
 * Piezas de IA para el editor de rutas. Se conectan en la ruta del editor:
 * `providers: [{ provide: LEARNING_EDITOR_AI, useValue: LEARNING_AI_PARTS }]`.
 */
export const LEARNING_AI_PARTS: LearningEditorAi = {
  panel: LearningAiPanelComponent,
  voiceActions: LearningVoiceActionsComponent,
  imageActions: LearningImageActionsComponent,
};
