import { createHash } from 'crypto';
import { learningScriptText } from './learning-routes.contract';

/** Huella del guion: una voz sirve mientras coincida con la que dice. */
export function learningScriptHash(script: string): string {
  return createHash('sha256').update(learningScriptText(script), 'utf8').digest('hex');
}
