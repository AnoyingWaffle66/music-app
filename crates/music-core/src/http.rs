//! HTTP clients for everything that reaches the internet.
//!
//! On Android, reqwest's default verifier (rustls-platform-verifier) needs a
//! JNI handle and a Kotlin component set up by the app. The system's CA
//! store is plain PEM files there, so clients trust those instead.

/// A reqwest builder that trusts the platform's certificate authorities.
pub fn client_builder() -> reqwest::ClientBuilder {
    let builder = reqwest::Client::builder();

    #[cfg(target_os = "android")]
    let builder = {
        let roots = android_roots();
        if roots.is_empty() { builder } else { builder.tls_certs_only(roots) }
    };

    builder
}

/// Android's system CAs (one PEM file each) plus any the user added.
#[cfg(target_os = "android")]
fn android_roots() -> Vec<reqwest::Certificate> {
    use std::sync::OnceLock;

    static ROOTS: OnceLock<Vec<Vec<u8>>> = OnceLock::new();

    ROOTS
        .get_or_init(|| {
            ["/system/etc/security/cacerts", "/apex/com.android.conscrypt/cacerts"]
                .iter()
                .filter_map(|dir| std::fs::read_dir(dir).ok())
                .flatten()
                .filter_map(|entry| std::fs::read(entry.ok()?.path()).ok())
                .collect()
        })
        .iter()
        .filter_map(|pem| reqwest::Certificate::from_pem(pem).ok())
        .collect()
}
