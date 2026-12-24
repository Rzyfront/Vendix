//! Ronda por las impresoras, en su propio hilo: una apagada tarda en contestar y
//! no debe frenar a la que está imprimiendo.

use crate::spooler::{self, WinPrinter};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::Duration;
use vendix_print_core::job::Target;
use vendix_print_core::net;

const EVERY: Duration = Duration::from_secs(60);

/// Pide una ronda.
pub struct Ask {
    /// Impresoras de red agregadas (`Target::id`).
    pub networks: Vec<String>,
    /// Repetir cada minuto: solo hace falta con el equipo vinculado.
    pub repeat: bool,
}

pub struct Survey {
    pub windows: Result<Vec<WinPrinter>, String>,
    /// Identificador, si está lista y cómo está.
    pub networks: Vec<(String, bool, String)>,
}

pub fn spawn(tell: impl Fn(Survey) + Send + 'static) -> Sender<Ask> {
    let (tx, rx) = channel();
    std::thread::spawn(move || run(&rx, tell));
    tx
}

fn run(rx: &Receiver<Ask>, tell: impl Fn(Survey)) {
    let Ok(mut ask) = rx.recv() else { return };
    loop {
        // Varios pedidos seguidos son una sola ronda.
        while let Ok(newer) = rx.try_recv() {
            ask = newer;
        }
        tell(Survey {
            windows: spooler::list(),
            networks: ask.networks.iter().filter_map(|id| look(id)).collect(),
        });
        ask = if ask.repeat {
            match rx.recv_timeout(EVERY) {
                Ok(newer) => newer,
                Err(RecvTimeoutError::Timeout) => ask,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        } else {
            match rx.recv() {
                Ok(newer) => newer,
                Err(_) => return,
            }
        };
    }
}

fn look(id: &str) -> Option<(String, bool, String)> {
    let Target::Network(ip, port) = Target::from_id(id)? else {
        return None;
    };
    let (ready, text) = match net::check(ip, port) {
        Ok(h) => (h.can_print(), h.label().to_owned()),
        Err(e) => (false, e),
    };
    Some((id.to_owned(), ready, text))
}
