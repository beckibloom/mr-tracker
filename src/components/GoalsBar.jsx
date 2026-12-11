import { useEffect, useRef, useState } from 'react';

import { track } from '../track.js';

const REFRESH_MS = 5 * 60 * 1000;

const STATUS_TEXT = {
  'on track': 'on track',
  'at risk': 'at risk',
  blocked: 'blocked',
  done: 'done',
  empty: 'no tickets',
};

// Whose move the goal's open MRs wait on; `you` first because only you can take it.
const WAITING = [
  ['you', 'you', 'chip--warn'],
  ['agent', 'agent', 'chip--muted'],
  ['reviewer', 'reviewer', 'chip--muted'],
  ['author', 'author', 'chip--muted'],
  ['ci', 'CI', 'chip--muted'],
  ['blocked', 'blocked', 'chip--muted'],
];

const shortDate = (iso) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—';

// Jira ends a sprint at midnight of the day after its last day.
const lastDay = (iso) => (iso ? new Date(Date.parse(iso) - 1).toISOString() : null);

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Text that ends in an ellipsis when it doesn't fit. Hovering or focusing it shows the full text in
 * a card right away: always when `always` is set (the card adds detail), otherwise only when the
 * text is actually cut off.
 */
const Clip = ({ className = '', tip, always = false, children }) => {
  const ref = useRef(null);
  const [clipped, setClipped] = useState(false);
  const measure = () => {
    const el = ref.current;
    if (el) setClipped(el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
  };
  const show = always || clipped;
  return (
    <span className={`goal-clip ${className}`} onMouseEnter={measure} onFocus={measure}>
      <span ref={ref} className="goal-clip-text">
        {children}
      </span>
      {show && (
        <span role="tooltip" className="goal-tip">
          {tip}
        </span>
      )}
    </span>
  );
};

const Bar = ({ goal }) => {
  const pct = (n) => `${goal.total ? (n / goal.total) * 100 : 0}%`;
  return (
    <span className="goal-bar" aria-hidden="true">
      <span className="goal-bar-done" style={{ width: pct(goal.done) }} />
      <span className="goal-bar-review" style={{ width: pct(goal.inReview) }} />
    </span>
  );
};

const Next = ({ next, onReveal, readOnly }) => {
  if (!next) return <span className="goal-next goals-muted">nothing open</span>;
  const isMr = next.kind === 'you';
  const ref =
    isMr && onReveal && !readOnly ? (
      <button
        type="button"
        className="goal-next-ref"
        onClick={() => {
          track('goals:next');
          onReveal(next.key);
        }}
        aria-label={`Show ${next.ref} on the board`}
      >
        {next.ref}
      </button>
    ) : (
      <a className="goal-next-ref" href={next.url} target="_blank" rel="noreferrer">
        {next.ref}
      </a>
    );
  return (
    <Clip
      className={`goal-next goal-next--${next.kind}`}
      tip={
        <>
          <strong>{next.ref}</strong> {next.text}
        </>
      }
    >
      {ref}
      {next.text}
    </Clip>
  );
};

/**
 * The Goals strip: your sprint goals in priority order, each with its Jira progress, the review
 * load, whose move its open MRs wait on, and the one next move (README "Goals strip").
 * `src` and `readOnly` serve the published snapshot (README "Share a read-only snapshot").
 * With `onFocus`, clicking a goal focuses the board on its MRs; `focus` is the focused goal's number.
 */
const GoalsBar = ({ src = '/api/goals', readOnly = false, onReveal = null, focus = null, onFocus = null }) => {
  const [data, setData] = useState(null);

  useEffect(() => {
    let live = true;
    const load = () =>
      fetch(src)
        .then((r) => r.json())
        .then((d) => live && setData(d))
        .catch((err) => live && setData({ enabled: true, error: String(err.message ?? err), goals: [] }));
    load();
    const id = readOnly ? null : setInterval(load, REFRESH_MS);
    return () => {
      live = false;
      if (id) clearInterval(id);
    };
  }, [src, readOnly]);

  if (!data) return <div className="goals goals-muted">Loading sprint goals…</div>;
  if (data.enabled === false) return null;

  const { sprint, goals = [], noGoal = [], fileStatus, error } = data;
  const openNoGoal = noGoal.filter((t) => !t.done);
  const draft = /draft/i.test(fileStatus ?? '');
  const focusable = Boolean(onFocus) && !readOnly;
  const toggleFocus = (g) => {
    track(focus === g.n ? 'goals:unfocus' : 'goals:focus');
    onFocus(focus === g.n ? null : { n: g.n, title: g.title });
  };
  // The whole row toggles focus, except its own links and buttons, which keep their jobs.
  const onRowClick = (g) => (e) => {
    if (e.target.closest('a, button')) return;
    toggleFocus(g);
  };

  return (
    <section className="goals" aria-label="Sprint goals">
      <div className="goals-head">
        <h2>{sprint ? `${sprint.name} sprint goals` : 'Sprint goals'}</h2>
        {sprint && (
          <span className="goals-muted">
            ends {shortDate(lastDay(sprint.end))}
            {sprint.daysLeft != null && ` · ${plural(sprint.daysLeft, 'workday')} left`}
          </span>
        )}
        {draft && (
          <span className="goals-draft" title={fileStatus}>
            draft
          </span>
        )}
        {error && <span className="goals-error">⚠ {error}</span>}
        {focusable && focus != null && (
          <button type="button" className="btn btn--small goals-unfocus" onClick={() => onFocus(null)}>
            Show all goals
          </button>
        )}
      </div>
      {goals.length === 0 && !error && (
        <span className="goals-muted">No goals yet. Add them to your goals file.</span>
      )}
      <ol className={`goals-list${focusable ? ' goals-list--focusable' : ''}${focus != null ? ' goals-list--focused' : ''}`}>
        {goals.map((g) => (
          <li
            key={g.n}
            className={`goal-row${focus === g.n ? ' goal-row--focus' : ''}`}
            onClick={focusable ? onRowClick(g) : undefined}
          >
            {focusable ? (
              <button
                type="button"
                className="goal-n goal-n-btn"
                aria-pressed={focus === g.n}
                title={focus === g.n ? 'Show MRs for every goal' : `Show only goal ${g.n}'s MRs`}
                onClick={() => toggleFocus(g)}
              >
                {g.n}
              </button>
            ) : (
              <span className="goal-n">{g.n}</span>
            )}
            <Clip
              className="goal-title"
              always={Boolean(g.doneWhen)}
              tip={
                <>
                  <strong>{g.title}</strong>
                  {g.doneWhen && <span className="goal-tip-sub">Done when {g.doneWhen}</span>}
                </>
              }
            >
              {g.title}
            </Clip>
            <span className={`goal-status goal-status--${g.status.replace(' ', '-')}`}>
              {STATUS_TEXT[g.status] ?? g.status}
            </span>
            <span
              className="goal-progress"
              title={`${g.done} of ${g.total} done · ${g.inReview} in review · ${g.todo} not started${
                g.held ? ` · ${g.held} on hold` : ''
              }`}
            >
              <Bar goal={g} />
              <span className="goal-count">
                {g.done}/{g.total}
              </span>
            </span>
            <span className="goal-mrs">
              {g.openMrs > 0 ? (
                WAITING.filter(([key]) => g.waiting?.[key] > 0).map(([key, label, cls]) => (
                  <span key={key} className={`chip ${cls}`} title={`${plural(g.waiting[key], 'open MR')} waiting on ${label}`}>
                    {label} {g.waiting[key]}
                  </span>
                ))
              ) : (
                <span>no open MRs</span>
              )}
            </span>
            <Next next={g.next} onReveal={onReveal} readOnly={readOnly} />
          </li>
        ))}
      </ol>
      {openNoGoal.length > 0 && (
        <div className="goal-nogoal">
          No goal ({openNoGoal.length}):{' '}
          {openNoGoal.slice(0, 6).map((t, i) => (
            <span key={t.key}>
              {i > 0 && ', '}
              <a href={t.url} target="_blank" rel="noreferrer" title={`${t.summary} · ${t.status}`}>
                {t.key}
              </a>
            </span>
          ))}
          {openNoGoal.length > 6 && ` and ${openNoGoal.length - 6} more`}
        </div>
      )}
    </section>
  );
};

export default GoalsBar;
