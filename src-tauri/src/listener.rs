//! Who listens on a TCP port of this Mac, and whether the app may send to it.
//!
//! A server the app reaches on this Mac (on loopback, or on another address of
//! one of its interfaces) is trusted only when every process holding a
//! listening socket that connections to that address and port can reach, and
//! the process that takes a test connection to the exact address, run outside
//! the agent sandbox, from a program the sandbox cannot have put or changed
//! ([`crate::programs::trusted`]). The verdict for a process is kept by
//! process id and start time.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// A process listening on the port.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Holder {
    pub pid: u32,
    /// Its program, as the kernel reports it.
    pub exe: PathBuf,
    /// When it started (seconds, microseconds), so a later process that
    /// reuses the id is not taken for it.
    pub start: (u64, u64),
}

/// What the program on the port must be.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Want {
    /// A program with this file name, such as `ollama`.
    Program(&'static str),
    /// Any program.
    Any,
}

/// Why nothing may be sent to the port.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// Nothing accepts connections on it.
    NotListening,
    /// Something accepts connections, but no process of this user is seen
    /// listening there or taking the connection.
    Unidentified,
    /// A process running inside a sandbox, as the agent's children do,
    /// listens there.
    Sandboxed(Holder),
    /// Its program is in a place the agent sandbox can change.
    Untrusted(Holder),
    /// Another program than the one wanted listens there.
    WrongProgram(Holder),
}

impl Refusal {
    /// What to tell the person, for the server `what` at `addr`.
    pub fn message(&self, what: &str, addr: &str) -> String {
        let shown = |h: &Holder| format!("{} (process {})", h.exe.display(), h.pid);
        match self {
            Refusal::NotListening => {
                format!("nothing is listening on {addr}. Start {what}, then try again")
            }
            Refusal::Unidentified => format!(
                "Froglips could not tell which program takes connections on {addr}: none of \
                 your processes was seen taking one (the program may run under another user \
                 account, or keep its socket out of sight), so it cannot confirm that it is \
                 {what}. Run {what} under your own account; if it already runs that way, quit \
                 any program an agent command started, then try again"
            ),
            Refusal::Sandboxed(h) => format!(
                "the program listening on {addr}, {}, runs inside a macOS sandbox, as \
                 programs started by agent commands do, so nothing is sent to it. If you did \
                 not start it yourself, stop it (kill {}), then start {what} again",
                shown(h),
                h.pid
            ),
            Refusal::Untrusted(h) => format!(
                "the program listening on {addr}, {}, is in a folder the agent sandbox can \
                 change, so Froglips cannot confirm that it is {what}. Install {what} where \
                 the sandbox cannot change it (an app in /Applications, Homebrew or \
                 ~/.local/bin), then start it again",
                shown(h)
            ),
            Refusal::WrongProgram(h) => format!(
                "the program listening on {addr} is {}, not {what}. Quit it, then start {what}",
                shown(h)
            ),
        }
    }
}

/// How a process was judged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Standing {
    Trusted,
    Sandboxed,
    Untrusted,
}

/// A process: its id and start time.
type ProcessKey = (u32, (u64, u64));

/// Verdicts by process.
static STANDINGS: parking_lot::Mutex<Option<HashMap<ProcessKey, Standing>>> =
    parking_lot::Mutex::new(None);

/// How long a connection attempt may take when no listener is found.
const CONNECT_PROBE: Duration = Duration::from_millis(300);

/// How long the program behind a test connection may take to accept it.
const ACCEPT_WAIT: Duration = Duration::from_millis(1500);

/// The processes a connection to `at` can reach, each judged, or why none can
/// be named.
fn survey(at: SocketAddr) -> Result<Vec<(Holder, Standing)>, Refusal> {
    let mut out: Vec<(Holder, Standing)> = Vec::new();
    for pid in sys::listening_pids(at.port(), at.ip()) {
        let Some(holder) = identity(pid) else {
            continue; // gone since the scan
        };
        if out.iter().any(|(h, _)| *h == holder) {
            continue;
        }
        let standing = standing(&holder);
        out.push((holder, standing));
    }
    if out.is_empty() {
        return Err(if answers(at) {
            Refusal::Unidentified
        } else {
            Refusal::NotListening
        });
    }
    Ok(out)
}

/// The verdict for `holder`, from the cache when it was judged before.
fn standing(holder: &Holder) -> Standing {
    let key = (holder.pid, holder.start);
    if let Some(s) = STANDINGS.lock().as_ref().and_then(|m| m.get(&key).copied()) {
        return s;
    }
    let s = if sys::sandboxed(holder.pid) {
        Standing::Sandboxed
    } else if crate::programs::trusted(&holder.exe) {
        Standing::Trusted
    } else {
        Standing::Untrusted
    };
    let mut cache = STANDINGS.lock();
    let map = cache.get_or_insert_with(HashMap::new);
    if map.len() >= 512 {
        map.clear();
    }
    map.insert(key, s);
    s
}

/// Whether anything accepts a connection at `at` (on loopback: at either
/// loopback address).
fn answers(at: SocketAddr) -> bool {
    let tries = if is_loopback(&at.ip()) {
        vec![
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ]
    } else {
        vec![at.ip()]
    };
    tries.iter().any(|ip| {
        TcpStream::connect_timeout(&SocketAddr::new(*ip, at.port()), CONNECT_PROBE).is_ok()
    })
}

/// A loopback address, also written as an IPv4-mapped IPv6 one.
fn is_loopback(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => a.is_loopback(),
        IpAddr::V6(a) => a.is_loopback() || a.to_ipv4_mapped().is_some_and(|m| m.is_loopback()),
    }
}

/// `ip`, with an IPv4-mapped IPv6 address written as the IPv4 one.
fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(a) => a.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        _ => ip,
    }
}

/// True when a connection to `ip` stays on this Mac: a loopback or unspecified
/// address, or an address of one of its network interfaces now.
pub fn on_this_mac(ip: &IpAddr) -> bool {
    let ip = canonical(*ip);
    is_loopback(&ip) || ip.is_unspecified() || sys::interface_addrs().contains(&ip)
}

/// The verdict for the processes `judged` found, against `want`; a program
/// the sandbox can change passes only when `untrusted_ok`.
fn decide(judged: &[(Holder, Standing)], want: Want, untrusted_ok: bool) -> Result<(), Refusal> {
    let find = |s: Standing| judged.iter().find(|(_, x)| *x == s).map(|(h, _)| h.clone());
    if let Some(h) = find(Standing::Sandboxed) {
        return Err(Refusal::Sandboxed(h));
    }
    if let Some(h) = find(Standing::Untrusted).filter(|_| !untrusted_ok) {
        return Err(Refusal::Untrusted(h));
    }
    if let Want::Program(name) = want {
        if let Some((h, _)) = judged
            .iter()
            .find(|(h, _)| h.exe.file_name().is_none_or(|n| n != name))
        {
            return Err(Refusal::WrongProgram(h.clone()));
        }
    }
    Ok(())
}

/// The process that takes a connection to `at` now (holds its server end),
/// judged. `NotListening` when nothing accepts one there; `Unidentified` when
/// no process of this user takes it within [`ACCEPT_WAIT`], as with a
/// listening socket no process shows, or one under another account.
fn taker(at: SocketAddr) -> Result<(Holder, Standing), Refusal> {
    let Ok(probe) = TcpStream::connect_timeout(&at, CONNECT_PROBE) else {
        return Err(Refusal::NotListening);
    };
    let (Ok(client), Ok(server)) = (probe.local_addr(), probe.peer_addr()) else {
        return Err(Refusal::Unidentified);
    };
    let began = Instant::now();
    let mut pause = Duration::from_millis(1);
    loop {
        for pid in sys::server_end_pids(server, client) {
            if let Some(holder) = identity(pid) {
                let standing = standing(&holder);
                return Ok((holder, standing));
            }
        }
        if began.elapsed() >= ACCEPT_WAIT {
            return Err(Refusal::Unidentified);
        }
        std::thread::sleep(pause);
        pause = (pause * 2).min(Duration::from_millis(50));
    }
}

/// Ok when a connection to `at`, an address of this Mac ([`on_this_mac`]),
/// may be sent: every process listening where it can land and the one that
/// takes it are `want` and run outside the agent sandbox, and unless
/// `untrusted_ok` come from a program the sandbox cannot change.
fn judge(at: SocketAddr, want: Want, untrusted_ok: bool) -> Result<(), Refusal> {
    #[cfg(test)]
    if test_support::stands_in(at.port()) {
        return Ok(());
    }
    let at = SocketAddr::new(canonical(at.ip()), at.port());
    // Every loopback (and unspecified) address reaches the same listeners.
    let surveyed = if is_loopback(&at.ip()) || at.ip().is_unspecified() {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), at.port())
    } else {
        at
    };
    decide(&survey(surveyed)?, want, untrusted_ok)?;
    let took = taker(at)?;
    decide(std::slice::from_ref(&took), want, untrusted_ok)
}

/// Ok when every process listening on `port` of this Mac that loopback
/// connections reach, and the one that takes a connection to 127.0.0.1
/// there, may be sent to and is `want`. Does file-system, process-table and
/// loopback work: call off the async runtime, or use [`check_async`].
pub fn check(port: u16, want: Want) -> Result<(), Refusal> {
    check_at(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port), want)
}

/// [`check`] for connections to `at`, an address of this Mac ([`on_this_mac`]):
/// every process a connection there can reach, and the one that takes one,
/// is judged.
pub fn check_at(at: SocketAddr, want: Want) -> Result<(), Refusal> {
    judge(at, want, false)
}

/// [`check`] on a blocking thread.
pub async fn check_async(port: u16, want: Want) -> Result<(), Refusal> {
    tokio::task::spawn_blocking(move || check(port, want))
        .await
        .unwrap_or(Err(Refusal::Unidentified))
}

/// The addresses of this Mac a request to `host` at `port` connects to:
/// those of `addrs` on this Mac ([`on_this_mac`]), or, when `addrs` is empty
/// (a proxy resolves the name), a loopback `host` itself or, for a loopback
/// name, both loopback addresses.
fn landings(host: &str, port: u16, addrs: &[SocketAddr]) -> Vec<SocketAddr> {
    let mut lands: Vec<SocketAddr> = Vec::new();
    let mut add = |ip: IpAddr| {
        let at = SocketAddr::new(canonical(ip), port);
        if on_this_mac(&at.ip()) && !lands.contains(&at) {
            lands.push(at);
        }
    };
    for a in addrs {
        add(a.ip());
    }
    if addrs.is_empty() && crate::net::is_loopback_host(host) {
        match crate::net::bare_host(host).parse::<IpAddr>() {
            Ok(ip) => add(ip),
            Err(_) => {
                add(IpAddr::V6(Ipv6Addr::LOCALHOST));
                add(IpAddr::V4(Ipv4Addr::LOCALHOST));
            }
        }
    }
    lands
}

/// Ok when a request to `host` at `port`, connecting to `addrs` (empty when a
/// proxy resolves the name), may be sent: at each address of this Mac it can
/// connect to ([`landings`]), every listener a connection there reaches and
/// the process that takes one run outside the agent sandbox and can be named,
/// and with a stored key also come from a program the sandbox cannot change.
/// An address nothing listens on passes, to fail as the connection would. A
/// name a proxy resolves to this Mac is not seen here. A refusal comes with
/// the address to name in the message.
pub async fn check_landing(
    host: &str,
    port: u16,
    addrs: &[SocketAddr],
    with_key: bool,
) -> Result<(), (String, Refusal)> {
    for at in landings(host, port, addrs) {
        let judged = tokio::task::spawn_blocking(move || judge(at, Want::Any, !with_key))
            .await
            .unwrap_or(Err(Refusal::Unidentified));
        match judged {
            Ok(()) | Err(Refusal::NotListening) => {}
            Err(r) => {
                let shown = if is_loopback(&at.ip()) && crate::net::is_loopback_host(host) {
                    format!("{host}:{port}")
                } else {
                    at.to_string()
                };
                return Err((shown, r));
            }
        }
    }
    Ok(())
}

/// True when `host` (a URL host) itself names this Mac: a loopback name, or
/// an address of this Mac ([`on_this_mac`]).
pub fn names_this_mac(host: &str) -> bool {
    crate::net::is_loopback_host(host)
        || crate::net::bare_host(host)
            .parse::<IpAddr>()
            .is_ok_and(|ip| on_this_mac(&ip))
}

/// The lowest port [`ports_named_on_this_mac`] gives. The ports below it are
/// the ones the web, mail and other common services use on every host, and
/// the sandbox can only refuse a port on all hosts at once.
pub const LOWEST_PORT_HELD_BACK: u16 = 1024;

/// The ports of this Mac that `urls` name by a loopback name or by an
/// address of this Mac, each once. Only a port written in the address
/// counts, and only from [`LOWEST_PORT_HELD_BACK`] up: an address that leaves
/// the port to its scheme, or names a common service's port, gives none, so
/// holding a server's port back never closes the web or mail ports.
pub fn ports_named_on_this_mac<'a>(urls: impl IntoIterator<Item = &'a str>) -> Vec<u16> {
    let mut out = Vec::new();
    for u in urls {
        let Ok(url) = url::Url::parse(u.trim()) else {
            continue;
        };
        let here = url.host_str().is_some_and(names_this_mac);
        let own = url.port().filter(|p| here && *p >= LOWEST_PORT_HELD_BACK);
        if let Some(port) = own {
            if !out.contains(&port) {
                out.push(port);
            }
        }
    }
    out
}

/// The ids of the processes listening on `port` of this Mac that loopback
/// connections reach, unjudged.
pub fn listening_pids(port: u16) -> Vec<u32> {
    sys::listening_pids(port, IpAddr::V4(Ipv4Addr::LOCALHOST))
}

/// A TCP port of this Mac that loopback connections reach, and who listens.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Listening {
    pub pid: u32,
    pub port: u16,
    /// Bound to a loopback address, not to every address of this Mac.
    pub loopback_only: bool,
}

/// Every TCP port this user's processes listen on that loopback connections
/// reach.
pub fn loopback_listeners() -> Vec<Listening> {
    sys::loopback_listeners()
}

/// The running process `pid`, or `None` when there is none (an exited one
/// waiting to be reaped counts as none).
pub fn identity(pid: u32) -> Option<Holder> {
    sys::identity(pid)
}

/// A running process of this user, also one whose program file is gone (a
/// server rebuilt while it runs).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Process {
    pub pid: u32,
    pub parent: u32,
    pub name: String,
    /// Its program, as the kernel reports it; `None` when the file is gone.
    pub exe: Option<PathBuf>,
    /// See [`Holder::start`].
    pub start: (u64, u64),
}

/// The running process `pid`, as [`identity`] but with its parent and name.
pub fn process(pid: u32) -> Option<Process> {
    sys::process(pid)
}

/// The arguments (the program's own name first) and the environment process
/// `pid` started with; empty when the system does not show them.
pub fn command_line(pid: u32) -> (Vec<String>, Vec<String>) {
    sys::command_line(pid).unwrap_or_default()
}

#[cfg(target_os = "macos")]
mod sys {
    use super::Holder;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
    use std::path::PathBuf;

    // Layouts from <sys/proc_info.h>; the sizes are checked in the tests.

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct ProcFileInfo {
        openflags: u32,
        status: u32,
        offset: i64,
        kind: i32,
        guardflags: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct VinfoStat {
        dev: u32,
        mode: u16,
        nlink: u16,
        ino: u64,
        uid: u32,
        gid: u32,
        times: [i64; 8],
        size: i64,
        blocks: i64,
        blksize: i32,
        flags: u32,
        gen: u32,
        rdev: u32,
        qspare: [i64; 2],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SockbufInfo {
        cc: u32,
        hiwat: u32,
        mbcnt: u32,
        mbmax: u32,
        lowat: u32,
        flags: i16,
        timeo: i16,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct InSockinfo {
        /// Network byte order.
        fport: i32,
        /// Network byte order.
        pub(super) lport: i32,
        gencnt: u64,
        flags: u32,
        flow: u32,
        /// `INI_IPV4` and/or `INI_IPV6`.
        pub(super) vflag: u8,
        ip_ttl: u8,
        rfu_1: u32,
        /// IPv4 in the last four bytes, or the IPv6 address.
        faddr: [u8; 16],
        /// IPv4 in the last four bytes, or the IPv6 address.
        pub(super) laddr: [u8; 16],
        v4_tos: u8,
        v6_hlim: u8,
        v6_cksum: i32,
        v6_ifindex: u16,
        v6_hops: i16,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct TcpSockinfo {
        pub(super) ini: InSockinfo,
        pub(super) state: i32,
        timer: [i32; 4],
        mss: i32,
        flags: u32,
        rfu_1: u32,
        tp: u64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    union SockProto {
        tcp: TcpSockinfo,
        /// The union's full size (its largest member, the unix-socket one).
        raw: [u64; 66],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SocketInfo {
        stat: VinfoStat,
        so: u64,
        pcb: u64,
        kind_type: i32,
        protocol: i32,
        family: i32,
        options: i16,
        linger: i16,
        state: i16,
        qlen: i16,
        incqlen: i16,
        qlimit: i16,
        timeo: i16,
        error: u16,
        oobmark: u32,
        rcv: SockbufInfo,
        snd: SockbufInfo,
        kind: i32,
        rfu_1: u32,
        proto: SockProto,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct SocketFdInfo {
        pfi: ProcFileInfo,
        psi: SocketInfo,
    }

    const PROC_UID_ONLY: u32 = 4;
    const PROC_PIDFDSOCKETINFO: libc::c_int = 3;
    const SOCKINFO_TCP: i32 = 2;
    const TSI_S_LISTEN: i32 = 1;
    const INI_IPV4: u8 = 0x1;
    const INI_IPV6: u8 = 0x2;

    extern "C" {
        fn sandbox_check(
            pid: libc::pid_t,
            operation: *const libc::c_char,
            filter: libc::c_int,
            ...
        ) -> libc::c_int;
    }

    /// The listening TCP socket in `info`, as (local port, whether a
    /// connection to `at` can reach it).
    pub(super) fn tcp_listener(info: &SocketFdInfo, at: IpAddr) -> Option<(u16, bool)> {
        if info.psi.kind != SOCKINFO_TCP {
            return None;
        }
        // SAFETY: `kind` says the TCP member is the one the kernel filled in.
        let tcp = unsafe { info.psi.proto.tcp };
        if tcp.state != TSI_S_LISTEN {
            return None;
        }
        let port = u16::from_be(tcp.ini.lport as u16);
        Some((port, reaches(&tcp.ini, at)))
    }

    /// Whether a connection to `at` can reach a socket bound to this local
    /// address: a wildcard one, or `at` itself (for loopback, any loopback
    /// address), in either family.
    fn reaches(ini: &InSockinfo, at: IpAddr) -> bool {
        let at = super::canonical(at);
        let loopback = super::is_loopback(&at);
        let hits = |b: IpAddr| {
            let b = super::canonical(b);
            b.is_unspecified() || b == at || (loopback && super::is_loopback(&b))
        };
        let a = ini.laddr;
        if ini.vflag & INI_IPV6 != 0 {
            return hits(IpAddr::V6(Ipv6Addr::from(a)));
        }
        ini.vflag & INI_IPV4 == 0 || hits(IpAddr::V4(Ipv4Addr::new(a[12], a[13], a[14], a[15])))
    }

    /// Whether `bytes`, an address as `ini` holds it in a family `vflag`
    /// names (either, when it names none), is `want`.
    fn address_is(vflag: u8, bytes: &[u8; 16], want: IpAddr) -> bool {
        let want = super::canonical(want);
        let v4 = IpAddr::V4(Ipv4Addr::new(bytes[12], bytes[13], bytes[14], bytes[15]));
        let v6 = super::canonical(IpAddr::V6(Ipv6Addr::from(*bytes)));
        let either = vflag & (INI_IPV4 | INI_IPV6) == 0;
        ((either || vflag & INI_IPV4 != 0) && v4 == want)
            || ((either || vflag & INI_IPV6 != 0) && v6 == want)
    }

    /// Whether `info` is a TCP connection (not a listening socket) from
    /// `local` to `remote`.
    pub(super) fn tcp_connection(
        info: &SocketFdInfo,
        local: SocketAddr,
        remote: SocketAddr,
    ) -> bool {
        if info.psi.kind != SOCKINFO_TCP {
            return false;
        }
        // SAFETY: `kind` says the TCP member is the one the kernel filled in.
        let tcp = unsafe { info.psi.proto.tcp };
        let ini = &tcp.ini;
        tcp.state != TSI_S_LISTEN
            && u16::from_be(ini.lport as u16) == local.port()
            && u16::from_be(ini.fport as u16) == remote.port()
            && address_is(ini.vflag, &ini.laddr, local.ip())
            && address_is(ini.vflag, &ini.faddr, remote.ip())
    }

    /// The ids of this user's processes holding the server end of the
    /// connection from `client` to `server`.
    pub(super) fn server_end_pids(server: SocketAddr, client: SocketAddr) -> Vec<u32> {
        own_pids()
            .into_iter()
            .filter(|pid| {
                socket_fds(*pid).into_iter().any(|fd| {
                    socket_info(*pid, fd).is_some_and(|i| tcp_connection(&i, server, client))
                })
            })
            .map(|pid| pid as u32)
            .collect()
    }

    /// The addresses of this Mac's network interfaces now.
    pub(super) fn interface_addrs() -> Vec<IpAddr> {
        let mut out = Vec::new();
        let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
        // SAFETY: getifaddrs fills `head` with a list freed below; each entry
        // and its address are read only while the list is alive.
        unsafe {
            if libc::getifaddrs(&mut head) != 0 {
                return out;
            }
            let mut at = head;
            while !at.is_null() {
                let sa = (*at).ifa_addr;
                if !sa.is_null() {
                    match libc::c_int::from((*sa).sa_family) {
                        libc::AF_INET => {
                            let sin = &*(sa as *const libc::sockaddr_in);
                            out.push(IpAddr::V4(Ipv4Addr::from(u32::from_be(
                                sin.sin_addr.s_addr,
                            ))));
                        }
                        libc::AF_INET6 => {
                            let sin6 = &*(sa as *const libc::sockaddr_in6);
                            out.push(IpAddr::V6(Ipv6Addr::from(sin6.sin6_addr.s6_addr)));
                        }
                        _ => {}
                    }
                }
                at = (*at).ifa_next;
            }
            libc::freeifaddrs(head);
        }
        out
    }

    /// Process ids of this user's processes.
    fn own_pids() -> Vec<libc::c_int> {
        // SAFETY: getuid has no preconditions.
        let uid = unsafe { libc::getuid() };
        // SAFETY: a null buffer asks for the size only.
        let needed = unsafe { libc::proc_listpids(PROC_UID_ONLY, uid, std::ptr::null_mut(), 0) };
        if needed <= 0 {
            return Vec::new();
        }
        let mut pids: Vec<libc::c_int> = vec![0; needed as usize / 4 + 256];
        let bytes = (pids.len() * 4) as libc::c_int;
        // SAFETY: writes at most `bytes` bytes, the size of the buffer.
        let got =
            unsafe { libc::proc_listpids(PROC_UID_ONLY, uid, pids.as_mut_ptr().cast(), bytes) };
        if got <= 0 {
            return Vec::new();
        }
        pids.truncate(got as usize / 4);
        pids.retain(|p| *p > 0);
        pids
    }

    /// The socket descriptors of process `pid`.
    fn socket_fds(pid: libc::c_int) -> Vec<libc::c_int> {
        let each = std::mem::size_of::<libc::proc_fdinfo>();
        // SAFETY: a null buffer asks for the size only.
        let needed =
            unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
        if needed <= 0 {
            return Vec::new();
        }
        let mut fds: Vec<libc::proc_fdinfo> = vec![
            libc::proc_fdinfo {
                proc_fd: 0,
                proc_fdtype: 0
            };
            needed as usize / each + 32
        ];
        let bytes = (fds.len() * each) as libc::c_int;
        // SAFETY: writes at most `bytes` bytes, the size of the buffer.
        let got = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDLISTFDS,
                0,
                fds.as_mut_ptr().cast(),
                bytes,
            )
        };
        if got <= 0 {
            return Vec::new();
        }
        fds.truncate(got as usize / each);
        fds.iter()
            .filter(|f| f.proc_fdtype == libc::PROX_FDTYPE_SOCKET as u32)
            .map(|f| f.proc_fd)
            .collect()
    }

    /// What the kernel reports about socket `fd` of process `pid`.
    fn socket_info(pid: libc::c_int, fd: libc::c_int) -> Option<SocketFdInfo> {
        let size = std::mem::size_of::<SocketFdInfo>() as libc::c_int;
        // SAFETY: an all-zero SocketFdInfo is valid (plain integers).
        let mut info: SocketFdInfo = unsafe { std::mem::zeroed() };
        // SAFETY: writes at most `size` bytes, the size of `info`.
        let n = unsafe {
            libc::proc_pidfdinfo(
                pid,
                fd,
                PROC_PIDFDSOCKETINFO,
                (&mut info as *mut SocketFdInfo).cast(),
                size,
            )
        };
        (n == size).then_some(info)
    }

    pub(super) fn listening_pids(port: u16, at: IpAddr) -> Vec<u32> {
        let mut out = Vec::new();
        for pid in own_pids() {
            let holds = socket_fds(pid).into_iter().any(|fd| {
                socket_info(pid, fd)
                    .and_then(|i| tcp_listener(&i, at))
                    .is_some_and(|(p, reached)| p == port && reached)
            });
            if holds {
                out.push(pid as u32);
            }
        }
        out
    }

    pub(super) fn loopback_listeners() -> Vec<super::Listening> {
        let at = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let mut out: Vec<super::Listening> = Vec::new();
        for pid in own_pids() {
            for fd in socket_fds(pid) {
                let Some(info) = socket_info(pid, fd) else {
                    continue;
                };
                let Some((port, true)) = tcp_listener(&info, at) else {
                    continue;
                };
                let found = super::Listening {
                    pid: pid as u32,
                    port,
                    loopback_only: !tcp_listener(&info, ELSEWHERE).is_some_and(|(_, r)| r),
                };
                if !out.contains(&found) {
                    out.push(found);
                }
            }
        }
        out
    }

    /// An address no interface has (from the documentation range): only a
    /// socket bound to every address is reached there.
    const ELSEWHERE: IpAddr = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 1));

    /// What the kernel keeps about the running process `pid`; `None` for an
    /// exited one waiting to be reaped and for another user's.
    fn bsd_info(pid: libc::c_int) -> Option<libc::proc_bsdinfo> {
        // SAFETY: an all-zero proc_bsdinfo is valid (plain integers).
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: writes at most `size` bytes, the size of `info`.
        let n = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                &mut info as *mut _ as *mut libc::c_void,
                size,
            )
        };
        (n == size && info.pbi_status != libc::SZOMB).then_some(info)
    }

    /// The program file of process `pid`.
    fn program_of(pid: libc::c_int) -> Option<PathBuf> {
        let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: writes at most `buf.len()` bytes into `buf`.
        let len = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
        if len <= 0 {
            return None;
        }
        buf.truncate(len as usize);
        Some(PathBuf::from(String::from_utf8_lossy(&buf).into_owned()))
    }

    fn valid_pid(pid: u32) -> Option<libc::c_int> {
        libc::c_int::try_from(pid).ok().filter(|p| *p > 0)
    }

    pub(super) fn identity(pid: u32) -> Option<Holder> {
        let pid_c = valid_pid(pid)?;
        let info = bsd_info(pid_c)?;
        Some(Holder {
            pid,
            exe: program_of(pid_c)?,
            start: (info.pbi_start_tvsec, info.pbi_start_tvusec),
        })
    }

    pub(super) fn process(pid: u32) -> Option<super::Process> {
        let pid_c = valid_pid(pid)?;
        let info = bsd_info(pid_c)?;
        let text = |raw: &[libc::c_char]| -> String {
            let bytes: Vec<u8> = raw
                .iter()
                .take_while(|c| **c != 0)
                .map(|c| *c as u8)
                .collect();
            String::from_utf8_lossy(&bytes).into_owned()
        };
        let exe = program_of(pid_c);
        let name = exe
            .as_deref()
            .and_then(|p| p.file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .or_else(|| Some(text(&info.pbi_name)).filter(|n| !n.is_empty()))
            .unwrap_or_else(|| text(&info.pbi_comm));
        Some(super::Process {
            pid,
            parent: info.pbi_ppid,
            name,
            exe,
            start: (info.pbi_start_tvsec, info.pbi_start_tvusec),
        })
    }

    pub(super) fn command_line(pid: u32) -> Option<(Vec<String>, Vec<String>)> {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, valid_pid(pid)?];
        // The kernel's own limit for arguments and environment together.
        let mut buf = vec![0u8; 1024 * 1024];
        let mut len = buf.len();
        // SAFETY: `mib` names three levels; at most `len` bytes, the size of
        // `buf`, are written and `len` is set to how many.
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as libc::c_uint,
                buf.as_mut_ptr().cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 {
            return None;
        }
        buf.truncate(len);
        split_command_line(&buf)
    }

    /// The arguments and environment in a `KERN_PROCARGS2` answer: the
    /// number of arguments, the program's path, padding, then each string
    /// ended by a NUL.
    pub(super) fn split_command_line(raw: &[u8]) -> Option<(Vec<String>, Vec<String>)> {
        let (count, rest) = raw.split_first_chunk::<4>()?;
        let count = usize::try_from(i32::from_ne_bytes(*count)).ok()?;
        let path_end = rest.iter().position(|b| *b == 0)?;
        let rest = &rest[path_end..];
        let first = rest.iter().position(|b| *b != 0).unwrap_or(rest.len());
        let mut words = rest[first..]
            .split(|b| *b == 0)
            .map(|w| String::from_utf8_lossy(w).into_owned());
        let args = words.by_ref().take(count).collect();
        Some((args, words.take_while(|w| !w.is_empty()).collect()))
    }

    /// True when `pid` runs under a sandbox profile, or cannot be checked.
    pub(super) fn sandboxed(pid: u32) -> bool {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return true;
        };
        // SAFETY: no operation and no filter: only asks whether the process
        // has a sandbox at all.
        unsafe { sandbox_check(pid, std::ptr::null(), 0) != 0 }
    }

    #[cfg(test)]
    pub(super) const SOCKET_FDINFO_SIZE: usize = std::mem::size_of::<SocketFdInfo>();

    #[cfg(test)]
    pub(super) fn layout_offsets() -> [usize; 5] {
        use std::mem::offset_of;
        [
            offset_of!(SocketFdInfo, psi),
            offset_of!(SocketInfo, kind),
            offset_of!(SocketInfo, proto),
            offset_of!(TcpSockinfo, state),
            offset_of!(InSockinfo, laddr),
        ]
    }
}

#[cfg(not(target_os = "macos"))]
mod sys {
    use super::Holder;
    use std::net::{IpAddr, SocketAddr};

    pub(super) fn listening_pids(_port: u16, _at: IpAddr) -> Vec<u32> {
        Vec::new()
    }

    pub(super) fn server_end_pids(_server: SocketAddr, _client: SocketAddr) -> Vec<u32> {
        Vec::new()
    }

    pub(super) fn interface_addrs() -> Vec<IpAddr> {
        Vec::new()
    }

    pub(super) fn identity(_pid: u32) -> Option<Holder> {
        None
    }

    pub(super) fn loopback_listeners() -> Vec<super::Listening> {
        Vec::new()
    }

    pub(super) fn process(_pid: u32) -> Option<super::Process> {
        None
    }

    pub(super) fn command_line(_pid: u32) -> Option<(Vec<String>, Vec<String>)> {
        None
    }

    pub(super) fn sandboxed(_pid: u32) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    use super::test_support::{free_port, listener, LISTENER_PROGRAM};
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn the_kernel_structures_have_the_sdk_layout() {
        assert_eq!(sys::SOCKET_FDINFO_SIZE, 792);
        assert_eq!(sys::layout_offsets(), [24, 232, 240, 80, 48]);
    }

    #[test]
    fn only_a_port_of_its_own_on_this_mac_is_listed() {
        let ports = ports_named_on_this_mac([
            "https://localhost",
            "http://localhost/",
            "wss://127.0.0.1/socket",
            "http://127.0.0.1/mcp",
            "http://localhost:443",
            "https://localhost:80/v1",
            "tcp://localhost:993",
            "tcp://[::1]:465",
            "http://localhost:1023",
            " https://localhost:8443/v1 ",
            "http://[::1]:1234/v1",
            "tcp://127.0.0.1:1143",
            "http://localhost:1024",
            "https://example.com:8444",
            "https://localhost:8443",
        ]);
        assert_eq!(ports, vec![8443, 1234, 1143, 1024]);
        for standard in [25, 80, 143, 443, 465, 587, 993] {
            assert!(standard < LOWEST_PORT_HELD_BACK);
        }
    }

    fn holder(exe: &str) -> Holder {
        Holder {
            pid: 7,
            exe: PathBuf::from(exe),
            start: (1, 2),
        }
    }

    #[test]
    fn one_bad_listener_on_the_port_refuses_the_port() {
        let ok = (holder("/opt/homebrew/bin/ollama"), Standing::Trusted);
        assert_eq!(
            decide(std::slice::from_ref(&ok), Want::Program("ollama"), false),
            Ok(())
        );
        assert_eq!(decide(std::slice::from_ref(&ok), Want::Any, false), Ok(()));
        let sandboxed = (holder("/usr/bin/python3"), Standing::Sandboxed);
        let in_home = (holder("/Users/u/src/ollama"), Standing::Untrusted);
        assert!(matches!(
            decide(
                &[ok.clone(), sandboxed.clone()],
                Want::Program("ollama"),
                false
            ),
            Err(Refusal::Sandboxed(_))
        ));
        assert!(matches!(
            decide(&[in_home.clone(), sandboxed], Want::Any, true),
            Err(Refusal::Sandboxed(_))
        ));
        assert!(matches!(
            decide(&[ok.clone(), in_home.clone()], Want::Any, false),
            Err(Refusal::Untrusted(_))
        ));
        // Without a key a program the sandbox can change may be sent to.
        assert_eq!(decide(&[ok.clone(), in_home], Want::Any, true), Ok(()));
        let other = (holder("/usr/bin/python3"), Standing::Trusted);
        assert!(matches!(
            decide(&[ok, other.clone()], Want::Program("ollama"), false),
            Err(Refusal::WrongProgram(_))
        ));
        assert_eq!(decide(&[other], Want::Any, false), Ok(()));
    }

    #[test]
    fn refusals_say_what_listens_and_what_to_do() {
        let h = holder("/tmp/x/python3");
        let m = Refusal::Sandboxed(h.clone()).message("Ollama", "127.0.0.1:11434");
        assert!(m.contains("/tmp/x/python3") && m.contains("kill 7"), "{m}");
        let m = Refusal::Untrusted(h.clone()).message("Ollama", "127.0.0.1:11434");
        assert!(m.contains("/Applications") && m.contains("Homebrew"), "{m}");
        let m = Refusal::WrongProgram(h).message("Ollama", "127.0.0.1:11434");
        assert!(m.contains("not Ollama"), "{m}");
        let m = Refusal::NotListening.message("Ollama", "127.0.0.1:11434");
        assert!(
            m.starts_with("nothing is listening on 127.0.0.1:11434"),
            "{m}"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_system_program_listening_outside_the_sandbox_is_accepted() {
        let port = free_port();
        let child = listener(port, Some("127.0.0.1"), None);
        assert_eq!(listening_pids(port), vec![child.0.id()]);
        assert_eq!(check(port, Want::Any), Ok(()));
        // It is not the program a model server must be.
        assert!(matches!(
            check(port, Want::Program("ollama")),
            Err(Refusal::WrongProgram(h)) if h.exe == std::path::Path::new(LISTENER_PROGRAM)
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_listener_started_inside_a_sandbox_is_refused() {
        let port = free_port();
        let profile = "(version 1)\n(allow default)\n";
        let child = listener(port, Some("127.0.0.1"), Some(profile));
        match check(port, Want::Any) {
            Err(Refusal::Sandboxed(h)) => assert_eq!(h.pid, child.0.id()),
            other => panic!("expected a sandboxed listener, got {other:?}"),
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_listener_beside_a_trusted_one_on_the_wildcard_address_is_found() {
        // A 127.0.0.1 listener beside a wildcard one answers loopback first.
        let port = free_port();
        let trusted = listener(port, None, None);
        assert_eq!(check(port, Want::Any), Ok(()));
        // std binds with SO_REUSEADDR, so the second bind is allowed.
        let beside = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
        let me = std::process::id();
        let mut pids = listening_pids(port);
        pids.sort_unstable();
        let mut want = vec![me, trusted.0.id()];
        want.sort_unstable();
        assert_eq!(pids, want);
        // This test binary is built in a folder the sandbox can change.
        assert!(matches!(
            check(port, Want::Any),
            Err(Refusal::Untrusted(h)) if h.pid == me
        ));
        drop(beside);
        assert_eq!(check(port, Want::Any), Ok(()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_listener_loopback_cannot_reach_is_not_counted() {
        let port = free_port();
        let Some(lan) = std::net::UdpSocket::bind("0.0.0.0:0")
            .and_then(|s| {
                s.connect("192.0.2.1:9")?;
                s.local_addr()
            })
            .ok()
            .map(|a| a.ip())
            .filter(|ip| !ip.is_unspecified() && !ip.is_loopback())
        else {
            return; // no network address on this Mac
        };
        let only_there = std::net::TcpListener::bind((lan, port)).unwrap();
        assert!(listening_pids(port).is_empty());
        // A connection to that address reaches it, and it is judged there.
        assert!(on_this_mac(&lan));
        let me = std::process::id();
        assert_eq!(sys::listening_pids(port, lan), vec![me]);
        assert!(matches!(
            check_at(SocketAddr::new(lan, port), Want::Any),
            Err(Refusal::Untrusted(h)) if h.pid == me
        ));
        drop(only_there);
        assert_eq!(
            check_at(SocketAddr::new(lan, port), Want::Any),
            Err(Refusal::NotListening)
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_wildcard_listener_is_reached_at_every_address_of_this_mac() {
        let port = free_port();
        let caged = listener(port, None, Some("(version 1)\n(allow default)\n"));
        let mut at = vec![IpAddr::V4(Ipv4Addr::LOCALHOST)];
        at.extend(
            sys::interface_addrs()
                .into_iter()
                .filter(|ip| ip.is_ipv4() && !ip.is_loopback()),
        );
        for ip in at {
            match check_at(SocketAddr::new(ip, port), Want::Any) {
                Err(Refusal::Sandboxed(h)) => assert_eq!(h.pid, caged.0.id(), "{ip}"),
                other => panic!("{ip}: expected a sandboxed listener, got {other:?}"),
            }
        }
    }

    #[test]
    fn this_mac_is_loopback_and_its_own_interface_addresses() {
        for ip in [
            "127.0.0.1",
            "127.0.0.2",
            "::1",
            "::ffff:127.0.0.1",
            "0.0.0.0",
            "::",
        ] {
            assert!(on_this_mac(&ip.parse().unwrap()), "{ip}");
        }
        for ip in ["203.0.113.5", "2001:db8::5", "::ffff:203.0.113.5"] {
            assert!(!on_this_mac(&ip.parse().unwrap()), "{ip}");
        }
        for ip in sys::interface_addrs() {
            assert!(on_this_mac(&ip), "{ip}");
        }
    }

    /// A listening socket no process shows, more specific than a trusted
    /// listener beside it, takes loopback connections: the one that takes a
    /// test connection is judged, so the port is refused.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_listener_no_process_shows_is_found_by_who_takes_the_connection() {
        use super::test_support::hidden_listener;
        let port = free_port();
        let _trusted = listener(port, None, None);
        assert_eq!(check(port, Want::Any), Ok(()));
        let loopback = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
        let hidden = hidden_listener(loopback).unwrap();
        // Only the trusted listener is seen.
        assert_eq!(
            listening_pids(port),
            vec![_trusted.0.id()],
            "the hidden socket must not be in any descriptor table"
        );
        assert_eq!(check(port, Want::Any), Err(Refusal::Unidentified));
        drop(hidden);
        assert_eq!(check(port, Want::Any), Ok(()));
    }

    /// A name that leads to both loopback addresses: a listener no process
    /// shows on one of them is refused, beside a trusted one on the other.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn every_loopback_address_a_name_leads_to_is_tried() {
        use super::test_support::hidden_listener;
        let port = free_port();
        let _trusted = listener(port, Some("127.0.0.1"), None);
        let v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
        let v6 = SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port);
        assert_eq!(
            check_landing("localhost", port, &[v6, v4], true).await,
            Ok(())
        );
        let Ok(hidden) = hidden_listener(v6) else {
            return; // no IPv6 loopback on this Mac
        };
        for addrs in [vec![v6, v4], vec![]] {
            let got = check_landing("localhost", port, &addrs, true).await;
            assert_eq!(
                got,
                Err((format!("localhost:{port}"), Refusal::Unidentified)),
                "{addrs:?}"
            );
            // Without a key the same: who takes the connection is unknown.
            assert!(check_landing("localhost", port, &addrs, false)
                .await
                .is_err());
        }
        drop(hidden);
        assert_eq!(
            check_landing("localhost", port, &[v6, v4], true).await,
            Ok(())
        );
    }

    /// A trusted listener that accepts is accepted; one the test binary holds
    /// (built where the sandbox can write) is accepted only without a key.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_process_that_takes_the_connection_is_judged() {
        let here = super::test_support::listening_here();
        let port = here.port;
        let me = std::process::id();
        let at = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
        match tokio::task::spawn_blocking(move || taker(at))
            .await
            .unwrap()
        {
            Ok((h, Standing::Untrusted)) => assert_eq!(h.pid, me),
            other => panic!("expected this test binary, got {other:?}"),
        }
        assert!(matches!(
            check_landing("127.0.0.1", port, &[at], true).await,
            Err((_, Refusal::Untrusted(h))) if h.pid == me
        ));
        assert_eq!(check_landing("127.0.0.1", port, &[at], false).await, Ok(()));
        // A listener here that takes nothing: nobody can be named.
        let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let quiet = silent.local_addr().unwrap();
        assert_eq!(
            check_landing("127.0.0.1", quiet.port(), &[quiet], false).await,
            Err((format!("127.0.0.1:{}", quiet.port()), Refusal::Unidentified))
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_free_port_is_reported_as_such() {
        let port = free_port();
        assert_eq!(check(port, Want::Any), Err(Refusal::NotListening));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_process_is_described_with_its_command_line_and_ports() {
        let port = free_port();
        let shared = free_port();
        let one = listener(port, Some("127.0.0.1"), None);
        let every = listener(shared, None, None);
        let open = loopback_listeners();
        let of = |p: u16| {
            open.iter()
                .find(|l| l.port == p)
                .map(|l| (l.pid, l.loopback_only))
        };
        assert_eq!(of(port), Some((one.0.id(), true)));
        assert_eq!(of(shared), Some((every.0.id(), false)));
        let p = process(one.0.id()).unwrap();
        assert_eq!(p.parent, std::process::id());
        assert_eq!(p.start, identity(one.0.id()).unwrap().start);
        let (args, _) = command_line(one.0.id());
        assert_eq!(args[..2], [LISTENER_PROGRAM, "-e"]);
        assert_eq!(args.len(), 3);
        // macOS shows the variables of the user's programs, not of its own.
        let (_, env) = command_line(std::process::id());
        assert!(env.iter().any(|e| e.starts_with("PATH=")), "{env:?}");
        assert_eq!(process(u32::MAX), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_scan_is_quick() {
        let port = free_port();
        let started = std::time::Instant::now();
        let _ = listening_pids(port);
        let took = started.elapsed();
        eprintln!("listener scan took {took:?}");
        let started = std::time::Instant::now();
        let n = loopback_listeners().len();
        eprintln!("listing {n} listeners took {:?}", started.elapsed());
        assert!(took < Duration::from_secs(2), "{took:?}");
    }
}

/// Listeners for tests of code that checks them.
#[cfg(test)]
pub mod test_support {
    use std::net::{IpAddr, Ipv4Addr};
    use std::process::{Child, Command, Stdio};
    use std::time::Duration;

    /// Ports whose server, in this test binary, stands in for a real one that
    /// passes every check: see [`stand_in`].
    static STAND_INS: parking_lot::Mutex<Vec<u16>> = parking_lot::Mutex::new(Vec::new());

    pub(super) fn stands_in(port: u16) -> bool {
        STAND_INS.lock().contains(&port)
    }

    /// While the guard lives, the server a test runs on `port` is taken to
    /// pass the listener check without being looked at, for tests of other
    /// things than that check (it makes test connections of its own).
    pub fn stand_in(port: u16) -> StandIn {
        STAND_INS.lock().push(port);
        StandIn(port)
    }

    pub struct StandIn(u16);
    impl Drop for StandIn {
        fn drop(&mut self) {
            let mut ports = STAND_INS.lock();
            if let Some(i) = ports.iter().position(|p| *p == self.0) {
                ports.remove(i);
            }
        }
    }

    pub fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    pub struct Kill(pub Child);
    impl Drop for Kill {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// A listening socket on `at` that no process's descriptor table holds:
    /// it waits inside a message on a local socket pair. Connections to it
    /// are completed by the kernel and wait to be accepted. Dropping it takes
    /// the socket back and closes it.
    pub struct Hidden {
        keep: std::os::unix::net::UnixStream,
        take: std::os::unix::net::UnixStream,
    }

    pub fn hidden_listener(at: std::net::SocketAddr) -> std::io::Result<Hidden> {
        use std::os::fd::AsRawFd;
        let l = std::net::TcpListener::bind(at)?;
        let (keep, take) = std::os::unix::net::UnixStream::pair()?;
        pass_fd(&keep, l.as_raw_fd());
        drop(l);
        Ok(Hidden { keep, take })
    }

    impl Drop for Hidden {
        fn drop(&mut self) {
            if let Some(fd) = take_fd(&self.take) {
                // SAFETY: the descriptor just received is ours to close.
                unsafe { libc::close(fd) };
            }
            let _ = &self.keep;
        }
    }

    /// Room for one descriptor in a control message, suitably aligned.
    #[repr(C, align(8))]
    struct Control([u8; 64]);

    fn pass_fd(on: &std::os::unix::net::UnixStream, fd: libc::c_int) {
        use std::os::fd::AsRawFd;
        let mut byte = [0u8; 1];
        let mut iov = libc::iovec {
            iov_base: byte.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let mut control = Control([0; 64]);
        // SAFETY: msghdr is plain data; the control buffer holds one header
        // and one descriptor (CMSG_SPACE of an int is well under 64 bytes).
        unsafe {
            let space = libc::CMSG_SPACE(std::mem::size_of::<libc::c_int>() as u32);
            let mut msg: libc::msghdr = std::mem::zeroed();
            msg.msg_iov = &mut iov;
            msg.msg_iovlen = 1;
            msg.msg_control = control.0.as_mut_ptr().cast();
            msg.msg_controllen = space as _;
            let c = libc::CMSG_FIRSTHDR(&msg);
            (*c).cmsg_level = libc::SOL_SOCKET;
            (*c).cmsg_type = libc::SCM_RIGHTS;
            (*c).cmsg_len = libc::CMSG_LEN(std::mem::size_of::<libc::c_int>() as u32) as _;
            std::ptr::write_unaligned(libc::CMSG_DATA(c).cast::<libc::c_int>(), fd);
            assert_eq!(libc::sendmsg(on.as_raw_fd(), &msg, 0), 1);
        }
    }

    fn take_fd(on: &std::os::unix::net::UnixStream) -> Option<libc::c_int> {
        use std::os::fd::AsRawFd;
        let mut byte = [0u8; 1];
        let mut iov = libc::iovec {
            iov_base: byte.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let mut control = Control([0; 64]);
        // SAFETY: as in `pass_fd`; the header is read only when the kernel
        // filled one in.
        unsafe {
            let mut msg: libc::msghdr = std::mem::zeroed();
            msg.msg_iov = &mut iov;
            msg.msg_iovlen = 1;
            msg.msg_control = control.0.as_mut_ptr().cast();
            msg.msg_controllen = control.0.len() as _;
            if libc::recvmsg(on.as_raw_fd(), &mut msg, libc::MSG_DONTWAIT) != 1 {
                return None;
            }
            let c = libc::CMSG_FIRSTHDR(&msg);
            if c.is_null() || (*c).cmsg_type != libc::SCM_RIGHTS {
                return None;
            }
            Some(std::ptr::read_unaligned(
                libc::CMSG_DATA(c).cast::<libc::c_int>(),
            ))
        }
    }

    /// A listener in this test process on 127.0.0.1 that takes connections
    /// and holds each until the other end closes; stops when dropped.
    pub struct Here {
        pub port: u16,
        done: std::sync::Arc<std::sync::atomic::AtomicBool>,
        serve: Option<std::thread::JoinHandle<()>>,
    }

    pub fn listening_here() -> Here {
        use std::sync::atomic::Ordering;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop = done.clone();
        let serve = std::thread::spawn(move || {
            while let Ok((mut s, _)) = l.accept() {
                if stop.load(Ordering::SeqCst) {
                    return;
                }
                let mut b = [0u8; 1];
                let _ = std::io::Read::read(&mut s, &mut b);
            }
        });
        Here {
            port,
            done,
            serve: Some(serve),
        }
    }

    impl Drop for Here {
        fn drop(&mut self) {
            self.done.store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = std::net::TcpStream::connect(("127.0.0.1", self.port));
            if let Some(t) = self.serve.take() {
                let _ = t.join();
            }
        }
    }

    /// The system program [`listener`] runs.
    pub const LISTENER_PROGRAM: &str = "/usr/bin/perl";

    /// A system program (`/usr/bin/perl`) listening on `port` of `addr`
    /// (None = every IPv4 address), optionally under a sandbox profile; it
    /// keeps its socket and takes one connection at a time, holding each
    /// until the other end closes. Waits until it listens.
    pub fn listener(port: u16, addr: Option<&str>, profile: Option<&str>) -> Kill {
        let local = addr
            .map(|a| format!("LocalAddr => '{a}', "))
            .unwrap_or_default();
        let script = format!(
            "use IO::Socket::INET; my $s = IO::Socket::INET->new({local}LocalPort => {port}, \
             Listen => 16, ReuseAddr => 1) or die $!; \
             while (my $c = $s->accept) {{ sysread($c, my $b, 1); close $c }}"
        );
        let mut cmd = match profile {
            Some(p) => {
                let mut c = Command::new("/usr/bin/sandbox-exec");
                c.args(["-p", p, LISTENER_PROGRAM]);
                c
            }
            None => Command::new(LISTENER_PROGRAM),
        };
        let child = cmd
            .args(["-e", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let child = Kill(child);
        let at = addr
            .and_then(|a| a.parse().ok())
            .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
        for _ in 0..100 {
            if super::sys::listening_pids(port, at).contains(&child.0.id()) {
                return child;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("the listener never listened on {port}");
    }
}
