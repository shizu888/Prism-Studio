import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, CircleAlert, LoaderCircle } from 'lucide-react';
import type { AgentTimelineBlock } from '@shared/types';
import { usePrismStore } from '../store/prismStore';

function firstLine(text?: string, max = 88): string {
  if (!text) return '';
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

const StatusIcon: React.FC<{ status?: AgentTimelineBlock['status'] }> = ({ status }) => {
  if (status === 'running') return <LoaderCircle size={11} className="agent-tl-spin" />;
  if (status === 'error') return <CircleAlert size={11} />;
  return <Check size={11} />;
};

const AgentTimeline: React.FC<{ variant: 'island' | 'below' }> = ({ variant }) => {
  const blocks = usePrismStore((s) => s.agentBlocks);
  const running = usePrismStore((s) => s.dshAgent.running);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      const overflow = el.scrollHeight > el.clientHeight + 1;
      setOverflowing(overflow);
      if (stickBottomRef.current) el.scrollTop = el.scrollHeight;
    };
    update();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [blocks.length, running, variant]);

  useEffect(() => {
    stickBottomRef.current = true;
  }, [blocks.length, running]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };

  const toggle = (id: string) =>
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));

  const visible = blocks.slice(-40);
  if (visible.length === 0) return null;

  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      className={`agent-tl-scroll ${variant === 'island' ? 'in-island' : 'below-island'} ${
        overflowing ? 'is-faded' : ''
      }`}
    >
      <div className="agent-tl-list">
        {visible.map((b) => {
          if (b.kind === 'user') {
            return (
              <div key={b.id} className="agent-tl-row user">
                <span className="agent-tl-dot" />
                <span className="agent-tl-user-text">{b.text}</span>
              </div>
            );
          }
          if (b.kind === 'reasoning') {
            const open = Boolean(expanded[b.id]);
            const gist = firstLine(b.text);
            const dur =
              typeof b.durationMs === 'number' && b.durationMs > 0
                ? ` · ${(b.durationMs / 1000).toFixed(1)}s`
                : '';
            return (
              <div key={b.id} className="agent-tl-row reasoning">
                <span className="agent-tl-dot" />
                <button
                  type="button"
                  className="agent-tl-expand"
                  onClick={() => b.text && toggle(b.id)}
                  disabled={!b.text}
                >
                  <ChevronRight
                    size={10}
                    className={open ? 'agent-tl-chev open' : 'agent-tl-chev'}
                  />
                  <span className="agent-tl-label">思考{dur}</span>
                  {!open && gist && <span className="agent-tl-gist">{gist}</span>}
                </button>
                {open && b.text && <div className="agent-tl-detail">{b.text}</div>}
              </div>
            );
          }
          if (b.kind === 'tool') {
            const open = Boolean(expanded[b.id]);
            const hasDetail = Boolean(b.detail);
            return (
              <div key={b.id} className={`agent-tl-row tool ${b.status === 'error' ? 'error' : ''}`}>
                <span className="agent-tl-dot" />
                <button
                  type="button"
                  className="agent-tl-expand"
                  onClick={() => hasDetail && toggle(b.id)}
                  disabled={!hasDetail}
                >
                  <StatusIcon status={b.status} />
                  <span className="agent-tl-label">{b.tool || '步骤'}</span>
                  {!open && hasDetail && <span className="agent-tl-gist">{firstLine(b.detail, 64)}</span>}
                </button>
                {open && hasDetail && <div className="agent-tl-detail">{b.detail}</div>}
              </div>
            );
          }
          if (b.kind === 'error') {
            return (
              <div key={b.id} className="agent-tl-row error">
                <span className="agent-tl-dot" />
                <span className="agent-tl-text error">{b.text}</span>
              </div>
            );
          }
          return (
            <div key={b.id} className="agent-tl-row text">
              <span className="agent-tl-dot" />
              <span className="agent-tl-text">{b.text}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default AgentTimeline;
