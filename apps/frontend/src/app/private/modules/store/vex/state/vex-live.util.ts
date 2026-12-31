/** Palabras sin tildes, mayúsculas ni signos. */
function words(text: string): string[] {
  return (
    text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? []
  );
}

/** Con menos palabras, la persona pudo repetir a propósito algo que dijo Vex. */
const MIN_ECHO_WORDS = 5;

/** ¿Es la propia voz de Vex, oída por el micrófono? */
export function soundsLikeEcho(heard: string, spoken: string): boolean {
  const said = words(heard);
  if (said.length < MIN_ECHO_WORDS) return false;
  const pairs = (list: string[]) => list.slice(1).map((word, index) => `${list[index]} ${word}`);
  const known = new Set(pairs(words(spoken)));
  const repeated = pairs(said).filter((pair) => known.has(pair)).length;
  return repeated / (said.length - 1) >= 0.8;
}

/** Lo que los transcriptores inventan cuando solo oyen ruido o música. */
const INVENTED =
  /^(subtitulos (realizados )?por|subtitulado por|gracias por ver|suscribete|no olvides suscribirte|musica$|aplausos$)/;

/** `false`: no dice nada y no se le envía a Vex. */
export function isUsableTranscript(text: string): boolean {
  const said = words(text).join(' ');
  return said.length > 0 && !INVENTED.test(said);
}
