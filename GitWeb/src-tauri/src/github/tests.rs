//! The TypeScript tests of the GitHub API (test/actions, collaborators, fork,
//! inbox, issuesAndCi, pullRequestStatus, remoteTips), against a local server
//! answering by path the way they stubbed fetch.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::client::GitHub;
use super::*;
use crate::credentials::save_secret;
use crate::credentials::tests::FakeCipher;
use crate::error::AppError;
use crate::http::tests::{serve, Seen};
use crate::msg;
use crate::remote::credential_key;
use crate::testing::TempDir;

type Answer = (u16, Option<Value>);

struct Api {
    gh: GitHub,
    seen: Arc<Mutex<Vec<Seen>>>,
    dir: TempDir,
}

impl Api {
    /// Path and query of each request, in order.
    fn urls(&self) -> Vec<String> {
        self.seen.lock().unwrap().iter().map(|s| s.path.clone()).collect()
    }

    fn calls(&self) -> Vec<String> {
        self.seen.lock().unwrap().iter().map(|s| format!("{} {}", s.method, s.path.split('?').next().unwrap())).collect()
    }

    fn bodies(&self) -> Vec<String> {
        self.seen.lock().unwrap().iter().map(|s| s.body.clone()).collect()
    }

    fn token(&self) -> Option<String> {
        crate::credentials::get_secret(&self.dir.0, &FakeCipher, &credential_key("github.com").unwrap()).unwrap()
    }
}

/// A github.com sign-in ("token") on a server answering with `respond`.
fn api(respond: impl Fn(&Seen) -> Answer + Send + 'static) -> Api {
    sign_in(signed_out(respond))
}

/// Like `api`, each answer with the path and query of the next page, if any, in a `Link` header.
fn paged_api(respond: impl Fn(&Seen) -> (Answer, Option<String>) + Send + 'static) -> Api {
    sign_in(linked(respond))
}

fn sign_in(api: Api) -> Api {
    save_secret(&api.dir.0, &FakeCipher, &credential_key("github.com").unwrap(), "token").unwrap();
    api
}

fn signed_out(respond: impl Fn(&Seen) -> Answer + Send + 'static) -> Api {
    linked(move |s| (respond(s), None))
}

fn linked(respond: impl Fn(&Seen) -> (Answer, Option<String>) + Send + 'static) -> Api {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let origin = Arc::new(std::sync::OnceLock::<String>::new());
    let at = origin.clone();
    let base = serve(move |s| {
        log.lock().unwrap().push(s.clone());
        let ((status, body), next) = respond(s);
        let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
        headers.extend(next.map(|next| ("Link".to_string(), format!("<{}{next}>; rel=\"next\"", at.get().unwrap()))));
        (status, headers, body.map(|b| b.to_string().into_bytes()).unwrap_or_default())
    });
    origin.set(base.clone()).unwrap();
    let dir = TempDir::new("github");
    Api { gh: GitHub::at(&base, &dir.0, "github.com"), seen, dir }
}

fn not_found() -> Answer {
    (404, Some(json!({ "message": "Not Found" })))
}

fn ok(body: Value) -> Answer {
    (200, Some(body))
}

/// Answers by path and query, then by path alone; each route answers in turn
/// and repeats its last answer. Anything else is a 404.
fn routes(table: Vec<(&str, Vec<Answer>)>) -> impl Fn(&Seen) -> Answer + Send + 'static {
    let table: HashMap<String, Vec<Answer>> = table.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
    let calls = Mutex::new(HashMap::<String, usize>::new());
    move |seen| {
        let path = seen.path.split('?').next().unwrap().to_string();
        let key = if table.contains_key(&seen.path) { seen.path.clone() } else { path };
        let Some(answers) = table.get(&key) else { return not_found() };
        let mut calls = calls.lock().unwrap();
        let n = calls.entry(key).or_insert(0);
        *n += 1;
        answers[(*n - 1).min(answers.len() - 1)].clone()
    }
}

fn one(answer: Answer) -> Vec<Answer> {
    vec![answer]
}

fn to_json<T: Serialize>(value: T) -> Value {
    serde_json::to_value(value).unwrap()
}

fn query_param(url: &str, name: &str) -> Option<String> {
    let parsed = url::Url::parse(&format!("http://x{url}")).unwrap();
    parsed.query_pairs().find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

// --- actions.test.ts ---

fn api_run(id: u64, created: &str, extra: Value) -> Value {
    let mut run = json!({
        "id": id, "name": "CI", "display_title": format!("run {id}"), "run_number": id, "run_attempt": 1, "event": "push",
        "status": "completed", "conclusion": "success", "head_branch": "main", "head_sha": "abc", "actor": { "login": "dev" },
        "created_at": created, "run_started_at": created, "updated_at": created, "html_url": format!("https://github.com/o/r/actions/runs/{id}")
    });
    for (key, value) in extra.as_object().unwrap() {
        if value.is_null() && key == "run_started_at" {
            run.as_object_mut().unwrap().remove(key);
        } else {
            run[key] = value.clone();
        }
    }
    run
}

fn actions_server() -> Api {
    api(|seen| {
        let path = seen.path.split('?').next().unwrap();
        let status = query_param(&seen.path, "status");
        if path.ends_with("/actions/workflows") {
            return ok(json!({ "workflows": [
                { "id": 2, "name": "release", "path": ".github/workflows/release.yml", "state": "disabled_manually", "html_url": "u2" },
                { "id": 1, "name": "Build", "path": ".github/workflows/build.yml", "state": "active", "html_url": "u1" }
            ] }));
        }
        match path {
            "/repos/actions/checkout/releases/latest" => return ok(json!({ "tag_name": "v7.0.1" })),
            "/repos/acme/no-releases/releases/latest" => return not_found(),
            "/repos/acme/busy/releases/latest" => return (502, Some(json!({ "message": "Server Error" }))),
            _ => {}
        }
        if path.ends_with("/git/matching-refs/tags/v") {
            return ok(Value::Array(["v4", "v4.2.0", "v10", "v7", "v7.0.1", "v5", "very-old"].iter().map(|t| json!({ "ref": format!("refs/tags/{t}") })).collect()));
        }
        if path.contains("/contents/") {
            use base64::Engine;
            let yaml = "on:\n  workflow_dispatch:\n    inputs:\n      level:\n        required: true\njobs: {}\n";
            return ok(json!({ "encoding": "base64", "content": base64::engine::general_purpose::STANDARD.encode(yaml) }));
        }
        if path.ends_with("/actions/runs") {
            return ok(match status.as_deref() {
                Some("in_progress") => json!({ "total_count": 1, "workflow_runs": [api_run(2, "2026-12-16T10:00:00Z", json!({ "status": "in_progress", "conclusion": null }))] }),
                Some("queued") => json!({ "total_count": 1, "workflow_runs": [api_run(3, "2026-12-16T11:00:00Z", json!({ "status": "queued", "conclusion": null, "run_started_at": null }))] }),
                Some("waiting") | Some("pending") => json!({ "total_count": 0, "workflow_runs": [] }),
                _ => json!({ "total_count": 40, "workflow_runs": [api_run(1, "2026-12-16T09:00:00Z", json!({}))] }),
            });
        }
        (201, Some(json!({})))
    })
}

#[tokio::test]
async fn workflow_runs_map_a_page_and_narrow_it_by_branch() {
    let api = actions_server();
    let page = actions::list_workflow_runs(&api.gh, "o", "r", "all", Some("feature/x"), 2).await.unwrap();
    assert_eq!(page.total, 40);
    let run = to_json(&page.runs);
    assert_eq!(run.as_array().unwrap().len(), 1);
    for (key, value) in [("id", json!(1)), ("workflow", json!("CI")), ("title", json!("run 1")), ("number", json!(1)), ("attempt", json!(1)), ("branch", json!("main")), ("actor", json!("dev")), ("status", json!("completed")), ("conclusion", json!("success"))] {
        assert_eq!(run[0][key], value, "{key}");
    }
    let url = &api.urls()[0];
    assert_eq!(query_param(url, "branch").as_deref(), Some("feature/x"));
    assert_eq!(query_param(url, "page").as_deref(), Some("2"));
    assert_eq!(query_param(url, "status"), None);
}

#[tokio::test]
async fn workflow_runs_list_queued_and_running_together_newest_first() {
    let api = actions_server();
    let page = actions::list_workflow_runs(&api.gh, "o", "r", "active", None, 1).await.unwrap();
    let mut statuses: Vec<String> = api.urls().iter().filter_map(|u| query_param(u, "status")).collect();
    statuses.sort();
    assert_eq!(statuses, ["in_progress", "pending", "queued", "waiting"]);
    assert_eq!(page.total, 2);
    assert_eq!(page.runs.iter().map(|r| r.id).collect::<Vec<_>>(), [3, 2]);
    // A run that has not started yet counts from when it was created.
    assert_eq!(page.runs[0].started_at, "2026-12-16T11:00:00Z");
}

#[tokio::test]
async fn workflow_runs_still_going_are_cut_into_pages_here_so_pages_neither_repeat_nor_skip() {
    let many = |status: &str, from: u64| -> Vec<Value> {
        (0..25).map(|i| from + i).map(|id| api_run(id, &format!("2026-12-16T{:02}:{:02}:00Z", 10 + id / 60, id % 60), json!({ "status": status, "conclusion": null }))).collect()
    };
    let api = api(move |seen| {
        let runs = match query_param(&seen.path, "status").as_deref() {
            Some("in_progress") => many("in_progress", 0),
            Some("queued") => many("queued", 25),
            _ => vec![],
        };
        ok(json!({ "total_count": runs.len(), "workflow_runs": runs }))
    });
    let mut ids = Vec::new();
    for page in 1..=3 {
        let found = actions::list_workflow_runs(&api.gh, "o", "r", "active", None, page).await.unwrap();
        assert_eq!(found.total, 50);
        ids.extend(found.runs.iter().map(|r| r.id));
    }
    assert_eq!(ids.len(), 50);
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), 50);
}

#[tokio::test]
async fn workflow_runs_read_past_the_first_100_of_a_status_and_count_what_github_has() {
    let api = api(|seen| {
        let queued = query_param(&seen.path, "status").as_deref() == Some("queued");
        let page: usize = query_param(&seen.path, "page").unwrap().parse().unwrap();
        // 150 queued: ids 1..150, newest first.
        let runs: Vec<Value> = if queued {
            (1..=150u64)
                .map(|id| api_run(id, &format!("2026-12-16T00:00:00.{:03}Z", 1000 - id), json!({ "status": "queued", "conclusion": null })))
                .skip((page - 1) * 100)
                .take(100)
                .collect()
        } else {
            vec![]
        };
        ok(json!({ "total_count": if queued { 150 } else { 0 }, "workflow_runs": runs }))
    });
    let sixth = actions::list_workflow_runs(&api.gh, "o", "r", "active", None, 6).await.unwrap();
    assert_eq!(sixth.total, 150);
    assert_eq!(sixth.runs.iter().map(|r| r.id).collect::<Vec<_>>(), (101..=120).collect::<Vec<u64>>());
}

#[tokio::test]
async fn workflow_runs_failed_are_every_conclusion_the_tab_shows_as_failed() {
    let api = api(|seen| {
        let run = match query_param(&seen.path, "status").as_deref() {
            Some("failure") => api_run(1, "2026-12-16T09:00:00Z", json!({ "conclusion": "failure" })),
            Some("timed_out") => api_run(2, "2026-12-16T10:00:00Z", json!({ "conclusion": "timed_out" })),
            _ => api_run(3, "2026-12-16T11:00:00Z", json!({ "conclusion": "startup_failure" })),
        };
        ok(json!({ "total_count": 1, "workflow_runs": [run] }))
    });
    let page = actions::list_workflow_runs(&api.gh, "o", "r", "failure", None, 1).await.unwrap();
    let mut statuses: Vec<String> = api.urls().iter().filter_map(|u| query_param(u, "status")).collect();
    statuses.sort();
    assert_eq!(statuses, ["failure", "startup_failure", "timed_out"]);
    assert_eq!(page.runs.iter().map(|r| r.id).collect::<Vec<_>>(), [3, 2, 1]);
    assert_eq!(page.total, 3);
}

#[tokio::test]
async fn rerun_and_cancel_post_to_the_endpoint_for_the_chosen_action() {
    let api = actions_server();
    actions::rerun_workflow_run(&api.gh, "o", "r", 7, true).await.unwrap();
    actions::rerun_workflow_run(&api.gh, "o", "r", 7, false).await.unwrap();
    actions::cancel_workflow_run(&api.gh, "o", "r", 7).await.unwrap();
    assert_eq!(api.calls(), ["POST /repos/o/r/actions/runs/7/rerun-failed-jobs", "POST /repos/o/r/actions/runs/7/rerun", "POST /repos/o/r/actions/runs/7/cancel"]);
}

#[tokio::test]
async fn action_versions_read_the_latest_release_and_the_major_tags_newest_first() {
    let api = actions_server();
    let majors = json!(["v10", "v7", "v5", "v4"]);
    let found = actions::get_action_versions(&api.gh, "actions/checkout").await.unwrap();
    assert_eq!(to_json(found), json!({ "action": "actions/checkout", "latest": "v7.0.1", "majors": majors }));
    // Still lists the tags of an action without releases.
    let found = actions::get_action_versions(&api.gh, "acme/no-releases").await.unwrap();
    assert_eq!(to_json(found), json!({ "action": "acme/no-releases", "latest": null, "majors": majors }));
    // Does not take a failed lookup for "no releases".
    assert!(actions::get_action_versions(&api.gh, "acme/busy").await.is_err());
}

#[tokio::test]
async fn workflows_are_listed_by_name_and_a_manual_run_s_fields_come_from_the_file_on_the_branch() {
    let api = actions_server();
    let names: Vec<String> = actions::list_workflows(&api.gh, "o", "r").await.unwrap().iter().map(|w| format!("{}:{}", w.name, w.state)).collect();
    assert_eq!(names, ["Build:active", "release:disabled_manually"]);
    let form = actions::get_workflow_dispatch(&api.gh, "o", "r", ".github/workflows/build.yml", "feature/x").await.unwrap();
    assert!(form.dispatchable);
    assert_eq!((form.inputs.len(), form.inputs[0].name.as_str(), form.inputs[0].required), (1, "level", true));
    let read = api.urls().into_iter().find(|u| u.contains("/contents/")).unwrap();
    assert_eq!(read.split('?').next().unwrap(), "/repos/o/r/contents/.github/workflows/build.yml");
    assert_eq!(query_param(&read, "ref").as_deref(), Some("feature/x"));
}

#[tokio::test]
async fn workflows_run_enable_and_disable_through_their_endpoints() {
    let api = actions_server();
    let inputs = json!({ "level": "debug" });
    actions::dispatch_workflow(&api.gh, "o", "r", 1, "main", inputs.as_object().unwrap()).await.unwrap();
    actions::set_workflow_enabled(&api.gh, "o", "r", 1, false).await.unwrap();
    actions::set_workflow_enabled(&api.gh, "o", "r", 1, true).await.unwrap();
    assert_eq!(api.calls(), ["POST /repos/o/r/actions/workflows/1/dispatches", "PUT /repos/o/r/actions/workflows/1/disable", "PUT /repos/o/r/actions/workflows/1/enable"]);
    assert_eq!(serde_json::from_str::<Value>(&api.bodies()[0]).unwrap(), json!({ "ref": "main", "inputs": { "level": "debug" } }));
}

// --- collaborators.test.ts ---

fn person(login: &str, role: &str) -> Value {
    json!({ "login": login, "avatar_url": format!("https://a/{login}"), "role_name": role })
}

fn repo_info(kind: &str, permissions: Value) -> Answer {
    ok(json!({ "owner": { "login": "current-owner", "type": kind }, "permissions": permissions }))
}

const ALL: &str = "/repos/o/r/collaborators?affiliation=all&per_page=100";
const DIRECT: &str = "/repos/o/r/collaborators?affiliation=direct&per_page=100";
const INVITATIONS: &str = "/repos/o/r/invitations?per_page=100";

#[tokio::test]
async fn commit_authors_are_the_accounts_behind_each_email_once() {
    let commit = |email: &str, author: Value| json!({ "commit": { "author": { "name": "x", "email": email } }, "author": author });
    let ana = json!({ "login": "ana", "avatar_url": "https://a/ana" });
    let api = api(routes(vec![(
        "/repos/o/r/commits?per_page=100",
        one(ok(json!([
            commit("Ana@Example.com", ana.clone()),
            commit("ana@example.com", ana.clone()),
            commit("nobody@example.com", Value::Null),
            commit("empty@example.com", json!({})),
            json!({ "commit": { "author": null }, "author": ana }),
        ]))),
    )]));
    let authors = people::get_commit_authors(&api.gh, "o", "r").await.unwrap();
    assert_eq!(to_json(authors), json!([{ "email": "ana@example.com", "login": "ana", "avatarUrl": "https://a/ana" }]));
}

#[tokio::test]
async fn search_users_returns_people_with_their_names_and_leaves_out_what_is_not_a_user() {
    let api = api(routes(vec![(
        "/graphql",
        one(ok(json!({ "data": { "search": { "userCount": 31, "nodes": [
            { "login": "ana", "name": "Ana Souza", "avatarUrl": "https://a/ana" }, { "login": "bia", "name": "", "avatarUrl": "https://a/bia" }, {}, null
        ] } } }))),
    )]));
    let found = people::search_users(&api.gh, "an").await.unwrap();
    assert_eq!(
        to_json(found),
        json!({ "total": 31, "users": [{ "login": "ana", "name": "Ana Souza", "avatarUrl": "https://a/ana" }, { "login": "bia", "name": null, "avatarUrl": "https://a/bia" }] })
    );
    let sent: Value = serde_json::from_str(&api.bodies()[0]).unwrap();
    assert_eq!(sent["variables"]["q"], "an type:user");
}

#[tokio::test]
async fn search_users_reports_a_failure_instead_of_pretending_nobody_was_found() {
    let api = api(routes(vec![("/graphql", one(ok(json!({ "errors": [{ "message": "rate limited" }] }))))]));
    assert_eq!(people::search_users(&api.gh, "an").await.unwrap_err(), AppError::raw("rate limited"));
}

#[tokio::test]
async fn get_user_finds_the_account_with_exactly_that_login_and_nobody_else() {
    let api = api(routes(vec![
        ("/users/PauloC", one(ok(json!({ "login": "PauloC", "name": "Paulo C", "avatar_url": "https://a/p", "type": "User" })))),
        ("/users/acme", one(ok(json!({ "login": "acme", "name": null, "avatar_url": "", "type": "Organization" })))),
    ]));
    assert_eq!(to_json(people::get_user(&api.gh, "PauloC").await.unwrap()), json!({ "login": "PauloC", "name": "Paulo C", "avatarUrl": "https://a/p" }));
    assert_eq!(people::get_user(&api.gh, "ghost").await.unwrap(), None);
    assert_eq!(people::get_user(&api.gh, "acme").await.unwrap(), None);
}

#[tokio::test]
async fn search_repositories_leaves_out_private_ones_and_dates_each_by_its_last_update() {
    let api = api(routes(vec![(
        "/search/repositories",
        one(ok(json!({ "total_count": 1, "items": [{
            "full_name": "acme/nfe", "name": "nfe", "owner": { "login": "acme" }, "clone_url": "", "private": false, "html_url": "https://github.com/acme/nfe",
            "pushed_at": "2026-01-01T00:00:00Z", "updated_at": "2026-12-01T00:00:00Z", "stargazers_count": 9, "forks_count": 2
        }] }))),
    )]));
    let result = repos::search_repositories(&api.gh, "nfe language:C#", "updated", Some(5.0)).await.unwrap();
    assert_eq!(query_param(&api.urls()[0], "q").as_deref(), Some("nfe language:C# is:public"));
    assert_eq!(result.items[0].repo.updated_at.as_deref(), Some("2026-12-01T00:00:00Z"));
}

#[tokio::test]
async fn collaborators_of_a_personal_repository_are_all_direct_without_asking_twice() {
    let api = api(routes(vec![
        ("/repos/o/r", one(repo_info("User", json!({ "admin": true, "push": true })))),
        (ALL, one(ok(json!([person("zed", "write"), person("Ana", "admin")])))),
        (INVITATIONS, one(ok(json!([])))),
    ]));
    let result = people::get_repository_collaborators(&api.gh, "o", "r").await.unwrap();
    assert_eq!((result.owner_kind, result.owner_login.as_str()), ("user", "current-owner"));
    let listed: Vec<(&str, &str, bool)> = result.collaborators.iter().map(|c| (c.login.as_str(), c.role.as_str(), c.direct)).collect();
    assert_eq!(listed, [("Ana", "admin", true), ("zed", "write", true)]);
    assert!(!api.urls().iter().any(|u| u.contains("affiliation=direct")));
}

#[tokio::test]
async fn collaborators_through_a_team_or_the_org_are_marked_inherited() {
    let api = api(routes(vec![
        ("/repos/o/r", one(repo_info("Organization", json!({ "admin": true, "push": true })))),
        (ALL, one(ok(json!([person("direct-one", "write"), person("via-team", "maintain")])))),
        (DIRECT, one(ok(json!([person("direct-one", "write")])))),
        (INVITATIONS, one(ok(json!([])))),
    ]));
    let result = people::get_repository_collaborators(&api.gh, "o", "r").await.unwrap();
    let listed: Vec<(&str, bool)> = result.collaborators.iter().map(|c| (c.login.as_str(), c.direct)).collect();
    assert_eq!(listed, [("direct-one", true), ("via-team", false)]);
}

#[tokio::test]
async fn collaborators_are_not_asked_for_without_write_access() {
    let api = api(routes(vec![("/repos/o/r", one(repo_info("User", json!({ "admin": false, "push": false }))))]));
    let result = people::get_repository_collaborators(&api.gh, "o", "r").await.unwrap();
    assert!(!result.can_view && !result.can_administer && result.collaborators.is_empty());
    assert_eq!(api.urls().len(), 1);
}

#[tokio::test]
async fn invitations_are_only_read_for_admins() {
    let api = api(routes(vec![("/repos/o/r", one(repo_info("User", json!({ "admin": false, "push": true })))), (ALL, one(ok(json!([person("me", "write")]))))]));
    let result = people::get_repository_collaborators(&api.gh, "o", "r").await.unwrap();
    assert!(result.can_view && !result.can_administer && result.invitations.is_empty());
    assert!(!api.urls().iter().any(|u| u.contains("/invitations")));
}

#[tokio::test]
async fn collaborators_still_show_when_only_the_invitations_fail() {
    let api = api(routes(vec![
        ("/repos/o/r", one(repo_info("User", json!({ "admin": true })))),
        (ALL, one(ok(json!([person("me", "write")])))),
        (INVITATIONS, one((403, Some(json!({ "message": "Resource not accessible by personal access token" }))))),
    ]));
    let result = people::get_repository_collaborators(&api.gh, "o", "r").await.unwrap();
    assert_eq!(result.collaborators.len(), 1);
    assert_eq!(result.invitations_error, Some(json!("Resource not accessible by personal access token")));
}

#[tokio::test]
async fn an_organization_refusing_the_list_is_explained_keeping_github_s_reason() {
    let forbidden = || one((403, Some(json!({ "message": "Forbidden" }))));
    let api = api(routes(vec![("/repos/o/r", one(repo_info("Organization", json!({ "admin": true })))), (ALL, forbidden()), (DIRECT, forbidden())]));
    let err = people::get_repository_collaborators(&api.gh, "o", "r").await.unwrap_err();
    assert_eq!(err, msg!("github.collaboratorsForbidden", "Forbidden").into());
}

#[tokio::test]
async fn adding_a_collaborator_reports_a_201_as_an_invitation_and_a_204_as_added() {
    let api = api(routes(vec![
        ("/repos/o/r/collaborators/new-person", one((201, Some(json!({ "id": 7, "invitee": { "login": "new-person", "avatar_url": "https://a/new-person" }, "permissions": "write", "created_at": "2026-11-06T10:00:00Z", "expired": false }))))),
        ("/repos/o/r/collaborators/member", one((204, None))),
    ]));
    assert_eq!(
        to_json(people::add_collaborator(&api.gh, "o", "r", "new-person", None).await.unwrap()),
        json!({ "kind": "invited", "invitation": { "id": 7, "login": "new-person", "avatarUrl": "https://a/new-person", "role": "write", "createdAt": "2026-11-06T10:00:00Z", "expired": false } })
    );
    assert_eq!(to_json(people::add_collaborator(&api.gh, "o", "r", "member", Some("maintain")).await.unwrap()), json!({ "kind": "added" }));
}

#[tokio::test]
async fn adding_a_collaborator_sends_the_role_by_the_name_the_endpoint_expects() {
    let api = api(routes(vec![("/repos/o/r/collaborators/member", one((204, None)))]));
    people::add_collaborator(&api.gh, "o", "r", "member", Some("read")).await.unwrap();
    people::add_collaborator(&api.gh, "o", "r", "member", Some("write")).await.unwrap();
    people::add_collaborator(&api.gh, "o", "r", "member", None).await.unwrap();
    assert_eq!(api.bodies(), [r#"{"permission":"pull"}"#, r#"{"permission":"push"}"#, "{}"]);
    assert_eq!(api.seen.lock().unwrap()[0].method, "PUT");
}

#[tokio::test]
async fn adding_a_collaborator_names_the_person_on_404_and_passes_other_reasons_along() {
    let api = api(routes(vec![("/repos/o/r/collaborators/x", one((403, Some(json!({ "message": "Must have admin rights to Repository." })))))]));
    assert_eq!(people::add_collaborator(&api.gh, "o", "r", "ghost", None).await.unwrap_err(), msg!("github.collaboratorNotFound", "ghost").into());
    assert_eq!(people::add_collaborator(&api.gh, "o", "r", "x", None).await.unwrap_err(), AppError::raw("Must have admin rights to Repository."));
}

#[tokio::test]
async fn removal_uses_its_own_endpoints_and_the_username_cannot_aim_elsewhere() {
    let api = api(routes(vec![("/repos/o/r/collaborators/someone", one((204, None))), ("/repos/o/r/invitations/9", one((204, None)))]));
    people::remove_collaborator(&api.gh, "o", "r", "someone").await.unwrap();
    people::cancel_repository_invitation(&api.gh, "o", "r", 9).await.unwrap();
    assert_eq!(api.calls(), ["DELETE /repos/o/r/collaborators/someone", "DELETE /repos/o/r/invitations/9"]);
    let _ = people::remove_collaborator(&api.gh, "o", "r", "../../../user").await;
    assert!(api.urls()[2].contains("/collaborators/..%2F..%2F..%2Fuser"));
}

// --- fork.test.ts (the GitHub API part) ---

#[test]
fn github_logins_take_users_organizations_and_apps_only() {
    assert!(issues::is_github_login("octocat") && issues::is_github_login("Cari-Software") && issues::is_github_login("dependabot[bot]") && issues::is_github_login("octocat_acme"));
    assert!(!issues::is_github_login("octocat repo:other/x") && !issues::is_github_login("-octocat") && !issues::is_github_login(""));
}

fn kan() -> Value {
    json!({
        "full_name": "kanbn/kan", "name": "kan", "owner": { "login": "kanbn" }, "html_url": "https://github.com/kanbn/kan",
        "clone_url": "https://github.com/kanbn/kan.git", "default_branch": "main", "private": false, "description": "Kanban",
        "stargazers_count": 4200, "forks_count": 300, "size": 5000, "permissions": { "push": false }
    })
}

fn with(mut value: Value, changes: Value) -> Value {
    for (key, change) in changes.as_object().unwrap() {
        value[key] = change.clone();
    }
    value
}

fn my_fork() -> Value {
    with(
        kan(),
        json!({ "full_name": "paulo/kan", "owner": { "login": "paulo" }, "html_url": "https://github.com/paulo/kan", "clone_url": "https://github.com/paulo/kan.git", "fork": true, "parent": { "full_name": "kanbn/kan" } }),
    )
}

fn paulo() -> Vec<Answer> {
    one(ok(json!({ "login": "paulo" })))
}

#[tokio::test]
async fn fork_source_describes_the_repository_and_finds_the_fork_the_account_has() {
    let api = api(routes(vec![("/repos/kanbn/kan", one(ok(kan()))), ("/user", paulo()), ("/repos/paulo/kan", one(ok(my_fork())))]));
    let source = to_json(repos::get_fork_source(&api.gh, "kanbn", "kan").await.unwrap());
    for (key, value) in [("fullName", json!("kanbn/kan")), ("stars", json!(4200)), ("forks", json!(300)), ("defaultBranch", json!("main")), ("canPush", json!(false)), ("ownedByViewer", json!(false)), ("viewerLogin", json!("paulo"))] {
        assert_eq!(source[key], value, "{key}");
    }
    assert_eq!(
        source["existingFork"],
        json!({ "owner": "paulo", "name": "kan", "fullName": "paulo/kan", "cloneUrl": "https://github.com/paulo/kan.git", "htmlUrl": "https://github.com/paulo/kan" })
    );
}

#[tokio::test]
async fn fork_source_does_not_take_a_same_named_repository_that_is_not_a_fork_of_it() {
    let lookalike = with(my_fork(), json!({ "fork": false, "parent": null }));
    let api = api(routes(vec![("/repos/kanbn/kan", one(ok(kan()))), ("/user", paulo()), ("/repos/paulo/kan", one(ok(lookalike)))]));
    assert_eq!(repos::get_fork_source(&api.gh, "kanbn", "kan").await.unwrap().existing_fork, None);
}

#[tokio::test]
async fn fork_source_knows_a_repository_of_the_account_itself() {
    let mine = with(kan(), json!({ "full_name": "paulo/app", "owner": { "login": "Paulo" } }));
    let api = api(routes(vec![("/repos/paulo/app", one(ok(mine))), ("/user", paulo())]));
    let source = repos::get_fork_source(&api.gh, "paulo", "app").await.unwrap();
    assert!(source.owned_by_viewer);
    assert_eq!(source.existing_fork, None);
}

#[tokio::test]
async fn fork_source_says_plainly_when_the_repository_does_not_exist() {
    let api = api(routes(vec![("/user", paulo())]));
    assert_eq!(repos::get_fork_source(&api.gh, "kanbn", "nope").await.unwrap_err(), msg!("github.forkSourceNotFound", "kanbn/nope").into());
}

fn fast() -> repos::ForkTiming {
    repos::ForkTiming { poll: Duration::from_millis(1), timeout: Duration::from_millis(200) }
}

fn fork_input(organization: Option<&str>, default_branch_only: bool) -> repos::ForkInput {
    repos::ForkInput { organization: organization.map(Into::into), default_branch_only: Some(default_branch_only) }
}

fn fork_post(api: &Api) -> (String, Value) {
    let seen = api.seen.lock().unwrap();
    let post = seen.iter().find(|s| s.path.ends_with("/forks")).expect("no fork request");
    (format!("{} {}", post.method, post.path), serde_json::from_str(&post.body).unwrap())
}

#[tokio::test]
async fn fork_is_created_and_waited_for_until_github_has_copied_it() {
    let api = api(routes(vec![
        ("/repos/kanbn/kan", one(ok(kan()))),
        ("/repos/kanbn/kan/forks", one((202, Some(my_fork())))),
        ("/repos/paulo/kan/branches", vec![(404, None), (409, Some(json!({ "message": "Git Repository is empty." }))), ok(json!([{ "name": "main" }]))]),
    ]));
    let result = repos::fork_repository(&api.gh, "kanbn", "kan", &fork_input(None, true), fast()).await.unwrap();
    assert_eq!(
        to_json(result),
        json!({
            "owner": "paulo", "name": "kan", "fullName": "paulo/kan", "cloneUrl": "https://github.com/paulo/kan.git", "htmlUrl": "https://github.com/paulo/kan",
            "upstreamCloneUrl": "https://github.com/kanbn/kan.git", "upstreamDefaultBranch": "main"
        })
    );
    assert_eq!(fork_post(&api), ("POST /repos/kanbn/kan/forks".into(), json!({ "default_branch_only": true })));
    assert_eq!(api.urls().iter().filter(|u| u.contains("/branches")).count(), 3);
}

#[tokio::test]
async fn fork_sends_the_organization_when_the_fork_goes_to_one() {
    let api = api(routes(vec![
        ("/repos/kanbn/kan", one(ok(kan()))),
        ("/repos/kanbn/kan/forks", one((202, Some(with(my_fork(), json!({ "owner": { "login": "acme" }, "full_name": "acme/kan" })))))),
        ("/repos/acme/kan/branches", one(ok(json!([{ "name": "main" }])))),
    ]));
    repos::fork_repository(&api.gh, "kanbn", "kan", &fork_input(Some("acme"), false), fast()).await.unwrap();
    assert_eq!(fork_post(&api).1, json!({ "organization": "acme", "default_branch_only": false }));
}

#[tokio::test]
async fn fork_of_a_source_with_no_commits_is_not_waited_for() {
    let api = api(routes(vec![("/repos/kanbn/kan", one(ok(with(kan(), json!({ "size": 0 }))))), ("/repos/kanbn/kan/forks", one((202, Some(my_fork()))))]));
    repos::fork_repository(&api.gh, "kanbn", "kan", &fork_input(None, true), fast()).await.unwrap();
    assert!(!api.urls().iter().any(|u| u.contains("/branches")));
}

#[tokio::test]
async fn fork_stops_waiting_on_a_real_failure_and_gives_up_with_the_address_when_too_slow() {
    let failing = self::api(routes(vec![
        ("/repos/kanbn/kan", one(ok(kan()))),
        ("/repos/kanbn/kan/forks", one((202, Some(my_fork())))),
        ("/repos/paulo/kan/branches", one((401, Some(json!({ "message": "Bad credentials" }))))),
    ]));
    assert_eq!(repos::fork_repository(&failing.gh, "kanbn", "kan", &fork_input(None, true), fast()).await.unwrap_err(), AppError::raw("Bad credentials"));

    let slow = api(routes(vec![
        ("/repos/kanbn/kan", one(ok(kan()))),
        ("/repos/kanbn/kan/forks", one((202, Some(my_fork())))),
        ("/repos/paulo/kan/branches", one((409, Some(json!({ "message": "Git Repository is empty." }))))),
    ]));
    let timing = repos::ForkTiming { poll: Duration::from_millis(1), timeout: Duration::from_millis(20) };
    let err = repos::fork_repository(&slow.gh, "kanbn", "kan", &fork_input(None, true), timing).await.unwrap_err();
    assert_eq!(err, msg!("github.forkNotReady", "https://github.com/paulo/kan").into());
}

// --- inbox.test.ts (the GitHub API part) ---

fn days_ago(days: i64) -> String {
    let at = time::OffsetDateTime::now_utc() - time::Duration::days(days);
    at.format(&time::format_description::well_known::Rfc3339).unwrap()
}

#[tokio::test]
async fn notifications_open_as_pages_and_leave_invitations_to_their_own_list() {
    let notification = |id: &str, kind: &str, url: Option<&str>| {
        json!({ "id": id, "reason": "mention", "updated_at": "2026-11-06T19:00:00Z", "subject": { "title": format!("t{id}"), "type": kind, "url": url }, "repository": { "full_name": "o/r", "html_url": "https://github.com/o/r" } })
    };
    let list = json!([
        notification("1", "PullRequest", Some("https://api.github.com/repos/o/r/pulls/5")),
        notification("2", "Issue", Some("https://api.github.com/repos/o/r/issues/6")),
        notification("3", "Commit", Some("https://api.github.com/repos/o/r/commits/abc")),
        notification("4", "Release", Some("https://api.github.com/repos/o/r/releases/9")),
        notification("5", "Discussion", None),
        notification("6", "CheckSuite", None),
        notification("7", "RepositoryInvitation", None),
    ]);
    let api = api(move |_| ok(list.clone()));
    let result = inbox::get_notifications(&api.gh).await.unwrap().unwrap();
    let pages: Vec<(&str, &str)> = result.iter().map(|n| (n.id.as_str(), n.html_url.as_str())).collect();
    assert_eq!(
        pages,
        [
            ("1", "https://github.com/o/r/pull/5"),
            ("2", "https://github.com/o/r/issues/6"),
            ("3", "https://github.com/o/r/commit/abc"),
            ("4", "https://github.com/o/r/releases"),
            ("5", "https://github.com/o/r/discussions"),
            ("6", "https://github.com/o/r/actions"),
        ]
    );
}

/// The message of notification 42, whose subject has these addresses: the ones starting with "/" are on the API host.
async fn notification_message(reason: &str, subject: Option<&str>, latest: Option<&str>) -> (Option<inbox::NotificationMessage>, Vec<String>) {
    let base = Arc::new(std::sync::OnceLock::<String>::new());
    let at = base.clone();
    let (reason, subject, latest) = (reason.to_string(), subject.map(str::to_string), latest.map(str::to_string));
    let api = api(move |s| {
        let full = |url: &Option<String>| url.as_ref().map(|url| if url.starts_with('/') { format!("{}{url}", at.get().unwrap()) } else { url.clone() });
        match s.path.as_str() {
            "/notifications/threads/42" => ok(json!({ "id": "42", "reason": reason, "subject": { "title": "t", "type": "Issue", "url": full(&subject), "latest_comment_url": full(&latest) } })),
            "/issues/7" => ok(json!({ "user": { "login": "ana", "avatar_url": "https://a/ana" }, "body": "Description", "html_url": "https://github.com/o/r/issues/7" })),
            "/comments/9" => ok(json!({ "user": null, "body": "Comment", "html_url": "https://github.com/o/r/issues/7#issuecomment-9" })),
            "/commits/abc" => ok(json!({ "author": { "login": "bia" }, "commit": { "message": "Fix it" }, "html_url": "https://github.com/o/r/commit/abc" })),
            _ => (404, None),
        }
    });
    base.set(api.gh.rest_base().unwrap()).unwrap();
    let message = inbox::get_notification_message(&api.gh, "42").await.unwrap();
    (message, api.urls())
}

#[tokio::test]
async fn a_notification_opens_the_latest_comment_or_the_description_when_a_review_is_asked_for() {
    let (comment, _) = notification_message("mention", Some("/issues/7"), Some("/comments/9")).await;
    assert_eq!(
        to_json(comment),
        json!({ "author": null, "avatarUrl": null, "text": "Comment", "htmlUrl": "https://github.com/o/r/issues/7#issuecomment-9" })
    );
    let (description, _) = notification_message("review_requested", Some("/issues/7"), Some("/comments/9")).await;
    assert_eq!(to_json(description), json!({ "author": "ana", "avatarUrl": "https://a/ana", "text": "Description", "htmlUrl": "https://github.com/o/r/issues/7" }));
    let (commit, _) = notification_message("author", Some("/commits/abc"), None).await;
    let commit = commit.unwrap();
    assert_eq!((commit.author.as_deref(), commit.text.as_str()), (Some("bia"), "Fix it"));
}

#[tokio::test]
async fn a_notification_without_an_address_on_the_api_host_has_no_message() {
    for address in [None, Some("https://elsewhere.example/comments/9")] {
        let (message, urls) = notification_message("mention", None, address).await;
        assert_eq!(message, None);
        assert_eq!(urls, ["/notifications/threads/42"]);
    }
}

#[tokio::test]
async fn notifications_are_marked_read_one_or_all_up_to_a_date() {
    // GitHub answers these with 205, which has no body to parse.
    let api = api(|_| (205, None));
    inbox::mark_notification_read(&api.gh, "42").await.unwrap();
    inbox::mark_all_notifications_read(&api.gh, "2026-11-06T19:00:00Z").await.unwrap();
    assert_eq!(api.calls(), ["PATCH /notifications/threads/42", "PUT /notifications"]);
    assert_eq!(serde_json::from_str::<Value>(&api.bodies()[1]).unwrap(), json!({ "last_read_at": "2026-11-06T19:00:00Z" }));
}

fn star_edge(who: &str, starred_at: &str) -> Value {
    json!({ "starredAt": starred_at, "node": { "login": who, "avatarUrl": format!("https://a/{who}"), "url": format!("https://github.com/{who}") } })
}

#[tokio::test]
async fn stars_are_listed_newest_first_without_the_account_itself_or_old_ones() {
    let edges = json!([star_edge("old", &days_ago(60)), star_edge("me", &days_ago(0)), star_edge("ana", &days_ago(5)), star_edge("bia", &days_ago(1))]);
    let answer = json!({ "data": { "viewer": { "login": "me", "repositories": { "nodes": [{ "nameWithOwner": "me/app", "stargazers": { "edges": edges } }] } } } });
    let api = api(move |_| ok(answer.clone()));
    let stars = inbox::get_recent_stars(&api.gh).await.unwrap().unwrap();
    assert_eq!(stars.iter().map(|s| s.login.as_str()).collect::<Vec<_>>(), ["bia", "ana"]);
    assert_eq!((stars[0].repo_full_name.as_str(), stars[0].profile_url.as_str()), ("me/app", "https://github.com/bia"));
}

#[tokio::test]
async fn reads_of_every_start_treat_no_sign_in_as_none_without_calling_github() {
    let api = signed_out(|_| ok(json!({})));
    assert_eq!(inbox::get_recent_stars(&api.gh).await.unwrap(), None);
    assert_eq!(inbox::get_received_invitations(&api.gh).await.unwrap(), None);
    assert!(api.urls().is_empty());
}

#[tokio::test]
async fn stars_it_could_read_are_kept_when_a_repository_node_is_missing() {
    let answer = json!({
        "data": { "viewer": { "login": "me", "repositories": { "nodes": [
            null,
            { "nameWithOwner": "me/app", "stargazers": { "edges": [star_edge("ana", &days_ago(1))] } },
            { "nameWithOwner": "me/hidden", "stargazers": null }
        ] } } },
        "errors": [{ "message": "Could not resolve a repository" }]
    });
    let api = api(move |_| ok(answer.clone()));
    let stars = inbox::get_recent_stars(&api.gh).await.unwrap().unwrap();
    assert_eq!(stars.iter().map(|s| (s.login.as_str(), s.repo_full_name.as_str())).collect::<Vec<_>>(), [("ana", "me/app")]);
}

#[tokio::test]
async fn received_invitations_are_mapped_and_expired_ones_left_out() {
    let invitation = |id: u64, change: Value| {
        with(
            json!({ "id": id, "html_url": format!("https://github.com/o/r{id}/invitations"), "permissions": "write", "created_at": "2026-11-06T19:32:23Z", "repository": { "full_name": format!("o/r{id}"), "private": true }, "inviter": { "login": "ana", "avatar_url": "https://a/ana" } }),
            change,
        )
    };
    let list = json!([invitation(1, json!({})), invitation(2, json!({ "expired": true })), invitation(3, json!({ "inviter": null }))]);
    let api = api(move |_| ok(list.clone()));
    assert_eq!(
        to_json(inbox::get_received_invitations(&api.gh).await.unwrap()),
        json!([
            { "id": 1, "repoFullName": "o/r1", "htmlUrl": "https://github.com/o/r1/invitations", "isPrivate": true, "inviterLogin": "ana", "inviterAvatarUrl": "https://a/ana", "role": "write", "createdAt": "2026-11-06T19:32:23Z" },
            { "id": 3, "repoFullName": "o/r3", "htmlUrl": "https://github.com/o/r3/invitations", "isPrivate": true, "inviterLogin": null, "inviterAvatarUrl": null, "role": "write", "createdAt": "2026-11-06T19:32:23Z" }
        ])
    );
}

#[tokio::test]
async fn a_dead_token_reads_as_no_sign_in_but_other_failures_are_reported() {
    let api = api(routes(vec![("/user/repository_invitations", vec![(401, Some(json!({ "message": "Bad credentials" }))), (500, Some(json!({ "message": "Server Error" })))])]));
    assert_eq!(inbox::get_received_invitations(&api.gh).await.unwrap(), None);
    assert_eq!(inbox::get_received_invitations(&api.gh).await.unwrap_err(), AppError::raw("Server Error"));
    // The token stays: only get_session decides it is dead.
    assert_eq!(api.token().as_deref(), Some("token"));
}

#[tokio::test]
async fn invitations_are_accepted_with_patch_and_declined_with_delete() {
    let api = api(|_| (204, None));
    inbox::answer_invitation(&api.gh, 7, true).await.unwrap();
    inbox::answer_invitation(&api.gh, 7, false).await.unwrap();
    assert_eq!(api.calls(), ["PATCH /user/repository_invitations/7", "DELETE /user/repository_invitations/7"]);
}

#[tokio::test]
async fn an_invitation_that_no_longer_exists_is_explained() {
    let api = api(|_| not_found());
    assert_eq!(inbox::answer_invitation(&api.gh, 7, true).await.unwrap_err(), msg!("github.invitationGone").into());
}

// --- issuesAndCi.test.ts ---

/// Unrouted requests get a 404 with an empty object, as these tests had it.
fn issue_routes(table: Vec<(&'static str, Value)>) -> impl Fn(&Seen) -> Answer + Send + 'static {
    move |seen| {
        let path = seen.path.split('?').next().unwrap();
        match table.iter().find(|(key, _)| if key.contains('?') { *key == seen.path } else { *key == path }) {
            Some((_, body)) => ok(body.clone()),
            None => (404, Some(json!({}))),
        }
    }
}

fn api_issue(comments: u64) -> Value {
    json!({ "number": 5, "title": "x", "body": "", "state": "open", "state_reason": null, "user": { "login": "ana" }, "labels": [], "assignees": [], "comments": comments, "created_at": "2026-12-10T00:00:00Z", "html_url": "https://github.com/acme/site/issues/5" })
}

fn comment(id: u64) -> Value {
    json!({ "id": id, "user": { "login": "ana" }, "body": format!("c{id}"), "created_at": "2026-12-10T00:00:00Z" })
}

#[tokio::test]
async fn an_issue_comes_without_comments_unless_asked() {
    let api = api(issue_routes(vec![("/repos/acme/site/issues/5", api_issue(250))]));
    assert!(issues::get_issue(&api.gh, "acme", "site", 5, None).await.unwrap().comments.is_empty());
    assert_eq!(api.urls().len(), 1);
}

#[tokio::test]
async fn an_issue_s_newest_comments_come_from_its_last_pages_only() {
    let api = api(issue_routes(vec![
        ("/repos/acme/site/issues/5", api_issue(250)),
        ("/repos/acme/site/issues/5/comments?per_page=100&page=2", Value::Array((101..=200).map(comment).collect())),
        ("/repos/acme/site/issues/5/comments?per_page=100&page=3", Value::Array((201..=250).map(comment).collect())),
    ]));
    let found = issues::get_issue(&api.gh, "acme", "site", 5, Some(30.0)).await.unwrap();
    assert_eq!(found.comments.iter().map(|c| c.id).collect::<Vec<_>>(), (221..=250).collect::<Vec<u64>>());
    assert!(!api.urls().iter().any(|u| u.contains("&page=1")));
}

fn open_issues() -> issues::IssueFilters {
    issues::IssueFilters { state: "open".into(), terms: None, labels: None, assignee: None, author: None }
}

#[tokio::test]
async fn issues_fill_a_page_past_the_pull_requests_taken_out() {
    // Every page is 49 issues and a pull request.
    let mut page: Vec<Value> = (0..49).map(|_| api_issue(0)).collect();
    page.push(with(api_issue(0), json!({ "pull_request": {} })));
    let api = api(issue_routes(vec![("/repos/acme/site/issues", Value::Array(page))]));
    let list = issues::list_issues(&api.gh, "acme", "site", &open_issues()).await.unwrap();
    assert_eq!((list.issues.len(), list.more), (50, true));
    assert_eq!(api.urls().len(), 2);
}

#[tokio::test]
async fn issues_are_read_on_past_a_first_page_of_pull_requests_only() {
    let api = api(issue_routes(vec![
        ("/repos/acme/site/issues?state=open&per_page=50&sort=created&direction=desc&page=1", Value::Array((0..50).map(|_| with(api_issue(0), json!({ "pull_request": {} }))).collect())),
        ("/repos/acme/site/issues?state=open&per_page=50&sort=created&direction=desc&page=2", json!([api_issue(0)])),
    ]));
    let list = issues::list_issues(&api.gh, "acme", "site", &open_issues()).await.unwrap();
    assert_eq!((list.issues.len(), list.more), (1, false));
    assert_eq!(api.urls().len(), 2);
}

fn check_run(id: u64, conclusion: &str) -> Value {
    json!({ "id": id, "name": format!("job{id}"), "status": "completed", "conclusion": conclusion, "head_sha": "abc", "html_url": "", "started_at": "2026-12-10T00:00:00Z", "app": { "slug": "other" }, "output": {} })
}

#[tokio::test]
async fn ci_failures_count_a_cancelled_check_and_say_how_many_were_not_read() {
    let api = api(issue_routes(vec![
        ("/repos/acme/site/commits/main/check-runs", json!({ "total_count": 130, "check_runs": [check_run(1, "success"), check_run(2, "cancelled")] })),
        ("/repos/acme/site/commits/main/status", json!({ "sha": "abc", "total_count": 0, "statuses": [] })),
    ]));
    let report = actions::get_ci_failures(&api.gh, "acme", "site", "main").await.unwrap();
    assert_eq!(report.failures.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["job2"]);
    assert_eq!(report.unread, 128);
}

fn commit_status(context: &str, state: &str) -> Value {
    json!({ "context": context, "state": state, "target_url": null, "description": null })
}

#[tokio::test]
async fn ci_failures_read_the_commit_statuses_past_the_first_100() {
    let first: Vec<Value> = (0..100).map(|i| commit_status(&format!("ok{i}"), "success")).collect();
    let api = api(issue_routes(vec![
        ("/repos/acme/site/commits/main/check-runs", json!({ "total_count": 0, "check_runs": [] })),
        ("/repos/acme/site/commits/main/status?per_page=100&page=1", json!({ "sha": "abc", "total_count": 101, "statuses": first })),
        ("/repos/acme/site/commits/main/status?per_page=100&page=2", json!({ "sha": "abc", "total_count": 101, "statuses": [commit_status("deploy", "failure")] })),
    ]));
    let report = actions::get_ci_failures(&api.gh, "acme", "site", "main").await.unwrap();
    assert_eq!(report.failures.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["deploy"]);
    assert_eq!((report.sha.as_str(), report.unread), ("abc", 0));
}

#[tokio::test]
async fn ci_failures_keep_the_check_runs_when_the_statuses_are_refused() {
    let api = api(issue_routes(vec![("/repos/acme/site/commits/main/check-runs", json!({ "total_count": 1, "check_runs": [check_run(2, "failure")] }))]));
    let report = actions::get_ci_failures(&api.gh, "acme", "site", "main").await.unwrap();
    assert_eq!(report.failures.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["job2"]);
    assert_eq!(report.checks_error, None);
    assert_eq!(report.statuses_error, Some(to_json(msg!("github.requestRejected", 404))));
}

#[tokio::test]
async fn ci_failures_past_the_first_few_are_not_detailed_and_a_timed_out_step_is_named() {
    let actions_run = |id: u64| with(check_run(id, "timed_out"), json!({ "app": { "slug": "github-actions" } }));
    let steps = json!({ "steps": [{ "name": "Build", "conclusion": "success" }, { "name": "Test", "conclusion": "timed_out" }] });
    let api = api(issue_routes(vec![
        ("/repos/acme/site/commits/main/check-runs", json!({ "total_count": 4, "check_runs": [actions_run(1), actions_run(2), actions_run(3), actions_run(4)] })),
        ("/repos/acme/site/commits/main/status", json!({ "sha": "abc", "total_count": 0, "statuses": [] })),
        ("/repos/acme/site/actions/jobs/1", steps.clone()),
        ("/repos/acme/site/actions/jobs/2", steps.clone()),
        ("/repos/acme/site/actions/jobs/3", steps),
    ]));
    let report = actions::get_ci_failures(&api.gh, "acme", "site", "main").await.unwrap();
    assert_eq!(report.failures.iter().map(|f| f.details_skipped).collect::<Vec<_>>(), [false, false, false, true]);
    assert_eq!(report.failures[0].failed_steps, ["Test"]);
    // The log was looked for and is gone.
    assert_eq!(report.failures[0].log_error, Some(to_json(msg!("github.ciLogGone"))));
}

#[tokio::test]
async fn an_annotation_without_a_message_or_level_does_not_hide_the_others() {
    let run = with(check_run(1, "failure"), json!({ "output": { "annotations_count": 3 } }));
    let annotation = |level: Value, message: Value| json!({ "path": "a.ts", "start_line": 3, "annotation_level": level, "title": null, "message": message });
    let api = api(issue_routes(vec![
        ("/repos/acme/site/commits/main/check-runs", json!({ "total_count": 1, "check_runs": [run] })),
        ("/repos/acme/site/check-runs/1/annotations", json!([annotation(json!("failure"), json!("broken")), annotation(json!("failure"), Value::Null), annotation(Value::Null, json!("?"))])),
    ]));
    let report = actions::get_ci_failures(&api.gh, "acme", "site", "main").await.unwrap();
    assert_eq!(report.failures[0].annotations, ["a.ts:3 broken", "a.ts:3 "]);
}

// --- pullRequestStatus.test.ts ---

fn pr() -> Value {
    json!({
        "number": 84, "title": "Add feed parser", "body": null, "state": "open", "draft": false, "merged_at": null,
        "head": { "ref": "feature", "sha": "abc1234def" }, "base": { "ref": "main" }, "mergeable": false, "mergeable_state": "blocked",
        "user": { "login": "author" }, "html_url": "https://github.com/o/r/pull/84", "created_at": "2026-10-23T10:00:00Z"
    })
}

/// Answers each endpoint the status read touches, by path under /repos/o/r; anything else is a 404.
fn pr_routes(table: Vec<(&'static str, Answer)>) -> impl Fn(&Seen) -> Answer + Send + 'static {
    move |seen| {
        let path = seen.path.split('?').next().unwrap();
        let path = path.strip_prefix("/repos/o/r").unwrap_or(path);
        table.iter().find(|(key, _)| *key == path).map(|(_, answer)| answer.clone()).unwrap_or_else(not_found)
    }
}

fn denied() -> Answer {
    (403, Some(json!({ "message": "Resource not accessible by integration" })))
}

#[tokio::test]
async fn pull_request_status_keeps_the_newest_run_per_check_and_merges_every_source_of_requirements() {
    let api = api(pr_routes(vec![
        ("/pulls/84", ok(pr())),
        (
            "/commits/abc1234def/check-runs",
            ok(json!({ "total_count": 3, "check_runs": [
                { "name": "quality", "status": "completed", "conclusion": "failure", "html_url": null, "started_at": "2026-10-23T10:00:00Z" },
                { "name": "quality", "status": "in_progress", "conclusion": null, "html_url": null, "started_at": "2026-10-23T10:05:00Z" },
                { "name": "lint", "status": "completed", "conclusion": "success", "html_url": null, "started_at": "2026-10-23T10:01:00Z" }
            ] })),
        ),
        ("/commits/abc1234def/status", ok(json!({ "statuses": [{ "context": "ci/external", "state": "pending", "target_url": null }] }))),
        ("/pulls/84/reviews", ok(json!([{ "user": { "login": "alice" }, "state": "APPROVED" }, { "user": { "login": "alice" }, "state": "COMMENTED" }, { "user": { "login": "bob" }, "state": "CHANGES_REQUESTED" }]))),
        ("/rules/branches/main", ok(json!([{ "type": "pull_request", "parameters": { "required_approving_review_count": 1 } }]))),
        ("/branches/main", ok(json!({ "protection": { "required_status_checks": { "contexts": ["quality", "deploy-preview"] } } }))),
        ("/branches/main/protection", ok(json!({ "required_pull_request_reviews": { "required_approving_review_count": 2 } }))),
        ("/graphql", ok(json!({ "data": { "repository": { "pullRequest": { "reviewDecision": "CHANGES_REQUESTED" } } } }))),
    ]));
    let status = to_json(pulls::get_pull_request_status(&api.gh, "o", "r", 84).await.unwrap());
    let checks = status["checks"].as_array().unwrap();
    assert_eq!(checks.iter().filter(|c| c["name"] == "quality").cloned().collect::<Vec<_>>(), [json!({ "name": "quality", "status": "in_progress", "conclusion": null, "url": null })]);
    let external = checks.iter().find(|c| c["name"] == "ci/external").unwrap();
    assert_eq!((&external["status"], &external["conclusion"]), (&json!("in_progress"), &Value::Null));
    assert_eq!(status["checksError"], Value::Null);
    assert_eq!(status["reviews"], json!([{ "authorLogin": "alice", "state": "APPROVED" }, { "authorLogin": "bob", "state": "CHANGES_REQUESTED" }]));
    assert_eq!(status["requiredChecks"], json!(["quality", "deploy-preview"]));
    assert_eq!(status["requiredApprovals"], 2);
    assert_eq!(status["reviewDecision"], "CHANGES_REQUESTED");
}

#[tokio::test]
async fn pull_request_status_reports_each_refused_read_on_its_own() {
    let api = api(pr_routes(vec![
        ("/pulls/84", ok(pr())),
        ("/commits/abc1234def/check-runs", denied()),
        ("/commits/abc1234def/status", ok(json!({ "statuses": [] }))),
        ("/pulls/84/reviews", denied()),
        ("/graphql", ok(json!({ "data": { "repository": { "pullRequest": { "reviewDecision": null } } } }))),
    ]));
    let status = pulls::get_pull_request_status(&api.gh, "o", "r", 84).await.unwrap();
    assert_eq!(status.checks_error, Some(json!("Resource not accessible by integration")));
    assert_eq!(status.reviews_error, Some(json!("Resource not accessible by integration")));
    assert_eq!((status.required_checks, status.required_approvals), (None, None));
    // null from GraphQL means no review rule applies: not "unknown".
    assert_eq!(status.review_decision.as_deref(), Some("NOT_REQUIRED"));
}

#[tokio::test]
async fn pull_request_status_reads_every_page_of_statuses_and_says_when_some_were_left_unread() {
    let page = |from: usize, count: usize| -> Vec<Value> { (from..from + count).map(|i| commit_status(&format!("ctx{i}"), "success")).collect() };
    let routes = pr_routes(vec![("/pulls/84", ok(pr())), ("/graphql", ok(json!({ "data": { "repository": { "pullRequest": { "reviewDecision": null } } } })))]);
    let api = api(move |seen| match seen.path.strip_prefix("/repos/o/r/commits/abc1234def/status?per_page=100&page=") {
        Some("1") => ok(json!({ "total_count": 101, "statuses": page(0, 100) })),
        Some(_) => ok(json!({ "total_count": 101, "statuses": page(100, 1) })),
        None => routes(seen),
    });
    let status = pulls::get_pull_request_status(&api.gh, "o", "r", 84).await.unwrap();
    assert_eq!(status.checks.iter().filter(|c| c.name.starts_with("ctx")).count(), 101);
    // The check runs were refused (404 here); the statuses were all read.
    assert_eq!(status.checks_error, Some(json!("Not Found")));

    // More contexts than the pages read.
    let api2 = self::api(move |seen| match seen.path.split('?').next().unwrap() {
        "/repos/o/r/commits/abc1234def/status" => ok(json!({ "total_count": 900, "statuses": page(0, 100) })),
        "/repos/o/r/commits/abc1234def/check-runs" => ok(json!({ "total_count": 0, "check_runs": [] })),
        _ => pr_routes(vec![("/pulls/84", ok(pr()))])(seen),
    });
    let status = pulls::get_pull_request_status(&api2.gh, "o", "r", 84).await.unwrap();
    assert_eq!(status.checks.len(), 500);
    assert_eq!(status.checks_error, Some(to_json(msg!("github.statusesTruncated", 500, 900))));
}

#[tokio::test]
async fn pull_request_status_leaves_the_review_decision_unknown_when_graphql_answers_with_errors() {
    let api = api(pr_routes(vec![("/pulls/84", ok(pr())), ("/graphql", ok(json!({ "errors": [{ "message": "Resource not accessible" }] })))]));
    assert_eq!(pulls::get_pull_request_status(&api.gh, "o", "r", 84).await.unwrap().review_decision, None);
}

#[tokio::test]
async fn branch_rules_see_a_ruleset_that_demands_a_pull_request() {
    let api = api(pr_routes(vec![("/rules/branches/main", ok(json!([{ "type": "pull_request", "parameters": { "required_approving_review_count": 1 } }])))]));
    let rules = pulls::get_branch_rules(&api.gh, "o", "r", "main").await.unwrap();
    assert_eq!(to_json(rules), json!({ "requiresPullRequest": true, "requiredChecks": [], "requiredApprovals": 1 }));
}

#[tokio::test]
async fn branch_rules_read_required_checks_from_classic_protection_without_admin_access() {
    let api = api(pr_routes(vec![
        ("/rules/branches/main", ok(json!([]))),
        ("/branches/main", ok(json!({ "protection": { "required_status_checks": { "contexts": [], "checks": [{ "context": "quality" }] } } }))),
        ("/branches/main/protection", denied()),
    ]));
    let rules = pulls::get_branch_rules(&api.gh, "o", "r", "main").await.unwrap();
    assert_eq!(to_json(rules), json!({ "requiresPullRequest": false, "requiredChecks": ["quality"], "requiredApprovals": null }));
}

#[tokio::test]
async fn branch_rules_take_the_classic_pull_request_rule_when_the_admin_only_read_is_allowed() {
    let api = api(pr_routes(vec![("/branches/release/1.0/protection", ok(json!({ "required_pull_request_reviews": { "required_approving_review_count": 0 } })))]));
    let rules = pulls::get_branch_rules(&api.gh, "o", "r", "release/1.0").await.unwrap();
    assert!(rules.requires_pull_request);
    assert_eq!(rules.required_checks, None);
}

// --- remoteTips.test.ts (the GitHub API part) ---

fn tips(owner: &str, repo: &str, branches: &[&str]) -> inbox::TipsQuery {
    inbox::TipsQuery { owner: owner.into(), repo: repo.into(), branches: branches.iter().map(|b| b.to_string()).collect() }
}

#[tokio::test]
async fn remote_tips_ask_for_every_repository_in_one_request_with_the_names_as_variables() {
    let api = api(|_| {
        ok(json!({ "data": { "r0": { "b0": { "target": { "oid": "m2" } }, "b1": null }, "r1": null }, "errors": [{ "message": "Could not resolve to a Repository with the name x/private." }] }))
    });
    let found = inbox::get_remote_branch_tips(&api.gh, &[tips("o", "r", &["main", "feature"]), tips("x", "private", &["main"])]).await.unwrap();
    assert_eq!(to_json(found), json!([{ "main": "m2", "feature": null }, null]));
    assert_eq!(api.urls(), ["/graphql"]);
    let sent: Value = serde_json::from_str(&api.bodies()[0]).unwrap();
    assert_eq!(sent["variables"], json!({ "o0": "o", "n0": "r", "b0_0": "refs/heads/main", "b0_1": "refs/heads/feature", "o1": "x", "n1": "private", "b1_0": "refs/heads/main" }));
    assert!(!sent["query"].as_str().unwrap().contains("feature"));
}

#[tokio::test]
async fn remote_tips_are_split_into_requests_of_10_sent_five_at_a_time() {
    let api = api(|seen| {
        let sent: Value = serde_json::from_str(&seen.body).unwrap();
        let count = sent["variables"].as_object().unwrap().keys().filter(|k| k.starts_with('o')).count();
        let data: serde_json::Map<String, Value> = (0..count).map(|i| (format!("r{i}"), json!({ "b0": { "target": { "oid": format!("id{i}") } } }))).collect();
        ok(json!({ "data": data }))
    });
    let repos: Vec<inbox::TipsQuery> = (0..45).map(|i| tips("o", &format!("r{i}"), &["main"])).collect();
    let found = inbox::get_remote_branch_tips(&api.gh, &repos).await.unwrap().unwrap();
    assert_eq!(api.urls().len(), 5);
    assert_eq!(found.len(), 45);
    assert_eq!(to_json(&found[0]), json!({ "main": "id0" }));
    assert_eq!(to_json(&found[44]), json!({ "main": "id4" }));
}

// --- sign-in (no TypeScript test covered these) ---

#[tokio::test]
async fn a_session_drops_a_revoked_token_but_keeps_one_github_could_not_check() {
    let api = api(routes(vec![("/user", vec![(500, Some(json!({ "message": "Server Error" }))), (401, Some(json!({ "message": "Bad credentials" })))])]));
    // GitHub having a bad day is an error, not "signed out".
    assert_eq!(repos::get_session(&api.gh).await.unwrap_err(), AppError::raw("Server Error"));
    assert_eq!(api.token().as_deref(), Some("token"));
    assert_eq!(repos::get_session(&api.gh).await.unwrap(), None);
    assert_eq!(api.token(), None);
}

#[tokio::test]
async fn repository_owners_leave_out_orgs_github_will_not_show_but_report_other_failures() {
    let me = || one(ok(json!({ "login": "ana", "avatar_url": "a" })));
    let api = api(routes(vec![("/user", me()), ("/user/orgs", one((403, Some(json!({ "message": "no scope" })))))]));
    assert_eq!(to_json(repos::list_repository_owners(&api.gh).await.unwrap()), json!([{ "login": "ana", "kind": "user", "avatarUrl": "a" }]));
    let failing = self::api(routes(vec![("/user", me()), ("/user/orgs", one((502, Some(json!({ "message": "Server Error" })))))]));
    assert_eq!(repos::list_repository_owners(&failing.gh).await.unwrap_err(), AppError::raw("Server Error"));
}

#[tokio::test]
async fn a_whole_list_longer_than_the_pages_read_is_an_error_not_a_shorter_list() {
    // Every page of organizations says there is one more.
    let api = paged_api(|seen| match seen.path.split('?').next().unwrap() {
        "/user" => (ok(json!({ "login": "ana", "avatar_url": "a" })), None),
        _ => {
            let page: u64 = query_param(&seen.path, "page").and_then(|p| p.parse().ok()).unwrap_or(1);
            (ok(json!([{ "login": format!("org{page}"), "avatar_url": "o" }])), Some(format!("/user/orgs?per_page=100&page={}", page + 1)))
        }
    });
    assert_eq!(repos::list_repository_owners(&api.gh).await.unwrap_err(), msg!("github.listTooLong", 5).into());

    let workflows: Vec<Value> = (0..100).map(|i| json!({ "id": i, "name": format!("w{i}"), "path": "p", "state": "active", "html_url": "u" })).collect();
    let api = self::api(move |_| ok(json!({ "total_count": 600, "workflows": workflows })));
    assert_eq!(actions::list_workflows(&api.gh, "o", "r").await.unwrap_err(), msg!("github.listTooLong", 500).into());
}

#[tokio::test]
async fn pull_requests_and_notifications_are_read_past_the_first_page() {
    let pull = |number: u64| with(pr(), json!({ "number": number }));
    let api = paged_api(move |seen| match query_param(&seen.path, "page").as_deref() {
        None => (ok(Value::Array((1..=100).map(pull).collect())), Some("/repos/o/r/pulls?state=open&per_page=100&page=2".into())),
        Some("2") => (ok(json!([pull(101)])), None),
        _ => (ok(json!([])), None),
    });
    let prs = pulls::list_pull_requests(&api.gh, "o", "r", None, None).await.unwrap();
    assert_eq!((prs.len(), prs[100].number), (101, 101));
    let mut urls = api.urls();
    urls.sort();
    let page = |n: u8| format!("/repos/o/r/pulls?state=open&per_page=100&page={n}");
    assert_eq!(urls, ["/repos/o/r/pulls?state=open&per_page=100".to_string(), page(2), page(3), page(4)]);

    let notification = |id: u64| json!({ "id": id.to_string(), "reason": "mention", "updated_at": "", "subject": { "title": "t", "type": "Issue", "url": null }, "repository": { "full_name": "o/r", "html_url": "h" } });
    let api = paged_api(move |seen| match query_param(&seen.path, "page").as_deref() {
        None => (ok(Value::Array((1..=50).map(notification).collect())), Some("/notifications?per_page=50&page=2".into())),
        _ => (ok(json!([notification(51)])), None),
    });
    assert_eq!(inbox::get_notifications(&api.gh).await.unwrap().unwrap().len(), 51);
}

#[tokio::test]
async fn a_typed_token_is_kept_only_once_it_works_and_never_comes_back() {
    let api = signed_out(|seen| match seen.auth.as_deref() {
        Some("Bearer good") => ok(json!({ "login": "ana", "name": null, "avatar_url": "https://a/ana" })),
        _ => (401, Some(json!({ "message": "Bad credentials" }))),
    });
    assert_eq!(repos::save_token(&api.gh, "  ").await.unwrap_err(), msg!("github.tokenRequired").into());
    assert_eq!(repos::save_token(&api.gh, "bad").await.unwrap_err(), AppError::raw("Bad credentials"));
    assert_eq!(api.token(), None);
    let user = repos::save_token(&api.gh, " good\n").await.unwrap();
    assert_eq!(to_json(user), json!({ "login": "ana", "name": null, "avatarUrl": "https://a/ana" }));
    assert_eq!(api.token().as_deref(), Some("good"));
    let typo = GitHub::at("http://127.0.0.1:1", &api.dir.0, "evil.com/x");
    assert_eq!(repos::save_token(&typo, "good").await.unwrap_err(), msg!("github.invalidHost", "evil.com/x").into());
}

#[tokio::test]
async fn the_identity_suggestion_offers_verified_e_mails_or_the_public_one() {
    let me = json!({ "id": 7, "login": "ana", "name": "Ana", "email": "ana@public.dev" });
    let verified = json!([{ "email": "ana@work.dev", "verified": true }, { "email": "old@x.dev", "verified": false }, { "email": "7+ana@users.noreply.github.com", "verified": true }]);
    let api = api(routes(vec![("/user", one(ok(me.clone()))), ("/user/emails", one(ok(verified)))]));
    let suggestion = to_json(repos::get_identity_suggestion(&api.gh).await.unwrap());
    assert_eq!(suggestion, json!({ "login": "ana", "name": "Ana", "noreply": "7+ana@users.noreply.github.com", "emails": ["ana@work.dev"] }));
    let api = api_with_user_only(me);
    assert_eq!(to_json(repos::get_identity_suggestion(&api.gh).await.unwrap())["emails"], json!(["ana@public.dev"]));
}

fn api_with_user_only(me: Value) -> Api {
    api(routes(vec![("/user", one(ok(me))), ("/user/emails", one((403, Some(json!({ "message": "no scope" })))))]))
}

// --- device flow (no TypeScript test covered it) ---

#[tokio::test]
async fn the_device_flow_stores_the_token_and_returns_only_the_account() {
    let api = signed_out(|seen| match seen.path.as_str() {
        "/login/device/code" => ok(json!({ "device_code": "dc", "user_code": "ABCD-1234", "verification_uri": "https://github.com/login/device", "expires_in": 900, "interval": 1 })),
        "/login/oauth/access_token" => ok(json!({ "access_token": "oauth-token", "token_type": "bearer" })),
        "/user" => ok(json!({ "login": "ana", "name": "Ana", "avatar_url": "https://a/ana" })),
        _ => not_found(),
    });
    let base = api.gh.rest_base().unwrap();
    let start = device_flow::start_device_flow("github.com", &base).await.unwrap();
    assert_eq!(to_json(&start)["userCode"], "ABCD-1234");
    assert!(to_json(&start).get("verificationUriComplete").is_none());
    let sent: Value = serde_json::from_str(&api.bodies()[0]).unwrap();
    assert_eq!(sent["scope"], "repo workflow");
    let dir = api.dir.0.clone();
    let result = device_flow::poll_device_flow(&start.flow_id, &base, |host| GitHub::at(&base, &dir, host)).await;
    assert_eq!(to_json(result), json!({ "status": "success", "user": { "login": "ana", "name": "Ana", "avatarUrl": "https://a/ana" } }));
    assert_eq!(api.token().as_deref(), Some("oauth-token"));
    // The flow is over: polling it again finds nothing.
    let again = device_flow::poll_device_flow(&start.flow_id, &base, |host| GitHub::at(&base, &dir, host)).await;
    assert_eq!(to_json(again), json!({ "status": "error", "errorMessage": to_json(msg!("github.loginExpired")) }));
}

#[tokio::test]
async fn the_device_flow_can_be_cancelled_and_is_only_for_github_com() {
    let api = signed_out(|seen| match seen.path.as_str() {
        "/login/device/code" => ok(json!({ "device_code": "dc", "user_code": "C", "verification_uri": "u", "verification_uri_complete": "u?c", "expires_in": 900, "interval": 1 })),
        _ => ok(json!({ "error": "authorization_pending" })),
    });
    let base = api.gh.rest_base().unwrap();
    assert_eq!(device_flow::start_device_flow("github.example.com", &base).await.unwrap_err(), msg!("github.deviceFlowGithubOnly").into());
    let start = device_flow::start_device_flow("github.com", &base).await.unwrap();
    assert_eq!(start.verification_uri_complete.as_deref(), Some("u?c"));
    let flow_id = start.flow_id.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        device_flow::cancel_device_flow(&flow_id);
    });
    let dir = api.dir.0.clone();
    let result = device_flow::poll_device_flow(&start.flow_id, &base, |host| GitHub::at(&base, &dir, host)).await;
    assert_eq!(to_json(result), json!({ "status": "cancelled" }));
    assert_eq!(api.token(), None);
}

/// A flow whose polls are answered by `poll` (their number, from 0), and whose account is read by `account` (its number too).
async fn device_sign_in(poll: impl Fn(usize) -> Answer + Send + 'static, account: impl Fn(usize) -> Answer + Send + 'static, cancel_after_ms: Option<u64>) -> (Value, Option<String>) {
    let (polls, reads) = (std::sync::atomic::AtomicUsize::new(0), std::sync::atomic::AtomicUsize::new(0));
    let api = signed_out(move |seen| match seen.path.as_str() {
        "/login/device/code" => ok(json!({ "device_code": "dc", "user_code": "C", "verification_uri": "u", "expires_in": 900, "interval": 0.05 })),
        "/login/oauth/access_token" => poll(polls.fetch_add(1, std::sync::atomic::Ordering::SeqCst)),
        _ => account(reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst)),
    });
    let base = api.gh.rest_base().unwrap();
    let start = device_flow::start_device_flow("github.com", &base).await.unwrap();
    if let Some(after) = cancel_after_ms {
        let flow_id = start.flow_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(after)).await;
            device_flow::cancel_device_flow(&flow_id);
        });
    }
    let dir = api.dir.0.clone();
    let result = device_flow::poll_device_flow(&start.flow_id, &base, |host| GitHub::at(&base, &dir, host)).await;
    (to_json(result), api.token())
}

#[tokio::test]
async fn the_device_flow_outlives_a_failed_poll_but_not_a_github_that_stays_down() {
    let token = || ok(json!({ "access_token": "oauth-token" }));
    let (result, stored) = device_sign_in(move |n| if n < 2 { (502, Some(json!({}))) } else { token() }, |_| ok(json!({ "login": "ana" })), None).await;
    assert_eq!((&result["status"], stored.as_deref()), (&json!("success"), Some("oauth-token")));
    let (result, _) = device_sign_in(|_| (502, Some(json!({}))), |_| ok(json!({ "login": "ana" })), None).await;
    assert_eq!(result["errorMessage"], to_json(msg!("github.deviceFlowPollFailed", 502, "{}")));
    // The code is spent once the token came: a bad moment of the account's address must not lose it.
    let (result, stored) = device_sign_in(move |_| token(), |n| if n < 2 { (502, Some(json!({}))) } else { ok(json!({ "login": "ana" })) }, None).await;
    assert_eq!((&result["status"], stored.as_deref()), (&json!("success"), Some("oauth-token")));
}

#[tokio::test]
async fn a_sign_in_closed_while_the_account_is_read_stores_no_token() {
    let slow_account = |_| {
        std::thread::sleep(Duration::from_millis(600));
        ok(json!({ "login": "ana" }))
    };
    let (result, stored) = device_sign_in(|_| ok(json!({ "access_token": "oauth-token" })), slow_account, Some(350)).await;
    assert_eq!((result, stored), (json!({ "status": "cancelled" }), None));
}

#[test]
fn the_oauth_app_info_names_the_scopes_and_where_to_revoke() {
    let info = to_json(device_flow::get_oauth_app_info());
    assert_eq!(info["scopes"], json!(["repo", "workflow"]));
    assert_eq!(info["revokeUrl"], format!("https://github.com/settings/connections/applications/{}", info["clientId"].as_str().unwrap()));
}

// --- The user's protected branches (ai_rules.rs) ---

#[tokio::test]
async fn the_assistant_cannot_merge_a_pull_request_into_a_protected_branch() {
    let ask = |protected: &'static str, routes: Vec<(&'static str, Answer)>| async move {
        let Api { gh, seen: _, dir } = api(pr_routes(routes));
        crate::settings::set_app_settings(&dir.0, json!({ "aiProtectedBranches": [protected] }).as_object().unwrap().clone()).unwrap();
        let (ctx, _) = Ctx::for_test(dir.0.clone());
        let args = [json!("github.com"), json!("o"), json!("r"), json!(84), json!("merge")];
        crate::ai_rules::check(&ctx, "github:mergePullRequest", &Args(&args), |_| gh).await
    };
    // `pr()` goes from feature into main: only the base counts.
    assert_eq!(ask("main", vec![("/pulls/84", ok(pr()))]).await, Err(msg!("ai.protectedBranchBlocked", "main").into()));
    assert_eq!(ask("feature", vec![("/pulls/84", ok(pr()))]).await, Ok(()));
    // Without knowing the base, the merge does not go ahead.
    assert!(ask("main", vec![]).await.is_err());
}

#[tokio::test]
async fn same_named_jobs_of_two_workflows_are_two_checks() {
    let job = |id: u64, suite: u64, conclusion: &str, at: &str| {
        with(check_run(id, conclusion), json!({ "name": "build", "started_at": at, "app": { "slug": "github-actions" }, "check_suite": { "id": suite } }))
    };
    // Workflow 7 ran twice (push, pull_request): its newest passed. Workflow 8 failed before that.
    let runs = [job(1, 11, "failure", "2026-12-10T00:00:01Z"), job(2, 12, "success", "2026-12-10T00:00:03Z"), job(3, 13, "failure", "2026-12-10T00:00:02Z")];
    let api = api(issue_routes(vec![
        ("/repos/acme/site/commits/main/check-runs", json!({ "total_count": 3, "check_runs": runs })),
        ("/repos/acme/site/commits/main/status", json!({ "sha": "abc", "total_count": 0, "statuses": [] })),
        ("/repos/acme/site/actions/runs", json!({ "total_count": 3, "workflow_runs": [
            { "check_suite_id": 11, "workflow_id": 7 }, { "check_suite_id": 12, "workflow_id": 7 }, { "check_suite_id": 13, "workflow_id": 8 }
        ] })),
    ]));
    let report = actions::get_ci_failures(&api.gh, "acme", "site", "main").await.unwrap();
    assert_eq!(report.failures.len(), 1);
    assert!(api.urls().iter().any(|url| url.contains("/check-runs/3") || url.contains("/jobs/3")), "{:?}", api.urls());
}
