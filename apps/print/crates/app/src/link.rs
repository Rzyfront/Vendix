//! Lo que el hilo del vínculo (`vendix_print_core::link`) necesita de Windows.

use crate::http::Client;
use crate::{spooler, system};
use std::net::SocketAddrV4;
use vendix_print_core::api::Sheet;
use vendix_print_core::link::Host;
use vendix_print_core::server::Server;

pub use vendix_print_core::link::{Msg, pair_once, spawn};
pub type Setup = vendix_print_core::link::Setup<Windows>;

pub struct Windows;

impl Host for Windows {
    type Client = Client;

    fn client(&self, server: Server) -> Result<Client, String> {
        Client::new(server)
    }

    fn protect(&self, bytes: &[u8]) -> Result<Vec<u8>, String> {
        system::protect(bytes)
    }

    fn unprotect(&self, bytes: &[u8]) -> Option<Vec<u8>> {
        system::unprotect(bytes)
    }

    /// Una impresora de red no tiene cola en Windows.
    fn withdraw(&self, sheet: &Sheet) -> bool {
        sheet.printer_key.parse::<SocketAddrV4>().is_ok() || spooler::withdraw(&sheet.printer_key, &sheet.document())
    }
}
