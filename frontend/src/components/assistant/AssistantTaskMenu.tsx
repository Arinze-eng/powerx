/** A discoverable entry point to the account's current/recent assistant job. */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getAssistantTaskSnapshot, subscribeAssistantTask, OPEN_ASSISTANT_TASK } from './assistantTaskStatus';
import './AssistantTaskMenu.css';

function label(status: string | null, checking: boolean, error: boolean): string {
  if (error) return 'Check assistant task';
  if (checking && !status) return 'Checking for tasks…';
  switch (status) {
    case 'queued': return 'Assistant task · Queued';
    case 'waiting_browser': return 'Assistant task · Waiting for browser';
    case 'running': return 'Assistant task · Running';
    case 'completed': return 'Last assistant task · Completed';
    case 'failed': return 'Last assistant task · Failed';
    case 'cancelled': case 'canceled': return 'Last assistant task · Cancelled';
    default: return 'Open assistant tasks';
  }
}

export function AssistantTaskMenu({ onNewBlankProject, onUploadPicoUf2, onUploadArduino, onUploadEsp32 }: { onNewBlankProject?: () => void; onUploadPicoUf2?: () => void; onUploadArduino?: () => void; onUploadEsp32?: () => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const task = useSyncExternalStore(subscribeAssistantTask, getAssistantTaskSnapshot, getAssistantTaskSnapshot);
  const active = task.status === 'queued' || task.status === 'running' || task.status === 'waiting_browser';
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', key); };
  }, [open]);
  const openTask = () => {
    setOpen(false);
    window.dispatchEvent(new Event(OPEN_ASSISTANT_TASK));
  };
  return <div className="assistant-task-menu" ref={root}>
    <button type="button" className="assistant-task-trigger" aria-label={onUploadPicoUf2 || onUploadArduino ? 'Main menu' : 'Assistant tasks'} aria-haspopup="menu"
      aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      <span className="assistant-task-bars" aria-hidden="true"><span /><span /><span /></span>
      {active && <span className="assistant-task-dot" aria-hidden="true" />}
    </button>
    {open && <div className="assistant-task-dropdown" role="menu">
      {onNewBlankProject && <button type="button" role="menuitem" className="assistant-task-item" onClick={() => { setOpen(false); onNewBlankProject(); }}>
        <span aria-hidden="true">＋</span><span>New blank project</span>
      </button>}
      {onUploadPicoUf2 && <button type="button" role="menuitem" className="assistant-task-item" onClick={() => { setOpen(false); onUploadPicoUf2(); }}>
        <span aria-hidden="true">⇧</span><span>Upload Pico UF2…</span>
      </button>}
      {onUploadArduino && <button type="button" role="menuitem" className="assistant-task-item" onClick={() => { setOpen(false); onUploadArduino(); }}>
        <span aria-hidden="true">⇧</span><span>Upload Arduino…</span>
      </button>}
      {onUploadEsp32 && <button type="button" role="menuitem" className="assistant-task-item" onClick={() => { setOpen(false); onUploadEsp32(); }}>
        <span aria-hidden="true">⇧</span><span>Upload ESP32…</span>
      </button>}
      <div className="assistant-task-heading">Assistant tasks</div>
      <button type="button" role="menuitem" className="assistant-task-item" onClick={openTask}>
        <span className={active ? 'assistant-task-state assistant-task-state--active' : 'assistant-task-state'} aria-hidden="true" />
        <span>{label(task.status, task.checking, task.error)}</span>
      </button>
      <div className="assistant-task-hint">Open to see progress or recover the latest result.</div>
    </div>}
  </div>;
}
