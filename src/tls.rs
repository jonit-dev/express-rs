//! PRD-RX-12: native TLS (rustls + ring) config parsing, validation, and handshake lifecycle.
use std::{
  io::BufReader,
  sync::{Arc, OnceLock},
};

use napi::bindgen_prelude::{Buffer, Either};
use napi_derive::napi;
use rustls::{
  crypto::CryptoProvider,
  pki_types::{CertificateDer, PrivateKeyDer},
  server::{danger::ClientCertVerifier, ParsedCertificate, WebPkiClientVerifier},
  version, RootCertStore, ServerConfig, SupportedProtocolVersion,
};
use tokio_rustls::{server::TlsStream, TlsAcceptor};

use crate::conn::{self, ConnState, Lifecycle, Timeouts, Tracked};

#[napi(object)]
pub struct TlsSpec {
  pub cert: Either<String, Buffer>,
  pub key: Either<String, Buffer>,
  pub ca: Option<Either<String, Buffer>>,
  pub request_cert: Option<bool>,
  /// `TLSv1.2` or `TLSv1.3` (lib/tls.js validates); `None` means the rustls default of both versions.
  pub min_version: Option<String>,
  pub max_version: Option<String>,
}

fn as_bytes(v: &Either<String, Buffer>) -> &[u8] {
  match v {
    Either::A(s) => s.as_bytes(),
    Either::B(b) => b.as_ref(),
  }
}

/// Installs `ring` as the process-wide rustls CryptoProvider once safely and returns it.
// rustls 0.23.48 marked `ring::default_provider` deprecated because it lacks ML-KEM; PRD-RX-12
// explicitly selects `ring` to avoid aws-lc-rs's CMake/NASM dependency on Windows and musl targets.
#[allow(deprecated)]
fn provider() -> Arc<CryptoProvider> {
  static PROVIDER: OnceLock<Arc<CryptoProvider>> = OnceLock::new();
  PROVIDER
    .get_or_init(|| {
      let _ = rustls::crypto::ring::default_provider().install_default();
      Arc::new(rustls::crypto::ring::default_provider())
    })
    .clone()
}

fn load_certs(pem: &[u8], kind: &str) -> Result<Vec<CertificateDer<'static>>, String> {
  let mut rd = BufReader::new(pem);
  let certs: Vec<_> = rustls_pemfile::certs(&mut rd)
    .collect::<Result<_, _>>()
    .map_err(|e| format!("TLS {kind} parse error: {e}"))?;
  if certs.is_empty() {
    return Err(format!("TLS {kind} error: no certificates found in PEM"));
  }
  for cert in &certs {
    ParsedCertificate::try_from(cert).map_err(|e| format!("TLS {kind} error: {e}"))?;
  }
  Ok(certs)
}

fn load_key(pem: &[u8]) -> Result<PrivateKeyDer<'static>, String> {
  let mut rd = BufReader::new(pem);
  rustls_pemfile::private_key(&mut rd)
    .map_err(|e| format!("TLS private key parse error: {e}"))?
    .ok_or_else(|| {
      "TLS private key error: no supported private key found in PEM (expected PKCS#8, RSA, or EC/SEC1)".to_owned()
    })
}

fn build_verifier(
  ca: Option<&[u8]>,
  request_cert: bool,
  provider: Arc<CryptoProvider>,
) -> Result<Arc<dyn ClientCertVerifier>, String> {
  if !request_cert {
    if let Some(pem) = ca {
      load_certs(pem, "CA certificate")?;
    }
    return Ok(WebPkiClientVerifier::no_client_auth());
  }
  let pem = ca.ok_or_else(|| "TLS configuration error: tls.ca is required when tls.requestCert is true".to_owned())?;
  let mut roots = RootCertStore::empty();
  for cert in load_certs(pem, "CA certificate")? {
    roots.add(cert).map_err(|e| format!("TLS CA certificate error: {e}"))?;
  }
  WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider)
    .build()
    .map_err(|e| format!("TLS client verifier error: {e}"))
}

fn format_rustls_err(err: rustls::Error) -> String {
  match err {
    rustls::Error::InconsistentKeys(_) => "TLS private key does not match certificate".to_owned(),
    other => format!("TLS configuration error: {other}"),
  }
}

/// Validates PEM certificates/keys and builds a `TlsAcceptor` offering ALPN `h2` and `http/1.1`.
pub(crate) fn build_acceptor(spec: &TlsSpec) -> Result<TlsAcceptor, String> {
  build_acceptor_pem(
    as_bytes(&spec.cert),
    as_bytes(&spec.key),
    spec.ca.as_ref().map(as_bytes),
    spec.request_cert.unwrap_or(false),
    protocol_versions(spec.min_version.as_deref(), spec.max_version.as_deref()),
  )
}

/// The rustls protocol versions between `min` and `max` (`TLSv1.2` or `TLSv1.3`), inclusive.
fn protocol_versions(min: Option<&str>, max: Option<&str>) -> Vec<&'static SupportedProtocolVersion> {
  let mut versions = Vec::new();
  if min != Some("TLSv1.3") {
    versions.push(&version::TLS12);
  }
  if max != Some("TLSv1.2") {
    versions.push(&version::TLS13);
  }
  versions
}

fn build_acceptor_pem(
  cert: &[u8],
  key: &[u8],
  ca: Option<&[u8]>,
  request_cert: bool,
  versions: Vec<&'static SupportedProtocolVersion>,
) -> Result<TlsAcceptor, String> {
  let certs = load_certs(cert, "certificate")?;
  let key = load_key(key)?;
  let prov = provider();
  let verifier = build_verifier(ca, request_cert, prov.clone())?;
  let mut cfg = ServerConfig::builder_with_provider(prov)
    .with_protocol_versions(&versions)
    .map_err(format_rustls_err)?
    .with_client_cert_verifier(verifier)
    .with_single_cert(certs, key)
    .map_err(format_rustls_err)?;
  cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
  Ok(TlsAcceptor::from(Arc::new(cfg)))
}

/// Runs the TLS handshake inside the per-connection task, honoring `headersTimeout` and server lifecycle signals.
pub(crate) async fn handshake(
  acceptor: TlsAcceptor,
  io: Tracked,
  st: &ConnState,
  t: &Timeouts,
  life: &Lifecycle,
) -> Option<TlsStream<Tracked>> {
  let (mut stop, mut idle_close, mut close_all) = (
    life.stop.subscribe(),
    life.close_idle.subscribe(),
    life.close_all.subscribe(),
  );
  if *stop.borrow_and_update() {
    return None;
  }
  let fut = acceptor.accept(io);
  tokio::pin!(fut);
  loop {
    let deadline = st.deadline(t, false);
    tokio::select! {
      res = &mut fut => return res.ok(),
      _ = stop.changed() => return None,
      _ = idle_close.changed() => return None,
      _ = close_all.changed() => return None,
      _ = tokio::time::sleep_until(deadline.unwrap_or_else(tokio::time::Instant::now)), if deadline.is_some() => {
        if matches!(st.expired(t, false), Some(conn::Expired::Headers)) {
          return None;
        }
      }
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn rejects_empty_or_malformed_pem() {
    assert!(build_acceptor_pem(b"", b"", None, false, protocol_versions(None, None)).is_err());
    assert!(build_acceptor_pem(b"not a cert", b"not a key", None, false, protocol_versions(None, None)).is_err());
    let bad_der = b"-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
    assert!(build_acceptor_pem(bad_der, b"k", None, false, protocol_versions(None, None)).is_err());
  }

  #[test]
  fn protocol_versions_follow_min_and_max() {
    let names = |min, max| {
      protocol_versions(min, max)
        .iter()
        .map(|v| v.version)
        .collect::<Vec<_>>()
    };
    assert_eq!(
      names(None, None),
      [rustls::ProtocolVersion::TLSv1_2, rustls::ProtocolVersion::TLSv1_3]
    );
    assert_eq!(names(Some("TLSv1.3"), None), [rustls::ProtocolVersion::TLSv1_3]);
    assert_eq!(names(None, Some("TLSv1.2")), [rustls::ProtocolVersion::TLSv1_2]);
    assert_eq!(names(Some("TLSv1.2"), Some("TLSv1.3")).len(), 2);
  }

  #[test]
  fn rejects_missing_ca_for_request_cert() {
    let err = build_verifier(None, true, provider()).err().unwrap();
    assert!(err.contains("tls.ca is required"));
  }

  #[test]
  fn rejects_encrypted_pkcs8_without_decryption() {
    let enc = b"-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----\n";
    assert!(load_key(enc).is_err());
  }
}
