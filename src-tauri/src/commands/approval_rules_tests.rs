//! Every command an agent tool can reach either checks its own approval before
//! it does anything, or is named below with the reason it needs none. A new
//! command that does neither fails here.

/// The files whose commands act for a model.
const FILES: [(&str, &str); 2] = [
    ("commands/agent.rs", include_str!("agent.rs")),
    ("commands/mcp.rs", include_str!("mcp.rs")),
];

/// Commands that take no approval, and why.
const NO_APPROVAL: [(&str, &[&str]); 4] = [
    (
        "only reads, inside the paths the reading tools may see",
        &[
            "agent_read_file",
            "agent_read_files",
            "agent_read_pdf",
            "agent_list_dir",
            "agent_file_exists",
            "agent_search_files",
            "agent_find_definition",
            "agent_find_references",
            "agent_hash_file",
            "agent_diff_files",
            "agent_git_status",
            "agent_git_diff",
            "agent_git_log",
            "agent_git_show",
            "agent_git_branches",
            "agent_list_processes",
            "agent_cu_check_permission",
            "agent_cu_cursor_position",
            "agent_cu_input_target",
            "agent_cu_point_owners",
            "rag_search",
        ],
    ),
    (
        "says what an action would do, or reports the app's own state",
        &[
            "agent_browser_page",
            "agent_resolve_app",
            "agent_kill_target",
            "agent_resolve_open_target",
            "agent_classify_shell",
            "agent_classify_applescript",
            "agent_classify_http",
            "agent_full_access_stop",
            "agent_shell_reads_only",
            "agent_request_cover",
            "agent_sandbox_status",
            "agent_write_folders_list",
            "agent_get_workspace",
            "agent_workspace_status",
            "agent_list_undo",
            "agent_list_watches",
            "agent_poll_watch",
            "agent_audit_list",
            "agent_audit_stats",
            "agent_dashboard_summary",
            "task_status",
            "task_list",
            "policy_load",
            "rag_list_corpora",
            "rag_corpus_stale",
            "mcp_list_servers",
            "mcp_list_tools",
            "mcp_server_stderr",
            "mcp_review_tools",
            "mcp_remote_token_status",
            "mcp_registry_search",
        ],
    ),
    (
        "runs, records or stops the agent itself",
        &[
            "mint_tool_approval",
            "agent_cancel_shell",
            "agent_ask_user",
            "agent_ask_user_reply",
            "agent_ask_user_cancel",
            "agent_run_begin",
            "agent_run_end",
            "agent_run_reset",
            "agent_audit_record",
            "agent_session_metrics_record",
        ],
    ),
    (
        "called by the app's own screens; no tool offers it to a model",
        &[
            "agent_set_workspace",
            "agent_stop_cover",
            "agent_write_folders_add",
            "agent_write_folders_remove",
            "agent_audit_purge",
            "rag_ingest_folder",
            "rag_rebuild_hybrid_index",
            "rag_delete_corpus",
            "mcp_accept_tools",
            "mcp_stop_server",
            "mcp_remove_server",
        ],
    ),
];

struct Command {
    name: String,
    takes_approval: bool,
    /// Without comments, on one line.
    body: String,
}

/// The text between the bracket at `open` and its partner.
fn enclosed(text: &str, open: usize) -> &str {
    let (a, z) = if text[open..].starts_with('(') {
        ('(', ')')
    } else {
        ('{', '}')
    };
    let mut depth = 0;
    for (i, c) in text[open..].char_indices() {
        depth += i32::from(c == a) - i32::from(c == z);
        if depth == 0 {
            return &text[open + 1..open + i];
        }
    }
    panic!("no closing {z}");
}

fn commands(source: &str) -> Vec<Command> {
    let code: String = source
        .lines()
        .map(str::trim)
        .filter(|l| !l.starts_with("//"))
        .collect::<Vec<_>>()
        .join(" ");
    let mut found = Vec::new();
    for part in code.split("#[tauri::command").skip(1) {
        let at = part.find(" fn ").expect("a function follows the attribute") + 4;
        let params_at = at + part[at..].find('(').expect("parameters");
        let params = enclosed(part, params_at);
        let rest = params_at + params.len() + 2;
        let body = enclosed(part, rest + part[rest..].find('{').expect("a body"));
        found.push(Command {
            name: part[at..params_at].split('<').next().unwrap().to_string(),
            takes_approval: params.contains("approval:"),
            body: body.split_whitespace().collect::<Vec<_>>().join(" "),
        });
    }
    found
}

/// What is wrong with how a command uses its approval.
fn fault(c: &Command) -> Option<String> {
    // The three ways to use up a token, and what makes a refusal end the call.
    let checks = [
        ("verify_bound(", ")?;"),
        ("consume_remote_approval(", ")?;"),
        ("if !approval::consume_with_binding(", ") { return Err("),
    ];
    let Some((at, open, ends)) = checks
        .iter()
        .filter_map(|(open, ends)| c.body.find(open).map(|at| (at, *open, *ends)))
        .min()
    else {
        return Some("never checks its approval".into());
    };
    let call = &c.body[at + open.len() - 1..];
    let args = enclosed(call, 0);
    if !call[args.len() + 1..].starts_with(ends) {
        return Some("goes on when the approval is refused".into());
    }
    if !args.contains("&approval") {
        return Some("does not check the approval it was given".into());
    }
    // `consume_remote_approval` names its tool itself.
    if open != "consume_remote_approval(" && !args.contains(&format!("\"{}\"", c.name)) {
        return Some("checks the approval of another command".into());
    }
    // Before the check only the browser's address check may wait for anything.
    let before = &c.body[..at];
    let waits = before.matches(".await").count();
    let allowed = before
        .matches("agent::assert_public_http_url(&url).await")
        .count();
    (waits > allowed).then(|| "does something before it checks the approval".into())
}

#[test]
fn every_command_that_takes_an_approval_checks_it_first() {
    let mut checked = 0;
    let mut faults = Vec::new();
    for (file, source) in FILES {
        for c in commands(source).iter().filter(|c| c.takes_approval) {
            checked += 1;
            faults.extend(fault(c).map(|f| format!("{file}: {} {f}", c.name)));
        }
    }
    assert!(faults.is_empty(), "{}", faults.join("\n"));
    assert!(checked >= 48, "only {checked} commands were found");
}

#[test]
fn a_command_without_an_approval_is_listed_with_its_reason() {
    let mut listed: Vec<&str> = NO_APPROVAL
        .iter()
        .flat_map(|(_, names)| *names)
        .copied()
        .collect();
    let mut found: Vec<String> = FILES
        .iter()
        .flat_map(|(_, source)| commands(source))
        .filter(|c| !c.takes_approval)
        .map(|c| c.name)
        .collect();
    listed.sort_unstable();
    found.sort_unstable();
    assert_eq!(
        found, listed,
        "give a new command an approval, or list it with the reason it needs none"
    );
}

#[test]
fn the_check_finds_a_command_that_skips_its_approval() {
    let good = "#[tauri::command]\npub async fn wipe(path: String, approval: String) -> R {\n\
                // approval\n verify_bound(\"wipe\", &approval, P { path })?;\n do_it().await\n}\n";
    assert_eq!(fault(&commands(good)[0]), None);
    for (from, to, want) in [
        (
            "verify_bound(\"wipe\", &approval, P { path })?;",
            "",
            "never",
        ),
        (")?;", ");", "goes on"),
        ("&approval", "\"\"", "was given"),
        ("(\"wipe\"", "(\"other\"", "another command"),
        (" verify_bound", " do_it().await; verify_bound", "before"),
    ] {
        let bad = good.replacen(from, to, 1);
        let got = fault(&commands(&bad)[0]).unwrap_or_default();
        assert!(got.contains(want), "{want}: {got}");
    }
}
