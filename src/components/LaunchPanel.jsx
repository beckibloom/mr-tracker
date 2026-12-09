import { useContext, useEffect, useState } from 'react';

import { BoardContext } from '../board-context.js';
import { Markdown } from '../markdown.jsx';
import { track } from '../track.js';

const refOf = (card) => `${card.project.split('/').pop()}!${card.iid}`;

// A quick action that needs input: a compact text box or MR picker, then the label as the button.
const InputAction = ({ action, onStart }) => {
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const start = async () => {
    if (busy || !input.trim()) return;
    setBusy(true);
    try {
      if (await onStart(action.id, input.trim())) setInput('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="launch-field">
      <input
        className="launch-input"
        list={action.input === 'mr' ? 'launch-mrs' : undefined}
        placeholder={action.placeholder ?? (action.input === 'mr' ? 'MR or ticket' : 'Type here')}
        aria-label={action.label}
        value={input}
        disabled={busy}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && start()}
      />
      <button
        type="button"
        className="btn launch-one launch-field-go"
        title={action.prompt}
        onClick={start}
        disabled={busy || !input.trim()}
      >
        {busy ? 'Starting…' : action.label}
      </button>
    </span>
  );
};

// The MRT_CHEATSHEET_FILE notes, collapsed under the actions.
const Cheatsheet = () => {
  const [text, setText] = useState(null);
  useEffect(() => {
    fetch('/api/cheatsheet')
      .then((res) => res.json())
      .then((data) => setText(data.text))
      .catch(() => setText(null));
  }, []);
  if (!text) return null;
  return (
    <details className="launch-notes" onToggle={(e) => e.currentTarget.open && track('cheatsheet')}>
      <summary>Cheat sheet and background jobs</summary>
      <Markdown text={text} />
    </details>
  );
};

// An action with no input: the label is the button.
const OneClick = ({ action, onStart }) => {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn launch-one"
      title={action.prompt}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await onStart(action.id, '');
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? 'Starting…' : action.label}
    </button>
  );
};

// Actions grouped by their `group`, groups and actions in launcher.json order; ungrouped last.
const groupActions = (actions) => {
  const groups = new Map();
  for (const a of actions) {
    const name = a.group ?? '';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(a);
  }
  const ungrouped = groups.get('');
  groups.delete('');
  if (ungrouped) groups.set(groups.size ? 'Other' : '', ungrouped);
  return [...groups];
};

const LaunchPanel = () => {
  const { allCards, launcherActions, onLaunchAction } = useContext(BoardContext);
  if (!launcherActions?.length) {
    return (
      <section className="launch launch--empty">
        Add quick actions to <code>launcher.json</code> (see README, MRT_LAUNCHER_FILE) to start
        sessions from here.
        <Cheatsheet />
      </section>
    );
  }
  const open = allCards.filter((c) => c.state === 'opened');
  return (
    <section className="launch">
      <datalist id="launch-mrs">
        {open.map((c) => (
          <option key={c.key} value={refOf(c)}>
            {c.title}
          </option>
        ))}
      </datalist>
      {groupActions(launcherActions).map(([name, actions]) => (
        <div className="launch-group" key={name || 'all'}>
          {name && <span className="launch-group-name">{name}</span>}
          <div className="launch-buttons">
            {actions.map((a) =>
              a.input === 'none' ? (
                <OneClick key={a.id} action={a} onStart={onLaunchAction} />
              ) : (
                <InputAction key={a.id} action={a} onStart={onLaunchAction} />
              ),
            )}
          </div>
        </div>
      ))}
      <Cheatsheet />
    </section>
  );
};

export default LaunchPanel;
