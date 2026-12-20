import { useEffect, useMemo, useRef, useState } from 'react';

export function CommandPaletteModal({ open, onClose, commands = [] }) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef(null);
  const listRef = useRef(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter((cmd) => {
      const hay = `${cmd.label} ${cmd.category || ''} ${cmd.keywords || ''} ${cmd.desc || ''}`.toLowerCase();
      return q.split(/\s+/).every((part) => hay.includes(part));
    });
  }, [commands, query]);

  useEffect(() => {
    if (activeIndex >= filtered.length) {
      setActiveIndex(Math.max(0, filtered.length - 1));
    }
  }, [filtered.length, activeIndex]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((prev) => (filtered.length ? (prev + 1) % filtered.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((prev) => (filtered.length ? (prev - 1 + filtered.length) % filtered.length : 0));
      } else if (e.key === 'Enter' && filtered[activeIndex]) {
        e.preventDefault();
        const cmd = filtered[activeIndex];
        onClose();
        cmd.run?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, filtered, activeIndex, onClose]);

  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-cmd-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  if (!open) return null;

  const grouped = [];
  const seen = new Map();
  filtered.forEach((cmd, flatIndex) => {
    const cat = cmd.category || 'Commands';
    if (!seen.has(cat)) {
      const entry = { category: cat, items: [] };
      seen.set(cat, entry);
      grouped.push(entry);
    }
    seen.get(cat).items.push({ ...cmd, flatIndex });
  });

  return (
    <div
      className="ide-palette-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ide-palette-modal">
        <div className="ide-palette-input-row">
          <span className="ide-palette-icon" aria-hidden="true">⌘</span>
          <input
            ref={inputRef}
            type="text"
            className="ide-palette-input"
            placeholder="Type a command, node name, or template..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            aria-label="Search commands"
          />
          <kbd className="ide-kbd">ESC</kbd>
        </div>

        <div className="ide-palette-list" ref={listRef}>
          {filtered.length === 0 ? (
            <div className="ide-palette-empty">
              No commands match &ldquo;{query}&rdquo;
            </div>
          ) : (
            grouped.map((group) => (
              <div key={group.category} className="ide-palette-group">
                <div className="ide-palette-group-label">{group.category}</div>
                {group.items.map((cmd) => (
                  <button
                    key={cmd.id}
                    type="button"
                    data-cmd-idx={cmd.flatIndex}
                    className={`ide-palette-item ${cmd.flatIndex === activeIndex ? 'active' : ''}`}
                    onMouseEnter={() => setActiveIndex(cmd.flatIndex)}
                    onClick={() => {
                      onClose();
                      cmd.run?.();
                    }}
                  >
                    <span className="ide-palette-item-icon" aria-hidden="true">{cmd.icon || '⚡'}</span>
                    <span className="ide-palette-item-body">
                      <span className="ide-palette-item-label">{cmd.label}</span>
                      {cmd.desc && <span className="ide-palette-item-desc">{cmd.desc}</span>}
                    </span>
                    {cmd.shortcut && <kbd className="ide-kbd">{cmd.shortcut}</kbd>}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>

        <div className="ide-palette-footer">
          <span><kbd className="ide-kbd">↑↓</kbd> navigate</span>
          <span><kbd className="ide-kbd">↵</kbd> run</span>
          <span><kbd className="ide-kbd">ESC</kbd> close</span>
          <span className="ide-palette-count">{filtered.length} command{filtered.length === 1 ? '' : 's'}</span>
        </div>
      </div>
    </div>
  );
}

export default CommandPaletteModal;
