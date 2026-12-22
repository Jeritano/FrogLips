//! Who listens on a TCP port of this Mac, and whether the app may send to it.
//!
//! A server the app reaches on loopback is trusted only when every process
//! holding a listening socket on its port that loopback connections can reach
//! runs outside the agent sandbox, from a program the sandbox cannot have put
//! or changed ([`crate::programs::trusted`]). The verdict for a process is
//! kept by process id and start time.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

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
    /// Something accepts connections, but no process of this user holds it.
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
                "Froglips could not tell which program listens on {addr} (it may run under \
                 another user account), so it cannot confirm that it is {what}. Run {what} \
                 under your own account, then try again"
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

/// The processes listening on `port`, each judged, or why none can be named.
fn survey(port: u16) -> Result<Vec<(Holder, Standing)>, Refusal> {
    let mut out: Vec<(Holder, Standing)> = Vec::new();
    for pid in sys::listening_pids(port) {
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
        return Err(if answers(port) {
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

/// Whether anything accepts a connection on `port` of this Mac.
fn answers(port: u16) -> bool {
    [
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
    ]
    .iter()
    .any(|ip| TcpStream::connect_timeout(&SocketAddr::new(*ip, port), CONNECT_PROBE).is_ok())
}

/// The verdict for the listeners `judged` found, against `want`.
fn decide(judged: &[(Holder, Standing)], want: Want) -> Result<(), Refusal> {
    let find = |s: Standing| judged.iter().find(|(_, x)| *x == s).map(|(h, _)| h.clone());
    if let Some(h) = find(Standing::Sandboxed) {
        return Err(Refusal::Sandboxed(h));
    }
    if let Some(h) = find(Standing::Untrusted) {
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

/// Ok when every process listening on `port` of this Mac may be sent to and is
/// `want`. Does file-system and process-table work: call off the async runtime,
/// or use [`check_async`].
pub fn check(port: u16, want: Want) -> Result<(), Refusal> {
    decide(&survey(port)?, want)
}

/// [`check`] on a blocking thread.
pub async fn check_async(port: u16, want: Want) -> Result<(), Refusal> {
    tokio::task::spawn_blocking(move || check(port, want))
        .await
        .unwrap_or(Err(Refusal::Unidentified))
}

/// The ids of the processes listening on `port` of this Mac, unjudged.
pub fn listening_pids(port: u16) -> Vec<u32> {
    sys::listening_pids(port)
}

/// The running process `pid`, or `None` when there is none (an exited one
/// waiting to be reaped counts as none).
pub fn identity(pid: u32) -> Option<Holder> {
    sys::identity(pid)
}

#[cfg(target_os = "macos")]
mod sys {
    use super::Holder;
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

    /// The listening TCP socket in `info`, as (local port, reaches loopback).
    pub(super) fn tcp_listener(info: &SocketFdInfo) -> Option<(u16, bool)> {
        if info.psi.kind != SOCKINFO_TCP {
            return None;
        }
        // SAFETY: `kind` says the TCP member is the one the kernel filled in.
        let tcp = unsafe { info.psi.proto.tcp };
        if tcp.state != TSI_S_LISTEN {
            return None;
        }
        let port = u16::from_be(tcp.ini.lport as u16);
        Some((port, reaches_loopback(&tcp.ini)))
    }

    /// Whether loopback connections can reach a socket bound to this local
    /// address: a wildcard or a loopback address, in either family.
    fn reaches_loopback(ini: &InSockinfo) -> bool {
        let a = ini.laddr;
        let v4 = std::net::Ipv4Addr::new(a[12], a[13], a[14], a[15]);
        let v4_ok = v4.is_unspecified() || v4.is_loopback();
        if ini.vflag & INI_IPV6 != 0 {
            let v6 = std::net::Ipv6Addr::from(a);
            let mapped = v6.to_ipv4_mapped();
            return v6.is_unspecified()
                || v6.is_loopback()
                || mapped.is_some_and(|m| m.is_unspecified() || m.is_loopback());
        }
        ini.vflag & INI_IPV4 == 0 || v4_ok
    }

    /// Process ids of this user's processes.
    fn own_pids() -> Vec<libc::c_int> {
        // SAFETY: getuid has no preconditions; proc_listpids writes at most
        // the given number of bytes into the buffer.
        let uid = unsafe { libc::getuid() };
        let needed = unsafe { libc::proc_listpids(PROC_UID_ONLY, uid, std::ptr::null_mut(), 0) };
        if needed <= 0 {
            return Vec::new();
        }
        let mut pids: Vec<libc::c_int> = vec![0; needed as usize / 4 + 256];
        let bytes = (pids.len() * 4) as libc::c_int;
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
        // SAFETY: proc_pidinfo writes at most the given number of bytes.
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
        // SAFETY: an all-zero SocketFdInfo is valid (plain integers), and
        // proc_pidfdinfo writes at most `size` bytes into it.
        let mut info: SocketFdInfo = unsafe { std::mem::zeroed() };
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

    pub(super) fn listening_pids(port: u16) -> Vec<u32> {
        let mut out = Vec::new();
        for pid in own_pids() {
            let holds = socket_fds(pid).into_iter().any(|fd| {
                socket_info(pid, fd)
                    .and_then(|i| tcp_listener(&i))
                    .is_some_and(|(p, loopback)| p == port && loopback)
            });
            if holds {
                out.push(pid as u32);
            }
        }
        out
    }

    pub(super) fn identity(pid: u32) -> Option<Holder> {
        let pid_c = libc::c_int::try_from(pid).ok().filter(|p| *p > 0)?;
        // SAFETY: both calls write at most the given sizes into buffers we own.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let n = unsafe {
            libc::proc_pidinfo(
                pid_c,
                libc::PROC_PIDTBSDINFO,
                0,
                &mut info as *mut _ as *mut libc::c_void,
                size,
            )
        };
        if n != size || info.pbi_status == libc::SZOMB {
            return None;
        }
        let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        let len = unsafe { libc::proc_pidpath(pid_c, buf.as_mut_ptr().cast(), buf.len() as u32) };
        if len <= 0 {
            return None;
        }
        buf.truncate(len as usize);
        Some(Holder {
            pid,
            exe: PathBuf::from(String::from_utf8_lossy(&buf).into_owned()),
            start: (info.pbi_start_tvsec, info.pbi_start_tvusec),
        })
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

    pub(super) fn listening_pids(_port: u16) -> Vec<u32> {
        Vec::new()
    }

    pub(super) fn identity(_pid: u32) -> Option<Holder> {
        None
    }

    pub(super) fn sandboxed(_pid: u32) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    use super::test_support::{free_port, nc};
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn the_kernel_structures_have_the_sdk_layout() {
        assert_eq!(sys::SOCKET_FDINFO_SIZE, 792);
        assert_eq!(sys::layout_offsets(), [24, 232, 240, 80, 48]);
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
            decide(std::slice::from_ref(&ok), Want::Program("ollama")),
            Ok(())
        );
        assert_eq!(decide(std::slice::from_ref(&ok), Want::Any), Ok(()));
        let sandboxed = (holder("/usr/bin/python3"), Standing::Sandboxed);
        let in_home = (holder("/Users/u/src/ollama"), Standing::Untrusted);
        assert!(matches!(
            decide(&[ok.clone(), sandboxed.clone()], Want::Program("ollama")),
            Err(Refusal::Sandboxed(_))
        ));
        assert!(matches!(
            decide(&[in_home.clone(), sandboxed], Want::Any),
            Err(Refusal::Sandboxed(_))
        ));
        assert!(matches!(
            decide(&[ok.clone(), in_home], Want::Any),
            Err(Refusal::Untrusted(_))
        ));
        let other = (holder("/usr/bin/python3"), Standing::Trusted);
        assert!(matches!(
            decide(&[ok, other.clone()], Want::Program("ollama")),
            Err(Refusal::WrongProgram(_))
        ));
        assert_eq!(decide(&[other], Want::Any), Ok(()));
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
        let child = nc(port, Some("127.0.0.1"), None);
        assert_eq!(listening_pids(port), vec![child.0.id()]);
        assert_eq!(check(port, Want::Any), Ok(()));
        // It is not the program a model server must be.
        assert!(matches!(
            check(port, Want::Program("ollama")),
            Err(Refusal::WrongProgram(h)) if h.exe == std::path::Path::new("/usr/bin/nc")
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_listener_started_inside_a_sandbox_is_refused() {
        let port = free_port();
        let profile = "(version 1)\n(allow default)\n";
        let child = nc(port, Some("127.0.0.1"), Some(profile));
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
        let trusted = nc(port, None, None);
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
        drop(only_there);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_free_port_is_reported_as_such() {
        let port = free_port();
        assert_eq!(check(port, Want::Any), Err(Refusal::NotListening));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_scan_is_quick() {
        let port = free_port();
        let started = std::time::Instant::now();
        let _ = listening_pids(port);
        let took = started.elapsed();
        eprintln!("listener scan took {took:?}");
        assert!(took < Duration::from_secs(2), "{took:?}");
    }
}

/// Listeners for tests of code that checks them.
#[cfg(test)]
pub mod test_support {
    use super::listening_pids;
    use std::process::{Child, Command, Stdio};
    use std::time::Duration;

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

    /// `/usr/bin/nc` listening on `port` of `addr` (None = every address),
    /// optionally under a sandbox profile; waits until it listens.
    pub fn nc(port: u16, addr: Option<&str>, profile: Option<&str>) -> Kill {
        let port_s = port.to_string();
        let mut cmd = match profile {
            Some(p) => {
                let mut c = Command::new("/usr/bin/sandbox-exec");
                c.args(["-p", p, "/usr/bin/nc"]);
                c
            }
            None => Command::new("/usr/bin/nc"),
        };
        cmd.arg("-l");
        if let Some(a) = addr {
            cmd.arg(a);
        }
        let child = cmd
            .arg(&port_s)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let child = Kill(child);
        for _ in 0..100 {
            if listening_pids(port).contains(&child.0.id()) {
                return child;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("nc never listened on {port}");
    }
}
