import { useState, type ReactNode } from 'react';

export function TranscriptFold({ summary, searching, render }: {
  summary: ReactNode;
  searching: boolean;
  render: () => ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  return (
    <details className="turn-fold" data-testid="turn-fold" onToggle={(event) => {
      if (event.target === event.currentTarget && event.currentTarget.open) setOpened(true);
    }}>
      {summary}
      {/* Find searches rendered text, including work details the reader hasn't opened. */}
      {opened || searching ? <div className="turn-steps">{render()}</div> : null}
    </details>
  );
}
