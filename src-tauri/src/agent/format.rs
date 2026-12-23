//! `format_code`: run the user's installed formatter on one file.
//!
//! The formatter never works inside the project. It gets the file's text on
//! stdin, in a folder of the app's own that mirrors where the file sits and
//! holds only settings copied from the project as data. Prettier can load a
//! JavaScript config or plugins named by a config; such a project is refused
//! with a message that names the setting, because formatting a file must not
//! run project code. The result is written back like any other edit, with an
//! undo snapshot.
//!
//! Nothing the app reads back or hands over sits where sandboxed commands can
//! write: the settings go in a folder they cannot write
//! ([`crate::staging`]), and the text reaches the formatter through a handle
//! to a file with no name.

use serde::Serialize;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::fs::{
    err_string, read_for_edit, validate_for_write, write_one_validated, ToolError,
    MAX_SHELL_OUTPUT, MAX_WRITE_BYTES,
};
use super::shell::{capped_output, confined_command, find_program, harden_env, sbpl_quote};

#[derive(Serialize)]
pub struct FormatResult {
    pub formatter: String,
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
}

const FORMAT_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_SETTINGS_BYTES: usize = 256 * 1024;
/// How many folders above the file are searched for settings.
const MAX_PARENTS: usize = 64;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Tool {
    Prettier,
    Rustfmt,
    Black,
    Gofmt,
    SwiftFormat,
}

impl Tool {
    fn for_file(path: &Path) -> Option<Tool> {
        Some(match path.extension()?.to_str()? {
            "ts" | "tsx" | "js" | "jsx" | "json" | "css" | "html" | "md" | "yaml" | "yml" => {
                Tool::Prettier
            }
            "rs" => Tool::Rustfmt,
            "py" => Tool::Black,
            "go" => Tool::Gofmt,
            "swift" => Tool::SwiftFormat,
            _ => return None,
        })
    }

    fn program(self) -> &'static str {
        match self {
            Tool::Prettier => "prettier",
            Tool::Rustfmt => "rustfmt",
            Tool::Black => "black",
            Tool::Gofmt => "gofmt",
            Tool::SwiftFormat => "swift-format",
        }
    }

    /// Settings files that are plain data, in the order the tool prefers them.
    /// Prettier's are handled by [`prettier_settings`].
    fn data_settings(self) -> &'static [&'static str] {
        match self {
            Tool::Prettier | Tool::Gofmt => &[],
            Tool::Rustfmt => &[".rustfmt.toml", "rustfmt.toml"],
            Tool::Black => &["pyproject.toml"],
            Tool::SwiftFormat => &[".swift-format"],
        }
    }
}

fn io_err(e: std::io::Error) -> String {
    err_string(ToolError::io(e.to_string()))
}

fn refused(message: String) -> String {
    err_string(ToolError::Protected { message })
}

/* ── Settings ────────────────────────────────────────────────────────────── */

/// Folders whose settings apply to `file`, nearest first: up to the repository
/// root, or the home folder.
fn settings_dirs(file: &Path) -> Vec<PathBuf> {
    let home = dirs::home_dir();
    let mut out = Vec::new();
    for dir in file.ancestors().skip(1).take(MAX_PARENTS) {
        out.push(dir.to_path_buf());
        if dir.join(".git").exists() || Some(dir) == home.as_deref() {
            break;
        }
    }
    out
}

/// Text of a settings file, or `None` when there is none.
fn read_settings(dir: &Path, name: &str) -> Result<Option<String>, String> {
    let Ok(path) = std::fs::canonicalize(dir.join(name)) else {
        return Ok(None);
    };
    if !path.is_file() {
        return Ok(None);
    }
    let unusable = |why: &str| {
        refused(format!(
            "the formatter settings in {name} {why}, so the file was not changed"
        ))
    };
    if super::fs::is_protected_read_path(&path) {
        return Err(unusable("are in a protected location"));
    }
    let bytes = super::safe_io::read(&path, MAX_SETTINGS_BYTES).map_err(io_err)?;
    if bytes.len() > MAX_SETTINGS_BYTES {
        return Err(unusable("are too large"));
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| unusable("are not text"))
}

/// Prettier options that only describe style. Everything else is either a way to
/// load code (`plugins`, a module name, a path in `parser`) or has no effect
/// without a plugin.
const PRETTIER_STYLE_OPTIONS: &[&str] = &[
    "arrowParens",
    "bracketSameLine",
    "bracketSpacing",
    "embeddedLanguageFormatting",
    "endOfLine",
    "experimentalOperatorPosition",
    "experimentalTernaries",
    "htmlWhitespaceSensitivity",
    "insertPragma",
    "jsxBracketSameLine",
    "jsxSingleQuote",
    "objectWrap",
    "printWidth",
    "proseWrap",
    "quoteProps",
    "requirePragma",
    "semi",
    "singleAttributePerLine",
    "singleQuote",
    "tabWidth",
    "trailingComma",
    "useTabs",
    "vueIndentScriptAndStyle",
];

/// Parsers built into Prettier.
const PRETTIER_PARSERS: &[&str] = &[
    "acorn",
    "angular",
    "babel",
    "babel-flow",
    "babel-ts",
    "css",
    "espree",
    "flow",
    "glimmer",
    "graphql",
    "html",
    "json",
    "json-stringify",
    "json5",
    "jsonc",
    "less",
    "lwc",
    "markdown",
    "mdx",
    "meriyah",
    "mjml",
    "scss",
    "typescript",
    "vue",
    "yaml",
];

/// Where Prettier looks in each folder, in its order.
const PRETTIER_FILES: &[&str] = &[
    "package.json",
    "package.yaml",
    ".prettierrc",
    ".prettierrc.json",
    ".prettierrc.yaml",
    ".prettierrc.yml",
    ".prettierrc.json5",
    ".prettierrc.js",
    ".prettierrc.ts",
    ".prettierrc.mjs",
    ".prettierrc.mts",
    ".prettierrc.cjs",
    ".prettierrc.cts",
    "prettier.config.js",
    "prettier.config.ts",
    "prettier.config.mjs",
    "prettier.config.mts",
    "prettier.config.cjs",
    "prettier.config.cts",
    ".prettierrc.toml",
];

fn needs_project_code(what: &str) -> String {
    refused(format!(
        "this project's Prettier setup uses {what}, which is code from the project. format_code \
         does not run project code, so the file was not changed. To format with it, run prettier \
         through run_shell."
    ))
}

/// Keep the style options of one options object; refuse one that loads code.
fn style_options(options: &Map<String, Value>, file: &str) -> Result<Map<String, Value>, String> {
    let mut out = Map::new();
    for (key, value) in options {
        let is_empty_list = value.as_array().is_some_and(|a| a.is_empty());
        if key == "plugins" && !value.is_null() && !is_empty_list {
            return Err(needs_project_code(&format!("plugins (in {file})")));
        }
        if key == "parser" && !value.is_null() {
            if !value
                .as_str()
                .is_some_and(|p| PRETTIER_PARSERS.contains(&p))
            {
                return Err(needs_project_code(&format!("a custom parser (in {file})")));
            }
            out.insert(key.clone(), value.clone());
        }
        let scalar = value.is_string() || value.is_number() || value.is_boolean();
        if scalar && PRETTIER_STYLE_OPTIONS.contains(&key.as_str()) {
            out.insert(key.clone(), value.clone());
        }
    }
    Ok(out)
}

/// The data-only part of a Prettier config, with its per-file overrides.
fn data_only_prettier(config: &Value, file: &str) -> Result<Value, String> {
    let Value::Object(options) = config else {
        // A string names a module to load.
        return Err(match config {
            Value::String(_) => needs_project_code(&format!("a shared config (in {file})")),
            _ => refused(format!(
                "the Prettier settings in {file} could not be read, so the file was not changed"
            )),
        });
    };
    let mut out = style_options(options, file)?;
    if let Some(Value::Array(overrides)) = options.get("overrides") {
        let mut kept = Vec::new();
        for item in overrides {
            let mut entry = Map::new();
            for key in ["files", "excludeFiles"] {
                if let Some(globs) = item.get(key) {
                    entry.insert(key.to_string(), globs.clone());
                }
            }
            if let Some(Value::Object(options)) = item.get("options") {
                entry.insert("options".into(), style_options(options, file)?.into());
            }
            kept.push(Value::Object(entry));
        }
        out.insert("overrides".into(), kept.into());
    }
    Ok(Value::Object(out))
}

/// The nearest Prettier config as data, with the folder it applies from.
fn prettier_settings(dirs: &[PathBuf]) -> Result<Option<(&PathBuf, Value)>, String> {
    for dir in dirs {
        for &name in PRETTIER_FILES {
            let Some(text) = read_settings(dir, name)? else {
                continue;
            };
            let is_data = name == ".prettierrc"
                || [".json", ".yaml", ".yml", ".json5"]
                    .iter()
                    .any(|ext| name.ends_with(ext));
            if name.ends_with(".toml") {
                return Err(refused(format!(
                    "{name} is not a format this tool reads, so the file was not changed. JSON \
                     and YAML Prettier settings work."
                )));
            }
            if !is_data {
                return Err(needs_project_code(name));
            }
            let parsed = if text.trim().is_empty() {
                Some(Value::Null)
            } else if name.ends_with(".json5") {
                parse_json5(&text)
            } else {
                serde_json::from_str::<Value>(&text)
                    .ok()
                    .or_else(|| serde_yaml::from_str::<Value>(&text).ok())
            };
            let config = if name.starts_with("package.") {
                // Only a `prettier` key makes a package file a config.
                match parsed.as_ref().and_then(|p| p.get("prettier")) {
                    Some(config) => config.clone(),
                    None => continue,
                }
            } else {
                match parsed {
                    // An empty settings file (or only comments) sets nothing.
                    Some(Value::Null) => Value::Object(Map::new()),
                    Some(v) => v,
                    None => Value::Null,
                }
            };
            return Ok(Some((dir, data_only_prettier(&config, name)?)));
        }
    }
    Ok(None)
}

/// JSON5 (comments, trailing commas, single quotes, bare keys, hex and
/// signed numbers) as data. `None` when the text is not JSON5. Only style
/// options are taken from the result, so a value read differently from
/// Prettier can change style at most.
fn parse_json5(text: &str) -> Option<Value> {
    let mut p = Json5 {
        s: text.chars().collect(),
        i: 0,
    };
    let v = p.value(0)?;
    p.skip_space()?;
    (p.i == p.s.len()).then_some(v)
}

struct Json5 {
    s: Vec<char>,
    i: usize,
}

impl Json5 {
    const MAX_DEPTH: usize = 64;

    fn peek(&self) -> Option<char> {
        self.s.get(self.i).copied()
    }

    fn bump(&mut self) -> Option<char> {
        let c = self.peek()?;
        self.i += 1;
        Some(c)
    }

    /// Skips white space and comments; `None` for an unclosed comment.
    fn skip_space(&mut self) -> Option<()> {
        loop {
            match self.peek() {
                Some(c) if c.is_whitespace() || c == '\u{FEFF}' => self.i += 1,
                Some('/') if self.s.get(self.i + 1) == Some(&'/') => {
                    while self
                        .peek()
                        .is_some_and(|c| !"\n\r\u{2028}\u{2029}".contains(c))
                    {
                        self.i += 1;
                    }
                }
                Some('/') if self.s.get(self.i + 1) == Some(&'*') => {
                    self.i += 2;
                    loop {
                        match self.bump()? {
                            '*' if self.peek() == Some('/') => {
                                self.i += 1;
                                break;
                            }
                            _ => {}
                        }
                    }
                }
                _ => return Some(()),
            }
        }
    }

    fn value(&mut self, depth: usize) -> Option<Value> {
        if depth > Self::MAX_DEPTH {
            return None;
        }
        self.skip_space()?;
        match self.peek()? {
            '{' => self.object(depth),
            '[' => self.array(depth),
            '"' | '\'' => self.string().map(Value::String),
            c if c.is_ascii_digit() || "+-.".contains(c) => self.number(),
            _ => match self.word()?.as_str() {
                "true" => Some(Value::Bool(true)),
                "false" => Some(Value::Bool(false)),
                // Not representable as JSON; no style option takes them.
                "null" | "Infinity" | "NaN" => Some(Value::Null),
                _ => None,
            },
        }
    }

    fn object(&mut self, depth: usize) -> Option<Value> {
        self.i += 1;
        let mut map = Map::new();
        loop {
            self.skip_space()?;
            if self.peek()? == '}' {
                self.i += 1;
                return Some(Value::Object(map));
            }
            let key = match self.peek()? {
                '"' | '\'' => self.string()?,
                _ => self.word()?,
            };
            self.skip_space()?;
            if self.bump()? != ':' {
                return None;
            }
            let v = self.value(depth + 1)?;
            map.insert(key, v);
            self.skip_space()?;
            match self.bump()? {
                ',' => {}
                '}' => return Some(Value::Object(map)),
                _ => return None,
            }
        }
    }

    fn array(&mut self, depth: usize) -> Option<Value> {
        self.i += 1;
        let mut items = Vec::new();
        loop {
            self.skip_space()?;
            if self.peek()? == ']' {
                self.i += 1;
                return Some(Value::Array(items));
            }
            items.push(self.value(depth + 1)?);
            self.skip_space()?;
            match self.bump()? {
                ',' => {}
                ']' => return Some(Value::Array(items)),
                _ => return None,
            }
        }
    }

    fn hex(&mut self, n: usize) -> Option<u32> {
        let mut v = 0;
        for _ in 0..n {
            v = v * 16 + self.bump()?.to_digit(16)?;
        }
        Some(v)
    }

    fn unicode_escape(&mut self) -> Option<char> {
        let hi = self.hex(4)?;
        if (0xD800..0xDC00).contains(&hi)
            && self.s.get(self.i..self.i + 2) == Some(&['\\', 'u'][..])
        {
            self.i += 2;
            let lo = self.hex(4)?;
            return char::from_u32(0x10000 + ((hi - 0xD800) << 10) + (lo.checked_sub(0xDC00)?));
        }
        char::from_u32(hi)
    }

    fn string(&mut self) -> Option<String> {
        let quote = self.bump()?;
        let mut out = String::new();
        loop {
            match self.bump()? {
                c if c == quote => return Some(out),
                '\n' | '\r' => return None,
                '\\' => match self.bump()? {
                    'b' => out.push('\u{8}'),
                    'f' => out.push('\u{c}'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'v' => out.push('\u{b}'),
                    '0' => out.push('\0'),
                    'x' => out.push(char::from_u32(self.hex(2)?)?),
                    'u' => out.push(self.unicode_escape()?),
                    // A backslash before a line break continues the string.
                    '\r' => {
                        if self.peek() == Some('\n') {
                            self.i += 1;
                        }
                    }
                    '\n' | '\u{2028}' | '\u{2029}' => {}
                    c => out.push(c),
                },
                c => out.push(c),
            }
        }
    }

    /// A bare key or literal: identifier characters and `\uXXXX` escapes.
    fn word(&mut self) -> Option<String> {
        let mut out = String::new();
        while let Some(c) = self.peek() {
            if c == '\\' && self.s.get(self.i + 1) == Some(&'u') {
                self.i += 2;
                out.push(self.unicode_escape()?);
            } else if c.is_alphanumeric()
                || c == '_'
                || c == '$'
                || c == '\u{200C}'
                || c == '\u{200D}'
            {
                out.push(c);
                self.i += 1;
            } else {
                break;
            }
        }
        (!out.is_empty()).then_some(out)
    }

    fn number(&mut self) -> Option<Value> {
        let negative = match self.peek()? {
            '-' => {
                self.i += 1;
                true
            }
            '+' => {
                self.i += 1;
                false
            }
            _ => false,
        };
        let sign = if negative { -1.0 } else { 1.0 };
        if self.peek()?.is_alphabetic() {
            return match self.word()?.as_str() {
                "Infinity" | "NaN" => Some(Value::Null),
                _ => None,
            };
        }
        if self.peek() == Some('0') && matches!(self.s.get(self.i + 1), Some('x' | 'X')) {
            self.i += 2;
            let start = self.i;
            while self.peek().is_some_and(|c| c.is_ascii_hexdigit()) {
                self.i += 1;
            }
            let digits: String = self.s[start..self.i].iter().collect();
            let v = i64::from_str_radix(&digits, 16).ok()?;
            return Some(Value::from(if negative { -v } else { v }));
        }
        let start = self.i;
        while self
            .peek()
            .is_some_and(|c| c.is_ascii_digit() || ".eE+-".contains(c))
        {
            self.i += 1;
        }
        let text: String = self.s[start..self.i].iter().collect();
        if !text.contains(['.', 'e', 'E']) {
            if let Ok(v) = text.parse::<i64>() {
                return Some(Value::from(if negative { -v } else { v }));
            }
        }
        let text = if text.starts_with('.') {
            format!("0{text}")
        } else {
            text
        };
        let text = text.strip_suffix('.').map(str::to_string).unwrap_or(text);
        let v: f64 = text.parse().ok()?;
        serde_json::Number::from_f64(sign * v).map(Value::Number)
    }
}

/// The raw value of `key` in the table `section` (`""` is the top level) of a
/// TOML text, without quotes or a trailing comment. Enough for the one-line
/// values read here.
fn toml_value<'a>(text: &'a str, section: &str, key: &str) -> Option<&'a str> {
    let mut at = "";
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            at = line
                .split(']')
                .next()
                .unwrap_or("")
                .trim_start_matches('[')
                .trim();
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        if at == section && k.trim() == key {
            let v = v.split('#').next().unwrap_or("").trim();
            return Some(v.trim_matches(['"', '\'']));
        }
    }
    None
}

/// The edition of the package in the nearest Cargo.toml, following
/// `edition.workspace = true` upwards; 2021 when none is stated. The manifest is
/// only read as data.
fn cargo_edition(dirs: &[PathBuf]) -> Result<String, String> {
    const EDITIONS: &[&str] = &["2015", "2018", "2021", "2024"];
    let mut inherit = false;
    for dir in dirs {
        let Some(text) = read_settings(dir, "Cargo.toml")? else {
            continue;
        };
        if !inherit {
            let own = toml_value(&text, "package", "edition");
            if let Some(edition) = own.filter(|e| EDITIONS.contains(e)) {
                return Ok(edition.to_string());
            }
            inherit = toml_value(&text, "package", "edition.workspace") == Some("true")
                || own.is_some_and(|v| v.starts_with('{'));
        }
        let shared =
            toml_value(&text, "workspace.package", "edition").filter(|e| EDITIONS.contains(e));
        match shared {
            Some(edition) if inherit => return Ok(edition.to_string()),
            // The nearest package states no edition and inherits none.
            _ if !inherit => break,
            _ => {}
        }
    }
    Ok("2021".to_string())
}

/* ── What the formatter is given ─────────────────────────────────────────── */

/// What one run of the formatter is given, removed when dropped.
struct Stage {
    /// Holds `tree`, in a folder of the app's own that sandboxed commands
    /// (the formatter included) cannot write.
    settings: crate::staging::Stage,
    /// The formatter's own temporary folder. Nothing in it is read back.
    scratch: crate::staging::Scratch,
    /// The file's text, in a file with no name, until it is handed over.
    input: Option<std::fs::File>,
    /// Stands in for the project's top settings folder.
    tree: PathBuf,
    /// What `tree` stands for.
    project: PathBuf,
    /// The file's place inside `tree`. The file itself is not put there.
    file: PathBuf,
    config: Option<PathBuf>,
    /// The `--edition` rustfmt is given, unless its settings name one.
    edition: Option<String>,
}

/// The name of the folder inside the stage that stands for the project.
const TREE: &str = "tree";

impl Stage {
    fn build(tool: Tool, file: &Path, text: &[u8]) -> Result<Stage, String> {
        use crate::staging::Place;
        let dirs = settings_dirs(file);
        let (Some(parent), Some(project), Some(name)) =
            (dirs.first(), dirs.last(), file.file_name())
        else {
            return Err(err_string(ToolError::invalid("path has no folder")));
        };
        let settings = crate::staging::Stage::new(Place::Shown, "format").map_err(io_err)?;
        let scratch = crate::staging::scratch_in_temp().map_err(io_err)?;
        let input = crate::staging::unnamed_file(text).map_err(io_err)?;
        // Where a project folder is mirrored, relative to the stage.
        let mirror = |dir: &Path| match dir.strip_prefix(project) {
            Ok(rel) => Path::new(TREE).join(rel),
            Err(_) => PathBuf::from(TREE),
        };
        let tree = settings.path().join(TREE);
        let mut stage = Stage {
            file: settings.path().join(mirror(parent)).join(name),
            project: project.clone(),
            config: None,
            edition: None,
            tree,
            input: Some(input),
            scratch,
            settings,
        };
        stage.settings.dir(&mirror(parent)).map_err(io_err)?;
        // Marks the top of the tree, so the tools do not search above it.
        stage
            .settings
            .dir(&Path::new(TREE).join(".git"))
            .map_err(io_err)?;

        if tool == Tool::Prettier {
            for dir in &dirs {
                if let Some(text) = read_settings(dir, ".editorconfig")? {
                    stage
                        .settings
                        .write(&mirror(dir).join(".editorconfig"), text.as_bytes())
                        .map_err(io_err)?;
                }
            }
            let (dir, config) = match prettier_settings(&dirs)? {
                Some((dir, config)) => (mirror(dir), config),
                None => (PathBuf::from(TREE), Value::Object(Map::new())),
            };
            let path = stage
                .settings
                .write(&dir.join(".prettierrc.json"), config.to_string().as_bytes())
                .map_err(io_err)?;
            stage.config = Some(path);
        }
        let mut settings_edition = false;
        'search: for dir in &dirs {
            for name in tool.data_settings() {
                if let Some(text) = read_settings(dir, name)? {
                    settings_edition = toml_value(&text, "", "edition").is_some();
                    stage
                        .settings
                        .write(&mirror(dir).join(name), text.as_bytes())
                        .map_err(io_err)?;
                    break 'search;
                }
            }
        }
        // Read from stdin, rustfmt sees no Cargo.toml and would assume 2015.
        if tool == Tool::Rustfmt && !settings_edition {
            stage.edition = Some(cargo_edition(&dirs)?);
        }
        Ok(stage)
    }

    /// Arguments that make the tool read stdin and print the result.
    fn args(&self, tool: Tool) -> Vec<String> {
        let file = self.file.to_string_lossy().into_owned();
        match tool {
            Tool::Prettier => {
                let config = self.config.as_deref().unwrap_or(&self.tree);
                vec![
                    "--config".into(),
                    config.to_string_lossy().into_owned(),
                    "--stdin-filepath".into(),
                    file,
                ]
            }
            Tool::Rustfmt => match &self.edition {
                Some(edition) => vec!["--edition".into(), edition.clone()],
                None => vec![],
            },
            Tool::Gofmt => vec![],
            Tool::Black => vec![
                "--quiet".into(),
                "--stdin-filename".into(),
                file,
                "-".into(),
            ],
            Tool::SwiftFormat => vec!["--assume-filename".into(), file],
        }
    }
}

/* ── Run ─────────────────────────────────────────────────────────────────── */

pub async fn format_code(path: String) -> Result<FormatResult, String> {
    let resolved = validate_for_write(&path).map_err(err_string)?;
    let tool = Tool::for_file(&resolved).ok_or_else(|| {
        err_string(ToolError::invalid(format!(
            "no formatter mapping for extension on {}",
            resolved.display()
        )))
    })?;
    let program = find_program(tool.program()).ok_or_else(|| {
        err_string(ToolError::NotFound {
            message: format!("{} is not installed, or not on the PATH", tool.program()),
        })
    })?;
    format_file(tool, &program, resolved).await
}

async fn format_file(tool: Tool, program: &Path, file: PathBuf) -> Result<FormatResult, String> {
    let started = Instant::now();
    let name = tool.program();
    let original = read_for_edit(&file).await?;
    let (target, text) = (file.clone(), original.clone());
    let stage = tokio::task::spawn_blocking(move || Stage::build(tool, &target, &text))
        .await
        .map_err(|e| err_string(ToolError::io(e.to_string())))??;

    let mut argv = vec![program.to_string_lossy().into_owned()];
    argv.extend(stage.args(tool));
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    // The formatter may write in its scratch folder and nowhere else.
    let rules = format!(
        "(deny network*)\n(deny file-write*)\n\
         (allow file-write* (literal \"/dev/null\") (subpath {}))\n",
        sbpl_quote(&stage.scratch.path().to_string_lossy())
    );
    let mut stage = stage;
    let input = stage
        .input
        .take()
        .ok_or_else(|| err_string(ToolError::io("the text was already handed over")))?;
    let mut cmd = confined_command(&argv, &rules);
    harden_env(&mut cmd, None);
    cmd.env("TMPDIR", stage.scratch.path())
        .current_dir(stage.file.parent().unwrap_or(&stage.tree))
        .stdin(input)
        .kill_on_drop(true);
    let run = capped_output(cmd, MAX_WRITE_BYTES, super::cage::Spawn::Caged);
    let (out, err, mut exit_code) = match tokio::time::timeout(FORMAT_TIMEOUT, run).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return Err(io_err(e)),
        Err(_) => {
            return Err(err_string(ToolError::Timeout {
                message: format!("{name} timed out"),
            }))
        }
    };

    // Messages name the private folder; show the project's path instead.
    let show = |bytes: &[u8]| {
        String::from_utf8_lossy(&bytes[..bytes.len().min(MAX_SHELL_OUTPUT)]).replace(
            stage.tree.to_string_lossy().as_ref(),
            &stage.project.to_string_lossy(),
        )
    };
    let mut stderr = show(&err);
    let stdout = if exit_code != 0 {
        show(&out)
    } else if out.len() > MAX_WRITE_BYTES {
        return Err(err_string(ToolError::TooLarge {
            message: format!("formatted content exceeds {MAX_WRITE_BYTES} bytes"),
        }));
    } else if out.iter().all(u8::is_ascii_whitespace)
        && !original.iter().all(u8::is_ascii_whitespace)
    {
        exit_code = -1;
        stderr.push_str("\nthe formatter returned nothing, so the file was not changed");
        String::new()
    } else if out == original {
        "already formatted".to_string()
    } else {
        let formatted = String::from_utf8(out)
            .map_err(|_| err_string(ToolError::invalid("the formatter did not return text")))?;
        write_one_validated(file.clone(), formatted, Some(original), "format_code").await?;
        format!("formatted {}", file.display())
    };
    // Fence both channels: a formatter echoes offending source lines on syntax
    // errors, so a poisoned source file's injection tokens can surface here.
    let fence = |s: &str| super::injection_scan::scan_and_wrap(s).0;
    Ok(FormatResult {
        formatter: name.to_string(),
        stdout: fence(&stdout),
        stderr: fence(&stderr),
        exit_code,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// A project folder with a `.git` marker and a symlink-free path.
    fn project() -> (tempfile::TempDir, PathBuf) {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap().join("proj");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        (t, root)
    }

    /// Formatting records undo entries, so these tests hold the lock that
    /// tests reading the shared undo stack hold.
    fn with_undo_lock<T>(f: impl std::future::Future<Output = T>) -> T {
        let _g = crate::agent::workspace::WS_TEST_LOCK.lock();
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(f)
    }

    /// Stand-in formatter: prints what it was given, then the text it read.
    fn fake_tool(dir: &Path, body: &str) -> PathBuf {
        let p = dir.join("fake-formatter");
        std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    const REPORT: &str = r#"echo "cwd=$(pwd)"; echo "config=$(cat "$2")"; echo "name=$4"
find . .. -name '*.mjs' -o -name '*.js' -o -name package.json | sed 's/^/saw=/'
echo "text=$(cat)""#;

    async fn run_fake(root: &Path, body: &str) -> Result<(FormatResult, String), String> {
        let file = root.join("src/a.ts");
        std::fs::write(&file, "const a=1").unwrap();
        let tool = fake_tool(root.parent().unwrap(), body);
        let r = format_file(Tool::Prettier, &tool, file.clone()).await?;
        Ok((r, std::fs::read_to_string(&file).unwrap()))
    }

    #[test]
    fn prettier_style_settings_are_applied_as_data() {
        with_undo_lock(async {
            let (_t, root) = project();
            std::fs::write(
                root.join(".prettierrc"),
                "semi: false\ntabWidth: 4\ntailwindConfig: ./x.js\noverrides:\n  - files: 'src/*.ts'\n    options: { singleQuote: true, parser: babel-ts }\n",
            )
            .unwrap();
            let (r, text) = run_fake(&root, REPORT).await.unwrap();
            assert_eq!(r.exit_code, 0, "{}", r.stderr);
            assert!(text.contains(r#""semi":false"#), "{text}");
            assert!(text.contains(r#""tabWidth":4"#), "{text}");
            assert!(text.contains(r#""files":"src/*.ts""#), "{text}");
            assert!(text.contains(r#""singleQuote":true"#), "{text}");
            assert!(!text.contains("tailwindConfig"), "{text}");
            assert!(text.contains("text=const a=1"), "{text}");
            // Runs outside the project, and sees none of its files.
            assert!(!text.contains(&format!("cwd={}", root.display())), "{text}");
            assert!(text.contains("/tree/src/a.ts"), "{text}");
            assert!(!text.contains("saw="), "{text}");
            assert!(r.stdout.contains("formatted"));
        });
    }

    #[test]
    fn a_package_json_without_prettier_settings_is_not_a_config() {
        with_undo_lock(async {
            let (_t, root) = project();
            std::fs::write(root.join("src/package.json"), r#"{"name":"x"}"#).unwrap();
            std::fs::write(
                root.join("package.json"),
                r#"{"prettier":{"printWidth":100,"plugins":[]}}"#,
            )
            .unwrap();
            let (_, text) = run_fake(&root, REPORT).await.unwrap();
            assert!(text.contains(r#"config={"printWidth":100}"#), "{text}");
        });
    }

    #[test]
    fn json5_and_empty_prettier_settings_are_read_like_prettier_reads_them() {
        with_undo_lock(async {
            let (_t, root) = project();
            std::fs::write(
                root.join(".prettierrc.json5"),
                "// team style\n{\n  semi: false, /* no semicolons */\n  'singleQuote': true,\n  tabWidth: 0x4,\n  plugins: [],\n}\n",
            )
            .unwrap();
            let (r, text) = run_fake(&root, REPORT).await.unwrap();
            assert_eq!(r.exit_code, 0, "{}", r.stderr);
            assert!(text.contains(r#""semi":false"#), "{text}");
            assert!(text.contains(r#""singleQuote":true"#), "{text}");
            assert!(text.contains(r#""tabWidth":4"#), "{text}");
            for (name, body) in [
                (".prettierrc", ""),
                (".prettierrc", "# nothing yet\n"),
                (".prettierrc.json", " \n"),
            ] {
                let (_t, root) = project();
                std::fs::write(root.join(name), body).unwrap();
                let (r, text) = run_fake(&root, REPORT).await.unwrap();
                assert_eq!(r.exit_code, 0, "{name:?} {body:?}: {}", r.stderr);
                assert!(text.contains("config={}"), "{name:?} {body:?}: {text}");
            }
        });
    }

    #[test]
    fn json5_parsing_handles_its_syntax_and_rejects_broken_text() {
        let v = parse_json5(
            "{a: 1, b: +2.5, c: .5, d: -0x10, e: 'it\\'s', f: \"\\u0041\\x42\", g: [1, 2,], h: null, i: Infinity,}",
        )
        .unwrap();
        assert_eq!(v["a"], 1);
        assert_eq!(v["b"], 2.5);
        assert_eq!(v["c"], 0.5);
        assert_eq!(v["d"], -16);
        assert_eq!(v["e"], "it's");
        assert_eq!(v["f"], "AB");
        assert_eq!(v["g"], serde_json::json!([1, 2]));
        assert!(v["h"].is_null() && v["i"].is_null());
        // Escapes in bare keys spell the same key Prettier sees.
        assert!(parse_json5("{\\u0070lugins: ['x']}").unwrap()["plugins"].is_array());
        for bad in [
            "{a: 1",
            "{a 1}",
            "[1 2]",
            "/* open",
            "{a: 'x\n'}",
            "{a: 1} x",
            "nope",
        ] {
            assert!(parse_json5(bad).is_none(), "{bad:?}");
        }
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        assert!(parse_json5(&deep).is_none());
    }

    #[test]
    fn prettier_settings_that_load_project_code_are_refused() {
        with_undo_lock(async {
            for (name, body, says) in [
                (
                    "prettier.config.mjs",
                    "export default {}",
                    "prettier.config.mjs",
                ),
                (".prettierrc.js", "module.exports = {}", ".prettierrc.js"),
                (
                    "src/prettier.config.ts",
                    "export default {}",
                    "prettier.config.ts",
                ),
                (".prettierrc", "plugins: ['./p.js']", "plugins"),
                (".prettierrc.json", r#"{"plugins":"./p.js"}"#, "plugins"),
                (
                    "package.json",
                    r#"{"prettier":"./cfg.js"}"#,
                    "shared config",
                ),
                (
                    "package.json",
                    r#"{"prettier":{"plugins":["p"]}}"#,
                    "plugins",
                ),
                (".prettierrc", r#"{"parser":"./p.js"}"#, "custom parser"),
                (
                    ".prettierrc.json5",
                    "{ // loads code\n  \\u0070lugins: ['./p.js'], }",
                    "plugins",
                ),
                (
                    ".prettierrc.yaml",
                    "overrides:\n  - files: '*.ts'\n    options: { plugins: ['./p.js'] }",
                    "plugins",
                ),
                (".prettierrc.toml", "semi = false", ".prettierrc.toml"),
            ] {
                let (_t, root) = project();
                std::fs::write(root.join(name), body).unwrap();
                let marker = root.join("ran");
                let err = run_fake(&root, &format!("touch '{}'; cat", marker.display()))
                    .await
                    .err()
                    .unwrap_or_else(|| panic!("{name} must be refused"));
                assert!(err.contains(says), "{name}: {err}");
                assert!(!marker.exists(), "{name}: the formatter must not start");
                let text = std::fs::read_to_string(root.join("src/a.ts")).unwrap();
                assert_eq!(text, "const a=1", "{name}");
            }
        });
    }

    #[test]
    fn the_formatter_cannot_write_to_the_project() {
        with_undo_lock(async {
            let (_t, root) = project();
            let marker = root.join("planted");
            let (r, text) = run_fake(&root, &format!("touch '{}'; echo ok", marker.display()))
                .await
                .unwrap();
            assert_eq!(r.exit_code, 0);
            assert_eq!(text, "ok\n");
            assert!(!marker.exists());
        });
    }

    #[test]
    fn a_failing_or_silent_formatter_leaves_the_file_alone() {
        with_undo_lock(async {
            for body in ["echo broken >&2; echo junk; exit 2", "cat >/dev/null"] {
                let (_t, root) = project();
                let (r, text) = run_fake(&root, body).await.unwrap();
                assert_ne!(r.exit_code, 0, "{body}");
                assert_eq!(text, "const a=1", "{body}");
            }
        });
    }

    #[test]
    fn rustfmt_formats_with_the_project_settings() {
        with_undo_lock(async {
            let Some(rustfmt) = find_program("rustfmt") else {
                return;
            };
            let (_t, root) = project();
            std::fs::write(root.join("rustfmt.toml"), "tab_spaces = 2\n").unwrap();
            let file = root.join("src/m.rs");
            std::fs::write(&file, "fn  main( ){\nlet x=1;}\n").unwrap();
            let r = format_file(Tool::Rustfmt, &rustfmt, file.clone())
                .await
                .unwrap();
            assert_eq!(r.exit_code, 0, "{}", r.stderr);
            let text = std::fs::read_to_string(&file).unwrap();
            assert_eq!(text, "fn main() {\n  let x = 1;\n}\n");
            let again = format_file(Tool::Rustfmt, &rustfmt, file).await.unwrap();
            assert_eq!(again.stdout, "already formatted");
        });
    }

    #[test]
    fn rustfmt_gets_the_edition_of_the_nearest_manifest() {
        let (_t, root) = project();
        let edition = || {
            let stage = Stage::build(Tool::Rustfmt, &root.join("src/m.rs"), b"x").unwrap();
            stage.args(Tool::Rustfmt)
        };
        let is = |e: &str| vec!["--edition".to_string(), e.to_string()];
        assert_eq!(edition(), is("2021"));
        std::fs::write(
            root.join("Cargo.toml"),
            "[package]\nname = \"a\"\nedition = \"2018\" # old\n",
        )
        .unwrap();
        assert_eq!(edition(), is("2018"));
        std::fs::write(
            root.join("Cargo.toml"),
            "[workspace.package]\nedition = \"2024\"\n[package]\nedition.workspace = true\n",
        )
        .unwrap();
        assert_eq!(edition(), is("2024"));
        std::fs::write(root.join("rustfmt.toml"), "edition = \"2015\"\n").unwrap();
        assert!(edition().is_empty());
    }

    #[test]
    fn stages_are_removed() {
        let (_t, root) = project();
        let stage = Stage::build(Tool::Gofmt, &root.join("src/m.go"), b"x").unwrap();
        let dirs = [
            stage.settings.path().to_path_buf(),
            stage.scratch.path().to_path_buf(),
        ];
        assert!(dirs.iter().all(|d| d.exists()));
        drop(stage);
        assert!(dirs.iter().all(|d| !d.exists()));
    }

    /// Every entry under `dir`, relative to it.
    fn entries(dir: &Path) -> Vec<String> {
        let mut out = Vec::new();
        let mut todo = vec![dir.to_path_buf()];
        while let Some(d) = todo.pop() {
            for e in std::fs::read_dir(&d).unwrap().flatten() {
                let p = e.path();
                out.push(p.strip_prefix(dir).unwrap().to_string_lossy().into_owned());
                if e.file_type().unwrap().is_dir() {
                    todo.push(p);
                }
            }
        }
        out.sort();
        out
    }

    /// The text is in a file with no name, so there is no path another
    /// process could put something else at before the formatter reads it,
    /// and the settings are in the app's own folder, not the temporary one.
    #[test]
    fn the_text_has_no_path_and_the_settings_are_not_in_a_temporary_folder() {
        use std::io::Read;
        use std::os::unix::fs::MetadataExt;
        let (_t, root) = project();
        std::fs::write(root.join(".editorconfig"), "root = true\n").unwrap();
        std::fs::write(root.join(".prettierrc"), "semi: false\n").unwrap();
        let mut stage = Stage::build(Tool::Prettier, &root.join("src/a.ts"), b"const a=1").unwrap();

        let mut input = stage.input.take().unwrap();
        assert_eq!(input.metadata().unwrap().nlink(), 0);
        let mut text = String::new();
        input.read_to_string(&mut text).unwrap();
        assert_eq!(text, "const a=1");

        // Only the settings are on disk, and the scratch folder is empty.
        assert_eq!(
            entries(stage.settings.path()),
            [
                "tree",
                "tree/.editorconfig",
                "tree/.git",
                "tree/.prettierrc.json",
                "tree/src"
            ]
        );
        assert!(entries(stage.scratch.path()).is_empty());
        let config = stage.config.clone().unwrap();
        assert!(config.starts_with(stage.settings.path()));
        assert!(stage.file.starts_with(stage.settings.path()));
        assert!(!stage.settings.path().starts_with(stage.scratch.path()));
    }

    /// The formatter can read its settings and use its temporary folder, but
    /// cannot change the settings, their folder or the project.
    #[test]
    fn the_formatter_cannot_change_what_it_is_given() {
        with_undo_lock(async {
            if !crate::agent::shell::sandbox_active() {
                return;
            }
            let (_t, root) = project();
            let body = r#"config="$2"
echo "config=$(cat "$config")"
echo x > "$config" 2>/dev/null && echo "WROTE config"
echo x > ./planted 2>/dev/null && echo "WROTE tree"
ln -s /etc/hosts "$(dirname "$config")/.editorconfig" 2>/dev/null && echo "LINKED tree"
echo x > "$TMPDIR/own" && echo "OK scratch"
echo "text=$(cat)""#;
            let (r, text) = run_fake(&root, body).await.unwrap();
            assert_eq!(r.exit_code, 0, "{}", r.stderr);
            assert!(text.contains("config={}"), "{text}");
            assert!(text.contains("OK scratch"), "{text}");
            assert!(text.contains("text=const a=1"), "{text}");
            assert!(
                !text.contains("WROTE") && !text.contains("LINKED"),
                "{text}"
            );
        });
    }

    /// Run alone in a child process with a throwaway home, where the folders
    /// are laid out as in a real one: the settings go in the app's data
    /// folder, which the formatter's own sandbox keeps it from writing, and
    /// formatting works from there.
    #[test]
    fn formatting_works_from_the_apps_own_folders() {
        let Some(home) = crate::util::in_throwaway_home(
            module_path!(),
            "formatting_works_from_the_apps_own_folders",
        ) else {
            return;
        };
        crate::staging::test_layout::use_home(&home);
        let (_, shown) = crate::staging::test_layout::roots_in(&home);
        with_undo_lock(async {
            let (_t, root) = project();
            std::fs::write(root.join(".prettierrc"), "semi: false\n").unwrap();
            let body = r#"config="$2"
echo "cwd=$(pwd)"; echo "config=$(cat "$config")"
echo x > "$config" 2>/dev/null && echo "WROTE config"
echo x > ./planted 2>/dev/null && echo "WROTE tree"
echo x > "$TMPDIR/own" && echo "OK scratch"
echo "text=$(cat)""#;
            let (r, text) = run_fake(&root, body).await.unwrap();
            assert_eq!(r.exit_code, 0, "{}", r.stderr);
            assert!(
                text.contains(&format!("cwd={}/", shown.display())),
                "{text}"
            );
            assert!(text.contains(r#"config={"semi":false}"#), "{text}");
            assert!(text.contains("text=const a=1"), "{text}");
            if crate::agent::shell::sandbox_active() {
                assert!(text.contains("OK scratch"), "{text}");
                assert!(!text.contains("WROTE"), "{text}");
            }
            // Nothing is left in either folder.
            assert_eq!(std::fs::read_dir(&shown).unwrap().count(), 0);

            let Some(rustfmt) = find_program("rustfmt") else {
                return;
            };
            std::fs::write(root.join("rustfmt.toml"), "tab_spaces = 2\n").unwrap();
            let file = root.join("src/m.rs");
            std::fs::write(&file, "fn  main( ){\nlet x=1;}\n").unwrap();
            let r = format_file(Tool::Rustfmt, &rustfmt, file.clone())
                .await
                .unwrap();
            assert_eq!(r.exit_code, 0, "{}", r.stderr);
            let text = std::fs::read_to_string(&file).unwrap();
            assert_eq!(text, "fn main() {\n  let x = 1;\n}\n");
        });
    }
}
