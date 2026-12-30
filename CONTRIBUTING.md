# Contributing

Patches welcome. Keep this short — Froglips is small.

## Setup

```bash
git clone git@github.com:Jeritano/FrogLips.git
cd FrogLips
npm install
npm run tauri dev
```

You'll need Node 20.19+ (CI uses Node 22), Rust through rustup
(`rust-toolchain.toml` pins the version), and the Xcode command-line tools
(full Xcode to build the native engine, `--features native-mistralrs`).

## Before you push

```bash
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npx tsc --noEmit
```

CI runs these checks (the Rust ones with `--no-default-features`, plus
`cargo fmt --check`) on every push and pull request to main. Another CI job
runs `cargo check`, `cargo clippy` and the library tests with the features of a
release (`--features native-mistralrs,browser-automation`), and compile-checks
the `x86_64-apple-darwin` target.

Database schema changes go through the numbered `user_version` migration
ladder in `src-tauri/src/history.rs`: add a new numbered step rather than an
ad-hoc `ALTER`, and make it transactional and idempotent so fresh and existing
databases converge on the same schema.

## Style

- Rust: `cargo fmt`. Prefer explicit error types over `anyhow` in library code that's tested.
- TypeScript: no formatter enforced, but match the existing 2-space, semicolons-on style.
- **Commits: [Conventional Commits](https://www.conventionalcommits.org/)** — `feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`, etc.
- Imperative mood for commit subjects. Detail in body.
- Do not credit AI assistants in commit messages (no `Co-Authored-By` for any model / tool).

## Pull requests

- One concern per PR.
- Use the `.github/pull_request_template.md` form — required test plan + security checklist when touching `src-tauri/src/{approval,policy,agent,mcp}`.
- Include a test for any new agent tool or path-validation change.
- Add a line under `[Unreleased]` in `CHANGELOG.md` for user-facing changes.
- Update relevant docs (`docs/USER_GUIDE.md`, `docs/AGENT_LAYER.md`, `docs/adr/`, etc.) when behaviour changes. Architectural choices that constrain the codebase go in [`docs/adr/`](docs/adr/) — see the seed records for the format.

## Security issues

See [SECURITY.md](SECURITY.md) — do not file public issues for vulnerabilities.

## Release process

See [docs/RELEASE_PROCESS.md](docs/RELEASE_PROCESS.md).
