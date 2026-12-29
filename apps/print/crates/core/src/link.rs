//! Hilo del vínculo: mantiene la conexión con Vendix y reparte las hojas. No
//! depende de la ventana, que puede estar cerrada o esperando a la persona.

use crate::agent::{Agent, Note, State};
use crate::api::{Http, Link, Me, Outcome, Reported, Sheet};
use crate::journal::Journal;
use crate::queue::{Queue, write_file};
use crate::server::Server;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};

/// Conexión que también recibe los avisos en vivo.
pub trait Live: Http {
    /// Escucha hasta que se corte la conexión o `on` diga que no siga. Devuelve si
    /// alcanzó a conectar.
    fn listen(&self, token: &str, on: &mut dyn FnMut(&str) -> bool) -> bool;
}

/// Lo que cada sistema hace a su manera.
pub trait Host: Send + Sync + 'static {
    type Client: Live;

    fn client(&self, server: Server) -> Result<Self::Client, String>;
    /// Cifra para que el archivo copiado a otro equipo no sirva.
    fn protect(&self, bytes: &[u8]) -> Result<Vec<u8>, String>;
    fn unprotect(&self, bytes: &[u8]) -> Option<Vec<u8>>;
    /// Saca de la cola del sistema una hoja que quedó a mitad; ver `Queue::open`.
    fn withdraw(&self, sheet: &Sheet) -> bool;
}

pub enum Msg {
    Pair(String),
    Unlink,
    /// Aviso en vivo de Vendix.
    Signal(String),
    /// La impresora ya recibió la hoja; falta saber cómo salió.
    Sent(String),
    Done(String, Outcome),
    Printers(Vec<Reported>),
}

pub struct Setup<H> {
    pub host: Arc<H>,
    pub data: PathBuf,
    pub me: Me,
    pub server: Server,
}

pub fn link_file(data: &Path) -> PathBuf {
    data.join("vinculo.bin")
}

fn load<H: Host>(setup: &Setup<H>) -> Option<Link> {
    let bytes = std::fs::read(link_file(&setup.data)).ok()?;
    serde_json::from_slice(&setup.host.unprotect(&bytes)?).ok()
}

fn save<H: Host>(setup: &Setup<H>, link: Option<&Link>) -> Result<(), String> {
    let file = link_file(&setup.data);
    let Some(link) = link else {
        return match std::fs::remove_file(file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("No se pudo borrar el vínculo: {e}")),
            _ => Ok(()),
        };
    };
    let json = serde_json::to_vec(link).map_err(|e| e.to_string())?;
    write_file(&file, &setup.host.protect(&json)?)
}

fn agent<H: Host>(setup: &Setup<H>) -> Result<Agent<H::Client>, String> {
    Ok(Agent::new(
        setup.host.client(setup.server.clone())?,
        setup.me.clone(),
        load(setup),
        Queue::open(&setup.data.join("cola"), |sheet| setup.host.withdraw(sheet))?,
        Instant::now(),
    ))
}

/// `--vincular <código>`: lo mismo que la ventana, para instalar por comandos.
/// `now` es la fecha que queda en el registro.
pub fn pair_once<H: Host>(setup: &Setup<H>, code: &str, now: &str) -> Result<(), String> {
    let mut agent = agent(setup)?;
    agent.pair(code, Instant::now())?;
    save(setup, agent.link())?;
    let mut journal = Journal::open(&setup.data.join("registro.txt"));
    for note in agent.take_notes() {
        journal.add(now, note);
    }
    Ok(())
}

/// `print` entrega la hoja a la impresora; `tell` cuenta lo que cambió.
pub fn spawn<H: Host>(
    setup: Setup<H>,
    print: impl Fn(Sheet) + Send + 'static,
    tell: impl Fn(State, Vec<Note>) + Send + 'static,
) -> Sender<Msg> {
    let (tx, rx) = channel();
    let own = tx.clone();
    std::thread::spawn(move || match agent(&setup) {
        Ok(agent) => run(agent, &setup, &rx, &own, print, tell),
        Err(text) => tell(State::default(), vec![Note { bad: true, text }]),
    });
    tx
}

fn run<H: Host>(
    mut agent: Agent<H::Client>,
    setup: &Setup<H>,
    rx: &Receiver<Msg>,
    own: &Sender<Msg>,
    print: impl Fn(Sheet),
    tell: impl Fn(State, Vec<Note>),
) {
    let mut stream: Option<Stream> = None;
    let mut saved = agent.link().cloned();
    let mut told: Option<State> = None;
    loop {
        while let Some(sheet) = agent.tick(Instant::now()) {
            print(sheet);
        }
        let mut notes = agent.take_notes();
        if agent.link() != saved.as_ref() {
            saved = agent.link().cloned();
            if let Err(text) = save(setup, saved.as_ref()) {
                notes.push(Note { bad: true, text });
            }
        }
        let token = saved.as_ref().map(|l| l.token.as_str());
        if stream.as_ref().map(|s| s.token.as_str()) != token {
            // Al soltar la anterior, su hilo termina solo.
            stream = token.map(|t| Stream::open(setup, t, own.clone()));
        }
        let state = agent.state();
        if !notes.is_empty() || told.as_ref() != Some(&state) {
            tell(state.clone(), notes);
            told = Some(state);
        }
        let mut next = match rx.recv_timeout(agent.wait(Instant::now())) {
            Ok(m) => Some(m),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => return,
        };
        while let Some(m) = next {
            match m {
                Msg::Pair(code) => {
                    if let Err(text) = agent.pair(&code, Instant::now()) {
                        tell(agent.state(), vec![Note { bad: true, text }]);
                    }
                }
                Msg::Unlink => agent.unlink(),
                Msg::Signal(kind) => agent.signal(&kind, Instant::now()),
                Msg::Sent(claim) => agent.sent(&claim),
                Msg::Done(claim, outcome) => agent.finished(&claim, outcome),
                Msg::Printers(list) => agent.set_printers(list),
            }
            next = rx.try_recv().ok();
        }
    }
}

/// Avisos en vivo, en su propio hilo porque se queda esperando.
struct Stream {
    token: String,
    stop: Arc<AtomicBool>,
}

impl Stream {
    fn open<H: Host>(setup: &Setup<H>, token: &str, tx: Sender<Msg>) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let this = Self {
            token: token.to_owned(),
            stop: stop.clone(),
        };
        let token = token.to_owned();
        let (host, server) = (setup.host.clone(), setup.server.clone());
        std::thread::spawn(move || {
            let mut wait = 1;
            while !stop.load(Ordering::Relaxed) {
                // Sin avisos en vivo se sigue imprimiendo con el repaso por minuto.
                let connected = host.client(server.clone()).is_ok_and(|client| {
                    client.listen(&token, &mut |kind| {
                        !stop.load(Ordering::Relaxed)
                            && (kind == "ping" || tx.send(Msg::Signal(kind.to_owned())).is_ok())
                    })
                });
                wait = if connected { 1 } else { (wait * 2).min(30) };
                std::thread::sleep(Duration::from_secs(wait));
            }
        });
        this
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}
