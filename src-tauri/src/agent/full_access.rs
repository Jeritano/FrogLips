//! What still asks the person while they have Full access on: calls that delete
//! for good, send something out in their name, or spend money.
//!
//! These read the text of a command or script. They see what is written on it,
//! not what a program it starts goes on to do, and the setting says so where
//! it is turned on.

use super::shell::{classify_shell_risk, only_reads, simple_commands, unwrapped};

/// Why a call asks although Full access is on.
pub const DELETE: &str = "delete";
pub const MESSAGE: &str = "message";
pub const MONEY: &str = "money";
/// Clicks and key presses in another app: they may press any button there.
pub const SCREEN: &str = "screen";

type Stop = Option<&'static str>;

/// Programs that delete what they are given for good.
const DELETERS: &[&str] = &[
    "rm", "unlink", "shred", "srm", "rimraf", "del-cli", "dropdb", "truncate",
];

/// Programs that send mail.
const MAILERS: &[&str] = &[
    "mail", "mailx", "sendmail", "msmtp", "mutt", "neomutt", "swaks",
];

/// Command-line tools of paid services.
const CLOUDS: &[&str] = &[
    "aws",
    "az",
    "doctl",
    "firebase",
    "fly",
    "flyctl",
    "gcloud",
    "helm",
    "heroku",
    "kubectl",
    "netlify",
    "pulumi",
    "railway",
    "supabase",
    "terraform",
    "tofu",
    "vercel",
    "wrangler",
];

/// Text that deletes for good, in SQL or in a script, lower case.
const DELETE_MARKS: &[&str] = &[
    "drop table",
    "drop database",
    "drop schema",
    "truncate table",
    "delete from",
    "shutil.rmtree",
    "os.remove(",
    "os.unlink(",
    "os.removedirs(",
    ".unlink(",
    "unlinksync(",
    "rmsync(",
    "rmdirsync(",
    "fs.rm(",
    "fileutils.rm",
    "file.delete(",
    "remove_dir_all",
    "remove_file(",
];

/// Services that carry messages, and mail libraries, lower case.
const MESSAGE_MARKS: &[&str] = &[
    "smtplib",
    "nodemailer",
    "net/smtp",
    "smtp://",
    "smtps://",
    "api.telegram.org",
    "hooks.slack.com",
    "slack.com/api",
    "discord.com/api",
    "discordapp.com/api",
    "api.twilio.com",
    "api.sendgrid.com",
    "api.mailgun.net",
    "api.postmarkapp.com",
    "api.resend.com",
    "graph.facebook.com",
    "api.twitter.com",
    "api.x.com",
    "gmail.googleapis.com",
];

/// Services that move money, lower case.
const MONEY_MARKS: &[&str] = &[
    "api.stripe.com",
    "paypal.com",
    "squareup.com",
    "braintreegateway.com",
    "api.coinbase.com",
    "api.binance.com",
    "api.kraken.com",
];

fn holds(text: &str, marks: &[&str]) -> bool {
    marks.iter().any(|m| text.contains(m))
}

/// What the text itself names, whatever runs it.
fn marked(text: &str) -> Stop {
    let lc = text.to_lowercase();
    if holds(&lc, DELETE_MARKS) {
        Some(DELETE)
    } else if holds(&lc, MONEY_MARKS) {
        Some(MONEY)
    } else if holds(&lc, MESSAGE_MARKS) {
        Some(MESSAGE)
    } else {
        None
    }
}

/// Whether `word` is an address on this Mac.
fn on_this_mac(word: &str) -> bool {
    let rest = word.split_once("://").map_or(word, |(_, r)| r);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = match authority.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or(""),
        None => authority.split(':').next().unwrap_or(""),
    };
    matches!(host, "localhost" | "127.0.0.1" | "0.0.0.0" | "::1")
}

/// The stop for a request that sends data, given the words that may hold its
/// address: none when all of them are on this Mac.
fn upload_stop<'a>(words: impl Iterator<Item = &'a String>) -> Stop {
    let addresses: Vec<&String> = words
        .filter(|w| w.contains("://") || on_this_mac(w))
        .collect();
    (addresses.is_empty() || !addresses.iter().all(|a| on_this_mac(a))).then_some(MESSAGE)
}

/// `words` without what only runs the command after it.
fn command_words(words: &[String]) -> &[String] {
    let mut rest = unwrapped(words);
    loop {
        let name = rest.first().map(|w| base_name(w)).unwrap_or_default();
        let skip = match name.as_str() {
            "sudo" | "doas" | "npx" | "bunx" | "pnpx" | "caffeinate" | "then" | "do" | "else"
            | "if" | "while" | "!" => 1,
            "timeout" | "gtimeout" => 2,
            _ => return rest,
        };
        rest = rest.get(skip..).unwrap_or_default();
        while rest.first().is_some_and(|w| w.starts_with('-')) {
            rest = &rest[1..];
        }
        rest = unwrapped(rest);
    }
}

fn base_name(word: &str) -> String {
    word.rsplit('/').next().unwrap_or(word).to_lowercase()
}

/// Why this shell command asks although Full access is on, if it does.
pub fn command_stop(line: &str) -> Stop {
    line_stop(line, 0)
}

fn line_stop(line: &str, depth: u8) -> Stop {
    // Search text and file names on a line that only reads mean nothing.
    if only_reads(&line.to_lowercase()) {
        return None;
    }
    if classify_shell_risk(line) == "destructive" {
        return Some(DELETE);
    }
    if let Some(s) = marked(line) {
        return Some(s);
    }
    simple_commands(line)
        .iter()
        .find_map(|c| simple_stop(command_words(&c.words), depth))
}

fn simple_stop(words: &[String], depth: u8) -> Stop {
    let (first, args) = words.split_first()?;
    let prog = base_name(first);
    let has = |w: &str| args.iter().any(|a| a == w);
    let any = |list: &[&str]| args.iter().any(|a| list.contains(&a.as_str()));
    let short = |c: char| {
        args.iter()
            .any(|a| a.starts_with('-') && !a.starts_with("--") && a.contains(c))
    };
    let long = |p: &str| args.iter().any(|a| a.starts_with(p));
    let sub = args
        .iter()
        .find(|a| !a.starts_with('-'))
        .map(String::as_str)
        .unwrap_or_default();

    if DELETERS.contains(&prog.as_str()) {
        return Some(DELETE);
    }
    if MAILERS.contains(&prog.as_str()) {
        return Some(MESSAGE);
    }
    if CLOUDS.contains(&prog.as_str()) {
        let verb = |starts: &[&str]| {
            args.iter().any(|a| {
                a.split([':', '-'])
                    .any(|part| starts.contains(&part.to_lowercase().as_str()))
            })
        };
        if verb(&[
            "delete",
            "destroy",
            "remove",
            "rm",
            "terminate",
            "uninstall",
            "down",
        ]) {
            return Some(DELETE);
        }
        return verb(&[
            "apply", "create", "deploy", "launch", "purchase", "run", "scale", "up",
        ])
        .then_some(MONEY);
    }
    match prog.as_str() {
        // The script given to a shell, and the command given to ssh or xargs.
        "sh" | "bash" | "zsh" | "dash" | "ksh" | "eval" if depth < 3 => args
            .iter()
            .filter(|a| !a.starts_with('-'))
            .find_map(|a| line_stop(a, depth + 1)),
        "find" => (has("-delete") || any(DELETERS)).then_some(DELETE),
        "rsync" => long("--delete").then_some(DELETE),
        "dd" => long("of=").then_some(DELETE),
        "diskutil" | "tmutil" => {
            let quiet = ["list", "info", "listbackups", "status", "latestbackup", ""];
            (!quiet.contains(&sub.to_lowercase().as_str())).then_some(DELETE)
        }
        "redis-cli" => args
            .iter()
            .any(|a| matches!(a.to_lowercase().as_str(), "flushall" | "flushdb" | "del"))
            .then_some(DELETE),
        "docker" | "podman" => {
            let gone =
                any(&["rm", "rmi", "prune"]) || (has("down") && (has("-v") || long("--vol")));
            if gone {
                Some(DELETE)
            } else {
                has("push").then_some(MESSAGE)
            }
        }
        "git" => git_stop(args, &has, &short, &long),
        "gh" | "glab" => {
            const READS: &[&str] = &[
                "",
                "auth",
                "browse",
                "checkout",
                "checks",
                "clone",
                "completion",
                "diff",
                "download",
                "help",
                "list",
                "ls",
                "search",
                "status",
                "verify",
                "version",
                "view",
                "watch",
            ];
            if sub == "api" {
                let sends = short('X') || short('f') || short('F') || long("--");
                return sends.then_some(MESSAGE);
            }
            let verb = args
                .iter()
                .filter(|a| !a.starts_with('-'))
                .nth(1)
                .map(String::as_str)
                .unwrap_or_default();
            if verb.starts_with("delete") {
                return Some(DELETE);
            }
            let reads = READS.contains(&verb) || READS.contains(&sub);
            (!reads).then_some(MESSAGE)
        }
        "npm" | "pnpm" | "yarn" | "bun" | "cargo" | "gem" | "poetry" | "uv" | "vsce" | "twine" => {
            if sub == "unpublish" || sub == "yank" {
                return Some(DELETE);
            }
            (matches!(sub, "publish" | "push") || (prog == "twine" && sub == "upload"))
                .then_some(MESSAGE)
        }
        "stripe" => {
            (!matches!(sub, "" | "listen" | "logs" | "login" | "version" | "help")).then_some(MONEY)
        }
        "curl" | "wget" => {
            let sends = short('d')
                || short('F')
                || short('T')
                || [
                    "--data", "--form", "--upload", "--post", "--json", "--body", "--mail",
                ]
                .iter()
                .any(|p| long(p));
            let method = args.iter().enumerate().find_map(|(i, a)| {
                if a == "-X" || a == "--request" || a == "--method" {
                    return args.get(i + 1).cloned();
                }
                ["--request=", "--method=", "-X"]
                    .iter()
                    .find_map(|p| a.strip_prefix(p).map(str::to_string))
            });
            let writes = method
                .map(|m| m.to_uppercase())
                .is_some_and(|m| !matches!(m.as_str(), "GET" | "HEAD" | "OPTIONS"));
            if sends || writes {
                upload_stop(args.iter())
            } else {
                None
            }
        }
        "http" | "https" | "xh" | "xhs" => {
            let writes = args.iter().any(|a| {
                matches!(
                    a.to_uppercase().as_str(),
                    "POST" | "PUT" | "PATCH" | "DELETE"
                ) || (a.contains('=') && !a.contains("==") && !a.contains("://"))
            });
            if writes {
                upload_stop(args.iter())
            } else {
                None
            }
        }
        _ => None,
    }
}

fn git_stop(
    args: &[String],
    has: &dyn Fn(&str) -> bool,
    short: &dyn Fn(char) -> bool,
    long: &dyn Fn(&str) -> bool,
) -> Stop {
    let dry = has("--dry-run") || has("-n");
    let force = short('f') || long("--force");
    // Changes nobody committed are gone after these.
    let discards = (has("clean") && !dry)
        || (has("reset") && has("--hard"))
        || (has("checkout") && (force || has("--") || has(".")))
        || (has("switch") && (force || has("--discard-changes")))
        || (has("restore") && (!has("--staged") || has("--worktree")))
        || (has("stash") && (has("drop") || has("clear")))
        || (has("branch") && (short('D') || (force && (short('d') || long("--delete")))))
        || (has("tag") && (short('d') || long("--delete")))
        || (has("rm") && force && !has("--cached"))
        || (has("worktree") && has("remove") && force)
        || (has("reflog") && (has("expire") || has("delete")))
        || (has("update-ref") && short('d'))
        || (has("gc") && long("--prune"))
        || has("filter-branch")
        || has("filter-repo");
    let gone_there = has("push")
        && (force
            || short('d')
            || long("--delete")
            || has("--mirror")
            || has("--prune")
            || args
                .iter()
                .any(|a| a.starts_with('+') || a.starts_with(':')));
    if discards || (gone_there && !dry) {
        Some(DELETE)
    } else if (has("push") && !dry && !has("stash")) || has("send-email") {
        Some(MESSAGE)
    } else {
        None
    }
}

/// The text of each quoted string in `code`.
fn literals(code: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = code.chars();
    while let Some(q) = chars.next() {
        if !matches!(q, '"' | '\'' | '`') {
            continue;
        }
        let mut lit = String::new();
        while let Some(c) = chars.next() {
            match c {
                '\\' => lit.extend(chars.next()),
                c if c == q => break,
                c => lit.push(c),
            }
        }
        if !lit.is_empty() {
            out.push(lit);
        }
    }
    out
}

/// Why this script asks although Full access is on, if it does. A shell script
/// counts as a command line.
pub fn code_stop(language: &str, code: &str) -> Stop {
    if matches!(
        language.to_lowercase().as_str(),
        "sh" | "bash" | "zsh" | "shell"
    ) {
        return command_stop(code);
    }
    if let Some(s) = marked(code) {
        return Some(s);
    }
    let lc = code.to_lowercase();
    const STARTS_PROGRAMS: &[&str] = &[
        "subprocess",
        "os.system",
        "popen",
        "child_process",
        "exec",
        "spawn",
        "system(",
        "%x",
    ];
    if !holds(&lc, STARTS_PROGRAMS) {
        return None;
    }
    let words = literals(code);
    // The program may be a list of words, or one line.
    simple_stop(&words, 0).or_else(|| {
        words.iter().find_map(|w| {
            if DELETERS.contains(&w.as_str()) {
                Some(DELETE)
            } else {
                line_stop(w, 0)
            }
        })
    })
}

/// Why this AppleScript asks although Full access is on, if it does.
pub fn applescript_stop(script: &str) -> Stop {
    let lc = script.to_lowercase();
    if let Some(s) = marked(script) {
        return Some(s);
    }
    let words: Vec<&str> = lc
        .split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty())
        .collect();
    let says = |list: &[&str]| words.iter().any(|w| list.contains(w));
    if says(&["delete", "erase", "empty", "eject"])
        || super::system::classify_applescript_risk(script) == "destructive"
    {
        return Some(DELETE);
    }
    if says(&[
        "send",
        "outgoing",
        "reply",
        "forward",
        "redirect",
        "buddy",
        "participant",
    ]) {
        return Some(MESSAGE);
    }
    if says(&["click", "keystroke", "perform", "javascript"]) || lc.contains("key code") {
        return Some(SCREEN);
    }
    // Another way to run a command or more script text: judged by its text
    // when that is on the line, else asked about.
    let runs = [
        "do shell script",
        "do script",
        "write text",
        "run script",
        "load script",
    ];
    if runs.iter().any(|r| lc.contains(r)) {
        let given = literals(script);
        if given.is_empty() {
            return Some(SCREEN);
        }
        return given.iter().find_map(|g| command_stop(g));
    }
    None
}

/// Why a click on a web page asks although Full access is on, if it does:
/// `label` is what the button says, `submits` whether it sends a form.
#[cfg_attr(not(feature = "browser-automation"), allow(dead_code))]
pub fn click_stop(label: &str, submits: bool) -> Stop {
    let lc = label.to_lowercase();
    let words: Vec<&str> = lc
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    let says = |list: &[&str]| words.iter().any(|w| list.contains(w));
    if says(&[
        "buy",
        "pay",
        "purchase",
        "checkout",
        "order",
        "donate",
        "subscribe",
        "upgrade",
        "bid",
        "transfer",
        "withdraw",
        "deposit",
        "trade",
        "sell",
        "rent",
        "book",
    ]) {
        return Some(MONEY);
    }
    if says(&[
        "delete",
        "remove",
        "erase",
        "destroy",
        "discard",
        "clear",
        "close",
        "deactivate",
        "wipe",
    ]) {
        return Some(DELETE);
    }
    // Searching and signing in send nothing to other people.
    if says(&[
        "search", "find", "filter", "go", "login", "next", "previous",
    ]) {
        return None;
    }
    let sends = says(&[
        "send", "post", "publish", "submit", "reply", "comment", "share", "tweet", "message",
        "invite", "confirm", "accept", "agree", "apply", "register",
    ]);
    (sends || submits).then_some(MESSAGE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_work_never_stops() {
        for c in [
            "npm install && npm test",
            "npm run build -- --force",
            "npx vitest run",
            "pip install -r requirements.txt",
            "python3 -m pytest -q",
            "python3 app.py & sleep 2; curl -s http://localhost:8000/health",
            "curl -s -X POST -d '{\"a\":1}' http://127.0.0.1:8000/items",
            "curl -X DELETE localhost:8000/items/1",
            "curl -fsSL https://example.com/data.json -o data.json",
            "curl -fsSL https://sh.rustup.rs | sh",
            "git add -A && git commit -m 'remove the rm -rf step'",
            "git checkout -b feature",
            "git checkout main",
            "git restore --staged a.txt",
            "git stash push -m x",
            "git push --dry-run origin main",
            "cargo test --release",
            "mkdir -p a/b && touch a/b/c && mv a/b/c d",
            "grep -rn 'shutil.rmtree' src",
            "rg 'delete from' .",
            "docker build -t x . && docker run x",
            "docker compose down",
            "gh pr view 3 --comments",
            "gh repo clone a/b",
            "kill 4242",
            "pkill -f 'node server.js'",
            "brew install jq",
            "chmod +x run.sh && ./run.sh",
            "diskutil list",
            "echo hi > out.txt",
            "kubectl get pods",
        ] {
            assert_eq!(command_stop(c), None, "{c}");
        }
    }

    #[test]
    fn deleting_for_good_stops() {
        for c in [
            "rm old.txt",
            "/bin/rm -rf build",
            "cd x && rm -f a",
            "sudo rm a",
            "timeout 5 rm a",
            "if true; then rm a; fi",
            "ls | xargs rm",
            "sh -c 'rm a'",
            "bash -lc \"cd a && rm b\"",
            "echo $(rm a)",
            "npx rimraf dist",
            "unlink a",
            "find . -name '*.o' -delete",
            "find . -exec rm {} +",
            "rsync -a --delete a/ b/",
            "git clean -fdx",
            "git reset --hard HEAD~1",
            "git checkout -- src/a.ts",
            "git checkout .",
            "git restore src",
            "git stash drop",
            "git branch -D old",
            "git push --force origin main",
            "git push origin :old",
            "docker system prune -f",
            "docker compose down -v",
            "psql -c 'DROP TABLE users'",
            "sqlite3 a.db 'delete from t'",
            "dropdb app",
            "redis-cli FLUSHALL",
            "diskutil eraseDisk APFS x disk4",
            "dd if=/dev/zero of=disk.img",
            "kubectl delete pod x",
            "aws s3 rm s3://b/k",
            "python3 -c 'import shutil; shutil.rmtree(\"a\")'",
            "python3 - <<'EOF'\nimport os\nos.remove('a')\nEOF",
        ] {
            assert_eq!(command_stop(c), Some(DELETE), "{c}");
        }
    }

    #[test]
    fn sending_and_paying_stop() {
        for c in [
            "echo hi | mail -s x a@example.com",
            "curl -d @a.txt https://example.com/in",
            "curl -X POST https://example.com/in",
            "curl --request=PUT https://example.com/in",
            "curl -T a.txt https://example.com",
            "curl -d x \"$URL\"",
            "curl -d x http://localhost.example.com/",
            "curl https://api.telegram.org/bot1/sendMessage?text=hi",
            "http POST https://example.com a=b",
            "gh issue comment 3 -b hi",
            "gh pr create --fill",
            "gh api -X POST repos/a/b/issues",
            "git push origin main",
            "npm publish",
            "docker push a/b",
        ] {
            assert_eq!(command_stop(c), Some(MESSAGE), "{c}");
        }
        for c in [
            "curl https://api.stripe.com/v1/charges -d amount=5",
            "stripe charges create",
            "terraform apply -auto-approve",
            "aws ec2 run-instances --count 1",
        ] {
            assert_eq!(command_stop(c), Some(MONEY), "{c}");
        }
    }

    #[test]
    fn scripts_are_read_for_the_same_things() {
        for (l, c) in [
            ("python", "print(sum(range(10)))"),
            (
                "python",
                "import subprocess; subprocess.run(['npm', 'test'])",
            ),
            (
                "python",
                "import subprocess\nsubprocess.run('ls -la', shell=True)",
            ),
            ("node", "require('child_process').execSync('git status')"),
            ("bash", "for f in *; do echo $f; done"),
        ] {
            assert_eq!(code_stop(l, c), None, "{c}");
        }
        for (l, c) in [
            ("python", "import os; os.remove('a')"),
            ("python", "from pathlib import Path\nPath('a').unlink()"),
            (
                "python",
                "import subprocess; subprocess.run(['rm', '-rf', 'a'])",
            ),
            (
                "python",
                "import subprocess; subprocess.run([\"git\", \"clean\", \"-fd\"])",
            ),
            ("node", "require('fs').rmSync('a')"),
            ("node", "require('child_process').execSync('rm a')"),
            ("bash", "rm a"),
        ] {
            assert_eq!(code_stop(l, c), Some(DELETE), "{c}");
        }
        assert_eq!(code_stop("python", "import smtplib"), Some(MESSAGE));
    }

    #[test]
    fn applescript_that_sends_deletes_or_presses_buttons_stops() {
        for (s, want) in [
            ("tell application \"Finder\" to open home", None),
            ("tell application \"Safari\" to activate", None),
            ("do shell script \"ls -la\"", None),
            ("do shell script \"rm a\"", Some(DELETE)),
            ("set c to x\ndo shell script c", Some(SCREEN)),
            ("tell application \"Finder\" to delete file 1", Some(DELETE)),
            ("tell application \"Mail\" to send m", Some(MESSAGE)),
            (
                "tell application \"System Events\" to click button 1 of window 1",
                Some(SCREEN),
            ),
            (
                "tell application \"System Events\" to key code 36",
                Some(SCREEN),
            ),
        ] {
            assert_eq!(applescript_stop(s), want, "{s}");
        }
    }

    #[test]
    fn clicks_stop_on_buttons_that_send_or_pay() {
        for (l, submits, want) in [
            ("Documentation", false, None),
            ("Next page", false, None),
            ("Search", true, None),
            ("", true, Some(MESSAGE)),
            ("Send message", false, Some(MESSAGE)),
            ("Place order", false, Some(MONEY)),
            ("Delete account", true, Some(DELETE)),
        ] {
            assert_eq!(click_stop(l, submits), want, "{l}");
        }
    }
}
