//! El trato con una térmica: preguntar cómo está, enviar y revisar. Sirve por
//! cualquier cable (`Wire`); aquí está el de red, el puerto 9100.

use crate::job::Fault;
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpStream};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

const CONNECT: Duration = Duration::from_secs(4);
const SEND: Duration = Duration::from_secs(15);
const STATUS: Duration = Duration::from_millis(400);

/// Un camino de ida y vuelta hasta la impresora.
pub trait Wire {
    /// `false`: se cortó y no se sabe cuánto alcanzó a llegar.
    fn write(&mut self, bytes: &[u8]) -> bool;
    /// Un byte de respuesta, si llega antes de `wait`.
    fn read(&mut self, wait: Duration) -> Option<u8>;
    /// Después de enviar `sent` bytes y antes de volver a mirar el estado.
    fn settle(&mut self, state: Health, sent: usize);
}

impl Wire for TcpStream {
    fn write(&mut self, bytes: &[u8]) -> bool {
        self.write_all(bytes).and_then(|()| self.flush()).is_ok()
    }

    fn read(&mut self, wait: Duration) -> Option<u8> {
        self.set_read_timeout(Some(wait)).ok()?;
        let mut answer = [0_u8; 1];
        self.read_exact(&mut answer).ok()?;
        Some(answer[0])
    }

    fn settle(&mut self, state: Health, _sent: usize) {
        if state != Health::Silent {
            std::thread::sleep(STATUS);
        }
    }
}

type Turn = Arc<Mutex<()>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Health {
    Ready,
    PaperLow,
    PaperOut,
    CoverOpen,
    Error,
    /// Recibe trabajos, pero no contesta en qué estado está.
    Silent,
}

impl Health {
    pub fn label(self) -> &'static str {
        match self {
            Health::Ready => "Lista",
            Health::PaperLow => "Queda poco papel",
            Health::PaperOut => "Sin papel",
            Health::CoverOpen => "Tapa abierta",
            Health::Error => "La impresora reporta un error",
            Health::Silent => "Conecta, pero no informa si tiene papel",
        }
    }

    pub fn can_print(self) -> bool {
        matches!(self, Health::Ready | Health::PaperLow | Health::Silent)
    }
}

/// Muchas impresoras aceptan una sola conexión: revisar su estado mientras se
/// imprime la rechazaría. Cada dirección se usa por turnos.
fn turn(ip: Ipv4Addr, port: u16) -> Turn {
    static ALL: Mutex<Option<HashMap<(Ipv4Addr, u16), Turn>>> = Mutex::new(None);
    let mut all = lock(&ALL);
    all.get_or_insert_default().entry((ip, port)).or_default().clone()
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn connect(ip: Ipv4Addr, port: u16) -> Result<TcpStream, String> {
    let s = TcpStream::connect_timeout(&SocketAddr::from((ip, port)), CONNECT).map_err(|e| match e.kind() {
        ErrorKind::ConnectionRefused => {
            format!("{ip} existe, pero no acepta impresiones por el puerto {port}. Revisa el puerto.")
        }
        _ => format!("No se encontró la impresora en {ip}. Revisa que esté encendida y en la misma red."),
    })?;
    // Con la impresora apagada a mitad de camino no se queda esperando para siempre.
    s.set_write_timeout(Some(SEND)).map_err(|e| e.to_string())?;
    let _ = s.set_nodelay(true);
    Ok(s)
}

/// Pregunta de estado en tiempo real (`DLE EOT n`). `None` si no contesta.
fn ask(w: &mut impl Wire, n: u8) -> Option<u8> {
    if !w.write(&[0x10, 0x04, n]) {
        return None;
    }
    // Los bits fijos del protocolo: descarta respuestas que no son de estado.
    w.read(STATUS).filter(|answer| answer & 0x93 == 0x12)
}

fn health(w: &mut impl Wire) -> Health {
    let Some(paper) = ask(w, 4) else {
        return Health::Silent;
    };
    if paper & 0x60 != 0 {
        return Health::PaperOut;
    }
    match ask(w, 2) {
        Some(b) if b & 0x04 != 0 => Health::CoverOpen,
        Some(b) if b & 0x20 != 0 => Health::PaperOut,
        Some(b) if b & 0x40 != 0 => Health::Error,
        _ if paper & 0x0C != 0 => Health::PaperLow,
        _ => Health::Ready,
    }
}

pub fn check(ip: Ipv4Addr, port: u16) -> Result<Health, String> {
    let turn = turn(ip, port);
    let _turn = lock(&turn);
    Ok(health(&mut connect(ip, port)?))
}

/// Envía el trabajo completo. Si la impresora avisa que no puede imprimir, no
/// manda nada: así no queda un papel a medias ni sale después por sorpresa.
pub fn deliver(w: &mut impl Wire, bytes: &[u8]) -> Result<Health, Fault> {
    let state = health(w);
    if !state.can_print() {
        return Err(format!("No se envió: {}.", state.label().to_lowercase()).into());
    }
    if !w.write(bytes) {
        return Err(Fault::doubtful(
            "La conexión se cortó mientras se enviaba. Mira si salió algo en el papel antes de repetir.",
        ));
    }
    w.settle(state, bytes.len());
    // El papel se puede acabar a mitad de la hoja.
    if state != Health::Silent {
        let after = health(w);
        if !after.can_print() {
            return Err(Fault::doubtful(format!(
                "Mientras imprimía avisó: {}. Mira si la hoja salió completa.",
                after.label().to_lowercase()
            )));
        }
    }
    Ok(state)
}

pub fn send(ip: Ipv4Addr, port: u16, bytes: &[u8]) -> Result<Health, Fault> {
    let turn = turn(ip, port);
    let _turn = lock(&turn);
    let mut s = connect(ip, port)?;
    let state = deliver(&mut s, bytes)?;
    // Cerrar con respuestas sin leer puede borrar lo que falta por imprimir.
    let _ = s.shutdown(Shutdown::Write);
    let _ = s.set_read_timeout(Some(STATUS));
    let mut rest = [0_u8; 64];
    while matches!(Read::read(&mut s, &mut rest), Ok(n) if n > 0) {}
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread::{JoinHandle, spawn};

    /// Impresora de mentira: contesta el estado y devuelve lo que recibió para imprimir.
    fn fake(paper: Option<u8>, cover: u8) -> (u16, JoinHandle<Vec<u8>>) {
        let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        let h = spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut got = Vec::new();
            let mut buf = [0_u8; 4096];
            while let Ok(n) = Read::read(&mut s, &mut buf) {
                if n == 0 {
                    break;
                }
                match (&buf[..n], paper) {
                    ([0x10, 0x04, 4], Some(p)) => s.write_all(&[p]).unwrap(),
                    ([0x10, 0x04, 2], Some(_)) => s.write_all(&[cover]).unwrap(),
                    ([0x10, 0x04, _], None) => {}
                    (data, _) => got.extend_from_slice(data),
                }
            }
            got
        });
        (port, h)
    }

    #[test]
    fn delivers_every_byte() {
        let (port, h) = fake(Some(0x12), 0x12);
        let data = vec![0x55; 200_000];
        assert_eq!(send(Ipv4Addr::LOCALHOST, port, &data), Ok(Health::Ready));
        assert_eq!(h.join().unwrap(), data);
    }

    #[test]
    fn without_paper_nothing_is_sent() {
        let (port, h) = fake(Some(0x72), 0x12);
        assert!(
            send(Ipv4Addr::LOCALHOST, port, b"hola")
                .unwrap_err()
                .text
                .contains("sin papel")
        );
        assert!(h.join().unwrap().is_empty());
    }

    #[test]
    fn paper_that_ends_halfway_is_a_doubt() {
        let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        let h = spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut printed = false;
            let mut buf = [0_u8; 64];
            while let Ok(n) = Read::read(&mut s, &mut buf) {
                match &buf[..n] {
                    [] => break,
                    [0x10, 0x04, 4] => s.write_all(&[if printed { 0x72 } else { 0x12 }]).unwrap(),
                    [0x10, 0x04, _] => s.write_all(&[0x12]).unwrap(),
                    _ => printed = true,
                }
            }
        });
        let fault = send(Ipv4Addr::LOCALHOST, port, b"hola").unwrap_err();
        assert!(fault.doubtful && fault.text.contains("sin papel"), "{fault:?}");
        h.join().unwrap();
    }

    #[test]
    fn open_cover_is_reported() {
        let (port, h) = fake(Some(0x12), 0x16);
        assert_eq!(check(Ipv4Addr::LOCALHOST, port), Ok(Health::CoverOpen));
        h.join().unwrap();
    }

    #[test]
    fn a_silent_printer_still_prints() {
        let (port, h) = fake(None, 0);
        assert_eq!(send(Ipv4Addr::LOCALHOST, port, b"hola mundo"), Ok(Health::Silent));
        assert_eq!(h.join().unwrap(), b"hola mundo");
    }
}
