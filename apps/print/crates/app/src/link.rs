//! Hilo del vínculo: mantiene la conexión con Vendix y reparte las hojas. No
//! depende de la ventana, que puede estar cerrada o esperando a la persona.

use crate::http::Client;
use crate::{spooler, system};
use std::net::SocketAddrV4;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};
use vendix_print_core::agent::{Agent, Note, State};
use vendix_print_core::api::{Link, Me, Outcome, Reported, Sheet};
use vendix_print_core::journal::Journal;
use vendix_print_core::queue::{Queue, write_file};
use vendix_print_core::server::Server;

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

pub struct Setup {
    pub data: PathBuf,
    pub me: Me,
    pub server: Server,
}

fn link_file(data: &Path) -> PathBuf {
    data.join("vinculo.bin")
}

/// El vínculo se guarda cifrado por Windows para este usuario: copiar el archivo a
/// otro equipo no sirve.
fn load(data: &Path) -> Option<Link> {
    let bytes = std::fs::read(link_file(data)).ok()?;
    serde_json::from_slice(&system::unprotect(&bytes)?).ok()
}

fn save(data: &Path, link: Option<&Link>) -> Result<(), String> {
    let Some(link) = link else {
        return match std::fs::remove_file(link_file(data)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("No se pudo borrar el vínculo: {e}")),
            _ => Ok(()),
        };
    };
    let json = serde_json::to_vec(link).map_err(|e| e.to_string())?;
    write_file(&link_file(data), &system::protect(&json)?)
}

/// Una impresora de red no tiene cola en Windows.
fn withdraw(sheet: &Sheet) -> bool {
    sheet.printer_key.parse::<SocketAddrV4>().is_ok() || spooler::withdraw(&sheet.printer_key, &sheet.document())
}

fn agent(setup: &Setup) -> Result<Agent<Client>, String> {
    Ok(Agent::new(
        Client::new(setup.server.clone())?,
        setup.me.clone(),
        load(&setup.data),
        Queue::open(&setup.data.join("cola"), withdraw)?,
        Instant::now(),
    ))
}

/// `--vincular <código>`: lo mismo que la ventana, para instalar por comandos.
pub fn pair_once(setup: &Setup, code: &str) -> Result<(), String> {
    let mut agent = agent(setup)?;
    agent.pair(code, Instant::now())?;
    save(&setup.data, agent.link())?;
    let mut journal = Journal::open(&setup.data.join("registro.txt"));
    for note in agent.take_notes() {
        journal.add(&system::now(), note);
    }
    Ok(())
}

/// `print` entrega la hoja a la impresora; `tell` cuenta lo que cambió.
pub fn spawn(
    setup: Setup,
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

fn run(
    mut agent: Agent<Client>,
    setup: &Setup,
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
            if let Err(text) = save(&setup.data, saved.as_ref()) {
                notes.push(Note { bad: true, text });
            }
        }
        let token = saved.as_ref().map(|l| l.token.as_str());
        if stream.as_ref().map(|s| s.token.as_str()) != token {
            // Al soltar la anterior, su hilo termina solo.
            stream = token.map(|t| Stream::open(setup.server.clone(), t, own.clone()));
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
    fn open(server: Server, token: &str, tx: Sender<Msg>) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let this = Self {
            token: token.to_owned(),
            stop: stop.clone(),
        };
        let token = token.to_owned();
        std::thread::spawn(move || {
            let mut wait = 1;
            while !stop.load(Ordering::Relaxed) {
                // Sin avisos en vivo se sigue imprimiendo con el repaso por minuto.
                let connected = Client::new(server.clone()).is_ok_and(|client| {
                    client.listen(&token, |kind| {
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
