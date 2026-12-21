//! Which hosts and addresses an outbound request may reach. The single check
//! for web tools, MCP servers and custom model backends.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// How far a request is allowed to go.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Reach {
    /// Public internet only: web tools and the browser tool.
    Public,
    /// Also loopback and the user's own network: servers the user set up.
    Lan,
}

/// Cloud-metadata hostnames, refused everywhere.
const METADATA_HOSTS: &[&str] = &[
    "metadata",
    "metadata.goog",
    "metadata.google.internal",
    "instance-data",
    "instance-data.ec2.internal",
];

/// Suffixes that only ever name machines on a private network.
const LOCAL_SUFFIXES: &[&str] = &[
    ".localhost",
    ".localdomain",
    ".local",
    ".internal",
    ".intranet",
    ".private",
    ".lan",
    ".home",
    ".home.arpa",
    ".corp",
];

/// Lowercased host without IPv6 brackets or trailing dots.
pub fn bare_host(host: &str) -> String {
    host.trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

/// True for `localhost` names and loopback address literals.
pub fn is_loopback_host(host: &str) -> bool {
    let h = bare_host(host);
    match h.parse::<IpAddr>() {
        Ok(IpAddr::V4(a)) => a.is_loopback(),
        Ok(IpAddr::V6(a)) => {
            a.is_loopback() || a.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
        Err(_) => h == "localhost" || h.ends_with(".localhost"),
    }
}

/// True when the host itself says it is on this machine or the local network:
/// a private address literal, a single-label name, a local-only suffix, or an
/// address in a notation only resolvers read.
pub fn is_local_host(host: &str) -> bool {
    let h = bare_host(host);
    match h.parse::<IpAddr>() {
        Ok(ip) => !ip_allowed(&ip, Reach::Public),
        Err(_) => {
            !h.contains('.') || numeric_name(&h) || LOCAL_SUFFIXES.iter().any(|s| h.ends_with(s))
        }
    }
}

/// A name whose last label is a number, such as `127.1` or `0x7f.1`. No real
/// top-level domain is numeric, but resolvers read these as IPv4 addresses.
fn numeric_name(h: &str) -> bool {
    let last = h.rsplit('.').next().unwrap_or("");
    let hex = last.strip_prefix("0x");
    !last.is_empty()
        && (last.bytes().all(|b| b.is_ascii_digit())
            || hex.is_some_and(|d| d.bytes().all(|b| b.is_ascii_hexdigit())))
}

/// Name-level check, done before any lookup and on every redirect hop.
pub fn host_allowed(host: &str, reach: Reach) -> bool {
    let h = bare_host(host);
    if h.is_empty() || METADATA_HOSTS.contains(&h.as_str()) {
        return false;
    }
    if let Ok(ip) = h.parse::<IpAddr>() {
        return ip_allowed(&ip, reach);
    }
    reach == Reach::Lan || !is_local_host(&h)
}

/// Address-level check for literals and resolved addresses.
pub fn ip_allowed(ip: &IpAddr, reach: Reach) -> bool {
    match ip {
        IpAddr::V4(a) => v4_allowed(a, reach),
        IpAddr::V6(a) => v6_allowed(a, reach),
    }
}

fn v4_allowed(a: &Ipv4Addr, reach: Reach) -> bool {
    let o = a.octets();
    // Never a real server: this-network, link-local (cloud metadata),
    // multicast, reserved and broadcast, benchmarking, protocol assignments,
    // and Alibaba Cloud's metadata address.
    let never = o[0] == 0
        || a.is_link_local()
        || a.is_multicast()
        || o[0] >= 240
        || (o[0] == 198 && (o[1] & 0xfe) == 18)
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || o == [100, 100, 100, 200];
    // This machine or its network: loopback, RFC 1918, carrier-grade NAT.
    let local = a.is_loopback() || a.is_private() || (o[0] == 100 && (o[1] & 0xc0) == 0x40);
    !never && (reach == Reach::Lan || !local)
}

/// Cloud-metadata addresses inside the unique-local IPv6 range.
const METADATA_V6: &[Ipv6Addr] = &[
    Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254),
    Ipv6Addr::new(0xfd20, 0x00ce, 0, 0, 0, 0, 0, 0x0254),
];

fn v6_allowed(a: &Ipv6Addr, reach: Reach) -> bool {
    let s = a.segments();
    if a.is_loopback() {
        return reach == Reach::Lan;
    }
    if a.is_unspecified()
        || a.is_multicast()
        || (s[0] & 0xffc0) == 0xfe80
        || METADATA_V6.contains(a)
    {
        return false;
    }
    // NAT64 prefixes let a translator pick the real destination.
    if s[0] == 0x0064 && s[1] == 0xff9b && (reach == Reach::Public || s[2] != 0) {
        return false;
    }
    if let Some(v4) = embedded_v4(a) {
        return v4_allowed(&v4, reach);
    }
    // Unique-local fc00::/7 and the old site-local fec0::/10.
    let local = (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfec0;
    reach == Reach::Lan || !local
}

/// The IPv4 destination carried by a mapped, compatible, translated, NAT64 or
/// 6to4 address, so those forms get the IPv4 rules.
fn embedded_v4(a: &Ipv6Addr) -> Option<Ipv4Addr> {
    let s = a.segments();
    let join = |hi: u16, lo: u16| Ipv4Addr::from((u32::from(hi) << 16) | u32::from(lo));
    let low = join(s[6], s[7]);
    if let Some(v4) = a.to_ipv4_mapped().or_else(|| a.to_ipv4()) {
        return Some(v4);
    }
    if s[..4] == [0; 4] && s[4] == 0xffff && s[5] == 0 {
        return Some(low);
    }
    if s[0] == 0x0064 && s[1] == 0xff9b {
        return Some(low);
    }
    if s[0] == 0x2002 {
        return Some(join(s[1], s[2]));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(ip: &str, reach: Reach) -> bool {
        ip_allowed(&ip.parse().unwrap(), reach)
    }

    #[test]
    fn reserved_ranges_are_refused_at_every_reach() {
        for ip in [
            "0.0.0.0",
            "0.1.2.3",
            "169.254.169.254",
            "224.0.0.1",
            "255.255.255.255",
            "240.0.0.1",
            "198.18.0.1",
            "198.19.255.1",
            "192.0.0.1",
            "100.100.100.200",
            "::",
            "fe80::1",
            "febf::1",
            "ff02::1",
            "::ffff:169.254.169.254",
            "::169.254.169.254",
            "64:ff9b::a9fe:a9fe",
            "2002:a9fe:a9fe::1",
            "fd00:ec2::254",
        ] {
            assert!(!ok(ip, Reach::Public), "public: {ip}");
            assert!(!ok(ip, Reach::Lan), "lan: {ip}");
        }
    }

    #[test]
    fn local_ranges_need_lan_reach() {
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.5",
            "100.64.0.1",
            "::1",
            "fd12:3456:789a::1",
            "::ffff:127.0.0.1",
            "2002:7f00:1::1",
        ] {
            assert!(!ok(ip, Reach::Public), "public: {ip}");
            assert!(ok(ip, Reach::Lan), "lan: {ip}");
        }
    }

    #[test]
    fn public_addresses_are_allowed_at_every_reach() {
        for ip in [
            "93.184.216.34",
            "198.20.0.1",
            "192.0.1.1",
            "100.128.0.1",
            "2606:2800:220:1:248:1893:25c8:1946",
            "::ffff:8.8.8.8",
        ] {
            assert!(ok(ip, Reach::Public), "public: {ip}");
            assert!(ok(ip, Reach::Lan), "lan: {ip}");
        }
    }

    #[test]
    fn local_names_need_lan_reach() {
        for h in [
            "localhost",
            "LOCALHOST.",
            "app.localhost",
            "nas",
            "printer.local",
            "router.lan",
            "db.internal",
            "box.home.arpa",
            "[::1]",
        ] {
            assert!(!host_allowed(h, Reach::Public), "public: {h}");
            assert!(host_allowed(h, Reach::Lan), "lan: {h}");
        }
        for h in [
            "metadata.google.internal",
            "metadata",
            "",
            "169.254.169.254",
        ] {
            assert!(!host_allowed(h, Reach::Lan), "lan: {h}");
        }
        assert!(host_allowed("example.com", Reach::Public));
        assert!(host_allowed("internal.example.com", Reach::Public));
    }

    #[test]
    fn addresses_in_other_notations_are_not_public_names() {
        // A proxy that looks names up would read these as addresses.
        for h in [
            "127.1",
            "0177.0.0.1",
            "0x7f.1",
            "10.1.1",
            "169.254.43518",
            "127.0.0.1.",
        ] {
            assert!(!host_allowed(h, Reach::Public), "{h}");
        }
        for h in ["1.example.com", "0x7f.example", "example.co", "a1.b2"] {
            assert!(host_allowed(h, Reach::Public), "{h}");
        }
    }

    #[test]
    fn loopback_hosts() {
        for h in [
            "localhost",
            "127.0.0.1",
            "127.9.9.9",
            "[::1]",
            "::ffff:127.0.0.1",
        ] {
            assert!(is_loopback_host(h), "{h}");
        }
        for h in ["localhost.example.com", "192.168.1.1", "notlocalhost"] {
            assert!(!is_loopback_host(h), "{h}");
        }
    }
}
