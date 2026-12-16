//! WebSocket actors and routes: video conference signaling (room/peer messages)
//! and 1:1 client<->lawyer chat (encrypted, Postgres-backed).

pub mod audio_health;
pub mod chat;
pub mod chat_report;
pub mod conn_report;
pub mod video_conference;
