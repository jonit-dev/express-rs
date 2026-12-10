//! Rust-native stages that run before JS (RX-03). JS registers them at listen time,
//! and only for the leading run of native middleware (Express order is kept).
pub mod body;
pub mod compress;
pub mod cors;
pub mod static_files;

/// One response stage, in Express order. A compression stage covers only the stages after it.
pub enum Stage {
  Static(static_files::StaticStage),
  Cors(cors::CorsSpec),
  Compress(compress::Compressor),
}
