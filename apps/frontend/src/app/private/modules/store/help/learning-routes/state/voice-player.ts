/** Un milisegundo de silencio: basta para que el celular deje sonar lo que siga. */
const SILENCE =
  'data:audio/wav;base64,UklGRiwAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQgAAACAgICAgICAgA==';

/** Lo que se espera a una voz que no avanza ni da error, igual que a un video. */
const STALL_MS = 10_000;

export interface VoiceEvents {
  time: (seconds: number) => void;
  ended: () => void;
  /** La pausó o la siguió el equipo: una llamada, los audífonos o la pantalla bloqueada. */
  paused: () => void;
  resumed: () => void;
  /** El navegador no dejó sonar sin un toque. */
  blocked: () => void;
  /** El archivo no se pudo leer o se quedó cargando: la diapositiva sigue con su texto. */
  failed: () => void;
}

/**
 * La voz, con dos reproductores que se turnan: mientras uno suena, el otro carga la
 * diapositiva siguiente. Los dos se desbloquean con el primer toque, porque los
 * celulares exigen que cada uno haya sonado una vez por un gesto de la persona.
 */
export class VoicePlayer {
  private players: HTMLAudioElement[] = [];
  private active = 0;
  private url: string | null = null;
  private muted = false;
  private unlocked = false;
  /** Lo último que pidió el visor. */
  private wanted = false;
  private stallTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly events: VoiceEvents) {}

  /** Dentro del toque en «Empezar». */
  unlock(): void {
    if (this.unlocked) return;
    this.unlocked = true;
    this.players = [0, 1].map((slot) => this.create(slot));
    for (const player of this.players) {
      player.src = SILENCE;
      player.play()?.catch(() => undefined);
    }
  }

  play(url: string, at: number): void {
    this.unlock();
    if (this.url !== url) {
      const ready = this.players.findIndex((player) => player.getAttribute('src') === url);
      this.players[this.active].pause();
      this.active = ready >= 0 ? ready : this.active;
      this.url = url;
    }
    const player = this.players[this.active];
    // Falló mientras se precargaba: ese aviso no contó, así que se pide otra vez.
    if (player.getAttribute('src') !== url || player.error) player.src = url;
    if (Math.abs(player.currentTime - at) > 0.5 || player.ended) player.currentTime = at;
    player.muted = this.muted;
    this.wanted = true;
    this.watch(player, url);
    player.play()?.catch((error: DOMException) => {
      // `AbortError`: la propia pausa o el cambio de archivo.
      if (error?.name === 'AbortError' || !this.isActive(player, url)) return;
      if (error?.name === 'NotAllowedError') this.events.blocked();
      else this.events.failed();
    });
  }

  /** Deja lista la voz siguiente en el reproductor libre. */
  prepare(url: string | null): void {
    if (!this.unlocked || !url || url === this.url) return;
    const spare = this.players[1 - this.active];
    if (spare.getAttribute('src') === url) return;
    spare.src = url;
    spare.load();
  }

  pause(): void {
    this.wanted = false;
    this.unwatch();
    this.players[this.active]?.pause();
  }

  /** Suelta la voz de la diapositiva que se dejó: sus avisos ya no cuentan. */
  stop(): void {
    this.pause();
    this.url = null;
  }

  mute(muted: boolean): void {
    this.muted = muted;
    for (const player of this.players) player.muted = muted;
  }

  destroy(): void {
    this.stop();
    for (const player of this.players) player.removeAttribute('src');
    this.players = [];
    this.unlocked = false;
  }

  /** Una descarga colgada no avisa: si la voz no avanza, cuenta como fallida. */
  private watch(player: HTMLAudioElement, url: string): void {
    this.unwatch();
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      // En pausa desde los controles del equipo: la persona decide cuándo sigue.
      if (!this.isActive(player, url) || player.paused) return;
      // Corta la descarga; al volver a la diapositiva se pide de nuevo.
      player.removeAttribute('src');
      player.load();
      this.events.failed();
    }, STALL_MS);
  }

  private unwatch(): void {
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }

  private isActive(player: HTMLAudioElement, url: string | null): boolean {
    return !!url && this.url === url && this.players[this.active] === player;
  }

  private create(slot: number): HTMLAudioElement {
    const player = new Audio();
    player.preload = 'auto';
    const listen = (name: string, handler: () => void) =>
      player.addEventListener(name, () => {
        const url = this.url;
        if (this.active === slot && url && player.getAttribute('src') === url) handler();
      });
    listen('timeupdate', () => {
      // El salto al segundo guardado también avisa, pero ahí la voz aún no suena.
      if (this.url && !player.seeking) this.watch(player, this.url);
      this.events.time(player.currentTime);
    });
    listen('pause', () => {
      if (!this.wanted || !player.paused || player.ended) return;
      this.wanted = false;
      this.unwatch();
      this.events.paused();
    });
    listen('play', () => {
      if (this.wanted || player.paused) return;
      this.wanted = true;
      this.events.resumed();
    });
    listen('ended', () => this.events.ended());
    listen('error', () => this.events.failed());
    return player;
  }
}
