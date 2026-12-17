use std::sync::Arc;

use rtc::crypto::{RTCCryptoProvider, providers::AwsLcRsProvider};

pub fn install_crypto_provider() {
    rustls::crypto::aws_lc_rs::default_provider()
        .install_default()
        .expect("failed to set aws_lc_rs crypto provider as default");
}

pub fn webrtc_crypto_provider() -> Arc<dyn RTCCryptoProvider> {
    Arc::new(AwsLcRsProvider::new())
}
