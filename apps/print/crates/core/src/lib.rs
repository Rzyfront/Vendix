//! Núcleo de Vendix Print. No depende de ningún sistema: lo usan la app de Windows
//! (`crates/app`) y la de Android (`apps/print-android`).

pub mod agent;
pub mod api;
pub mod config;
pub mod document;
pub mod escpos;
pub mod html;
pub mod job;
pub mod journal;
pub mod layout;
pub mod link;
pub mod mono;
pub mod net;
pub mod paper;
pub mod queue;
pub mod report;
pub mod route;
pub mod server;
pub mod sheet;
pub mod sse;
