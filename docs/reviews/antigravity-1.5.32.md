# Antigravity CLI 1.5.32 review

The [CLI changelog](https://antigravity.google/docs/changelog/) covers the candidate update from 1.5.13. All six managed manifests advanced to [1.6.0](antigravity-1.6.0.md). The compiled pin remains 1.5.13. This page records the earlier interval.

| Version | Disposition and evidence                                                                                   |
| ------- | ---------------------------------------------------------------------------------------------------------- |
| 1.5.14  | Thinking stays on ACP. Swarm and remote controls are not adopted.                                          |
| 1.5.15  | Native compaction controls remain CLI-owned. Certification now ends before 1.5.26.                         |
| 1.5.16  | Adopt the user skills directory. Verify subagent permissions and checklist events live.                    |
| 1.5.17  | Inherit OAuth refresh and command wakeups on upgrade. Terminal selection is out of scope.                  |
| 1.5.18  | Inherit attachment and file permission fixes on upgrade.                                                   |
| 1.5.19  | Conversation cleanup is not adopted. Recheck bounded tool output on the candidate.                         |
| 1.5.20  | Keep live-session compaction under the session owner.                                                      |
| 1.5.21  | Prefer stable then the highest skill version. Covered by AntigravitySkills tests.                          |
| 1.5.22  | Map edit_file paths from the 1.6.0 capture. Keep the print-mode quota reader.                              |
| 1.5.23  | Native fork needs a capability, durable receipt and verified boundaries.                                   |
| 1.5.24  | Terminal themes and remote dictation are not adopted.                                                      |
| 1.5.25  | Defer auto-review annotations until permission payloads are captured.                                      |
| 1.5.26  | Request eager F5 schemas. The 1.6.0 trace classifies both lazy calls as execute, so F5 refuses both.       |
| 1.5.27  | Defer audio and video until shared attachment limits and capability checks are implemented.                |
| 1.5.28  | Defer login and logout commands pending isolation tests. Usage indicators are not adopted.                 |
| 1.5.29  | Keep embedded HTML inert. Terminal diff filters are not adopted.                                           |
| 1.5.30  | Recheck saved allow rules before read-only prompts. Expand home paths in skill configuration.              |
| 1.5.31  | Keep polling out of live sessions. Verify family defaults on a real model switch.                          |
| 1.5.32  | No admin settings UI. Verify credential separation, private readers and packaging before changing the pin. |

The [entry index](harness-release-index.md#antigravity) covers improvements and fixes through the frozen target.

## ACP and permission review

These identifiers use the [published entry order](harness-release-index.md#antigravity). Later candidate observations are evidence about the separately installed 1.6.0 binary. They do not certify 1.5.32.

| Entries                             | F5 decision and evidence                                                                                                                                                                                                                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 14.10–11, 16.7, 17.13, 18.3         | Inherit CLI changes to external file access, enterprise rules and URI matching. F5 still starts workflow sessions outside Auto. The edit-location tests independently check containment. Windows has no certification row.                                                                                |
| 15.11–14                            | Inherit history replay, slash commands with attachments, child completion and cancellation fixes. Keep the ACP event barrier. The candidate capture exercises cold resume and a cancel followed by a new prompt.                                                                                          |
| 16.12, 22.18, 28.34, 29.39          | Inherit child permission forwarding, parent notification and elicitation fixes. Child-work discovery alone cannot prove question and approval delivery. A controlled child question and permission request remain live checks.                                                                            |
| 19.11–12, 22.2                      | Keep the raw-output bound and diagnostic scrubber when new successful results arrive. Do not reinstate removed grants. Adopt atomic edits as a single edit row with all reported targets checked.                                                                                                         |
| 20.4–5, 23.2, 23.11                 | Keep ACP conversation identity scoped to the agent. The headless exit fix gives no authority to replay an ACP prompt. The candidate exposes fork and session-specific missing-resource errors. Automatic session replacement remains deferred until delivery tests cover partial output and cancellation. |
| 23.9–10, 24.14–15                   | Inherit shared-rule preservation, single-call asks, concurrent rule edits and enterprise allowlist enforcement. The settings reader still refuses malformed rules and the test races an atomic usage-poll replacement.                                                                                    |
| 24.10, 26.10–11, 28.15              | Inherit suppression of unrelated resumes, exclusion of client credentials from saved conversations and framing fixes. The candidate resumes an isolated conversation. No history importer or credential copying is enabled in the adapter.                                                                |
| 25.3, 26.1, 26.5                    | Auto-review explanations remain deferred. HTTP worked with an eager per-session thread server. The lazy control produced two execute calls, both refused by the fixture test. Tool labels are display-only.                                                                                               |
| 26.21–22, 27.12–13, 28.28–31        | Inherit account cleanup, stale response rejection, hook decisions, OAuth scope handling and stricter grants. A successful tools call does not certify login isolation. The authentication checks below remain mandatory.                                                                                  |
| 27.1, 31.29, 32.43–44               | No new attachment support. Native type checking and descriptor fallback do not enforce a shared encoded-size limit in F5.                                                                                                                                                                                 |
| 28.20, 30.17, 31.1                  | Keep print-mode usage separate from the ACP command. Fractionless groups cannot imply exhaustion or recovery. The candidate capture reports the command. In-session usage is deferred.                                                                                                                    |
| 29.7, 29.20, 29.25, 29.32–33, 29.40 | Inherit owner-only MCP configuration, settings save errors, authorization cleanup and file checks. The adapter owns its profile settings and treats a failed permission check as unsent.                                                                                                                  |
| 30.6–7, 30.10–12                    | Native command matching, URL governance and hook processing do not replace the ACP checks. The startup-rule control showed that saved allowances can bypass client approval. Skill path expansion has separate containment and scan-budget tests.                                                         |
| 31.2, 31.8, 31.12, 31.22            | Keep the provider's effort default and re-read options after model changes. Inherit wildcard restrictions, MCP cleanup and auth-rebind settlement. The candidate exposes per-model effort lists.                                                                                                          |
| 32.1, 32.8–9, 32.18–19              | Inherit native governance, child state, wildcard checks and safer settings writes. F5 writes its own profile atomically and exposes no admin settings editor.                                                                                                                                             |
| 32.31–32, 32.38, 32.46, 32.48–49    | Inherit compaction environment handling, session filtering, enterprise endpoint selection, OAuth rebinding and child cleanup. The outcome tests exercise third-party quota classification. A real error step is still required before enabling the private reader.                                        |

## Release gates

The [CLI release details](https://antigravity.google/api/changelog-details/cli.json) name the eager metadata field. The [upstream ACP integration report](https://github.com/pingdotgg/t3code/issues/53720) shows the array of server names. The session metadata tests cover both HTTP thread tools and independent prompt guidance. The 1.6.0 capture confirms eager F5 reads. Both lazy wrapper requests have the mutating `execute` kind.

The read-only certification stops before 1.5.26, including when the updater installs a newer build. The manifest refresh script defaults to the frozen 1.5.32 target and rejects a different version before downloading. Pass 1.6.0 explicitly for the separate candidate audit.

Follow the [current candidate checks](antigravity-1.6.0.md#certification) before any pin change. The historical 1.5.32 interval has no live certification of its own. A compiled downgrade does not override a newer managed installation. Withdraw a faulty release in both active resolution and update selection without deleting installations.
