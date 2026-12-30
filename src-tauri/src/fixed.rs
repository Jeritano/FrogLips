//! Values built from text or settings written in the source. Nothing a user, a
//! file or a server supplies reaches them, so they cannot fail in one place and
//! work in another: the tests that use them would fail first. They are the
//! reason `unwrap_used` and `expect_used` can be on for everything else.

/// A regular expression written in the source. Clippy's `invalid_regex` still
/// reads the pattern when the app is built.
macro_rules! fixed_regex {
    ($pattern:expr $(,)?) => {{
        #[allow(clippy::expect_used, reason = "the pattern is part of the source")]
        let re = ::regex::Regex::new($pattern).expect("the pattern is valid");
        re
    }};
}
pub(crate) use fixed_regex;

/// An address written in the source.
#[allow(clippy::expect_used, reason = "the address is part of the source")]
pub(crate) fn fixed_url(address: &'static str) -> url::Url {
    url::Url::parse(address).expect("the address is valid")
}

/// A client whose settings are all written in the source: no proxy, no
/// certificate and no header of the user's.
#[allow(clippy::expect_used, reason = "the settings are part of the source")]
pub(crate) fn fixed_client(settings: reqwest::ClientBuilder) -> reqwest::Client {
    settings.build().expect("the client's settings are valid")
}

/// Blocking variant of [`fixed_client`].
#[allow(clippy::expect_used, reason = "the settings are part of the source")]
pub(crate) fn fixed_blocking_client(
    settings: reqwest::blocking::ClientBuilder,
) -> reqwest::blocking::Client {
    settings.build().expect("the client's settings are valid")
}
