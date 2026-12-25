import type { RegisteredTool } from '../../ai-engine/tools/interfaces/tool.interface';

/** Un caso de `write-readback.spec.ts`: una escritura y lo que quedó guardado. */
export interface ReadBackCase {
  name: string;
  /** Distingue dos casos de la misma herramienta en el nombre de la prueba. */
  label?: string;
  args: Record<string, unknown>;
  /** `read` responde primero lo previo a escribir y después lo que quedó. */
  build: (read: jest.Mock) => RegisteredTool[];
  before: unknown[];
  saved: unknown;
  /** Dato que solo está en lo guardado. */
  truth: string;
}

/** La respuesta sin lo que agrega `readBack`, para comparar el resto exacto. */
export function withoutReadBack(
  answer: Record<string, any>,
): Record<string, any> {
  const { verificado, quedo: _quedo, nota, ...rest } = answer;
  return verificado === false || nota === undefined ? rest : { ...rest, nota };
}
