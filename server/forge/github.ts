import { ISSUE_STATUS, PR_STATUS, type Claim, type JournalEntry, type JournalEvent, type Label, type Labels, type PullRequest, type Ref, type Task, type Time, type TriageRecord, type Verdict } from "../model.ts";
import { dependencyState, type ClaimOffer } from "../ownership.ts";
import { winners } from "../journal.ts";
import { CommandError, run } from "../run.ts";
import type { Forge, NumberedDependency, RunClaim, Snapshot, TriageCandidate, TriageClaim } from "./forge.ts";
import { ignored, ignoredBody, isOurs, readable, readMarker } from "./markers.ts";
import { claimText, journalText } from "./texts.ts";

const COMMENTS = `comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { databaseId body createdAt author { __typename login } } }`;
const LABELS = `labels(first: 50) { nodes { name } }`;
const EVENTS = (types: string) => `timelineItems(last: 100, itemTypes: [${types}]) { nodes {
  __typename ... on LabeledEvent { createdAt label { name } } ... on ClosedEvent { createdAt } } }`;

const ISSUE = `number title url body state stateReason ${LABELS} ${COMMENTS} ${EVENTS("LABELED_EVENT, CLOSED_EVENT")}`;
const BLOCKERS = `subIssuesSummary { total completed }
  blockedBy(first: 50) { nodes { number state stateReason repository { nameWithOwner } ${LABELS} ${COMMENTS} } }`;
const PR = `number title url state isDraft createdAt closedAt headRefOid headRefName baseRefName isCrossRepository mergeable
  ${LABELS} ${COMMENTS} ${EVENTS("LABELED_EVENT, CLOSED_EVENT")}
  commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
  reviews(first: 100) { nodes { databaseId body author { __typename login } } }
  reviewThreads(first: 100) { nodes { id isResolved comments(last: 1) { nodes { databaseId author { __typename login } } } } }`;

interface Comment { databaseId: number; body: string; createdAt: string; author: Author | null }
interface Author { __typename: string; login: string }
interface Nodes<T> { nodes: T[] }
interface Page<T> extends Nodes<T> { pageInfo: { hasNextPage: boolean; endCursor: string | null } }
type TimelineEvent = { __typename: "LabeledEvent"; createdAt: string; label: { name: string } } | { __typename: "ClosedEvent"; createdAt: string };

interface Commented { number: number; labels: Nodes<{ name: string }>; comments: Page<Comment> }
interface IssueNode extends Commented {
  title: string; url: string; body?: string; state: "OPEN" | "CLOSED"; stateReason: string | null; timelineItems: Nodes<TimelineEvent>;
  subIssuesSummary: { total: number; completed: number }; blockedBy: Nodes<BlockerNode>;
}
interface BlockerNode extends Commented { state: "OPEN" | "CLOSED"; stateReason: string | null; repository: { nameWithOwner: string } }
export interface PrNode extends Commented {
  title: string; url: string; state: "OPEN" | "MERGED" | "CLOSED"; isDraft: boolean; createdAt: string; closedAt: string | null;
  headRefOid: string; headRefName: string; baseRefName: string; isCrossRepository: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN"; timelineItems: Nodes<TimelineEvent>;
  commits: Nodes<{ commit: { committedDate: string; statusCheckRollup: { state: string } | null } }>;
  reviews: Nodes<{ databaseId: number; body: string; author: Author | null }>;
  reviewThreads: Nodes<{ id: string; isResolved: boolean; comments: Nodes<{ databaseId: number; author: Author | null }> }>;
}

const time = (iso: string): Time => Date.parse(iso);
const ALL_LABELS = [...ISSUE_STATUS, ...PR_STATUS, "auto:qa", "auto:bug", "auto:bug-triaged", "auto:pr", "auto:resume", "auto:release", "auto:quota"] as const;
const isPerson = (author: Author | null) => author?.__typename !== "Bot";

export const workBranch = (issue: number, round: number) => `auto/issue-${issue}${round > 1 ? `-r${round}` : ""}`;
export const numberOf = (ref: Ref) => Number(ref.split(":")[1]);

// ---- 把 GitHub 的数据翻译成事实（纯函数） ----

function labelsOf(node: Commented & { timelineItems: Nodes<TimelineEvent> }): Labels {
  const labels: Labels = {};
  for (const { name } of node.labels.nodes) {
    if (!(ALL_LABELS as readonly string[]).includes(name)) continue;
    const added = node.timelineItems.nodes.findLast((e) => e.__typename === "LabeledEvent" && e.label.name === name);
    labels[name as Label] = added ? time(added.createdAt) : 0;
  }
  return labels;
}

function entryLabelsOf(node: Commented & { timelineItems: Nodes<TimelineEvent> }, wanted: string[]): Record<string, Time> {
  const result: Record<string, Time> = {};
  const set = new Set(wanted);
  for (const { name } of node.labels.nodes) {
    if (!set.has(name)) continue;
    const added = node.timelineItems.nodes.findLast((e) => e.__typename === "LabeledEvent" && e.label.name === name);
    result[name] = added ? time(added.createdAt) : 0;
  }
  return result;
}

function triageClaimsIn(comments: { id: number; body: string }[]): TriageClaim[] {
  return comments.flatMap(({ id, body }) => {
    const data = readMarker<Omit<TriageClaim, "id">>(body, "triage-claim");
    return data ? [{ ...data, id }] : [];
  });
}

export function triageIn(comments: Comment[]): TriageRecord[] {
  return comments.flatMap((c) => {
    const data = readMarker<Omit<TriageRecord, "report">>(c.body, "triage");
    if (!data) return [];
    const report = ignoredBody(c.body);
    return [{ ...data, ...(report && { report }) }];
  });
}

function isInternalIssue(body?: string): boolean {
  return Boolean(body && (readMarker(body, "job") !== undefined || body.startsWith("<!-- foreman:settings -->")));
}

function closedAt(node: { timelineItems: Nodes<TimelineEvent> }): { lastClosedAt?: Time } {
  const closed = node.timelineItems.nodes.findLast((e) => e.__typename === "ClosedEvent");
  return closed ? { lastClosedAt: time(closed.createdAt) } : {};
}

export function claimsIn(comments: Comment[]): Claim[] {
  return comments.flatMap((c) => {
    const data = readMarker<Omit<Claim, "id">>(c.body, "claim");
    return data ? [{ ...data, id: c.databaseId, ...(c.createdAt && { at: time(c.createdAt) }) }] : [];
  });
}

const journalIn = (comments: Comment[]) => comments.flatMap((c) => readMarker<JournalEvent[]>(c.body, "journal") ?? []);

function notesIn(comments: Comment[]): Record<string, string> {
  return Object.fromEntries(comments.flatMap((c) => {
    const note = readMarker<{ key: string; value: string }>(c.body, "note");
    return note ? [[note.key, note.value]] : [];
  }));
}

export function pullRequestFacts(node: PrNode, trunk: string): PullRequest {
  const commit = node.commits.nodes.at(-1)?.commit;
  const rollup = commit?.statusCheckRollup?.state;
  const feedback = [
    ...node.comments.nodes.filter((c) => isPerson(c.author) && !isOurs(c.body)).map((c) => `c${c.databaseId}`),
    ...node.reviews.nodes.filter((r) => isPerson(r.author) && r.body.trim() && !isOurs(r.body)).map((r) => `r${r.databaseId}`),
    // 带上最后一条回复的编号，人又回复时算新的意见
    ...node.reviewThreads.nodes.filter((t) => !t.isResolved && isPerson(t.comments.nodes.at(-1)?.author ?? null))
      .map((t) => `t${t.comments.nodes.at(-1)?.databaseId ?? t.id}`),
  ];
  return {
    number: node.number,
    state: node.state === "OPEN" ? "open" : node.state === "MERGED" ? "merged" : "closed",
    draft: node.isDraft,
    ...closedAt(node),
    ...(node.closedAt && { lastClosedAt: time(node.closedAt) }),
    head: node.headRefOid,
    headAt: Math.max(time(node.createdAt), commit ? time(commit.committedDate) : 0),
    stacked: node.baseRefName !== trunk,
    labels: labelsOf(node),
    ci: !rollup ? "none" : rollup === "SUCCESS" ? "passed" : rollup === "FAILURE" || rollup === "ERROR" ? "failed" : "pending",
    mergeable: node.mergeable === "MERGEABLE" ? "clean" : node.mergeable === "CONFLICTING" ? "conflict" : "unknown",
    verdicts: node.comments.nodes.flatMap((c) => readMarker<Verdict>(c.body, "verdict") ?? []),
    feedback,
  };
}

/** 进度记录：没有 PR 时在 Issue 上，有了之后在 PR 上 */
export function journalOf(issue: Comment[], pr: Comment[]): JournalEvent[] {
  return [...journalIn(issue), ...journalIn(pr)].map((e, i) => ({ e, i })).sort((a, b) => a.e.round - b.e.round || a.i - b.i).map(({ e }) => e);
}

const latestFreshRound = (claims: Claim[]) => winners(claims).findLast((c) => c.fresh)?.round ?? 1;

// ---- 读写 GitHub ----

export class GitHub implements Forge {
  readonly words = { platform: "GitHub", cli: "gh", pr: "PR" };
  private readonly repo: string;
  private readonly project: string;
  private readonly trunk: string;
  private readonly vars: { owner: string; name: string };

  constructor(repo: string, trunk: string) {
    this.repo = repo;
    this.project = repo;
    this.trunk = trunk;
    const [owner, name] = repo.split("/");
    if (!owner || !name) throw new Error(`仓库地址应为 owner/name：${repo}`);
    this.vars = { owner, name };
  }

  private async query<T>(body: string, args = "", extra: Record<string, unknown> = {}): Promise<T> {
    const query = `query($owner: String!, $name: String!${args}) { repository(owner: $owner, name: $name) { ${body} } }`;
    const { stdout } = await run("gh", ["api", "graphql", "--input", "-"], { input: JSON.stringify({ query, variables: { ...this.vars, ...extra } }) });
    const { data, errors } = JSON.parse(stdout) as { data?: { repository: T | null }; errors?: { message: string }[] };
    if (errors?.length || !data?.repository) throw new CommandError(`GitHub 查询失败：${errors?.map((e) => e.message).join("；") ?? "读不到仓库"}`);
    return data.repository;
  }

  private async rest<T>(method: string, path: string, body?: unknown, allow?: number[]): Promise<T | undefined> {
    const input = body === undefined ? {} : { input: JSON.stringify(body) };
    const { code, stdout } = await run("gh", ["api", "-X", method, `repos/${this.repo}/${path}`, ...(body === undefined ? [] : ["--input", "-"])], { ...input, ...(allow && { allow }) });
    return code === 0 && stdout ? (JSON.parse(stdout) as T) : undefined;
  }

  /** 评论超过一页时读全：认领和进度记录都不能漏 */
  private async complete<T extends Commented>(node: T): Promise<T> {
    const comments = [...node.comments.nodes];
    let page = node.comments.pageInfo;
    while (page.hasNextPage) {
      const more = await this.query<{ issueOrPullRequest: { comments: Page<Comment> } }>(
        `issueOrPullRequest(number: $number) { ... on Issue { ${COMMENTS.replace("first: 100", "first: 100, after: $after")} } ... on PullRequest { ${COMMENTS.replace("first: 100", "first: 100, after: $after")} } }`,
        ", $number: Int!, $after: String",
        { number: node.number, after: page.endCursor },
      );
      comments.push(...more.issueOrPullRequest.comments.nodes);
      page = more.issueOrPullRequest.comments.pageInfo;
    }
    return { ...node, comments: { ...node.comments, nodes: comments } };
  }

  async prepare(): Promise<void> {
    const { stdout } = await run("gh", ["label", "list", "-R", this.repo, "--limit", "1000", "--json", "name"]);
    const existing = new Set((JSON.parse(stdout) as { name: string }[]).map((l) => l.name));
    for (const name of ALL_LABELS) if (!existing.has(name)) await run("gh", ["label", "create", name, "-R", this.repo, "--color", "5319e7", "--description", LABEL_HELP[name]]);
  }

  async list(): Promise<Ref[]> {
    const quote = (names: readonly string[]) => names.map((n) => JSON.stringify(n)).join(", ");
    const unfinished = quote(["auto:in-progress", "auto:blocked", "auto:failed"]);
    const order = "orderBy: {field: UPDATED_AT, direction: DESC}";
    const { open, closed, prs } = await this.query<Record<"open" | "closed", Nodes<{ number: number; body: string }>> & { prs: Nodes<{ number: number; headRefName: string; isCrossRepository: boolean }> }>(`
      open: issues(states: OPEN, first: 100, labels: [${quote([...ISSUE_STATUS, "auto:release"])}], ${order}) { nodes { number body } }
      closed: issues(states: CLOSED, first: 50, labels: [${unfinished}], ${order}) { nodes { number body } }
      prs: pullRequests(states: OPEN, first: 100, labels: [${quote([...PR_STATUS, "auto:pr", "auto:resume", "auto:release"])}], ${order}) { nodes { number headRefName isCrossRepository } }`);
    // 定时任务的记录 Issue 也有状态标签，但不是单
    const refs = [...open.nodes, ...closed.nodes].filter((n) => !isInternalIssue(n.body)).map((n) => `issue:${n.number}`);
    for (const pr of prs.nodes) {
      // fork 的分支推不上去，返工做不了
      if (pr.isCrossRepository) continue;
      const issue = /^auto\/issue-(\d+)(?:-r\d+)?$/.exec(pr.headRefName)?.[1];
      refs.push(issue ? `issue:${issue}` : `pr:${pr.number}`);
    }
    return [...new Set(refs)];
  }

  async read(ref: Ref): Promise<Snapshot> {
    const number = numberOf(ref);
    if (ref.startsWith("pr:")) {
      const { pullRequest } = await this.query<{ pullRequest: PrNode }>(`pullRequest(number: $number) { ${PR} }`, ", $number: Int!", { number });
      const pr = await this.complete(pullRequest);
      const comments = pr.comments.nodes;
      const task: Task = { ref, project: this.project, pr: pullRequestFacts(pr, this.trunk), claims: claimsIn(comments), journal: journalOf([], comments), notes: notesIn(comments) };
      return { task, title: pr.title, url: pr.url, prUrl: pr.url, branch: pr.headRefName, base: pr.baseRefName, upstream: [] };
    }

    const data = await this.query<{ issue: IssueNode }>(`issue(number: $number) { ${ISSUE} ${BLOCKERS} }`, ", $number: Int!", { number });
    const issue = await this.complete(data.issue);
    const claims = claimsIn(issue.comments.nodes);
    const [node, dependencies] = await Promise.all([this.pullRequestFor(number, claims), Promise.all(issue.blockedBy.nodes.map((b) => this.dependency(b)))]);
    const prComments = node?.comments.nodes ?? [];
    const triage = triageIn(issue.comments.nodes);
    const task: Task = {
      ref,
      project: this.project,
      issue: {
        open: issue.state === "OPEN",
        ...closedAt(issue),
        labels: labelsOf(issue),
        dependencies: dependencies.map(({ branch: _branch, commit: _commit, ...d }) => d),
        hasOpenChildren: issue.subIssuesSummary.total > issue.subIssuesSummary.completed,
      },
      ...(node && { pr: pullRequestFacts(node, this.trunk) }),
      claims,
      journal: journalOf(issue.comments.nodes, prComments),
      notes: { ...notesIn(issue.comments.nodes), ...notesIn(prComments) },
      ...(triage.length > 0 && { triage }),
    };
    return {
      task,
      title: issue.title,
      url: issue.url,
      branch: node?.state === "OPEN" ? node.headRefName : workBranch(number, latestFreshRound(claims)),
      ...(node && { base: node.baseRefName, prUrl: node.url }),
      upstream: dependencies.flatMap((d) => (d.pr === "open" && d.branch && d.commit && dependencyState(d) !== "landed" ? [{ number: d.number, branch: d.branch, commit: d.commit }] : [])),
    };
  }

  /** 这张单历次用过的分支上，优先开着的 PR，其次最新的 */
  private async pullRequestFor(issue: number, claims: Claim[], fields = PR): Promise<PrNode | undefined> {
    const rounds = [...new Set([1, ...claims.filter((c) => c.fresh).map((c) => c.round)])];
    const found = await this.query<Record<string, Nodes<PrNode>>>(
      rounds.map((r) => `r${r}: pullRequests(headRefName: ${JSON.stringify(workBranch(issue, r))}, last: 5) { nodes { ${fields} } }`).join("\n"),
    );
    const prs = Object.values(found).flatMap((p) => p.nodes).filter((p) => !p.isCrossRepository).sort((a, b) => b.number - a.number);
    const best = prs.find((p) => p.state === "OPEN") ?? prs[0];
    return best && fields === PR ? this.complete(best) : best;
  }

  private async dependency(blocker: BlockerNode): Promise<NumberedDependency> {
    const base = {
      number: blocker.number,
      open: blocker.state === "OPEN",
      notPlanned: blocker.stateReason === "NOT_PLANNED" || blocker.stateReason === "DUPLICATE",
      doneLabel: blocker.labels.nodes.some((l) => l.name === "auto:done"),
    };
    // 别的仓库的前置只看开没开着
    if (blocker.repository.nameWithOwner.toLowerCase() !== this.repo.toLowerCase()) return { ...base, claimed: false, doneLabel: false, pr: "none" };
    const claims = claimsIn((await this.complete(blocker)).comments.nodes);
    const node = await this.pullRequestFor(blocker.number, claims, "number state headRefName headRefOid baseRefName isCrossRepository");
    // 合进前置分支不等于进了主干
    const state = !node ? "none" : node.state === "MERGED" && node.baseRefName === this.trunk ? "merged" : node.state === "CLOSED" ? "closed" : "open";
    return { ...base, claimed: claims.length > 0, pr: state, ...(node && { branch: node.headRefName, commit: node.headRefOid }) };
  }

  private async comments(number: number): Promise<{ id: number; body: string }[]> {
    const { stdout } = await run("gh", ["api", "--paginate", "--slurp", `repos/${this.repo}/issues/${number}/comments?per_page=100`]);
    return (JSON.parse(stdout) as { id: number; body: string }[][]).flat();
  }

  async owner(ref: Ref): Promise<string | undefined> {
    const comments = await this.comments(numberOf(ref));
    return winners(claimsIn(comments.map((c) => ({ databaseId: c.id, body: c.body, createdAt: "", author: null })))).at(-1)?.machine;
  }

  async claim(ref: Ref, machine: { id: string; name: string }, offer: ClaimOffer): Promise<void> {
    const data: Omit<Claim, "id"> = { machine: machine.id, name: machine.name, ...offer };
    await this.rest("POST", `issues/${numberOf(ref)}/comments`, { body: ignored("claim", data, claimText(machine.name, offer)) });
  }

  async label(number: number, add: Label[], remove: Label[]): Promise<void> {
    // 先加后减，中途失败也不会丢掉状态
    if (add.length) await this.rest("POST", `issues/${number}/labels`, { labels: add });
    for (const name of remove) await this.removeLabel(number, name);
  }

  private async removeLabel(number: number, name: Label): Promise<void> {
    await this.missingOk(this.rest("DELETE", `issues/${number}/labels/${encodeURIComponent(name)}`));
  }

  /** 要删的东西已经不在了，也算删掉了 */
  private async missingOk(deleting: Promise<unknown>): Promise<void> {
    try {
      await deleting;
    } catch (error) {
      if (!(error instanceof CommandError && /404/.test(error.message))) throw error;
    }
  }

  private async upsert(number: number, matches: (body: string) => boolean, body: string): Promise<void> {
    const existing = (await this.comments(number)).find((c) => matches(c.body));
    if (existing) await this.rest("PATCH", `issues/comments/${existing.id}`, { body });
    else await this.rest("POST", `issues/${number}/comments`, { body });
  }

  async append(ref: Ref, pr: number | undefined, entry: JournalEntry, round: number): Promise<void> {
    const number = pr ?? numberOf(ref);
    const existing = (await this.comments(number)).find((c) => readMarker(c.body, "journal"));
    const events = [...(existing ? readMarker<JournalEvent[]>(existing.body, "journal")! : []), { ...entry, round }];
    const body = ignored("journal", events, journalText(events));
    if (existing) await this.rest("PATCH", `issues/comments/${existing.id}`, { body });
    else await this.rest("POST", `issues/${number}/comments`, { body });
  }

  async note(number: number, key: string, value: string, body: string, options: { forSessions?: boolean } = {}): Promise<void> {
    const write = options.forSessions ? readable : ignored;
    await this.upsert(number, (b) => readMarker<{ key: string }>(b, "note")?.key === key, write("note", { key, value }, body));
  }

  async verdict(pr: number, verdict: Verdict, body: string): Promise<void> {
    await this.rest("POST", `issues/${pr}/comments`, { body: readable("verdict", verdict, body) });
  }

  async comment(number: number, body: string): Promise<void> {
    await this.rest("POST", `issues/${number}/comments`, { body });
  }

  async retarget(pr: number, branch: string): Promise<void> {
    await this.rest("PATCH", `pulls/${pr}`, { base: branch });
  }

  async closeIssue(number: number): Promise<void> {
    await this.rest("PATCH", `issues/${number}`, { state: "closed", state_reason: "not_planned" });
  }

  async issueBody(number: number): Promise<string> {
    const issue = (await this.rest<{ body: string | null; pull_request?: unknown }>("GET", `issues/${number}`))!;
    if (issue.pull_request) throw new Error(`#${number} 是 PR，不是 Issue`);
    return issue.body ?? "";
  }

  async setIssueBody(number: number, body: string): Promise<void> {
    await this.rest("PATCH", `issues/${number}`, { body });
  }

  async runClaims(number: number): Promise<RunClaim[]> {
    return (await this.comments(number)).flatMap(({ id, body }) => {
      const data = readMarker<Omit<RunClaim, "id">>(body, "run");
      return data ? [{ ...data, id }] : [];
    });
  }

  async claimRun(number: number, machine: { id: string; name: string }, slot: Time, text: string): Promise<void> {
    await this.rest("POST", `issues/${number}/comments`, { body: ignored("run", { machine: machine.id, slot }, text) });
  }

  async dropRunClaims(ids: number[]): Promise<void> {
    for (const id of ids) await this.missingOk(this.rest("DELETE", `issues/comments/${id}`));
  }

  async createIssue(title: string, body: string): Promise<number> {
    return (await this.rest<{ number: number }>("POST", "issues", { title, body }))!.number;
  }

  private async *issuePages<T extends Commented>(filter: string, fields: string): AsyncGenerator<T> {
    let after: string | null = null;
    do {
      const { issues }: { issues: Page<T> } = await this.query(
        `issues(first: 100, after: $after, ${filter}, orderBy: {field: UPDATED_AT, direction: DESC}) {
          pageInfo { hasNextPage endCursor } nodes { ${fields} }
        }`,
        ", $after: String", { after },
      );
      yield* issues.nodes;
      after = issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null;
    } while (after);
  }

  async triageCandidates(labels: string[], number?: number): Promise<TriageCandidate[]> {
    if (!labels.length) return [];
    const fields = `number title url body state ${LABELS} ${COMMENTS} ${EVENTS("LABELED_EVENT")}`;
    const rows = number === undefined
      ? this.issuePages<IssueNode>(`states: OPEN, labels: ${JSON.stringify(labels)}`, fields)
      : [(await this.query<{ issue: IssueNode }>(`issue(number: $number) { ${fields} }`, ", $number: Int!", { number })).issue];
    const results: TriageCandidate[] = [];
    for await (const raw of rows) {
      const node = await this.complete(raw);
      const notes = notesIn(node.comments.nodes);
      const retriage = notes["retriage"] ? Number(notes["retriage"]) : undefined;
      results.push({
        number: node.number,
        title: node.title,
        url: node.url,
        open: node.state === "OPEN",
        entryLabels: entryLabelsOf(node, labels),
        labels: labelsOf(node),
        triage: triageIn(node.comments.nodes),
        claims: triageClaimsIn(node.comments.nodes.map((c) => ({ id: c.databaseId, body: c.body }))),
        ...(retriage !== undefined && Number.isFinite(retriage) && { retriageAt: retriage }),
        internal: isInternalIssue(node.body),
      });
    }
    return results;
  }

  async triageDailyCount(dayStart: Time): Promise<number> {
    const since = new Date(dayStart).toISOString();
    const rows = this.issuePages<Commented>(`filterBy: { since: "${since}" }`, `number ${LABELS} ${COMMENTS}`);
    let count = 0;
    for await (const raw of rows) {
      const node = await this.complete(raw);
      if (triageIn(node.comments.nodes).some((r) => r.autoQueued && r.at >= dayStart)) count++;
    }
    return count;
  }

  async triageClaims(number: number): Promise<TriageClaim[]> {
    return triageClaimsIn(await this.comments(number));
  }

  async claimTriage(number: number, machine: { id: string; name: string }, triggerAt: Time, text: string): Promise<void> {
    await this.rest("POST", `issues/${number}/comments`, { body: ignored("triage-claim", { machine: machine.id, triggerAt }, text) });
  }

  async triageResult(number: number, record: TriageRecord, body: string): Promise<void> {
    const { report: _report, ...data } = record;
    await this.rest("POST", `issues/${number}/comments`, { body: ignored("triage", data, body) });
  }

  async inspect(trunk?: string): Promise<{ trunk: string; problems: string[] }> {
    const { code } = await run("gh", ["auth", "status", "--hostname", "github.com"], { allow: [1] });
    if (code !== 0) return { trunk: trunk ?? "", problems: ["gh 还没登录，先在终端运行 gh auth login"] };
    type Repo = { default_branch: string; archived: boolean; has_issues: boolean; permissions?: { push: boolean } };
    const repo = await this.find<Repo>("");
    if (!repo) return { trunk: trunk ?? "", problems: [`GitHub 上找不到 ${this.repo}，或者 gh 登录的账号看不到它`] };
    const name = trunk ?? repo.default_branch;
    const problems: string[] = [];
    if (repo.archived) problems.push("仓库已归档，不能写入");
    else if (!repo.permissions?.push) problems.push("gh 登录的账号没有写权限");
    if (!repo.has_issues) problems.push("仓库没有开启 Issue");
    if (!(await this.find(`/branches/${encodeURIComponent(name)}`))) problems.push(`远端没有 ${name} 分支`);
    return { trunk: name, problems };
  }

  private async find<T>(path: string): Promise<T | undefined> {
    try {
      return JSON.parse((await run("gh", ["api", `repos/${this.repo}${path}`])).stdout) as T;
    } catch (error) {
      if (error instanceof CommandError && /HTTP 404/.test(error.message)) return undefined;
      throw error;
    }
  }
}

const LABEL_HELP: Record<(typeof ALL_LABELS)[number], string> = {
  "auto:qa": "每日 QA 巡检发现的问题（来源标记，默认作为分诊入口之一）",
  "auto:bug": "人/QA/脚本打：显式交给 Bug 自动分诊",
  "auto:bug-triaging": "程序：正在进行 Bug 自动分诊",
  "auto:bug-triaged": "程序或人：已分诊，跳过自动分诊，保留至明确请求重新分诊",
  "auto:bug-pending": "程序：分诊完成，待人拍板",
  "auto:bug-skipped": "程序或人：细枝末叶或低性价比，跳过不自动修复",
  "auto:queued": "人或分诊打：开始做；没有 PR 就停下时，继续",
  "auto:in-progress": "程序：正在做",
  "auto:blocked": "程序：等人答复",
  "auto:failed": "程序：失败，等人处理",
  "auto:done": "程序：做完了，等合并",
  "auto:reviewing": "程序：等 CI 和审核",
  "auto:fixing": "程序：正在修改",
  "auto:ready": "程序：可以合并，之后由人处理",
  "auto:stopped": "程序：停下了，原因看评论",
  "auto:pr": "人打：这个 PR 交给程序审核和返工",
  "auto:resume": "人打：继续审核和修改，次数从零算",
  "auto:release": "人打：换一台机器做",
  "auto:quota": "程序：模型额度用完，等会话继续",
};
