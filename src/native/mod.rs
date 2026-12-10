//! Rust-native stages that run before JS (RX-03). JS registers them at listen time,
//! and only for the leading run of native middleware (Express order is kept).
pub mod body;
pub mod static_files;
