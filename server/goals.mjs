import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';

import { hasJiraWrite, jiraUrl, searchIssues, sprintFieldId } from './jira.mjs';

// Sprint goals (README "Goals strip"): short goal statements in a markdown file you keep, each
// scoped to Jira so its progress is computed from your current sprint, never typed.
const GOALS_FILE = (process.env.MRT_GOALS_FILE ?? '').replace(/^~(?=\/)/, homedir());
const HOLIDAYS = new Set(
  (process.env.MRT_HOLIDAYS ?? process.env.MRT_PACE_HOLIDAYS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);
const TTL_MS = 10 * 60 * 1000;
const SPRINT_JQL = 'assignee = currentUser() AND sprint in openSprints()';
const HELD_RE = /hold|block/i;
const REVIEW_RE = /review/i;
const CANCELED_RE = /cancel|won't do|duplicate/i;

export const GOALS_ENABLED = Boolean(GOALS_FILE);

/**
 * The goals file: `## <n>. <statement>` headings, each followed by `- key: value` lines
 * (scope, done when, ready). HTML comments are ignored, so the file can document itself.
 */
export function parseGoals(text) {
  const body = text.replace(/<!--[\s\S]*?-->/g, '');
  const goals = [];
  let current = null;
  let status = null;
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    const heading = line.match(/^##\s+(\d+)[.)]\s+(.+)$/);
    if (heading) {
      current = { n: Number(heading[1]), title: heading[2].trim(), scopes: [], doneWhen: null, ready: false };
      goals.push(current);
      continue;
    }
    const meta = line.match(/^status:\s*(.+)$/i);
    if (!current && meta) status = meta[1].trim();
    const field = line.match(/^[-*]\s*([a-z ]+):\s*(.+)$/i);
    if (!current || !field) continue;
    const [, name, value] = field;
    const key = name.trim().toLowerCase();
    if (key === 'scope') current.scopes.push(parseScope(value.trim()));
    else if (key === 'done when') current.doneWhen = value.trim();
    else if (key === 'ready') current.ready = /^(yes|true)$/i.test(value.trim());
  }
  return { status, goals: goals.map((g) => ({ ...g, scopes: g.scopes.filter(Boolean) })) };
}

function parseScope(value) {
  const m = value.match(/^(epic|parent|label|keys?|jql)\s+(.+)$/i);
  if (!m) return null;
  const type = m[1].toLowerCase();
  const arg = m[2].trim();
  if (type === 'jql') return { type, jql: arg };
  if (type === 'label') return { type, label: arg };
  return { type: type.startsWith('key') ? 'keys' : 'parent', keys: arg.split(/[\s,]+/).filter(Boolean) };
}

/** Whether an issue (its own key, its parent, its labels) falls inside one scope. */
function inScope(scope, issue, jqlHits) {
  if (scope.type === 'jql') return jqlHits.get(scope.jql)?.has(issue.key) ?? false;
  if (scope.type === 'label') return issue.labels.includes(scope.label);
  return scope.keys.includes(issue.key) || (issue.parent != null && scope.keys.includes(issue.parent));
}

const isWorkday = (d) => d.getDay() !== 0 && d.getDay() !== 6 && !HOLIDAYS.has(d.toLocaleDateString('en-CA'));

/** Workdays from today (included) through the sprint's last day. */
function workdaysLeft(endIso) {
  if (!endIso) return null;
  const end = new Date(endIso);
  end.setMilliseconds(end.getMilliseconds() - 1); // Jira ends sprints at midnight of the next day
  let n = 0;
  for (const d = new Date(); d <= end; d.setDate(d.getDate() + 1)) if (isWorkday(d)) n++;
  return n;
}

function activeSprint(issues, field) {
  const counts = new Map();
  for (const issue of issues) {
    for (const s of issue.fields?.[field] ?? []) {
      if (s.state !== 'active') continue;
      const entry = counts.get(s.id) ?? { sprint: s, n: 0 };
      entry.n++;
      counts.set(s.id, entry);
    }
  }
  const top = [...counts.values()].sort((a, b) => b.n - a.n)[0]?.sprint;
  if (!top) return null;
  return {
    name: top.name,
    goal: top.goal || null,
    start: top.startDate ?? null,
    end: top.endDate ?? null,
    daysLeft: workdaysLeft(top.endDate),
  };
}

/** Elapsed share of the sprint, 0 to 1. */
function elapsed(sprint) {
  if (!sprint?.start || !sprint?.end) return 0;
  const start = Date.parse(sprint.start);
  const end = Date.parse(sprint.end);
  return Math.min(1, Math.max(0, (Date.now() - start) / (end - start)));
}

function statusOf(goal, sprint) {
  const open = goal.total - goal.done;
  if (goal.total === 0) return 'empty';
  if (open === 0) return 'done';
  if (goal.held === open) return 'blocked';
  const behind = goal.done / goal.total < elapsed(sprint) - 0.25;
  return goal.held > 0 || behind ? 'at risk' : 'on track';
}

async function load() {
  const file = readFileSync(GOALS_FILE, 'utf8');
  const { status: fileStatus, goals } = parseGoals(file);
  if (!hasJiraWrite()) {
    return { file: GOALS_FILE, fileStatus, error: 'Set JIRA_EMAIL and JIRA_API_TOKEN to compute goal progress.', goals, noGoal: [], index: new Map() };
  }
  const field = await sprintFieldId().catch(() => null);
  const fields = ['summary', 'status', 'parent', 'labels', 'issuetype', ...(field ? [field] : [])];
  const jqls = [...new Set(goals.flatMap((g) => g.scopes.filter((s) => s.type === 'jql').map((s) => s.jql)))];
  const [raw, ...jqlResults] = await Promise.all([
    searchIssues(SPRINT_JQL, fields),
    ...jqls.map((jql) => searchIssues(`(${jql}) AND ${SPRINT_JQL}`, ['key']).catch(() => [])),
  ]);
  const jqlHits = new Map(jqls.map((jql, i) => [jql, new Set(jqlResults[i].map((x) => x.key))]));
  const sprint = field ? activeSprint(raw, field) : null;

  const issues = raw.map((i) => ({
    key: i.key,
    summary: i.fields?.summary ?? '',
    status: i.fields?.status?.name ?? '',
    category: i.fields?.status?.statusCategory?.key ?? 'new',
    parent: i.fields?.parent?.key ?? null,
    parentSummary: i.fields?.parent?.fields?.summary ?? null,
    labels: i.fields?.labels ?? [],
    subtask: Boolean(i.fields?.issuetype?.subtask),
    url: jiraUrl(i.key),
  }));
  const byKey = new Map(issues.map((i) => [i.key, i]));

  // A sub-task whose parent is in the sprint follows its parent's goal; otherwise it stands alone.
  const owner = (issue) => (issue.subtask && byKey.has(issue.parent) ? byKey.get(issue.parent) : issue);
  const goalOf = new Map();
  for (const issue of issues) {
    const unit = owner(issue);
    if (!goalOf.has(unit.key)) {
      const goal = goals.find((g) => g.scopes.some((s) => inScope(s, unit, jqlHits)));
      goalOf.set(unit.key, goal?.n ?? null);
    }
    goalOf.set(issue.key, goalOf.get(unit.key));
  }
  // Progress counts leaves: a parent with sub-tasks in the sprint is measured by its sub-tasks.
  const parentsWithChildren = new Set(issues.filter((i) => i.subtask && byKey.has(i.parent)).map((i) => i.parent));
  const leaves = issues.filter((i) => !parentsWithChildren.has(i.key) && !CANCELED_RE.test(i.status));

  const out = goals.map((g) => {
    const mine = leaves.filter((i) => goalOf.get(i.key) === g.n);
    const open = mine.filter((i) => i.category !== 'done');
    const goal = {
      n: g.n,
      title: g.title,
      doneWhen: g.doneWhen,
      ready: g.ready,
      scopes: g.scopes,
      total: mine.length,
      done: mine.length - open.length,
      inReview: open.filter((i) => REVIEW_RE.test(i.status)).length,
      held: open.filter((i) => HELD_RE.test(i.status)).length,
      todo: open.filter((i) => i.category === 'new').length,
      heldTickets: open.filter((i) => HELD_RE.test(i.status)).map(({ key, summary, url, status }) => ({ key, summary, url, status })),
      nextTodo: open.find((i) => i.category === 'new') ?? null,
    };
    return { ...goal, status: statusOf(goal, sprint) };
  });
  // Tickets with no goal: top-level units only, open ones first.
  const noGoal = issues
    .filter((i) => owner(i) === i && goalOf.get(i.key) == null && !CANCELED_RE.test(i.status))
    .sort((a, b) => (a.category === 'done') - (b.category === 'done'))
    .map(({ key, summary, url, status, category }) => ({ key, summary, url, status, done: category === 'done' }));

  const index = new Map([...goalOf].filter(([, n]) => n != null));
  return { file: GOALS_FILE, fileStatus, sprint, goals: out, noGoal, index };
}

let cache = null; // { at, mtime, promise }

/** The goals with their Jira progress, cached for ten minutes or until the file changes. */
export function getGoals({ fresh = false } = {}) {
  if (!GOALS_ENABLED) return Promise.resolve(null);
  let mtime = 0;
  try {
    mtime = statSync(GOALS_FILE).mtimeMs;
  } catch {
    return Promise.resolve({ file: GOALS_FILE, error: `No goals file at ${GOALS_FILE}`, goals: [], noGoal: [], index: new Map() });
  }
  if (!fresh && cache && cache.mtime === mtime && Date.now() - cache.at < TTL_MS) return cache.promise;
  const promise = load().catch((err) => ({
    file: GOALS_FILE,
    error: String(err.message ?? err),
    goals: [],
    noGoal: [],
    index: cache?.last?.index ?? new Map(),
  }));
  cache = { at: Date.now(), mtime, promise, last: cache?.last };
  promise.then((v) => {
    if (cache?.promise === promise) cache.last = v;
  });
  return promise;
}

/** The last computed key → goal number map, without waiting; empty until the first load. */
export function goalIndexNow() {
  if (!GOALS_ENABLED) return new Map();
  getGoals(); // refresh in the background when stale
  return cache?.last?.index ?? new Map();
}

/** Goal number → statement, from the last computed goals. */
export function goalTitlesNow() {
  return new Map((cache?.last?.goals ?? []).map((g) => [g.n, g.title]));
}
