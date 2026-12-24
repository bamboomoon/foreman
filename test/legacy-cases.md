# 旧调度器用例的去向

对照 `auto-dev/tests`。旧仓库停用后删除本文件。

## 已搬到规则测试或随机模拟

| 旧用例 | 现在由谁保证 |
|---|---|
| `test_simultaneous_race_lowest_comment_id_wins`、`test_single_machine_wins_and_second_skips_without_posting` | 规则“同一轮编号最小的获胜”，模拟的多机抢单 |
| `test_release_increments_next_issue_attempt`、`test_closed_cr_settles_without_blocking_and_can_be_requeued`、`test_requeued_issue_whose_claim_was_never_released_is_dispatched` | 规则“关闭后只有重新打的标签才算重做” |
| `test_attempt_lost_after_a_rejected_cr_is_still_reported`、`test_a_written_off_session_settling_late_leaves_the_newer_attempt_alone` | 规则“重做不沿用上一轮的进度” |
| `test_qa_issues_are_never_claimed_only_auto_queued_is_claimed`、`test_blocked_issues_are_skipped_until_unblocked` | 规则“只认打了标签的单”“依赖” |
| `test_running_resets_and_unknown_keeps_the_idle_mark` | 规则“读不到状态时什么都不启动” |
| `test_a_dev_that_ends_without_a_cr_is_explained_once_even_if_labelling_fails`、`test_settle_blocks_dev_without_cr_…`、`test_lost_session_on_this_machine_is_blocked_and_explained_once` | 规则“会话结束却……”“崩溃重试一次” |
| `test_launch_is_saved_even_if_the_tick_dies_right_after`、`test_launch_that_raises_keeps_the_claim_and_is_recovered`、`test_refused_launch_hands_the_issue_back` | 固定编号，模拟里在任意动作之间崩溃 |
| `test_requeued_issue_continues_its_original_dev_conversation`、`test_babysit_returns_to_idle_dev_across_ticks` | 规则“续接原来的会话”“回最近改代码的会话” |
| `test_review_escalation_resumes_twice_then_new_sessions_then_blocks`、`test_fix_forwards_ceiling_marks_cr_blocked_and_pass_marks_ready` | 规则“返工” |
| `test_parallel_dispatch_one_batched_babysit_and_no_settle_wait`、`test_late_old_sha_fail_does_not_pollute_new_head`、`test_human_push_during_r2_supersedes_stale_r2_and_starts_fresh_r1` | 规则“检查” |
| `test_crashed_reviewer_retries_once_then_blocks`、`test_r2_missing_marker_does_not_early_settle_on_r1_and_retries_then_blocks` | 规则“没有结论：追问一次，再换新会话” |
| `test_no_push_babysit_rereviews_only_failed_reviewers_and_marks_ready`、`test_no_push_babysit_rereview_rejection_blocks_without_second_babysit` | 规则“只由没过的审核者复审” |
| `test_require_ci_blocks_none_ci_and_rereview_passes_prior_sha`（CI 部分） | 规则“CI 一直没出现” |
| `test_manual_session_intervention_defers_dev_block_and_review_and_fast_settles` | 规则“人 30 分钟内在会话里说过话” |
| `test_held_until_the_reset_then_resumed_once_and_the_label_goes`、`test_no_antigravity_launch_while_waiting`、`test_other_runtimes_keep_launching`、`test_running_dry_again_waits_for_the_new_reset`、`test_no_resume_once_a_human_closed_or_blocked_the_work`、`test_dev_is_shown_on_its_issue_and_not_blocked` | 规则“额度”，模拟里的额度用完；其中续跑的部分不要了，交给 Usage Auto Resume |
| 几个随机交错用例（`ReviewBarrierInvariantTests`、`test_one_machine`、`test_two_machines`） | `simulation-*.test.ts` |

## 不搬

| 旧用例 | 原因 |
|---|---|
| `test_settles_only_after_the_end_is_seen_twice_unchanged`、`test_new_activity_restarts_the_confirmation` | 会话是否结束只看 Paseo，不另加确认时间 |
| `test_dead_machines_claim_is_orphaned_…`、`test_what_is_not_an_orphan`、`test_closed_cr_on_any_attempt_…`、`test_dead_machine_claim_expires_lease_…`、`test_babysit_lease_takeover_…`、`test_two_machines_split_reviewers_…`、`test_idle_review_repair_waits_across_machines_…` | 没有租约：一张单只归一台机器，换机器由人打 `auto:release` |
| `test_late_cr_unblocks_once_and_a_later_human_block_wins`、`test_a_lost_session_that_publishes_after_all_is_unblocked` | 停下后只有人打标签才继续 |
| `test_unreadable_dev_session_blocks_resume_but_not_review` | 现在读不到状态时审核也不启动 |
| `test_conflict_is_not_a_task_babysit_handles_it_when_triggered_otherwise` | 冲突现在会触发返工 |
| `test_per_kind_cap_allows_parallel_review_and_dev_but_not_two_reviews` | 名额按单算，不按会话算 |
| `test_a_long_wait_is_left_to_the_human_but_ends_the_pause` | 程序不续跑，等多久都由人或 Usage Auto Resume 决定 |
| `test_repair_edits_labels_before_releasing`、`test_repaired_labels_are_what_dispatch_sees` | 没有单独的修复步骤，每一步都重新读事实、恢复标签 |
| `test_legacy_markers_and_state_stay_compatible`、`test_schedule_*`、`test_antigravity_jobs_become_app_automations` | 旧格式和旧安装方式 |
| `test_routing.py` | 不再自动挑模型，由返工表决定 |

## 留到后面几步

| 旧用例 | 什么时候 |
|---|---|
| `test_nothing_is_claimed_where_sessions_cannot_start`、`test_failed_lookup_…`、`test_one_projects_crash_…`、`test_failed_issue_listing_…`、`test_no_repair_on_dry_run_or_while_paused`、`test_a_lost_message_is_sent_again_later`、`test_a_failed_label_edit_is_retried`、`test_closed_control_issue_pauses_claims` | 已搬到 `engine.test.ts`。改成在设置页开“全队暂停”，关闭设置 Issue 不影响运行 |
| `test_a_draft_cr_does_not_unblock` | 已搬到 `rules.test.ts`：草稿不审核，自然不会完成，也就不放行后续单 |
| `test_stacked_chain_…`、`test_transitive_linear_stack_blockers_…`、`test_unrelated_blockers_are_merged_…`、`test_one_open_blocker_…`、`test_pushed_attempt_branches_lists_newest_first` | 已搬到 `git.test.ts`；接手时直接用原分支，不再有多个尝试分支 |
| `test_rereview_uses_full_pr_…`、`test_prompts.py` | 提示词已重写，旧用例逐字比对文字，不搬 |
| `test_forge.py`、`test_runtime.py`、`test_agy_state.py`、`test_quota.py` 里识别额度错误的部分、`test_state_block_roundtrip_preserves_surrounding_prose` | 已搬到 `github.test.ts` 和 `transcript.test.ts`；GitLab 部分留到第 5 步 |
| `test_review_digest_*`、`test_qa_daily_*`、`test_periodic_job_*`、`test_a_periodic_job_is_shown_on_the_control_issue` | 已搬到 `periodic.test.ts`：没有新提交就跳过、跑完才记下检查到哪、结果写进记录 Issue。上次的 PR 还开着就不做，改由模板里的提示词负责 |
