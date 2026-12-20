//! `format_code`: run the user's installed formatter on one file.
//!
//! The formatter never works inside the project. It gets the file's text on
//! stdin, in a private folder that mirrors where the file sits and holds only
//! settings copied from the project as data. Prettier can load a JavaScript
//! config or plugins named by a config; such a project is refused with a message
//! that names the setting, because formatting a file must not run project code.
//! The result is written back like any other edit, with an undo snapshot.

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
            let parsed = serde_json::from_str::<Value>(&text)
                .ok()
                .or_else(|| serde_yaml::from_str::<Value>(&text).ok());
            let config = if name.starts_with("package.") {
                // Only a `prettier` key makes a package file a config.
                match parsed.as_ref().and_then(|p| p.get("prettier")) {
                    Some(config) => config.clone(),
                    None => continue,
                }
            } else {
                parsed.unwrap_or(Value::Null)
            };
            return Ok(Some((dir, data_only_prettier(&config, name)?)));
        }
    }
    Ok(None)
}

/* ── Private folder ──────────────────────────────────────────────────────── */

/// A private folder the formatter runs in, deleted when dropped.
struct Stage {
    root: PathBuf,
    /// Stands in for the project's top settings folder.
    tree: PathBuf,
    /// What `tree` stands for.
    project: PathBuf,
    /// The file's place inside `tree`. The file itself is not put there.
    file: PathBuf,
    config: Option<PathBuf>,
}

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

impl Stage {
    fn build(tool: Tool, file: &Path, text: &[u8]) -> Result<Stage, String> {
        use std::os::unix::fs::DirBuilderExt;
        let dirs = settings_dirs(file);
        let (Some(parent), Some(project), Some(name)) =
            (dirs.first(), dirs.last(), file.file_name())
        else {
            return Err(err_string(ToolError::invalid("path has no folder")));
        };
        let mut id = [0u8; 16];
        getrandom::getrandom(&mut id).map_err(|e| err_string(ToolError::io(e.to_string())))?;
        let id: String = id.iter().map(|b| format!("{b:02x}")).collect();
        let root = std::fs::canonicalize(std::env::temp_dir())
            .map_err(io_err)?
            .join(format!("froglips-format-{id}"));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&root)
            .map_err(io_err)?;
        let tree = root.join("tree");
        let mirror = |dir: &Path| match dir.strip_prefix(project) {
            Ok(rel) => tree.join(rel),
            Err(_) => tree.clone(),
        };
        let mut stage = Stage {
            file: mirror(parent).join(name),
            project: project.clone(),
            config: None,
            tree: tree.clone(),
            root,
        };
        std::fs::create_dir_all(mirror(parent)).map_err(io_err)?;
        // Marks the top of the tree, so the tools do not search above it.
        std::fs::create_dir(tree.join(".git")).map_err(io_err)?;
        std::fs::write(stage.input(), text).map_err(io_err)?;

        if tool == Tool::Prettier {
            for dir in &dirs {
                if let Some(text) = read_settings(dir, ".editorconfig")? {
                    std::fs::write(mirror(dir).join(".editorconfig"), text).map_err(io_err)?;
                }
            }
            let (dir, config) = match prettier_settings(&dirs)? {
                Some((dir, config)) => (mirror(dir), config),
                None => (tree.clone(), Value::Object(Map::new())),
            };
            let path = dir.join(".prettierrc.json");
            std::fs::write(&path, config.to_string()).map_err(io_err)?;
            stage.config = Some(path);
        }
        'search: for dir in &dirs {
            for name in tool.data_settings() {
                if let Some(text) = read_settings(dir, name)? {
                    std::fs::write(mirror(dir).join(name), text).map_err(io_err)?;
                    break 'search;
                }
            }
        }
        Ok(stage)
    }

    fn input(&self) -> PathBuf {
        self.root.join("input")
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
            Tool::Rustfmt | Tool::Gofmt => vec![],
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
    let rules = format!(
        "(deny network*)\n(deny file-write*)\n\
         (allow file-write* (literal \"/dev/null\") (subpath {}))\n",
        sbpl_quote(&stage.root.to_string_lossy())
    );
    let mut cmd = confined_command(&argv, &rules);
    harden_env(&mut cmd, None);
    cmd.env("TMPDIR", &stage.root)
        .current_dir(stage.file.parent().unwrap_or(&stage.tree))
        .stdin(std::fs::File::open(stage.input()).map_err(io_err)?)
        .kill_on_drop(true);
    let run = capped_output(cmd, MAX_WRITE_BYTES, true);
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

    #[tokio::test]
    async fn prettier_style_settings_are_applied_as_data() {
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
    }

    #[tokio::test]
    async fn a_package_json_without_prettier_settings_is_not_a_config() {
        let (_t, root) = project();
        std::fs::write(root.join("src/package.json"), r#"{"name":"x"}"#).unwrap();
        std::fs::write(
            root.join("package.json"),
            r#"{"prettier":{"printWidth":100,"plugins":[]}}"#,
        )
        .unwrap();
        let (_, text) = run_fake(&root, REPORT).await.unwrap();
        assert!(text.contains(r#"config={"printWidth":100}"#), "{text}");
    }

    #[tokio::test]
    async fn prettier_settings_that_load_project_code_are_refused() {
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
    }

    #[tokio::test]
    async fn the_formatter_cannot_write_to_the_project() {
        let (_t, root) = project();
        let marker = root.join("planted");
        let (r, text) = run_fake(&root, &format!("touch '{}'; echo ok", marker.display()))
            .await
            .unwrap();
        assert_eq!(r.exit_code, 0);
        assert_eq!(text, "ok\n");
        assert!(!marker.exists());
    }

    #[tokio::test]
    async fn a_failing_or_silent_formatter_leaves_the_file_alone() {
        for body in ["echo broken >&2; echo junk; exit 2", "cat >/dev/null"] {
            let (_t, root) = project();
            let (r, text) = run_fake(&root, body).await.unwrap();
            assert_ne!(r.exit_code, 0, "{body}");
            assert_eq!(text, "const a=1", "{body}");
        }
    }

    #[tokio::test]
    async fn rustfmt_formats_with_the_project_settings() {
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
    }

    #[test]
    fn stages_are_removed() {
        let (_t, root) = project();
        let stage = Stage::build(Tool::Gofmt, &root.join("src/m.go"), b"x").unwrap();
        let dir = stage.root.clone();
        assert!(dir.exists());
        drop(stage);
        assert!(!dir.exists());
    }
}
