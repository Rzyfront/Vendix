//! Impresoras de red: los bytes van directo al puerto 9100 de la impresora.

use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpStream};
use std::time::Duration;

const CONNECT: Duration = Duration::from_secs(4);
const SEND: Duration = Duration::from_secs(15);
const STATUS: Duration = Duration::from_millis(400);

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
fn ask(s: &mut TcpStream, n: u8) -> Option<u8> {
    s.set_read_timeout(Some(STATUS)).ok()?;
    s.write_all(&[0x10, 0x04, n]).ok()?;
    let mut answer = [0_u8; 1];
    s.read_exact(&mut answer).ok()?;
    // Los bits fijos del protocolo: descarta respuestas que no son de estado.
    (answer[0] & 0x93 == 0x12).then_some(answer[0])
}

fn health(s: &mut TcpStream) -> Health {
    let Some(paper) = ask(s, 4) else {
        return Health::Silent;
    };
    if paper & 0x60 != 0 {
        return Health::PaperOut;
    }
    match ask(s, 2) {
        Some(b) if b & 0x04 != 0 => Health::CoverOpen,
        Some(b) if b & 0x20 != 0 => Health::PaperOut,
        Some(b) if b & 0x40 != 0 => Health::Error,
        _ if paper & 0x0C != 0 => Health::PaperLow,
        _ => Health::Ready,
    }
}

pub fn check(ip: Ipv4Addr, port: u16) -> Result<Health, String> {
    Ok(health(&mut connect(ip, port)?))
}

/// Envía el trabajo completo. Si la impresora avisa que no puede imprimir, no
/// manda nada: así no queda un papel a medias ni sale después por sorpresa.
pub fn send(ip: Ipv4Addr, port: u16, bytes: &[u8]) -> Result<Health, String> {
    let mut s = connect(ip, port)?;
    let state = health(&mut s);
    if !state.can_print() {
        return Err(format!("No se envió: {}.", state.label().to_lowercase()));
    }
    s.write_all(bytes).and_then(|()| s.flush()).map_err(|_| {
        "La conexión se cortó mientras se enviaba. Mira si salió algo en el papel antes de repetir.".to_owned()
    })?;
    // Cerrar con respuestas sin leer puede borrar lo que falta por imprimir.
    let _ = s.shutdown(Shutdown::Write);
    let _ = s.set_read_timeout(Some(STATUS));
    let mut rest = [0_u8; 64];
    while matches!(s.read(&mut rest), Ok(n) if n > 0) {}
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
            while let Ok(n) = s.read(&mut buf) {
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
                .contains("sin papel")
        );
        assert!(h.join().unwrap().is_empty());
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
