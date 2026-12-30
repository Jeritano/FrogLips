//! Debugger, browser DevTools and Jupyter ports of programs that run outside
//! the sandbox.
//!
//! Whoever connects to such a port can run code in the program behind it, so
//! a caged command that reached one would work outside its sandbox. At each
//! command's start the ports open then are looked up and closed to it
//! ([`open_now`], `shell.rs`). Every other port on this Mac stays reachable: a
//! dev server, a database, and also the debugger of a program that runs in the
//! sandbox itself, such as `node --inspect` started by the same command or as
//! a background task.

use crate::listener::Listening;

/// An open debugger port and the program that holds it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Debugger {
    pub port: u16,
    pub pid: u32,
    pub program: String,
}

/// Node's inspector port (also the one SIGUSR1 opens in a running Node) and
/// the port Chrome's remote debugging is usually given. Held by any program
/// but a [`FORWARDERS`] one, they count as open debuggers.
const USUAL_PORTS: &[u16] = &[9229, 9222];

/// Programs that pass a port on to a container, a virtual machine, a phone or
/// another computer: what answers there is not a program of this Mac.
const FORWARDERS: &[&str] = &[
    "com.docker.backend",
    "com.docker.vpnkit",
    "OrbStack",
    "OrbStack Helper",
    "limactl",
    "gvproxy",
    "qemu-system-aarch64",
    "rancher-desktop",
    "ssh",
    "kubectl",
    "adb",
];

/// Options that open a debugger, with the port each uses when none is given:
/// Node, Bun, Deno and Electron, Chrome and Firefox.
const OPTIONS: &[(&str, u16)] = &[
    ("--inspect", 9229),
    ("--inspect-brk", 9229),
    ("--inspect-wait", 9229),
    ("--inspect-port", 9229),
    ("--debug-port", 9229),
    ("--remote-debugging-port", 9222),
    ("--start-debugger-server", 6000),
];

/// Variables whose words a runtime reads as options of its own.
const OPTION_VARIABLES: &[&str] = &[
    "NODE_OPTIONS",
    "JAVA_TOOL_OPTIONS",
    "JDK_JAVA_OPTIONS",
    "_JAVA_OPTIONS",
];

/// Programs that are nothing but a debugger's server.
const DEBUG_SERVERS: &[&str] = &["dlv", "debugserver", "lldb-server", "gdbserver"];

/// The first port macOS hands out itself, as to an option that asks for any.
const FIRST_FREE_PORT: u16 = 49152;

/// Which of a process's ports are a debugger's.
#[derive(Default)]
struct Opened {
    ports: Vec<u16>,
    /// A debugger on a port the system picked.
    any: bool,
    /// Every port of the process.
    all: bool,
}

impl Opened {
    /// Take the port in `value`, written `port` or `host:port`; 0 is any.
    fn take(&mut self, value: &str) {
        let port = value.rsplit(':').next().unwrap_or(value);
        match port.trim_matches(['"', '\'']).parse::<u16>() {
            Ok(0) => self.any = true,
            Ok(p) => self.ports.push(p),
            Err(_) => {}
        }
    }

    fn holds(&self, l: &Listening) -> bool {
        self.all
            || self.ports.contains(&l.port)
            || (self.any && l.loopback_only && l.port >= FIRST_FREE_PORT)
    }
}

/// True when `value` is a port alone or after a host.
fn is_address(value: &str) -> bool {
    let port = value.rsplit(':').next().unwrap_or(value);
    !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit())
}

fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The script or `-m` module an interpreter was started with.
fn started_code(args: &[String]) -> Option<&str> {
    let mut words = args.iter().skip(1);
    while let Some(w) = words.next() {
        match w.as_str() {
            "-m" => return words.next().map(String::as_str),
            // Python's options that take the next word.
            "-X" | "-W" => {
                words.next();
            }
            w if w.starts_with('-') => {}
            w => return Some(w),
        }
    }
    None
}

/// True for a Jupyter server or a kernel: it runs code for its clients, and
/// a token given in its arguments or environment can be read by any program.
fn is_jupyter(code: &str) -> bool {
    let name = base_name(code);
    let module = name.split('.').next().unwrap_or(name);
    module.starts_with("jupyter") || module == "ipykernel_launcher" || module == "notebook"
}

/// The debugger ports a process opens, from what it was started with.
fn opened_by(args: &[String], env: &[String]) -> Opened {
    let mut out = Opened::default();
    let program = args.first().map(|a| base_name(a)).unwrap_or_default();
    let code = started_code(args).unwrap_or_default();
    // VS Code's and debugpy's own server for Python programs.
    let python_debugger = code.contains("/debugpy/") && base_name(code) == "adapter";
    if DEBUG_SERVERS.contains(&program)
        || is_jupyter(program)
        || is_jupyter(code)
        || python_debugger
    {
        out.all = true;
        return out;
    }
    let from_env: Vec<&str> = env
        .iter()
        .filter_map(|kv| kv.split_once('='))
        .filter(|(k, _)| OPTION_VARIABLES.contains(k))
        .flat_map(|(_, v)| v.split_whitespace())
        .collect();
    let words: Vec<&str> = args.iter().skip(1).map(String::as_str).collect();
    for list in [words, from_env] {
        for (i, w) in list.iter().enumerate() {
            if w.starts_with("-agentlib:jdwp") || w.starts_with("-Xrunjdwp") {
                match w.split_once("address=") {
                    Some((_, at)) => out.take(at.split(',').next().unwrap_or(at)),
                    None => out.any = true,
                }
                continue;
            }
            let (name, value) = match w.split_once('=') {
                Some((n, v)) => (n, Some(v)),
                None => (*w, None),
            };
            let Some((_, usual)) = OPTIONS.iter().find(|(o, _)| *o == name) else {
                continue;
            };
            let next = list.get(i + 1).copied().filter(|n| is_address(n));
            match value.or(next) {
                Some(v) if is_address(v) => out.take(v),
                _ => out.ports.push(*usual),
            }
        }
    }
    out
}

/// The debugger ports among `listening`, one process's listening ports.
fn debugger_ports(
    program: &str,
    args: &[String],
    env: &[String],
    listening: &[Listening],
) -> Vec<u16> {
    let opened = opened_by(args, env);
    let forwards = FORWARDERS.contains(&program);
    let mut out: Vec<u16> = listening
        .iter()
        .filter(|l| opened.holds(l) || (USUAL_PORTS.contains(&l.port) && !forwards))
        .map(|l| l.port)
        .collect();
    out.sort_unstable();
    out.dedup();
    out
}

/// The debugger, DevTools and Jupyter ports open on this Mac now, of this
/// user's programs outside the sandbox.
pub(super) fn open_now() -> Vec<Debugger> {
    let mut by_pid: std::collections::BTreeMap<u32, Vec<Listening>> = Default::default();
    for l in crate::listener::loopback_listeners() {
        by_pid.entry(l.pid).or_default().push(l);
    }
    let mut out = Vec::new();
    for (pid, listening) in by_pid {
        let Some(process) = crate::listener::process(pid) else {
            continue;
        };
        let (args, env) = crate::listener::command_line(pid);
        let ports = debugger_ports(&process.name, &args, &env, &listening);
        if ports.is_empty() || super::cage::is_caged(pid) {
            continue;
        }
        out.extend(ports.into_iter().map(|port| Debugger {
            port,
            pid,
            program: process.name.clone(),
        }));
    }
    out
}

/// Profile rules that refuse connecting to `debuggers`. IP rules, so they may
/// follow the proxy's and override its loopback allowance.
pub(super) fn rules(debuggers: &[Debugger]) -> String {
    let mut ports: Vec<u16> = debuggers.iter().map(|d| d.port).collect();
    ports.sort_unstable();
    ports.dedup();
    ports
        .iter()
        .map(|p| format!("(deny network-outbound (remote ip \"*:{p}\"))\n"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(line: &str) -> Vec<String> {
        line.split(' ').map(str::to_string).collect()
    }

    /// The debugger ports of `line` with `env`, listening on `loopback` ports
    /// of 127.0.0.1 and `every` ports of all addresses.
    fn ports(line: &str, env: &[&str], loopback: &[u16], every: &[u16]) -> Vec<u16> {
        let at = |port: &u16, loopback_only| Listening {
            pid: 1,
            port: *port,
            loopback_only,
        };
        let listening: Vec<Listening> = loopback
            .iter()
            .map(|p| at(p, true))
            .chain(every.iter().map(|p| at(p, false)))
            .collect();
        let env: Vec<String> = env.iter().map(|s| s.to_string()).collect();
        let args = words(line);
        debugger_ports(base_name(&args[0]), &args, &env, &listening)
    }

    /// Only the debugger's port of a program is closed; the port it serves
    /// its app on, and ports of programs without a debugger, are not.
    #[test]
    fn debugger_ports_are_told_from_the_ports_an_app_serves_on() {
        for (line, env, loopback, every, closed) in [
            ("node --inspect server.js", vec![], vec![9229], vec![3000], vec![9229]),
            ("node --inspect=9300 server.js", vec![], vec![9300], vec![3000], vec![9300]),
            ("node --inspect-brk=127.0.0.1:9301 a.js", vec![], vec![9301, 5173], vec![], vec![9301]),
            ("node --inspect-port 9302 a.js", vec![], vec![9302], vec![], vec![9302]),
            ("node --inspect=0 a.js", vec![], vec![51000, 5173], vec![52000], vec![51000]),
            ("node a.js", vec!["NODE_OPTIONS=--no-warnings --inspect=9303"], vec![9303], vec![3000], vec![9303]),
            // Opened in a running Node by SIGUSR1: nothing names it.
            ("node mcp-server.js", vec![], vec![9229], vec![], vec![9229]),
            ("/Applications/X.app/Contents/MacOS/Chrome --remote-debugging-port=9333", vec![], vec![9333], vec![], vec![9333]),
            ("firefox --remote-debugging-port", vec![], vec![9222], vec![], vec![9222]),
            ("java -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:5005 -jar a.jar", vec![], vec![], vec![5005, 8080], vec![5005]),
            ("java -jar a.jar", vec!["JAVA_TOOL_OPTIONS=-Xrunjdwp:transport=dt_socket,server=y,address=5006"], vec![5006], vec![8080], vec![5006]),
            ("python /x/debugpy/adapter --for-server 51 --host 127.0.0.1 --port 5678", vec![], vec![5678, 53000], vec![], vec![5678, 53000]),
            ("dlv dap --listen=127.0.0.1:2345", vec![], vec![2345], vec![], vec![2345]),
            ("/opt/py/bin/python3 /opt/py/bin/jupyter-lab --port 8888", vec![], vec![8888], vec![], vec![8888]),
            ("python3 -Xfrozen_modules=off -m ipykernel_launcher -f k.json", vec![], vec![53001, 9000], vec![], vec![9000, 53001]),
            // No debugger.
            ("node server.js --port 3000", vec![], vec![3000], vec![5173], vec![]),
            ("python3 -m http.server -d jupyter-docs 8000", vec![], vec![], vec![8000], vec![]),
            ("postgres -D data", vec![], vec![5432], vec![], vec![]),
            ("java -jar a.jar", vec![], vec![], vec![8080], vec![]),
            // A container's Chrome, and a debugger on another computer.
            ("com.docker.backend run", vec![], vec![], vec![9222, 9229], vec![]),
            ("ssh -N -L 9229:localhost:9229 box", vec![], vec![9229], vec![], vec![]),
        ] {
            assert_eq!(ports(line, &env, &loopback, &every), closed, "{line} {env:?}");
        }
    }

    #[test]
    fn rules_name_each_port_once_and_nothing_without_one() {
        let at = |port, pid| Debugger {
            port,
            pid,
            program: "node".into(),
        };
        assert_eq!(rules(&[]), "");
        let r = rules(&[at(9229, 1), at(9229, 2), at(9222, 3)]);
        assert_eq!(r.matches("*:9229").count(), 1, "{r}");
        assert_eq!(r.lines().count(), 2, "{r}");
        assert!(!r.contains("network-bind"), "{r}");
    }
}
