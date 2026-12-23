//! Núcleo de Vendix Print. No depende de Windows: aquí va todo lo que mañana
//! serviría igual en Mac. Lo propio de Windows vive en `crates/app`.

pub mod config;
pub mod document;
pub mod escpos;
pub mod html;
pub mod job;
pub mod layout;
pub mod mono;
pub mod net;
pub mod paper;
pub mod report;
