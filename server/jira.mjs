const JIRA_BASE = (process.env.JIRA_BASE_URL ?? '').replace(/\/$/, '');
const JIRA_EMAIL = process.env.JIRA_EMAIL ?? '';
const JIRA_API_TOKEN = process.env.JIRA_API_TOKEN ?? '';

const JIRA_KEY_RE = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g;

/** All Jira keys mentioned in the MR, in priority order: title, branch, description.
 * Case-sensitive on purpose: uppercasing the branch turns names like
 * docs/log-2026-10 into fake keys (LOG-2026).
 * `primary` drives the card's Jira link; `all` drives sprint-goal matching, so a docs or
 * test MR that only cites a goal's ticket in its description still joins that goal. */
export function extractJiraKeys(mr) {
  const all = [
    ...new Set(
      [mr.title, mr.source_branch, mr.description]
        .filter(Boolean)
        .flatMap((text) => [...text.matchAll(JIRA_KEY_RE)].map((m) => m[1])),
    ),
  ];
  return { primary: all[0] ?? null, all };
}

export const jiraUrl = (key) => (JIRA_BASE ? `${JIRA_BASE}/browse/${key}` : null);

export const hasJiraWrite = () => Boolean(JIRA_EMAIL && JIRA_API_TOKEN);

const jiraAuth = () =>
  `Basic ${Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64')}`;

/** Jira summaries for a set of keys; silently skips unknown keys. */
export async function getIssueSummaries(keys) {
  if (!hasJiraWrite() || keys.length === 0) return {};
  const entries = await Promise.all(
    keys.map(async (key) => {
      try {
        const res = await fetch(`${JIRA_BASE}/rest/api/3/issue/${key}?fields=summary`, {
          headers: { Authorization: jiraAuth() },
        });
        if (!res.ok) return [key, null];
        const data = await res.json();
        return [key, data.fields?.summary ?? null];
      } catch {
        return [key, null];
      }
    }),
  );
  return Object.fromEntries(entries.filter(([, v]) => v));
}

/** minutes → Jira duration string ("1h 30m"); Jira rejects decimals. */
export function toJiraDuration(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h}h` : '', m ? `${m}m` : ''].join(' ').trim() || '0m';
}

/** Worklog write. `date` 'YYYY-MM-DD'; omit `started` when logging today. */
export async function addWorklog(key, minutes, date) {
  const body = { timeSpent: toJiraDuration(minutes) };
  const today = new Date().toLocaleDateString('en-CA');
  if (date && date !== today) {
    const d = new Date(`${date}T09:00:00`);
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const abs = Math.abs(off);
    const hh = String(Math.floor(abs / 60)).padStart(2, '0');
    const mm = String(abs % 60).padStart(2, '0');
    body.started = `${date}T09:00:00.000${sign}${hh}${mm}`;
  }
  const res = await fetch(`${JIRA_BASE}/rest/api/3/issue/${key}/worklog`, {
    method: 'POST',
    headers: { Authorization: jiraAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Jira ${res.status} logging to ${key}`);
  return body.timeSpent;
}

const localDay = (d) => d.toLocaleDateString('en-CA');

async function jiraGet(url) {
  const res = await fetch(url, { headers: { Authorization: jiraAuth(), Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Jira ${res.status} on ${new URL(url).pathname}`);
  return res.json();
}

/**
 * Time the Jira user has logged over the last `days` days, today included, bucketed by
 * local day: { dates: ['YYYY-MM-DD', …], rows: [{ key, summary, url, minutes: {date: n} }] }.
 */
export async function getLoggedTime(days = 7) {
  if (!hasJiraWrite()) throw new Error('Set JIRA_EMAIL and JIRA_API_TOKEN to read logged time.');
  const dates = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() - i);
    dates.push(localDay(d));
  }
  const startMs = new Date(`${dates[0]}T00:00:00`).getTime();

  const [me, issues] = await Promise.all([
    jiraGet(`${JIRA_BASE}/rest/api/3/myself`),
    (async () => {
      const found = [];
      let pageToken = '';
      do {
        const url = new URL(`${JIRA_BASE}/rest/api/3/search/jql`);
        url.searchParams.set(
          'jql',
          `worklogAuthor = currentUser() AND worklogDate >= "${dates[0]}" ORDER BY key`,
        );
        url.searchParams.set('fields', 'summary');
        url.searchParams.set('maxResults', '100');
        if (pageToken) url.searchParams.set('nextPageToken', pageToken);
        const data = await jiraGet(url);
        found.push(...(data.issues ?? []));
        pageToken = data.nextPageToken ?? '';
      } while (pageToken);
      return found;
    })(),
  ]);

  const rows = await Promise.all(
    issues.map(async (issue) => {
      const minutes = Object.fromEntries(dates.map((d) => [d, 0]));
      let startAt = 0;
      for (;;) {
        const url = new URL(`${JIRA_BASE}/rest/api/3/issue/${issue.key}/worklog`);
        url.searchParams.set('startedAfter', String(startMs - 1));
        url.searchParams.set('startAt', String(startAt));
        url.searchParams.set('maxResults', '1000');
        const data = await jiraGet(url);
        const page = data.worklogs ?? [];
        for (const wl of page) {
          if (wl.author?.accountId !== me.accountId) continue;
          const day = localDay(new Date(wl.started));
          if (day in minutes) minutes[day] += Math.round(wl.timeSpentSeconds / 60);
        }
        startAt += page.length;
        if (page.length === 0 || startAt >= (data.total ?? 0)) break;
      }
      return { key: issue.key, summary: issue.fields?.summary ?? null, url: jiraUrl(issue.key), minutes };
    }),
  );

  return { dates, rows: rows.filter((r) => Object.values(r.minutes).some(Boolean)) };
}

/** Jira issues by key with the given fields; [] without credentials or on error. */
export async function getIssues(keys, fields) {
  if (!hasJiraWrite() || keys.length === 0) return [];
  const url = new URL(`${JIRA_BASE}/rest/api/3/search/jql`);
  url.searchParams.set('jql', `key in (${keys.join(',')})`);
  url.searchParams.set('fields', fields.join(','));
  url.searchParams.set('maxResults', '100');
  const data = await jiraGet(url);
  return data.issues ?? [];
}

/** Every issue matching `jql` (all pages) with the given fields; [] without credentials. */
export async function searchIssues(jql, fields) {
  if (!hasJiraWrite() || !jql) return [];
  const issues = [];
  let pageToken = '';
  do {
    const url = new URL(`${JIRA_BASE}/rest/api/3/search/jql`);
    url.searchParams.set('jql', jql);
    url.searchParams.set('fields', fields.join(','));
    url.searchParams.set('maxResults', '100');
    if (pageToken) url.searchParams.set('nextPageToken', pageToken);
    const data = await jiraGet(url);
    issues.push(...(data.issues ?? []));
    pageToken = data.nextPageToken ?? '';
  } while (pageToken);
  return issues;
}

/** The subset of `keys` that sit in an open sprint. */
export async function keysInOpenSprint(keys) {
  if (!hasJiraWrite() || keys.length === 0) return new Set();
  const url = new URL(`${JIRA_BASE}/rest/api/3/search/jql`);
  url.searchParams.set('jql', `key in (${keys.join(',')}) AND sprint in openSprints()`);
  url.searchParams.set('fields', 'key');
  url.searchParams.set('maxResults', '100');
  const data = await jiraGet(url);
  return new Set((data.issues ?? []).map((i) => i.key));
}

let myself = null;
/** The Jira user behind JIRA_EMAIL, fetched once. */
export function jiraMyself() {
  myself ??= jiraGet(`${JIRA_BASE}/rest/api/3/myself`).catch((err) => {
    myself = null;
    throw err;
  });
  return myself;
}

let sprintField = null;
/** The site's Sprint custom field id (it differs per Jira site), looked up once by name. */
export function sprintFieldId() {
  sprintField ??= jiraGet(`${JIRA_BASE}/rest/api/3/field`)
    .then((fields) => fields.find((f) => f.schema?.custom === 'com.pyxis.greenhopper.jira:gh-sprint')?.id ?? null)
    .catch((err) => {
      sprintField = null;
      throw err;
    });
  return sprintField;
}
