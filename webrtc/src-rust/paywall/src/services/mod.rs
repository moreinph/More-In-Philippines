// src/services/mod.rs
pub mod bridge;
pub mod bridge_watcher;
pub mod btcpay;
pub mod electrum;
pub mod invoice;
pub mod lawyer_payments;
pub mod ln_node;
pub mod nip57;
pub mod notifications;
pub mod nwc;
pub mod onchain_watcher;
pub mod probono;
#[path = "../../../src/components/services/probono_code.rs"]
pub mod probono_code;
pub mod xbtpay_watcher;
