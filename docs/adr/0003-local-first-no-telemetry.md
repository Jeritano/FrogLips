# 0003: Local-only, no telemetry

- Status: accepted
- Date: 2026-05-26 (list of outbound connections and the redaction note updated for 0.14.38)
- Deciders: @Jeritano

## Context

Local-LLM users are explicitly opting out of cloud chat. Shipping
analytics, crash telemetry, or usage metrics — even anonymized — runs
counter to the value proposition.

Tradeoffs:

- No telemetry → no usage data → product decisions made on user
  reports + intuition. Slower learning loop.
- Crash reports stay local (`~/.local-llm-app/crash.log`). Users must
  attach manually to bug reports via Diagnostics → Export diagnostics
  bundle.

## Decision

Zero outbound telemetry. Crashes, diagnostics, audit log all stay
on-disk in the user's home directory. Diagnostics bundle export is a
user-initiated action with redaction: the logs go through
`redact::redact_text`, which masks API keys and tokens that match known
patterns, and the settings part keeps only non-sensitive settings. The
masking is pattern-based, so the bundle should be reviewed before it is
shared.

The app's outbound network traffic is limited to:

1. Model downloads, and the model and tool catalogs and searches the user
   opens or a chosen backend needs (Hugging Face, ModelScope, Ollama's
   library, OpenRouter, the MCP registries the Skills & Tools hub browses). The
   app's Rust side fetches the catalogs and the images they show; the
   webview itself only talks to this Mac.
2. Chat and other model requests to a backend the user picks that runs
   elsewhere: Ollama Cloud models, OpenRouter, or a custom backend on
   another machine or service (MLX, Native and other Ollama models run on
   this Mac).
3. The agent's web, API, browser and MCP tools and the commands and code it
   runs, and the MCP servers the user adds: a local server makes whatever
   connections its own code makes (one started through `npx` or `uvx` can
   download its package when it starts), and a remote server is reached
   over the network, with its sign-in.
4. The chat connectors the user turns on (Telegram, Discord, Slack,
   Matrix, Mattermost, email), which stay connected while on.
5. Update checks that fetch `latest.json` from
   `github.com/Jeritano/FrogLips/releases/latest/download/`, in the
   background unless switched off in Settings and whenever the user checks,
   and the download of an update the user installs.
6. Dictation on a Mac that cannot recognise speech by itself, whose audio
   macOS sends to Apple's speech service.

No analytics SDK, and no usage data, metrics or crash reports are sent.
SECURITY.md lists which of these connections go through the proxy set in
the Privacy & safety panel.

## Consequences

**+** Trust positioning. Matches the user's mental model of "this is
my local AI". Compatible with regulated-industry users (legal,
medical, security).

**−** No data for product-decision feedback loop. Bug repro requires
explicit user effort. No way to know which models are popular, which
features get used.

**Re-evaluate**: never on involuntary telemetry. Possibly on
explicitly-opt-in survey data, but the bar is very high.
