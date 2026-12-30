//! Shell startup text: its commands and words, what they assign, source and
//! run, and the values a word can take. Nothing is run. Where a value cannot
//! be worked out, the unknown part is kept as [`WILD`], so the caller can
//! tell such a value from a known one.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// Stands, in an expanded value, for text that could not be worked out. Not
/// a character any text may hold, so no file can write one.
pub(super) const WILD: char = '\u{FDD0}';
/// Stands for what the person types: an argument of a function or script.
/// A value that holds one is dropped.
const TYPED: char = '\u{FDD1}';

/// At most this many values one word expands to; one more stands for the
/// rest.
const MAX_ALTERNATIVES: usize = 32;
/// Substitutions and quoted command lines are followed this deep.
const MAX_DEPTH: usize = 4;
/// Quotes and brackets inside one another are followed this deep.
const MAX_NESTING: usize = 24;
/// A longer word names no path.
const MAX_WORD: usize = 8 * 1024;

/// Variables whose value lists folders that programs, shell functions or
/// zsh modules are loaded from (zsh's arrays and fish's lists too).
pub(super) const LIST_VARS: &[&str] = &[
    "PATH",
    "FPATH",
    "path",
    "fpath",
    "module_path",
    "MODULE_PATH",
    "fish_user_paths",
    "fish_function_path",
    "fish_complete_path",
];

const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh", "fish"];
/// Other programs that run the file named by their first plain argument.
const INTERPRETERS: &[&str] = &[
    "python",
    "ruby",
    "node",
    "perl",
    "osascript",
    "lua",
    "php",
    "deno",
    "bun",
    "tclsh",
    "Rscript",
    "swift",
];

/// Variables a shell draws its prompt from, running the substitutions in them.
const PROMPT_VARS: &[&str] = &["PS1", "PS2", "PS4", "PROMPT", "PROMPT2", "RPROMPT", "RPS1"];

/// Functions the shells call by themselves.
const AUTOMATIC_FUNCTIONS: &[&str] = &[
    "precmd",
    "preexec",
    "chpwd",
    "periodic",
    "zshexit",
    "zshaddhistory",
    "command_not_found_handler",
    "command_not_found_handle",
    "fish_prompt",
    "fish_right_prompt",
    "fish_greeting",
];

/* ── Commands and words ────────────────────────────────────────────────── */

/// One simple command of a shell text.
#[derive(Default, Debug)]
pub(super) struct Statement {
    /// Its words as written, quotes kept. Where its output goes is left out.
    pub words: Vec<String>,
    /// `NAME=( ... )` arrays: the name and every element as written.
    arrays: Vec<(String, Vec<String>)>,
    /// The text of the command and process substitutions in it.
    inner: Vec<String>,
    /// The text of quoted parts that run over several lines.
    quoted: Vec<String>,
    /// The function whose body it is in.
    function: Option<String>,
    /// It ends at the `)` of a `case` pattern, so it is no command.
    pattern: bool,
}

fn is_name(s: &str) -> bool {
    let mut chars = s.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Finds where quotes and brackets end. Every look costs a step, and the
/// steps are limited, so a text full of quotes that never close takes no
/// longer than an ordinary one; past the limit they are read as plain text.
struct Scan<'a> {
    c: &'a [char],
    steps: Cell<usize>,
}

impl<'a> Scan<'a> {
    fn new(c: &'a [char]) -> Self {
        Scan {
            c,
            steps: Cell::new(c.len() * 8 + 256),
        }
    }

    fn at(&self, i: usize) -> Option<char> {
        self.c.get(i).copied()
    }

    fn text(&self, from: usize, to: usize) -> String {
        self.c.get(from..to).unwrap_or_default().iter().collect()
    }

    /// The character at `i`, for one step.
    fn look(&self, i: usize) -> Option<char> {
        let left = self.steps.get().checked_sub(1)?;
        self.steps.set(left);
        self.at(i)
    }

    /// Index after the `'` closing the one at `open`; with `escapes`
    /// (`$'...'`), a backslash hides the character after it.
    fn single(&self, open: usize, escapes: bool) -> Option<usize> {
        let mut j = open + 1;
        loop {
            match self.look(j)? {
                '\\' if escapes => j += 2,
                '\'' => return Some(j + 1),
                _ => j += 1,
            }
        }
    }

    /// Index after the `"` closing the one at `open`. The text of the
    /// substitutions inside is added to `inner`.
    fn double(&self, open: usize, depth: usize, inner: &mut Vec<String>) -> Option<usize> {
        if depth > MAX_NESTING {
            return None;
        }
        let mut found = Vec::new();
        let mut j = open + 1;
        loop {
            match (self.look(j)?, self.at(j + 1)) {
                ('\\', _) => j += 2,
                ('"', _) => {
                    inner.append(&mut found);
                    return Some(j + 1);
                }
                ('`', _) => j = self.backtick(j, &mut found)?,
                ('$', Some('(')) => j = self.paren(j + 1, depth + 1, &mut found)?,
                ('$', Some('{')) => j = self.brace(j + 1, depth + 1, &mut found)?,
                _ => j += 1,
            }
        }
    }

    /// Index after the backtick closing the one at `open`.
    fn backtick(&self, open: usize, inner: &mut Vec<String>) -> Option<usize> {
        let mut j = open + 1;
        loop {
            match self.look(j)? {
                '\\' => j += 2,
                '`' => {
                    inner.push(self.text(open + 1, j));
                    return Some(j + 1);
                }
                _ => j += 1,
            }
        }
    }

    /// Index after the `)` matching the `(` at `open`; the text between is
    /// added to `inner`.
    fn paren(&self, open: usize, depth: usize, inner: &mut Vec<String>) -> Option<usize> {
        if depth > MAX_NESTING {
            return None;
        }
        let mut level = 0usize;
        // What the parts inside hold is read with the whole.
        let mut sink = Vec::new();
        let mut j = open;
        loop {
            match self.look(j)? {
                '\\' => {
                    j += 2;
                    continue;
                }
                '\'' => {
                    let escapes = j > open && self.at(j - 1) == Some('$');
                    j = self.single(j, escapes)?;
                    continue;
                }
                '"' => {
                    j = self.double(j, depth + 1, &mut sink)?;
                    continue;
                }
                '#' if self.at(j - 1).is_some_and(char::is_whitespace) => {
                    while self.look(j)? != '\n' {
                        j += 1;
                    }
                }
                '(' => level += 1,
                ')' => {
                    level = level.saturating_sub(1);
                    if level == 0 {
                        inner.push(self.text(open + 1, j));
                        return Some(j + 1);
                    }
                }
                _ => {}
            }
            j += 1;
        }
    }

    /// Index after the `}` matching the `{` at `open`.
    fn brace(&self, open: usize, depth: usize, inner: &mut Vec<String>) -> Option<usize> {
        if depth > MAX_NESTING {
            return None;
        }
        let mut level = 0usize;
        let mut j = open;
        loop {
            match (self.look(j)?, self.at(j + 1)) {
                ('\\', _) => {
                    j += 2;
                    continue;
                }
                ('"', _) => {
                    j = self.double(j, depth + 1, inner)?;
                    continue;
                }
                ('$', Some('(')) => {
                    j = self.paren(j + 1, depth + 1, inner)?;
                    continue;
                }
                ('{', _) => level += 1,
                ('}', _) => {
                    level = level.saturating_sub(1);
                    if level == 0 {
                        return Some(j + 1);
                    }
                }
                _ => {}
            }
            j += 1;
        }
    }

    /// Index after the `)` matching the `(` at `open` on the same line: a
    /// glob qualifier or a pattern group inside a word.
    fn group(&self, open: usize) -> Option<usize> {
        let mut level = 0usize;
        let mut j = open;
        loop {
            match self.look(j)? {
                '\n' => return None,
                '(' => level += 1,
                ')' => {
                    level = level.saturating_sub(1);
                    if level == 0 {
                        return Some(j + 1);
                    }
                }
                _ => {}
            }
            j += 1;
        }
    }

    /// Where the quoted part, escape or substitution starting at `i` ends,
    /// or None when none starts there (or it never closes, and so is read
    /// as plain text). `at_start`: no character of the word came before.
    fn piece(&self, i: usize, at_start: bool, st: &mut Statement) -> Option<usize> {
        let lines =
            |from: usize, to: usize| self.c.get(from..to).is_some_and(|t| t.contains(&'\n'));
        match (self.at(i)?, self.at(i + 1)) {
            ('\\', Some(_)) => Some(i + 2),
            ('\'', _) => {
                let j = self.single(i, false)?;
                if lines(i + 1, j - 1) {
                    st.quoted.push(self.text(i + 1, j - 1));
                }
                Some(j)
            }
            ('"', _) => {
                let j = self.double(i, 0, &mut st.inner)?;
                if lines(i + 1, j - 1) {
                    st.quoted.push(self.text(i + 1, j - 1));
                }
                Some(j)
            }
            ('`', _) => self.backtick(i, &mut st.inner),
            ('$', Some('(')) | ('<' | '>', Some('(')) => self.paren(i + 1, 0, &mut st.inner),
            ('=', Some('(')) if at_start => self.paren(i + 1, 0, &mut st.inner),
            ('$', Some('{')) => self.brace(i + 1, 0, &mut st.inner),
            ('$', Some('\'')) => self.single(i + 1, true),
            _ => None,
        }
    }

    /// The words of the parenthesised list that opens at `open`, over as
    /// many lines as it takes, and the index after its `)`. None when it
    /// never closes.
    fn elements(&self, open: usize, st: &mut Statement) -> Option<(Vec<String>, usize)> {
        let mut found = Vec::new();
        let mut held = Statement::default();
        let mut word = String::new();
        let mut i = open + 1;
        loop {
            if let Some(j) = self.piece(i, word.is_empty(), &mut held) {
                word.push_str(&self.text(i, j.min(self.c.len())));
                i = j;
                continue;
            }
            match self.look(i)? {
                ')' => {
                    if !word.is_empty() {
                        found.push(word);
                    }
                    st.inner.append(&mut held.inner);
                    return Some((found, i + 1));
                }
                '(' => {
                    let j = self.group(i).unwrap_or(i + 1);
                    word.push_str(&self.text(i, j));
                    i = j;
                    continue;
                }
                '#' if word.is_empty() => {
                    while self.look(i)? != '\n' {
                        i += 1;
                    }
                }
                ch if ch.is_whitespace() => {
                    if !word.is_empty() {
                        found.push(std::mem::take(&mut word));
                    }
                }
                ch => word.push(ch),
            }
            i += 1;
        }
    }

    /// Index after the `]]` that ends the test whose `[[` ends at `from`.
    /// Substitutions in it are added to `st`.
    fn test_end(&self, from: usize, st: &mut Statement) -> Option<usize> {
        let mut held = Statement::default();
        let mut i = from;
        loop {
            if let Some(j) = self.piece(i, false, &mut held) {
                i = j;
                continue;
            }
            let ends = self.look(i)? == ']'
                && self.at(i + 1) == Some(']')
                && self.at(i - 1).is_some_and(char::is_whitespace)
                && self
                    .at(i + 2)
                    .is_none_or(|n| n.is_whitespace() || ";&|)}".contains(n));
            if ends {
                st.inner.append(&mut held.inner);
                return Some(i + 2);
            }
            i += 1;
        }
    }

    /// The text a `<<WORD` at `i` feeds to its command ends with a line that
    /// is only `WORD`: that word, and the index after it. None when `i` starts
    /// no such text.
    fn here_text(&self, i: usize) -> Option<(String, usize)> {
        if self.at(i) != Some('<') || self.at(i + 1) != Some('<') || self.at(i + 2) == Some('<') {
            return None;
        }
        let mut j = i + 2;
        while self
            .at(j)
            .is_some_and(|c| c == '-' || c == ' ' || c == '\t')
        {
            j += 1;
        }
        let mut word = String::new();
        while let Some(c) = self.at(j) {
            match c {
                '\'' | '"' | '\\' => {}
                c if c.is_ascii_alphanumeric() || "_-.!%".contains(c) => word.push(c),
                _ => break,
            }
            j += 1;
        }
        (!word.is_empty()).then_some((word, j))
    }

    /// Index of the end of the line that is only `word`, at or after line
    /// start `from`.
    fn line_of(&self, word: &str, from: usize) -> Option<usize> {
        let mut start = from;
        while start < self.c.len() {
            let mut end = start;
            while self.look(end).is_some_and(|c| c != '\n') {
                end += 1;
            }
            if self.text(start, end).trim() == word {
                return Some(end);
            }
            start = end + 1;
            if self.steps.get() == 0 {
                return None;
            }
        }
        None
    }
}

/// The name a word that ends in `=` or `+=` assigns an array to
/// (`path=`, `fpath+=`, `path[1,0]=`).
fn array_head(word: &str) -> Option<String> {
    let rest = word.strip_suffix('=')?;
    let rest = rest.strip_suffix('+').unwrap_or(rest);
    let name = match rest.split_once('[') {
        Some((name, index)) if index.ends_with(']') => name,
        Some(_) => return None,
        None => rest,
    };
    is_name(name).then(|| name.to_string())
}

/// Splits a text into its simple commands.
struct Splitter {
    out: Vec<Statement>,
    cur: Statement,
    word: String,
    /// The word being read is a file the command reads or writes.
    redirected: bool,
    /// Open `(` of subshells.
    subshells: usize,
    /// The function a header named whose body has not started, and whether
    /// the header was `function NAME` (fish has no `{` after it).
    header: Option<(String, bool)>,
    /// Open `{` blocks, each with the function whose body it is.
    blocks: Vec<Option<String>>,
    /// The open fish function, and how many blocks are open with it.
    fish: Option<(String, usize)>,
}

impl Splitter {
    fn end_word(&mut self) {
        if self.word.is_empty() {
            return;
        }
        let word = std::mem::take(&mut self.word);
        if !std::mem::take(&mut self.redirected) {
            self.cur.words.push(word);
        }
    }

    fn end_statement(&mut self) {
        self.end_word();
        self.redirected = false;
        let mut st = std::mem::take(&mut self.cur);
        if st.words.is_empty()
            && st.arrays.is_empty()
            && st.inner.is_empty()
            && st.quoted.is_empty()
        {
            return;
        }
        let first = st.words.first().map(String::as_str).unwrap_or("");
        if first == "function" && st.words.len() > 1 {
            if let Some((_, open)) = self.fish.as_mut() {
                *open += 1;
            } else {
                self.header = Some((st.words.swap_remove(1), true));
            }
            return;
        }
        match self.header.take() {
            // No `{` followed: a fish function, up to its `end`.
            Some((name, true)) => self.fish = Some((name, 1)),
            // The body is this one command.
            Some((name, false)) => st.function = Some(name),
            None => {}
        }
        if let Some((name, open)) = self.fish.as_mut() {
            st.function = Some(name.clone());
            match first {
                "if" | "for" | "while" | "switch" | "begin" => *open += 1,
                "end" => *open -= 1,
                _ => {}
            }
            if *open == 0 {
                self.fish = None;
            }
        }
        if st.function.is_none() {
            st.function = self.blocks.iter().rev().find_map(Clone::clone);
        }
        self.out.push(st);
    }

    /// `NAME ( )` or `function NAME ( )` right before the `(` at `i`: the name,
    /// and the index after the `)`.
    fn function_header(&self, s: &Scan, i: usize) -> Option<(String, usize)> {
        let close = (i + 1..).find(|j| s.at(*j).is_none_or(|c| c != ' ' && c != '\t'))?;
        if s.at(close) != Some(')') {
            return None;
        }
        let mut words: Vec<&str> = self.cur.words.iter().map(String::as_str).collect();
        if !self.word.is_empty() {
            words.push(&self.word);
        }
        match words.as_slice() {
            [name] | ["function", name] if !name.contains(['=', '$', '/', '*']) => {
                Some((name.to_string(), close + 1))
            }
            _ => None,
        }
    }
}

/// The simple commands of `text`, in order. Quotes, substitutions and
/// arrays may run over several lines; one that never closes is read as
/// plain text, so the lines after it are still seen. Comments, the text of
/// `<<WORD` and what stands in `[[ ]]` are left out.
pub(super) fn statements(text: &str) -> Vec<Statement> {
    let c: Vec<char> = text.chars().filter(|c| *c != WILD && *c != TYPED).collect();
    let s = Scan::new(&c);
    let mut p = Splitter {
        out: Vec::new(),
        cur: Statement::default(),
        word: String::new(),
        redirected: false,
        subshells: 0,
        header: None,
        blocks: Vec::new(),
        fish: None,
    };
    let mut here_texts: Vec<String> = Vec::new();
    let mut i = 0;
    while i < c.len() {
        if let Some(j) = s.piece(i, p.word.is_empty(), &mut p.cur) {
            p.word.push_str(&s.text(i, j.min(c.len())));
            i = j;
            continue;
        }
        let mut next = i + 1;
        match c[i] {
            '(' => {
                let looping = p.word.is_empty()
                    && p.cur
                        .words
                        .iter()
                        .rev()
                        .nth(1)
                        .is_some_and(|w| w == "for" || w == "foreach");
                if let Some((name, j)) = p.function_header(&s, i) {
                    p.word.clear();
                    p.cur.words.clear();
                    p.header = Some((name, false));
                    next = j;
                } else if let Some((name, (found, j))) =
                    array_head(&p.word).and_then(|name| Some((name, s.elements(i, &mut p.cur)?)))
                {
                    p.cur.arrays.push((name, found));
                    p.word.clear();
                    next = j;
                } else if let Some((found, j)) =
                    looping.then(|| s.elements(i, &mut p.cur)).flatten()
                {
                    // zsh's `for NAME (WORDS)`; the body is its own command.
                    p.cur.words.push("in".into());
                    p.cur.words.extend(found);
                    p.end_statement();
                    next = j;
                } else if !p.word.is_empty() {
                    next = s.group(i).unwrap_or(i + 1);
                    p.word.push_str(&s.text(i, next));
                } else if let Some(j) = (s.at(i + 1) == Some('('))
                    .then(|| s.paren(i, 0, &mut p.cur.inner))
                    .flatten()
                {
                    // Arithmetic, or a subshell in a subshell.
                    next = j;
                } else {
                    p.subshells += 1;
                    p.end_statement();
                }
            }
            ')' => {
                p.end_word();
                if p.subshells > 0 {
                    p.subshells -= 1;
                } else {
                    p.cur.pattern = true;
                }
                p.end_statement();
            }
            '&' if s.at(i + 1) == Some('>') => p.end_word(),
            ';' | '&' | '|' => p.end_statement(),
            '\n' => {
                p.end_statement();
                for word in here_texts.drain(..) {
                    if let Some(end) = s.line_of(&word, next) {
                        next = end;
                    }
                }
            }
            '<' | '>' => {
                // `2>`: the number is no word.
                if p.word.chars().all(|c| c.is_ascii_digit()) {
                    p.word.clear();
                }
                p.end_word();
                match s.here_text(i) {
                    Some((word, j)) => {
                        here_texts.push(word);
                        next = j;
                    }
                    None => {
                        while s.at(next).is_some_and(|n| "<>&|!".contains(n)) {
                            next += 1;
                        }
                        p.redirected = true;
                    }
                }
            }
            '#' if p.word.is_empty() => {
                while s.at(next).is_some_and(|n| n != '\n') {
                    next += 1;
                }
            }
            '{' if p.word.is_empty()
                && (p.header.is_some() || s.at(i + 1).is_none_or(char::is_whitespace)) =>
            {
                if p.cur.words.first().is_some_and(|w| w == "function") && p.cur.words.len() > 1 {
                    p.header = Some((p.cur.words.swap_remove(1), false));
                    p.cur.words.clear();
                }
                let function = p.header.take().map(|(name, _)| name);
                p.end_statement();
                p.blocks.push(function);
            }
            '}' if p.word.is_empty() => {
                p.end_statement();
                p.blocks.pop();
            }
            ch if ch.is_whitespace() => {
                if p.word == "[[" {
                    if let Some(j) = s.test_end(i, &mut p.cur) {
                        next = j;
                    }
                }
                p.end_word();
            }
            ch => p.word.push(ch),
        }
        i = next;
    }
    p.end_statement();
    p.out
}

/// `NAME=value`, `NAME+=value` or `NAME[i]=value` split into name and value.
pub(super) fn assignment(word: &str) -> Option<(&str, &str)> {
    let eq = word.find('=')?;
    let head = &word[..eq];
    let head = head.strip_suffix('+').unwrap_or(head);
    let name = match head.split_once('[') {
        Some((name, index)) if index.ends_with(']') => name,
        Some(_) => return None,
        None => head,
    };
    is_name(name).then(|| (name, &word[eq + 1..]))
}

/// `w` without a leading backslash and without the quotes around all of it.
fn plain(w: &str) -> &str {
    let w = w.strip_prefix('\\').unwrap_or(w);
    for q in ['\'', '"'] {
        if let Some(inside) = w.strip_prefix(q).and_then(|r| r.strip_suffix(q)) {
            if q == '"' || !inside.contains(q) {
                return inside;
            }
        }
    }
    w
}

/// A glob word without a trailing zsh qualifier (`(N)`, `(.N)`, `(N-/)`,
/// `(#qN)`). A group with `|` is part of the pattern and stays.
fn without_glob_qualifier(w: &str) -> String {
    if !w.ends_with(')') {
        return w.to_string();
    }
    let mut level = 0usize;
    for (j, ch) in w.char_indices().rev() {
        match ch {
            ')' => level += 1,
            '(' => {
                level -= 1;
                if level == 0 {
                    let group = &w[j + 1..w.len() - 1];
                    let substitution = w[..j]
                        .chars()
                        .next_back()
                        .is_none_or(|b| matches!(b, '$' | '<' | '>' | '='));
                    let qualifier = group.starts_with("#q") || !group.contains('|');
                    return if substitution || !qualifier {
                        w.to_string()
                    } else {
                        w[..j].to_string()
                    };
                }
            }
            _ => {}
        }
    }
    w.to_string()
}

/// A `:`-separated list value split into its entries (a `:` inside `${...}`
/// belongs to the expansion), with double quotes, which only group, removed.
fn list_entries(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let (mut depth, mut single) = (0usize, false);
    for c in raw.chars() {
        match c {
            '\'' => {
                single = !single;
                cur.push(c);
            }
            '"' if !single => {}
            '{' => {
                depth += 1;
                cur.push(c);
            }
            '}' => {
                depth = depth.saturating_sub(1);
                cur.push(c);
            }
            ':' if depth == 0 && !single => out.push(std::mem::take(&mut cur)),
            c => cur.push(c),
        }
    }
    out.push(cur);
    out.retain(|e| !e.is_empty());
    out
}

/* ── What a text assigns, sources and runs ─────────────────────────────── */

/// When a part of a startup text runs.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Runs {
    /// Each time the text is read.
    Start,
    /// When something calls the function it is in.
    Called,
    /// When the person types the alias it is in.
    Typed,
}

/// A file read as shell code, as written.
#[derive(Debug, Clone)]
pub(super) struct Sourced {
    pub raw: String,
    pub runs: Runs,
    function: Option<String>,
}

/// What a function runs and calls.
#[derive(Default, Debug)]
struct Body {
    programs: Vec<String>,
    calls: HashSet<String>,
}

/// What a shell text says, every entry as written (not yet expanded).
#[derive(Default, Debug)]
pub(super) struct Reading {
    /// `NAME` may hold the value: assignments (also after `export`,
    /// `typeset` and the like), array elements, loop words, fish's `set`.
    pub assigned: Vec<(String, String)>,
    /// Entries of the folder lists ([`LIST_VARS`]).
    pub lists: Vec<String>,
    /// Files read as shell code: `source` and `.` behind any prefix word,
    /// and what `cat` prints into a `source` or `eval`.
    pub sources: Vec<Sourced>,
    /// Programs and scripts run when the text is read, or by a function that
    /// is called then: a path in command position, or the script an
    /// interpreter is given.
    pub programs: Vec<String>,
    /// Folders zsh plug-in managers are told to keep plug-ins in.
    pub folders: Vec<String>,
    functions: HashMap<String, Body>,
    /// Functions and other plain commands run when the text is read.
    calls: HashSet<String>,
}

/// Where in a text a part of it stands.
#[derive(Clone, Copy)]
struct Within<'a> {
    depth: usize,
    runs: Runs,
    function: Option<&'a str>,
    /// Its output is read as shell code, so what `cat` prints there is a
    /// sourced file.
    code: bool,
    /// It may be no shell text at all.
    doubtful: bool,
}

impl Within<'_> {
    fn deeper(&self) -> Self {
        Within {
            depth: self.depth + 1,
            code: false,
            ..*self
        }
    }
}

impl Reading {
    fn assign(&mut self, name: &str, value: &str) {
        if LIST_VARS.contains(&name) {
            self.lists.extend(list_entries(value));
        } else {
            self.assigned.push((name.to_string(), value.to_string()));
        }
    }

    fn source(&mut self, raw: &str, at: &Within) {
        self.sources.push(Sourced {
            raw: without_glob_qualifier(raw),
            runs: at.runs,
            function: at.function.map(str::to_string),
        });
    }

    fn program(&mut self, raw: &str, at: &Within) {
        if at.doubtful || at.runs == Runs::Typed {
            return;
        }
        match at.function {
            // What prints shell code counts wherever it stands.
            Some(f) if !at.code => self
                .functions
                .entry(f.to_string())
                .or_default()
                .programs
                .push(raw.to_string()),
            _ => self.programs.push(raw.to_string()),
        }
    }

    fn call(&mut self, name: &str, at: &Within) {
        if at.runs == Runs::Typed || name.is_empty() || name.contains(['$', '/', '"', '\'']) {
            return;
        }
        let calls = match at.function {
            Some(f) => &mut self.functions.entry(f.to_string()).or_default().calls,
            None => &mut self.calls,
        };
        if !calls.contains(name) {
            calls.insert(name.to_string());
        }
    }

    /// Counts what the functions that run by themselves do as run when the
    /// text is read.
    fn follow_calls(&mut self) {
        let mut todo: Vec<String> = AUTOMATIC_FUNCTIONS.iter().map(|f| f.to_string()).collect();
        todo.extend(self.calls.drain());
        let mut started = HashSet::new();
        while let Some(name) = todo.pop() {
            if let Some(body) = self.functions.remove(&name) {
                self.programs.extend(body.programs);
                todo.extend(body.calls);
                started.insert(name);
            }
        }
        for s in &mut self.sources {
            let by_itself = s.function.as_ref().is_some_and(|f| started.contains(f));
            if s.runs == Runs::Called && by_itself {
                s.runs = Runs::Start;
            }
        }
    }
}

/// Reads `text` as shell code: also the commands it hands to `eval`, `-c`,
/// `trap`, aliases and the prompt.
pub(super) fn read(text: &str) -> Reading {
    let mut r = Reading::default();
    let top = Within {
        depth: 0,
        runs: Runs::Start,
        function: None,
        code: false,
        doubtful: false,
    };
    read_into(text, &top, &mut r);
    r.follow_calls();
    r
}

/// The file-name part of a command word, for telling which program it is.
pub(super) fn command_name(w: &str) -> &str {
    let w = plain(w);
    w.rsplit('/').next().unwrap_or(w)
}

fn read_into(text: &str, at: &Within, r: &mut Reading) {
    if at.depth > MAX_DEPTH {
        return;
    }
    for st in statements(text) {
        let function = st.function.as_deref().or(at.function);
        let here = Within {
            function,
            runs: match at.runs {
                Runs::Start if function.is_some() => Runs::Called,
                runs => runs,
            },
            ..*at
        };
        for (name, found) in &st.arrays {
            for e in found {
                let e = without_glob_qualifier(e);
                if name.ends_with("_functions") {
                    // The functions zsh calls at that hook.
                    r.call(&e, &here);
                } else if LIST_VARS.contains(&name.as_str()) {
                    r.lists.push(e);
                } else {
                    r.assigned.push((name.clone(), e));
                }
            }
        }
        let aliases = st.words.iter().any(|w| w == "alias");
        for (name, value) in st.words.iter().filter_map(|w| assignment(w)) {
            if aliases {
                continue;
            }
            r.assign(name, value);
            if PROMPT_VARS.contains(&name) {
                read_into(plain(value), &here.deeper(), r);
            }
        }
        let feeds_code = !st.pattern && command(&st.words, &here, r);
        for t in &st.inner {
            let inside = Within {
                code: feeds_code,
                ..here.deeper()
            };
            read_into(t, &inside, r);
        }
        // Another program's text, or lines a quote that was read wrong took
        // in: what they source and assign still counts.
        for t in st.quoted.iter().filter(|_| !aliases) {
            let inside = Within {
                doubtful: true,
                ..here.deeper()
            };
            read_into(t, &inside, r);
        }
    }
}

/// True for a function that adds its arguments to `PATH` (`pathmunge`,
/// `path_prepend`, `add_to_path`), as many startup files define one.
fn adds_to_path(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.contains("path")
        && ["add", "pend", "munge", "push"]
            .iter()
            .any(|k| name.contains(k))
}

/// Takes what the command made of `words` sources and runs. True when the
/// command reads its arguments' output as shell code (`source`, `eval`).
fn command(words: &[String], at: &Within, r: &mut Reading) -> bool {
    let option = |w: &String| w.starts_with('-') || w.starts_with('+');
    let mut k = 0;
    // Words that come before the command itself.
    while let Some(w) = words.get(k) {
        match plain(w) {
            "if" | "elif" | "while" | "until" | "then" | "do" | "else" | "!" | "time"
            | "builtin" | "noglob" | "nocorrect" | "nohup" | "-" | "coproc" | "and" | "or"
            | "not" | "begin" => k += 1,
            // Only looks for a program.
            "command" if words.get(k + 1).is_some_and(|w| w == "-v" || w == "-V") => {
                return false;
            }
            "command" | "exec" | "env" | "nice" | "sudo" => {
                k += 1;
                while let Some(w) = words.get(k) {
                    if !option(w) && assignment(w).is_none() {
                        break;
                    }
                    // Options that take a value of their own.
                    k += if matches!(w.as_str(), "-a" | "-u" | "-n" | "-g" | "-C") {
                        2
                    } else {
                        1
                    };
                }
            }
            // `zsh-defer [options] COMMAND`, `emulate MODE -c 'COMMANDS'`.
            "zsh-defer" | "emulate" => {
                k += 1;
                while let Some(w) = words.get(k) {
                    if !option(w) && !matches!(w.as_str(), "sh" | "zsh" | "ksh" | "csh") {
                        break;
                    }
                    if w == "-c" {
                        if let Some(line) = words.get(k + 1) {
                            read_into(plain(line), &at.deeper(), r);
                        }
                    }
                    k += if matches!(w.as_str(), "-t" | "-c") {
                        2
                    } else {
                        1
                    };
                }
            }
            _ if assignment(w).is_some() => k += 1,
            _ => break,
        }
    }
    let Some(cmd) = words.get(k) else {
        return false;
    };
    let args = &words[k + 1..];
    let plain_args = || args.iter().filter(|a| !option(a));
    let name = command_name(cmd);
    let mut feeds_code = false;
    match name {
        "source" | "." => {
            feeds_code = true;
            if let Some(f) = plain_args().next() {
                r.source(f, at);
            }
        }
        "eval" => {
            feeds_code = true;
            let line: Vec<&str> = args.iter().map(|a| plain(a)).collect();
            read_into(&line.join(" "), &at.deeper(), r);
        }
        "cat" if at.code => plain_args().for_each(|f| r.source(f, at)),
        // A function file loaded by its path.
        "autoload" => plain_args()
            .filter(|a| a.contains('/'))
            .for_each(|f| r.source(f, at)),
        "for" | "foreach" | "select" => {
            if let (Some(var), Some("in")) = (args.first(), args.get(1).map(String::as_str)) {
                if is_name(var) {
                    for w in args[2..].iter().take_while(|w| *w != "do") {
                        r.assign(var, &without_glob_qualifier(w));
                    }
                }
            }
        }
        // `set [-flags] NAME VALUES` (fish, and ksh arrays with `-A`).
        "set" | "setenv" => {
            let mut rest = args.iter().skip_while(|a| option(a));
            if let Some(var) = rest.next().filter(|v| is_name(v)) {
                for v in rest {
                    r.assign(var, v);
                }
            }
        }
        "fish_add_path" => r.lists.extend(plain_args().cloned()),
        "zstyle" => {
            let mut rest = plain_args().skip(1);
            let style = rest.next().map(|s| plain(s).to_ascii_lowercase());
            if style.is_some_and(|s| ["dir", "home", "path"].iter().any(|k| s.contains(k))) {
                r.folders.extend(rest.cloned());
            }
        }
        "alias" => {
            let typed = Within {
                runs: Runs::Typed,
                ..at.deeper()
            };
            for (_, line) in plain_args().filter_map(|a| a.split_once('=')) {
                read_into(plain(line), &typed, r);
            }
        }
        "trap" => {
            if let Some(line) = plain_args().next() {
                read_into(plain(line), &at.deeper(), r);
            }
        }
        // `add-zsh-hook EVENT FUNCTION`.
        "add-zsh-hook" => {
            if let Some(f) = plain_args().nth(1) {
                r.call(f, at);
            }
        }
        n if SHELLS.contains(&n) => {
            // `-c`, also with other letters (`-lc`).
            let line = args.iter().position(|a| {
                a.starts_with('-') && a.ends_with('c') && a[1..].chars().all(char::is_alphabetic)
            });
            match line {
                Some(j) => {
                    if let Some(line) = args.get(j + 1) {
                        read_into(plain(line), &at.deeper(), r);
                    }
                }
                None => plain_args().take(1).for_each(|f| r.program(f, at)),
            }
        }
        n if INTERPRETERS.iter().any(|i| {
            n.strip_prefix(i)
                .is_some_and(|v| v.is_empty() || v.starts_with(['2', '3']))
        }) =>
        {
            plain_args().take(1).for_each(|f| r.program(f, at));
        }
        n if adds_to_path(n) => {
            for a in plain_args().filter(|a| a.contains('/')) {
                r.lists.extend(list_entries(a));
            }
        }
        _ => {}
    }
    let start = cmd.trim_start_matches(['"', '\'', '\\']);
    if cmd.contains('/') || start.starts_with(['~', '$']) {
        r.program(cmd, at);
    } else {
        r.call(plain(cmd), at);
    }
    feeds_code
}

/* ── The values a word can take ────────────────────────────────────────── */

struct Ctx<'a> {
    known: &'a dyn Fn(&str) -> Vec<String>,
    depth: usize,
}

impl Ctx<'_> {
    fn deeper(&self) -> Ctx<'_> {
        Ctx {
            known: self.known,
            depth: self.depth + 1,
        }
    }

    /// The non-empty values of `name`; empty when it is not known.
    fn lookup(&self, name: &str) -> Vec<String> {
        // bash's name for the file being read.
        let name = if name == "BASH_SOURCE" { "0" } else { name };
        (self.known)(name)
            .into_iter()
            .filter(|v| !v.is_empty())
            .collect()
    }

    /// The values of `name`, or any text when it is not known.
    fn lookup_or_wild(&self, name: &str) -> Vec<String> {
        or_wild(self.lookup(name))
    }
}

fn wild() -> Vec<String> {
    vec![WILD.to_string()]
}

fn typed() -> Vec<String> {
    vec![TYPED.to_string()]
}

fn or_wild(v: Vec<String>) -> Vec<String> {
    if v.is_empty() {
        wild()
    } else {
        v
    }
}

/// What `a` and `b` both start with.
pub(super) fn common_start<'a>(a: &'a str, b: &str) -> &'a str {
    let n: usize = a
        .chars()
        .zip(b.chars())
        .take_while(|(x, y)| x == y)
        .map(|(x, _)| x.len_utf8())
        .sum();
    &a[..n]
}

/// `vals`, but past the cap one more value stands for the rest: what they
/// all start with, then [`WILD`].
fn capped(mut vals: Vec<String>) -> Vec<String> {
    if vals.len() > MAX_ALTERNATIVES + 1 {
        let rest = vals.split_off(MAX_ALTERNATIVES);
        let start = rest
            .iter()
            .skip(1)
            .fold(rest[0].as_str(), |s, v| common_start(s, v));
        vals.push(format!("{start}{WILD}"));
    }
    vals
}

/// Every value of `a` followed by every value of `b`, [`capped`].
fn joined(a: &[String], b: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for x in a {
        for y in b {
            let v = format!("{x}{y}");
            if a.len() == 1 || b.len() == 1 || seen.insert(v.clone()) {
                out.push(v);
            }
        }
    }
    capped(out)
}

/// A zsh modifier (`:h`, `:t`, `:r`, `:e`, `:A`) applied to `v`.
fn modified(v: &str, m: char) -> Vec<String> {
    let p = Path::new(v);
    let text = |p: Option<&std::ffi::OsStr>| -> String {
        p.map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
    };
    match m {
        'h' => vec![text(p.parent().map(Path::as_os_str))],
        't' => vec![text(p.file_name())],
        'r' => vec![match v.rfind('.') {
            Some(i) if !v[i..].contains('/') => v[..i].to_string(),
            _ => v.to_string(),
        }],
        'e' => vec![text(p.extension())],
        // Where the links on the way lead, and the path as named.
        'A' | 'P' if p.is_absolute() && !v.contains(WILD) => {
            let real = super::link_chain(p).0.to_string_lossy().into_owned();
            if real == v {
                vec![real]
            } else {
                vec![real, v.to_string()]
            }
        }
        'A' | 'P' | 'a' | 'l' | 'u' | 'q' | 'Q' | 'x' => vec![v.to_string()],
        _ => wild(),
    }
}

fn each_modified(vals: &[String], m: char) -> Vec<String> {
    vals.iter().flat_map(|v| modified(v, m)).collect()
}

/// `v` with the suffix pattern of `${NAME%pattern}` removed.
fn without_suffix(v: &str, op: &str) -> Vec<String> {
    let longest = op.starts_with("%%");
    match op.trim_start_matches('%') {
        "/*" if !longest => modified(v, 'h'),
        ".*" if !longest => modified(v, 'r'),
        p if !p.contains(['*', '?', '[', '$']) => {
            vec![v.strip_suffix(p).unwrap_or(v).to_string()]
        }
        _ => wild(),
    }
}

/// `v` with the prefix pattern of `${NAME#pattern}` removed.
fn without_prefix(v: &str, op: &str) -> Vec<String> {
    let longest = op.starts_with("##");
    match op.trim_start_matches('#') {
        "*/" if longest => modified(v, 't'),
        p if !p.contains(['*', '?', '[', '$']) => vec![v.strip_prefix(p).unwrap_or(v).to_string()],
        _ => wild(),
    }
}

/// zsh prompt escapes in `v`, as `${(%):-%x}` expands them.
fn prompt(v: &str, cx: &Ctx) -> Vec<String> {
    let mut outs = vec![String::new()];
    let mut chars = v.chars();
    while let Some(ch) = chars.next() {
        if ch != '%' {
            outs.iter_mut().for_each(|o| o.push(ch));
            continue;
        }
        let vals = match chars.next() {
            Some('x' | 'N') => cx.lookup_or_wild("0"),
            Some('n') => cx.lookup_or_wild("USER"),
            Some('m' | 'M') => cx.lookup_or_wild("HOST"),
            Some('%') => vec!["%".to_string()],
            _ => wild(),
        };
        outs = joined(&outs, &vals);
    }
    outs
}

/// The index of the `}` that closes a `${` whose word starts at `from`.
fn matching_close(chars: &[char], from: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    for (j, &c) in chars.iter().enumerate().skip(from) {
        match (quote, c) {
            (Some(q), _) if c == q => quote = None,
            (Some(_), _) => {}
            (None, '\'' | '"') => quote = Some(c),
            (None, '{') => depth += 1,
            (None, '}') if depth == 0 => return Some(j),
            (None, '}') => depth -= 1,
            _ => {}
        }
    }
    None
}

/// The comma-separated parts of a brace expansion `{a,b}` starting at
/// `chars[open]`, and the index of its closing brace. None when it is no
/// such expansion (one part, or not closed).
fn brace_parts(chars: &[char], open: usize) -> Option<(Vec<Vec<char>>, usize)> {
    let mut parts = vec![Vec::new()];
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    for (j, &c) in chars.iter().enumerate().skip(open + 1) {
        match (quote, c) {
            (Some(q), _) if c == q => quote = None,
            (None, '\'' | '"') => quote = Some(c),
            (None, '{') => depth += 1,
            (None, '}') if depth == 0 => {
                return (parts.len() > 1).then_some((parts, j));
            }
            (None, '}') => depth -= 1,
            (None, ',') if depth == 0 => {
                parts.push(Vec::new());
                continue;
            }
            (None, c) if c.is_whitespace() => return None,
            _ => {}
        }
        parts.last_mut()?.push(c);
    }
    None
}

/// The values of what stands between `${` and `}`: a name or a nested
/// expansion, with zsh's flags and modifiers and the `-`, `=`, `+`, `?`,
/// `%` and `#` operators. Anything else is [`WILD`].
fn param(s: &[char], cx: &Ctx) -> Vec<String> {
    if cx.depth > MAX_DEPTH {
        return wild();
    }
    let mut i = 0;
    let mut flags = String::new();
    if s.first() == Some(&'(') {
        let Some(j) = s.iter().position(|c| *c == ')') else {
            return wild();
        };
        flags = s[1..j].iter().collect();
        i = j + 1;
    }
    // `${#NAME}` is a length.
    if s.get(i) == Some(&'#') {
        return wild();
    }
    while matches!(s.get(i), Some('^' | '=' | '~')) {
        i += 1;
    }
    let mut vals: Vec<String>;
    // Text that stands for the value when it is not known.
    let mut unknown = WILD;
    let mut named = true;
    match (s.get(i), s.get(i + 1)) {
        (Some('$'), Some('{')) => {
            let Some(close) = matching_close(s, i + 2) else {
                return wild();
            };
            vals = param(&s[i + 2..close], &cx.deeper());
            i = close + 1;
        }
        (Some('$'), Some('(')) => {
            let Some(end) = Scan::new(s).paren(i + 1, 0, &mut Vec::new()) else {
                return wild();
            };
            let inner: String = s[i + 2..end - 1].iter().collect();
            vals = command_value(&inner, cx);
            i = end;
        }
        (Some('@' | '*'), _) => {
            vals = Vec::new();
            unknown = TYPED;
            i += 1;
        }
        _ => {
            let start = i;
            while i < s.len() && (s[i].is_ascii_alphanumeric() || s[i] == '_') {
                i += 1;
            }
            let name: String = s[start..i].iter().collect();
            if name.is_empty() {
                // `${:-word}`: no name, only the word.
                vals = Vec::new();
                named = false;
            } else if name != "0" && name.chars().all(|c| c.is_ascii_digit()) {
                vals = Vec::new();
                unknown = TYPED;
            } else {
                vals = cx.lookup(&name);
            }
        }
    }
    if s.get(i) == Some(&'[') {
        let Some(j) = s[i..].iter().position(|c| *c == ']') else {
            return wild();
        };
        i += j + 1;
    }
    let mut open_end = named && vals.is_empty();
    if open_end {
        vals.push(unknown.to_string());
    }
    while i < s.len() {
        match (s[i], s.get(i + 1)) {
            (':', Some(m)) if m.is_ascii_alphabetic() => {
                i += 2;
                if s.get(i).is_some_and(|d| d.is_ascii_digit()) {
                    return wild();
                }
                if !open_end {
                    vals = each_modified(&vals, *m);
                }
            }
            // The word when the name is not set, which counts both ways.
            (':', Some('-' | '=')) | ('-' | '=', _) => {
                i += if s[i] == ':' { 2 } else { 1 };
                if open_end {
                    vals.clear();
                    open_end = false;
                }
                vals.extend(word(&s[i..], &mut 0, None, &cx.deeper()).unwrap_or_else(wild));
                i = s.len();
            }
            // The word when it is set, nothing when it is not.
            (':', Some('+')) | ('+', _) => {
                i += if s[i] == ':' { 2 } else { 1 };
                vals = word(&s[i..], &mut 0, None, &cx.deeper()).unwrap_or_else(wild);
                vals.push(String::new());
                open_end = false;
                i = s.len();
            }
            (':', Some('?')) | ('?', _) => i = s.len(),
            (op @ ('%' | '#'), _) => {
                let pattern: String = s[i..].iter().collect();
                let cut = |v: &String| match op {
                    '%' => without_suffix(v, &pattern),
                    _ => without_prefix(v, &pattern),
                };
                if !open_end {
                    vals = vals.iter().flat_map(cut).collect();
                }
                i = s.len();
            }
            // Letter case, and bash's `@Q` and the like, keep the path.
            ('^' | ',', _) | ('@', Some(_)) => i = s.len(),
            // A substring, a replacement, anything else.
            _ => return wild(),
        }
    }
    if vals.is_empty() {
        vals.push(String::new());
    }
    for f in flags.chars() {
        match f {
            '%' => vals = vals.iter().flat_map(|v| prompt(v, cx)).collect(),
            '@' | 'q' | 'Q' | 'U' | 'L' | 'C' | 'u' | 'o' | 'O' | 'n' | 'i' | '-' | '+' => {}
            _ => return wild(),
        }
    }
    let mut seen = HashSet::new();
    vals.retain(|v| seen.insert(v.clone()));
    vals
}

/// What a command substitution prints, for the few commands that only
/// reshape a path (`dirname`, `basename`, `cd DIR && pwd`, `realpath`, `ls`
/// of a pattern), Homebrew's prefix, and the names of this Mac, its system
/// and the account. Any other output is [`WILD`].
fn command_value(inner: &str, cx: &Ctx) -> Vec<String> {
    if cx.depth > MAX_DEPTH {
        return wild();
    }
    let cx = &cx.deeper();
    let sts = statements(inner);
    let commands: Vec<Vec<&str>> = sts
        .iter()
        .map(|s| {
            s.words
                .iter()
                .map(String::as_str)
                .skip_while(|w| matches!(*w, "builtin" | "command"))
                .collect()
        })
        .collect();
    let arg = |words: &[&str]| -> Option<Vec<String>> {
        words
            .iter()
            .skip(1)
            .find(|w| !w.starts_with('-'))
            .map(|w| expand_in(w, cx))
    };
    let each = |vals: Option<Vec<String>>, m: char| -> Vec<String> {
        vals.map_or_else(wild, |v| each_modified(&v, m))
    };
    let one = match commands.as_slice() {
        // `cd DIR && pwd`: the folder.
        [cd, pwd] if cd.first() == Some(&"cd") && pwd.first() == Some(&"pwd") => {
            return each(arg(cd), 'A');
        }
        [one] => one,
        _ => return wild(),
    };
    match (one.first().map(|w| command_name(w)), one.get(1..)) {
        (Some("dirname"), _) => each(arg(one), 'h'),
        (Some("basename"), Some([_])) => each(arg(one), 't'),
        (Some("realpath" | "grealpath" | "readlink" | "greadlink"), _) => each(arg(one), 'A'),
        (Some("echo" | "print"), Some([_])) => arg(one).unwrap_or_else(wild),
        (Some("ls"), Some(args)) if args.iter().any(|a| a.contains('*')) => {
            arg(one).unwrap_or_else(wild)
        }
        (Some("whoami" | "logname"), _) | (Some("id"), Some(["-un"])) => cx.lookup_or_wild("USER"),
        (Some("id"), Some(["-u"])) => cx.lookup_or_wild("UID"),
        (Some("hostname"), _) => cx.lookup_or_wild("HOST"),
        (Some("uname"), Some([] | ["-s"])) => vec!["Darwin".to_string()],
        (Some("uname"), Some(["-m"])) | (Some("arch"), Some([])) => cx.lookup_or_wild("CPUTYPE"),
        (Some("brew"), Some(["--prefix"])) => cx.lookup_or_wild("HOMEBREW_PREFIX"),
        (Some("brew"), Some(["--prefix", name]))
            if !name.starts_with('-') && !name.contains(['$', '/', '"']) =>
        {
            let prefixes = cx.lookup_or_wild("HOMEBREW_PREFIX");
            joined(&prefixes, &[format!("/opt/{name}")])
        }
        _ => wild(),
    }
}

/// The values of `$...` at `c[*i]`; leaves `*i` on its last character.
fn dollar(c: &[char], i: &mut usize, cx: &Ctx) -> Vec<String> {
    let name_from = |start: usize| {
        (start..c.len())
            .find(|j| !(c[*j].is_ascii_alphanumeric() || c[*j] == '_'))
            .unwrap_or(c.len())
    };
    match c.get(*i + 1) {
        Some('(') => match Scan::new(c).paren(*i + 1, 0, &mut Vec::new()) {
            Some(end) => {
                let inner: String = c[*i + 2..end - 1].iter().collect();
                *i = end - 1;
                // `$((...))` is arithmetic.
                if inner.starts_with('(') {
                    wild()
                } else {
                    command_value(&inner, cx)
                }
            }
            None => {
                *i = c.len();
                wild()
            }
        },
        Some('{') => match matching_close(c, *i + 2) {
            Some(close) => {
                let vals = param(&c[*i + 2..close], cx);
                *i = close;
                vals
            }
            None => {
                *i = c.len();
                wild()
            }
        },
        Some(n) if n.is_ascii_alphabetic() || *n == '_' || *n == '0' => {
            let start = *i + 1;
            let mut j = if *n == '0' {
                start + 1
            } else {
                name_from(start)
            };
            let name: String = c[start..j].iter().collect();
            let mut vals = cx.lookup_or_wild(&name);
            // zsh reads `$files[1]` and `$0:A:h` without braces too.
            if c.get(j) == Some(&'[') {
                let len = c[j..].iter().position(|x| *x == ']').unwrap_or(0);
                let index = &c[j + 1..j + len.max(1)];
                if len > 1
                    && index
                        .iter()
                        .all(|x| x.is_ascii_digit() || "@*-,".contains(*x))
                {
                    j += len + 1;
                }
            }
            while c.get(j) == Some(&':')
                && c.get(j + 1).is_some_and(|m| "AaPhtre".contains(*m))
                && c.get(j + 2).is_none_or(|n| !n.is_ascii_alphanumeric())
            {
                if vals != wild() {
                    vals = each_modified(&vals, c[j + 1]);
                }
                j += 2;
            }
            *i = j - 1;
            vals
        }
        Some(n) if n.is_ascii_digit() || matches!(n, '@' | '*') => {
            *i += 1;
            typed()
        }
        Some('#' | '?' | '!' | '$' | '-') => {
            *i += 1;
            wild()
        }
        // `$'...'`: the quotes are read next.
        Some('\'') => vec![String::new()],
        _ => vec!["$".to_string()],
    }
}

/// The values of the word at `c[*i..]`, up to `end` when one is given.
/// None when a quote is not closed or `end` is missing.
fn word(c: &[char], i: &mut usize, end: Option<char>, cx: &Ctx) -> Option<Vec<String>> {
    let first = *i;
    let mut outs = vec![String::new()];
    let mut quoted = false;
    let push = |outs: &mut Vec<String>, ch: char| outs.iter_mut().for_each(|o| o.push(ch));
    while *i < c.len() {
        let ch = c[*i];
        if !quoted && Some(ch) == end {
            return Some(outs);
        }
        match ch {
            '\'' if !quoted => {
                let close = (*i + 1..c.len()).find(|j| c[*j] == '\'')?;
                for &l in &c[*i + 1..close] {
                    push(&mut outs, l);
                }
                *i = close;
            }
            '"' => quoted = !quoted,
            '\\' => {
                *i += 1;
                if let Some(&n) = c.get(*i) {
                    push(&mut outs, n);
                }
            }
            '`' => {
                let after = Scan::new(c).backtick(*i, &mut Vec::new())?;
                let inner: String = c[*i + 1..after - 1].iter().collect();
                outs = joined(&outs, &command_value(&inner, cx));
                *i = after - 1;
            }
            // `~` and `~user` at the start, before `/`, `:` or the end.
            '~' if *i == first && !quoted => {
                let mut j = *i + 1;
                while j < c.len() && (c[j].is_ascii_alphanumeric() || "_-.+".contains(c[j])) {
                    j += 1;
                }
                let user: String = c[*i + 1..j].iter().collect();
                let ends = c
                    .get(j)
                    .is_none_or(|n| *n == '/' || *n == ':' || Some(*n) == end);
                if !ends {
                    push(&mut outs, '~');
                } else {
                    // Another name may be a user or one of zsh's named folders.
                    let own = user.is_empty() || cx.lookup("USER").contains(&user);
                    let vals = if own {
                        cx.lookup_or_wild("HOME")
                    } else {
                        wild()
                    };
                    outs = joined(&outs, &vals);
                    *i = j - 1;
                }
            }
            '{' if !quoted => {
                let parts = brace_parts(c, *i).and_then(|(parts, close)| {
                    let mut alts = Vec::new();
                    for part in parts {
                        alts.extend(word(&part, &mut 0, None, cx)?);
                    }
                    Some((alts, close))
                });
                match parts {
                    Some((alts, close)) => {
                        outs = joined(&outs, &alts);
                        *i = close;
                    }
                    None => push(&mut outs, '{'),
                }
            }
            '$' => {
                let vals = dollar(c, i, cx);
                outs = joined(&outs, &vals);
            }
            ch => push(&mut outs, ch),
        }
        *i += 1;
    }
    (end.is_none() && !quoted).then_some(outs)
}

fn expand_in(raw: &str, cx: &Ctx) -> Vec<String> {
    if raw.len() > MAX_WORD {
        return Vec::new();
    }
    let c: Vec<char> = raw.chars().collect();
    let mut out = word(&c, &mut 0, None, cx).unwrap_or_default();
    // One mark stands for any run of them.
    let twice = format!("{WILD}{WILD}");
    for v in out.iter_mut() {
        while v.contains(&twice) {
            *v = v.replace(&twice, &WILD.to_string());
        }
    }
    let mut seen = HashSet::new();
    out.retain(|v| !v.contains(TYPED) && seen.insert(v.clone()));
    out
}

/// The values a word of a startup file can take, expanded with `known` the
/// way the shell would: `$NAME`, `${NAME}` with its operators, flags and
/// modifiers, nested `${${...}}`, `~`, `{a,b}`, and the command
/// substitutions that only reshape a path. A reference that may be unset
/// counts both ways. Text that cannot be worked out (an unknown variable,
/// another command's output) is kept as [`WILD`]. A value that depends on
/// a function's argument is left out. A name used more than once holds the
/// same value each time (`$p/$p.zsh`). Empty when a quote is not closed.
pub(super) fn expand(raw: &str, known: &dyn Fn(&str) -> Vec<String>) -> Vec<String> {
    let mut names = repeated_names(raw);
    names.retain(|n| known(n).len() > 1);
    names.truncate(2);
    expand_bound(raw, known, &names)
}

/// [`expand`] with each of `names` held at one of its values at a time.
fn expand_bound(raw: &str, known: &dyn Fn(&str) -> Vec<String>, names: &[&str]) -> Vec<String> {
    let Some((name, others)) = names.split_first() else {
        return expand_in(raw, &Ctx { known, depth: 0 });
    };
    let mut out: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for val in known(name) {
        let bound = |n: &str| match n == *name {
            true => vec![val.clone()],
            false => known(n),
        };
        for v in expand_bound(raw, &bound, others) {
            if seen.insert(v.clone()) {
                out.push(v);
            }
        }
        if out.len() > MAX_ALTERNATIVES {
            break;
        }
    }
    capped(out)
}

/// The names `raw` refers to more than once.
fn repeated_names(raw: &str) -> Vec<&str> {
    let mut once: Vec<&str> = Vec::new();
    let mut again: Vec<&str> = Vec::new();
    for after in raw.split('$').skip(1) {
        let after = after.trim_start_matches(['{', '"']);
        let end = after
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .unwrap_or(after.len());
        let name = &after[..end];
        if !is_name(name) || again.contains(&name) {
            continue;
        }
        match once.contains(&name) {
            true => again.push(name),
            false => once.push(name),
        }
    }
    again
}

#[cfg(test)]
mod tests {
    use super::*;

    fn known(n: &str) -> Vec<String> {
        match n {
            "HOME" => vec!["/Users/u".to_string()],
            "USER" => vec!["u".to_string()],
            "SET" => vec!["/x".to_string()],
            "0" => vec!["/Users/u/.zsh/plugin/p.zsh".to_string()],
            "HOST" => vec!["mac".to_string()],
            "HOMEBREW_PREFIX" => vec!["/opt/homebrew".to_string(), "/usr/local".to_string()],
            _ => Vec::new(),
        }
    }

    fn e(s: &str) -> Vec<String> {
        expand(s, &known)
    }

    /// One value, with `?` for a part that is not known.
    fn one(s: &str) -> Vec<String> {
        vec![s.replace('?', &WILD.to_string())]
    }

    #[test]
    fn values_expand_like_the_shell() {
        for (raw, value) in [
            ("$HOME/.config/zsh", "/Users/u/.config/zsh"),
            ("\"${HOME}/z sh\"", "/Users/u/z sh"),
            ("~/dots", "/Users/u/dots"),
            ("~u/dots", "/Users/u/dots"),
            ("'$HOME'", "$HOME"),
            // The default of a name that has no value, `~` too.
            (
                "${XDG_CONFIG_HOME:-$HOME/.config}/zsh",
                "/Users/u/.config/zsh",
            ),
            ("${ZDOTDIR:-~}/.zshrc", "/Users/u/.zshrc"),
            ("${ZDOTDIR-~/z}/.zshrc", "/Users/u/z/.zshrc"),
            ("${${ZDOTDIR:-~}}/x", "/Users/u/x"),
            // The names of the Mac and its system.
            ("~/dots/$HOST.zsh", "/Users/u/dots/mac.zsh"),
            ("~/dots/$(hostname -s).zsh", "/Users/u/dots/mac.zsh"),
            ("~/dots/${(%):-%m}.zsh", "/Users/u/dots/mac.zsh"),
            ("~/dots/$(uname).zsh", "/Users/u/dots/Darwin.zsh"),
            ("~/dots/`uname -s`.zsh", "/Users/u/dots/Darwin.zsh"),
            ("$(ls ~/z/*.zsh)", "/Users/u/z/*.zsh"),
        ] {
            assert_eq!(e(raw), one(value), "{raw}");
        }
        // A variable that may be unset counts both ways.
        assert_eq!(e("${SET:-/y}/a"), ["/x/a", "/y/a"]);
        assert_eq!(e("${SET:+${SET}:}/b"), ["/x:/b", "/b"]);
        assert_eq!(
            e("~/.{aliases,functions}"),
            ["/Users/u/.aliases", "/Users/u/.functions"]
        );
        assert_eq!(
            e("$(brew --prefix)/share/z.sh"),
            ["/opt/homebrew/share/z.sh", "/usr/local/share/z.sh"]
        );
        // An unclosed quote is no value.
        assert!(e("\"open").is_empty());
    }

    #[test]
    fn the_file_being_read_is_known_under_every_name() {
        for raw in [
            "${0:A:h}/lib.zsh",
            "${0:h}/lib.zsh",
            "$0:h/lib.zsh",
            "$0:A:h/lib.zsh",
            "${${(%):-%x}:h}/lib.zsh",
            "${${(%):-%x}:A:h}/lib.zsh",
            "${${(%):-%N}:A:h}/lib.zsh",
            "$(dirname $0)/lib.zsh",
            "$(dirname \"$0\")/lib.zsh",
            "$(dirname -- \"${BASH_SOURCE[0]}\")/lib.zsh",
            "${BASH_SOURCE%/*}/lib.zsh",
            "${BASH_SOURCE[0]%/*}/lib.zsh",
            "$(cd \"$(dirname \"${BASH_SOURCE[0]}\")\" && pwd)/lib.zsh",
            "$(cd -- \"$(dirname -- \"$0\")\" >/dev/null 2>&1 && pwd -P)/lib.zsh",
            "`dirname $0`/lib.zsh",
        ] {
            assert_eq!(e(raw), one("/Users/u/.zsh/plugin/lib.zsh"), "{raw}");
        }
        assert_eq!(e("${(%):-%x}"), one("/Users/u/.zsh/plugin/p.zsh"));
        assert_eq!(e("${0:t}"), one("p.zsh"));
        assert_eq!(e("${0:t:r}"), one("p"));
        assert_eq!(e("${0##*/}"), one("p.zsh"));
        assert_eq!(
            e("$HOME/.cache/p10k-instant-prompt-${(%):-%n}.zsh"),
            one("/Users/u/.cache/p10k-instant-prompt-u.zsh")
        );
    }

    #[test]
    fn what_cannot_be_worked_out_is_kept_as_unknown() {
        for (raw, value) in [
            ("$UNKNOWN/z", "?/z"),
            ("${UNKNOWN}", "?"),
            ("$HOME/dots/$THEME.zsh", "/Users/u/dots/?.zsh"),
            (
                "$HOME/dots/$(some-tool)/init.zsh",
                "/Users/u/dots/?/init.zsh",
            ),
            ("${UNKNOWN:h}/x", "?/x"),
            ("`pwd`/x", "?/x"),
            ("$HOME/x$((1+2))", "/Users/u/x?"),
            ("${SET/x/y}/a", "?/a"),
            ("${SET:1}/a", "?/a"),
            ("~other/x", "?/x"),
        ] {
            assert_eq!(e(raw), one(value), "{raw}");
        }
        // What the person types names nothing.
        for raw in [
            "~/z/$1",
            "~/z/${1}.zsh",
            "~/z/$@",
            "~/z/${1:h}/x",
            "$(dirname $1)/x",
        ] {
            assert!(e(raw).is_empty(), "{raw}: {:?}", e(raw));
        }
        assert_eq!(e("${1:-~/z}/a"), one("/Users/u/z/a"));
        // A file cannot write the mark itself.
        assert!(!statements(&format!("source /a{WILD}b"))[0].words[1].contains(WILD));
    }

    #[test]
    fn more_values_than_the_cap_are_widened_not_cut() {
        let many = |n: &str| -> Vec<String> {
            match n {
                "A" | "B" => (0..9).map(|i| format!("/d/{n}{i}")).collect(),
                _ => Vec::new(),
            }
        };
        let got = expand("$A$B", &many);
        assert_eq!(got.len(), MAX_ALTERNATIVES + 1);
        assert_eq!(got.last().unwrap(), &format!("/d/A{WILD}"));
        // A name used twice is one value at a time.
        let got = expand("$A$A", &many);
        assert_eq!(got.len(), 9);
        assert_eq!(got[3], "/d/A3/d/A3");
    }

    fn words(text: &str) -> Vec<Vec<String>> {
        statements(text)
            .into_iter()
            .map(|s| s.words)
            .filter(|w| !w.is_empty())
            .collect()
    }

    #[test]
    fn commands_split_at_separators_and_keep_quotes() {
        assert_eq!(
            words("a b; c \"d e\" && f 'g;h' | i 2>&1 > ~/log\nj <<< x k &> /dev/null\nl"),
            vec![
                vec!["a", "b"],
                vec!["c", "\"d e\""],
                vec!["f", "'g;h'"],
                vec!["i"],
                vec!["j", "k"],
                vec!["l"],
            ]
        );
        // Quotes inside a substitution inside quotes stay one word.
        let st = statements("DIR=\"$(cd \"$(dirname \"$0\")\" && pwd)\" x");
        assert_eq!(st[0].words[0], "DIR=\"$(cd \"$(dirname \"$0\")\" && pwd)\"");
        assert_eq!(st[0].words[1], "x");
        assert!(st[0].inner.iter().any(|t| t.starts_with("cd ")));
        // A `case` pattern is no command; a subshell is.
        let st = statements("case $x in\n /opt/*) echo ;;\nesac\n(cd /tmp)");
        assert!(st.iter().any(|s| s.pattern && s.words == ["/opt/*"]));
        assert!(st.iter().any(|s| !s.pattern && s.words == ["cd", "/tmp"]));
        // Nor is anything in a test.
        assert_eq!(
            words("[[ $a == (/x|/y) && $b < /z ]] && c"),
            vec![vec!["[["], vec!["c"]]
        );
    }

    /// What follows a comment, a here-text or a quote that never closes is
    /// still read.
    #[test]
    fn text_that_is_no_command_does_not_hide_the_lines_after_it() {
        for text in [
            "# it's here\nsource ~/f # don't\n",
            "echo it's\nsource ~/f\n",
            "cat <<EOF\nit's\nsource ~/no\nEOF\nsource ~/f\n",
            "cat > x <<-'END OF' \nit's\n\tEND\nsource ~/f\n",
            "x=$(( 1 << 2 ))\nif (( y<<2 )); then :; fi\nsource ~/f\n",
            "print $'it\\'s'\nsource ~/f\n",
            "x=$(# it's\n  echo a)\nsource ~/f\n",
            "case $x in (a) :;; b) :;; esac\nsource ~/f\n",
            "a=\"$(\nsource ~/f\n",
        ] {
            let r = read(text);
            assert!(r.sources.iter().any(|s| s.raw == "~/f"), "{text}: {r:?}");
            assert!(!r.sources.iter().any(|s| s.raw == "~/no"), "{text}");
        }
        assert!(read("# source ~/f\n# export ZDOTDIR=~/x\n")
            .sources
            .is_empty());
    }

    /// A text made of quotes and brackets that never close is read in about
    /// the time of an ordinary one, and does not use up the stack.
    #[test]
    fn unclosed_quotes_cost_no_more_than_ordinary_text() {
        for piece in [
            "\"$(", "$(", "${", "`", "(", "x=(", "[[ ", "\"${", "<<A\n", "{ ", "f() ",
        ] {
            let text = piece.repeat(256 * 1024 / piece.len());
            let t = std::time::Instant::now();
            read(&text);
            e(&text[..MAX_WORD - 8]);
            assert!(t.elapsed().as_secs() < 20, "{piece}: {:?}", t.elapsed());
        }
    }

    #[test]
    fn arrays_are_read_over_lines_with_their_qualifiers() {
        let r = read(
            "path=(\n  $HOME/bin(N-/)  # mine\n  \"$HOME/my tools\"\n  /opt/x/bin(N)\n  $0:h/b\n  $path\n)\n\
             fpath+=( ~/zfunc )\ntypeset -U path[1,0]=(/first)\nplugins=(git\n  z)\n",
        );
        assert_eq!(
            r.lists,
            [
                "$HOME/bin",
                "\"$HOME/my tools\"",
                "/opt/x/bin",
                "$0:h/b",
                "$path",
                "~/zfunc",
                "/first"
            ]
        );
        assert!(r.assigned.contains(&("plugins".into(), "z".into())));
        for (with, without) in [
            ("$HOME/bin(N-/)", "$HOME/bin"),
            ("~/z/*.zsh(.N)", "~/z/*.zsh"),
            ("~/z/*(#qN)", "~/z/*"),
            ("~/z/(a|b).zsh", "~/z/(a|b).zsh"),
            ("~/z/*.(zsh|sh)", "~/z/*.(zsh|sh)"),
            ("$(brew --prefix)", "$(brew --prefix)"),
        ] {
            assert_eq!(without_glob_qualifier(with), without);
        }
    }

    #[test]
    fn sourcing_is_found_behind_prefix_words_and_in_command_strings() {
        for (line, runs) in [
            ("source ~/f", Runs::Start),
            (". ~/f", Runs::Start),
            ("\\. ~/f", Runs::Start),
            ("builtin source ~/f", Runs::Start),
            ("command source ~/f", Runs::Start),
            ("source -- ~/f", Runs::Start),
            ("zsh-defer source ~/f", Runs::Start),
            ("zsh-defer -t 2 source ~/f", Runs::Start),
            ("zsh-defer -c 'source ~/f'", Runs::Start),
            ("emulate sh -c '. ~/f'", Runs::Start),
            ("emulate -L zsh -c 'source ~/f'", Runs::Start),
            ("if source ~/f; then :; fi", Runs::Start),
            ("if [[ -r ~/f ]]; then source ~/f; fi", Runs::Start),
            ("! source ~/f", Runs::Start),
            ("noglob source ~/f", Runs::Start),
            ("time source ~/f", Runs::Start),
            ("while source ~/f; do break; done", Runs::Start),
            ("[[ -f ~/f ]] && source ~/f", Runs::Start),
            ("test -f ~/f; and source ~/f", Runs::Start),
            ("{ source ~/f }", Runs::Start),
            ("(source ~/f)", Runs::Start),
            ("eval 'source ~/f'", Runs::Start),
            ("eval \"source ~/f\"", Runs::Start),
            ("trap 'source ~/f' EXIT", Runs::Start),
            ("bash -lc '. ~/f'", Runs::Start),
            ("source <(cat ~/f)", Runs::Start),
            ("eval \"$(cat ~/f)\"", Runs::Start),
            ("source ~/f 2>/dev/null", Runs::Start),
            ("autoload -Uz ~/f", Runs::Start),
            ("PS1='$(source ~/f)'", Runs::Start),
            ("f() { source ~/f; }; f", Runs::Start),
            ("precmd() { source ~/f }", Runs::Start),
            ("f() { source ~/f; }\nadd-zsh-hook precmd f", Runs::Start),
            ("f() { source ~/f; }\nprecmd_functions+=(f)", Runs::Start),
            ("f() { source ~/f; }; g() { f }; g", Runs::Start),
            ("f() { source ~/f; }", Runs::Called),
            ("f ()\n{\n  source ~/f\n}", Runs::Called),
            ("function f { source ~/f }", Runs::Called),
            (
                "function f\n  if true\n    source ~/f\n  end\nend",
                Runs::Called,
            ),
            ("alias r='source ~/f'", Runs::Typed),
        ] {
            let r = read(line);
            let found = r.sources.iter().find(|s| s.raw == "~/f");
            assert_eq!(found.map(|s| s.runs), Some(runs), "{line}: {r:?}");
        }
        // After a function comes what runs at once again.
        for line in [
            "f() { :; }\n",
            "function f\n  if a\n  end\nend\n",
            "f() { a { b } }; ",
        ] {
            let r = read(&format!("{line}source ~/f"));
            assert_eq!(r.sources[0].runs, Runs::Start, "{line}");
        }
        for line in [
            "echo source",
            "resource ~/f",
            "x=source",
            "echo 'source ~/f'",
        ] {
            assert!(read(line).sources.is_empty(), "{line}");
        }
    }

    #[test]
    fn programs_that_run_with_the_text_are_found() {
        for (line, program) in [
            ("~/bin/setup --fast", "~/bin/setup"),
            ("eval \"$(~/t/tool init zsh)\"", "~/t/tool"),
            ("f() { eval \"$(~/t/tool init zsh)\"; }", "~/t/tool"),
            ("source <(/opt/t/tool completion)", "/opt/t/tool"),
            ("sh ~/x.sh", "~/x.sh"),
            ("python3 -u ~/x.py", "~/x.py"),
            ("f() { ~/x.sh \"$@\"; }; f", "~/x.sh"),
            ("\"$HOME/bin/t\" activate", "\"$HOME/bin/t\""),
            ("exec -a x ~/bin/login-shell", "~/bin/login-shell"),
            ("PROMPT='%~ $(~/ps1.sh) %# '", "~/ps1.sh"),
            ("fish_prompt() { ~/ps1.sh }", "~/ps1.sh"),
        ] {
            let r = read(line);
            assert!(r.programs.iter().any(|p| p == program), "{line}: {r:?}");
        }
        // What runs only when the person asks for it, a `case` pattern, a
        // test, an argument, and where output goes, are not.
        for line in [
            "f() { ~/x.sh \"$@\"; }",
            "alias x=~/x.sh",
            "case $PWD in\n  $HOME/*) echo in ;;\nesac",
            "[[ $PWD == (~/x|~/y) ]] && echo in",
            "ls ~/x.sh",
            "command -v ~/x.sh",
            "> ~/x.log",
            "echo a &> ~/x.log",
            "awk '\n~/x.sh { print }\n'",
        ] {
            let r = read(line);
            assert!(r.programs.is_empty(), "{line}: {r:?}");
        }
    }

    #[test]
    fn assignments_loops_and_folder_lists_are_read() {
        let text = "[[ -z $ZDOTDIR ]] && export ZDOTDIR=\"$HOME/.zsh.d\"\n\
                    typeset -x RUSTUP_HOME=~/r OTHER=1\nset -gx VOLTA_HOME /v\n# ZDOTDIR=no\n\
                    set PATH ~/fish/bin $PATH\nset -Ua fish_user_paths ~/u/bin\n\
                    fish_add_path -m ~/f/bin\nexport PATH=\"$HOME/a:${B:-/b}:$PATH\"\n\
                    for f in ~/z/*.zsh(N) ~/y.zsh; do source $f; done\n\
                    for g (~/w/*.zsh) source $g\n\
                    path_prepend ~/pre/bin\npathmunge \"$HOME/mu/bin\" after\n";
        let r = read(text);
        let got = |n: &str| -> Vec<&str> {
            r.assigned
                .iter()
                .filter(|(name, _)| name == n)
                .map(|(_, v)| v.as_str())
                .collect()
        };
        assert_eq!(got("ZDOTDIR"), ["\"$HOME/.zsh.d\""]);
        assert_eq!(got("RUSTUP_HOME"), ["~/r"]);
        assert_eq!(got("VOLTA_HOME"), ["/v"]);
        assert_eq!(got("f"), ["~/z/*.zsh", "~/y.zsh"]);
        assert_eq!(got("g"), ["~/w/*.zsh"]);
        assert_eq!(
            r.lists,
            [
                "~/fish/bin",
                "$PATH",
                "~/u/bin",
                "~/f/bin",
                "$HOME/a",
                "${B:-/b}",
                "$PATH",
                "~/pre/bin",
                "$HOME/mu/bin",
            ]
        );
        let sources: Vec<&str> = r.sources.iter().map(|s| s.raw.as_str()).collect();
        assert_eq!(sources, ["$f", "$g"]);
    }
}
