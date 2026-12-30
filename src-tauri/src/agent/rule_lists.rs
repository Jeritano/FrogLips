//! Compact form of the long path lists in a sandbox profile.
//!
//! macOS needs about a quarter of a second to load a profile that names several
//! hundred paths one by one, before every command. The same paths written as a
//! few patterns load ten times faster and refuse exactly the same files.

use std::collections::BTreeMap;

/// Longest pattern made here; the sandbox refuses a profile with one of about
/// 2,000 characters.
const PATTERN_MAX: usize = 500;

/// A list shorter than this loads quickly as it is.
const WORTH_IT: usize = 8;

/// Rewrites every list of `(subpath …)` and `(literal …)` lines directly in a
/// `(deny …)` rule as patterns. All other text stays as it is.
pub(super) fn compact(profile: &str) -> String {
    let mut out = String::with_capacity(profile.len());
    let mut list: Vec<&str> = Vec::new();
    let mut in_deny = false;
    for line in profile.split_inclusive('\n') {
        if in_deny && (filter(line, SUBPATH).is_some() || filter(line, LITERAL).is_some()) {
            list.push(line);
            continue;
        }
        flush(&mut list, &mut out);
        // Only a rule that starts here and goes on, with one filter a line.
        in_deny = line.starts_with("(deny ") && !line.contains(")") && !line[1..].contains('(');
        out.push_str(line);
    }
    flush(&mut list, &mut out);
    out
}

const SUBPATH: &str = "  (subpath \"";
const LITERAL: &str = "  (literal \"";

/// The path of a filter line, when it is a plain one.
fn filter<'a>(line: &'a str, kind: &str) -> Option<&'a str> {
    let path = line.strip_prefix(kind)?.strip_suffix("\")\n")?;
    let plain = path.starts_with('/')
        && path.split('/').skip(1).all(|part| !part.is_empty())
        && path
            .bytes()
            .all(|b| (b' '..=b'~').contains(&b) && b != b'"' && b != b'\\');
    plain.then_some(path)
}

fn flush(list: &mut Vec<&str>, out: &mut String) {
    if list.len() < WORTH_IT {
        list.drain(..).for_each(|line| out.push_str(line));
        return;
    }
    for (kind, end) in [(SUBPATH, "(/|$)"), (LITERAL, "$")] {
        let mut paths: Vec<Vec<&str>> = list
            .iter()
            .filter_map(|line| filter(line, kind))
            .map(|p| p.split('/').skip(1).collect())
            .collect();
        paths.sort_unstable();
        paths.dedup();
        let mut tree = Tree::default();
        let mut size = 0;
        let mut last: &[&str] = &[];
        for path in &paths {
            let shared = path.iter().zip(last).take_while(|(a, b)| a == b).count();
            let added: usize = path[shared..].iter().map(|part| part.len() + 4).sum();
            if size > 0 && size + added > PATTERN_MAX {
                tree.write(end, out);
                tree = Tree::default();
                size = path[..shared].iter().map(|part| part.len() + 4).sum();
            }
            size += added;
            tree.add(path);
            last = path;
        }
        if size > 0 {
            tree.write(end, out);
        }
    }
    list.clear();
}

/// Paths by their parts, so a shared beginning is written once.
#[derive(Default)]
struct Tree<'a> {
    /// A path of the list ends here.
    ends: bool,
    parts: BTreeMap<&'a str, Tree<'a>>,
}

impl<'a> Tree<'a> {
    fn add(&mut self, path: &[&'a str]) {
        match path.split_first() {
            None => self.ends = true,
            Some((part, rest)) => self.parts.entry(part).or_default().add(rest),
        }
    }

    fn write(&self, end: &str, out: &mut String) {
        out.push_str("  (regex #\"^");
        self.pattern(end, out);
        out.push_str("\")\n");
    }

    fn pattern(&self, end: &str, out: &mut String) {
        let choices = self.parts.len() + usize::from(self.ends);
        if choices > 1 {
            out.push('(');
        }
        if self.ends {
            out.push_str(end);
        }
        for (i, (part, below)) in self.parts.iter().enumerate() {
            if i > 0 || self.ends {
                out.push('|');
            }
            out.push('/');
            for c in part.chars() {
                if ".^$|()[]{}+?*\\".contains(c) {
                    out.push('\\');
                }
                out.push(c);
            }
            below.pattern(end, out);
        }
        if choices > 1 {
            out.push(')');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A profile that denies writes to `paths`, one filter a line.
    fn deny(kind: &str, paths: &[String]) -> String {
        let lines: String = paths.iter().map(|p| format!("{kind}{p}\")\n")).collect();
        format!("(version 1)\n(allow default)\n(deny file-write*\n{lines})\n")
    }

    fn patterns(profile: &str) -> Vec<regex::Regex> {
        profile
            .lines()
            .filter_map(|l| l.strip_prefix("  (regex #\"")?.strip_suffix("\")"))
            .map(|p| {
                assert!(p.len() < 1000, "{}", p.len());
                regex::Regex::new(p).unwrap()
            })
            .collect()
    }

    fn many() -> Vec<String> {
        let mut paths = Vec::new();
        for top in ["/Users/a.b", "/private/var", "/Library", "/x (1)+[2]"] {
            for i in 0..40 {
                paths.push(format!("{top}/.tool{i}"));
                paths.push(format!("{top}/Library/App Support/v{i}.0/bin"));
            }
        }
        // One path above another of the list.
        paths.push("/Users/a.b/.tool1/deep/er".into());
        paths
    }

    #[test]
    fn patterns_refuse_the_same_paths_as_the_list() {
        let paths = many();
        let mut probes = vec!["/".to_string(), "/Users".into(), "/Usersx".into()];
        for p in &paths {
            let up = p.rsplit_once('/').unwrap().0;
            probes.extend([
                p.clone(),
                format!("{p}/in/side"),
                format!("{p}x"),
                format!("{p} "),
                format!("/pre{p}"),
                p.replace('.', "z"),
                p.to_uppercase(),
                up.to_string(),
                format!("{up}/other"),
            ]);
        }
        for kind in [SUBPATH, LITERAL] {
            let compacted = compact(&deny(kind, &paths));
            assert!(!compacted.contains(kind), "{compacted}");
            let patterns = patterns(&compacted);
            assert!(patterns.len() > 1);
            for probe in &probes {
                let listed = paths.iter().any(|p| {
                    probe == p || (kind == SUBPATH && probe.starts_with(&format!("{p}/")))
                });
                let matched = patterns.iter().any(|r| r.is_match(probe));
                assert_eq!(matched, listed, "{kind} {probe}");
            }
        }
    }

    #[test]
    fn other_rules_and_unusual_paths_stay_as_they_are() {
        let plain: Vec<String> = (0..20).map(|i| format!("/a/{i}")).collect();
        let allow = deny(SUBPATH, &plain).replace("(deny ", "(allow ");
        assert_eq!(compact(&allow), allow);
        let few = deny(SUBPATH, &plain[..3]);
        assert_eq!(compact(&few), few);
        // Inside another condition every line counts, so nothing is joined.
        let nested = deny(SUBPATH, &plain).replace("file-write*\n", "file-write* (require-all\n");
        assert_eq!(compact(&nested), nested);
        let mut odd = plain;
        odd.extend(["/é".into(), "/a//b".into(), "/".into(), "/q\\\"".into()]);
        let compacted = compact(&deny(SUBPATH, &odd));
        for p in ["/é", "/a//b", "/", "/q\\\""] {
            assert!(compacted.contains(&format!("{SUBPATH}{p}\")\n")), "{p}");
        }
        assert!(!compacted.contains("/a/7\""));
        assert_eq!(
            compacted.matches('(').count(),
            compacted.matches(')').count()
        );
    }

    /// The sandbox itself reads the patterns as this module does.
    #[test]
    fn the_sandbox_refuses_the_same_files() {
        if !super::super::shell::sandbox_active() {
            return;
        }
        let t = tempfile::tempdir().unwrap();
        let dir = std::fs::canonicalize(t.path()).unwrap();
        let at = |p: &str| dir.join(p).to_string_lossy().into_owned();
        let mut listed: Vec<String> = (0..60).map(|i| at(&format!("no{i}.d"))).collect();
        listed.push(at("a b (1)+[2].txt"));
        for name in ["no1.d", "no1xd", "no11.dx", "ok"] {
            std::fs::create_dir(dir.join(name)).unwrap();
        }
        let refused = ["no1.d/f", "no59.d", "a b (1)+[2].txt"];
        let open = ["no1xd/f", "no11.dx/f", "ok/f", "no60.d", "a b (1)+[2]xtxt"];
        for profile in [deny(SUBPATH, &listed), compact(&deny(SUBPATH, &listed))] {
            for name in refused.iter().chain(&open) {
                let file = dir.join(name);
                let _ = std::process::Command::new(super::super::shell::SANDBOX_EXEC)
                    .args(["-p", &profile, "/usr/bin/touch"])
                    .arg(&file)
                    .stderr(std::process::Stdio::null())
                    .status()
                    .unwrap();
                assert_eq!(file.exists(), open.contains(name), "{name}\n{profile}");
                let _ = std::fs::remove_file(&file);
            }
        }
    }
}
