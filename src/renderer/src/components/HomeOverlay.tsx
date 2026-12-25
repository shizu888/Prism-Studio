import React, { useRef } from 'react';
import { motion, useMotionValue, useSpring } from 'motion/react';

interface Props {
  visibility: 'hidden' | 'visible' | 'exiting';
  onEnterWorkspace: () => void;
}

const SilkCard: React.FC<{ onClick: () => void; children: React.ReactNode }> = ({
  onClick,
  children
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const rxRaw = useMotionValue(0);
  const ryRaw = useMotionValue(0);
  const yRaw = useMotionValue(0);
  const rotateX = useSpring(rxRaw, { stiffness: 260, damping: 24 });
  const rotateY = useSpring(ryRaw, { stiffness: 260, damping: 24 });
  const y = useSpring(yRaw, { stiffness: 260, damping: 24 });

  return (
    <motion.div
      ref={cardRef}
      className="home-silk-card pressable"
      style={{ rotateX, rotateY, y }}
      onPointerMove={(e) => {
        const el = cardRef.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        const nx = (e.clientX - r.left) / Math.max(1, r.width);
        const ny = (e.clientY - r.top) / Math.max(1, r.height);
        el.style.setProperty('--mx', `${(nx * 100).toFixed(1)}%`);
        el.style.setProperty('--my', `${(ny * 100).toFixed(1)}%`);
        ryRaw.set((nx - 0.5) * 14);
        rxRaw.set((0.5 - ny) * 12);
        yRaw.set(-6);
      }}
      onPointerLeave={() => {
        rxRaw.set(0);
        ryRaw.set(0);
        yRaw.set(0);
      }}
      onClick={onClick}
    >
      {children}
      <div className="card-sheen" />
    </motion.div>
  );
};

export const HomeOverlay: React.FC<Props> = ({ visibility, onEnterWorkspace }) => {
  const cls =
    visibility === 'visible'
      ? 'home-overlay visible'
      : visibility === 'exiting'
        ? 'home-overlay exiting'
        : 'home-overlay';

  return (
    <div className={cls}>
      <button className="enter-studio-btn pressable no-drag" onClick={onEnterWorkspace}>
        进入工作台
      </button>

      {/* 对齐 06 标杆：4 张浅雾银蓝轻纱与玻璃雕塑美学卡 */}
      <div className="home-sample-dock glass-panel no-drag">
        <SilkCard onClick={onEnterWorkspace}>
          <svg viewBox="0 0 320 200" preserveAspectRatio="xMidYMid slice">
            <defs>
              <linearGradient id="hc1-bg" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#f1f5fc" />
                <stop offset="55%" stopColor="#cfdcec" />
                <stop offset="100%" stopColor="#b4c5de" />
              </linearGradient>
              <linearGradient id="hc1-w1" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#ffffff" stopOpacity="0.9" />
                <stop offset="100%" stopColor="#9fb4d4" stopOpacity="0.65" />
              </linearGradient>
              <linearGradient id="hc1-w2" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#e5eef9" />
                <stop offset="100%" stopColor="#97aecf" />
              </linearGradient>
            </defs>
            <rect width="320" height="200" fill="url(#hc1-bg)" />
            <path d="M-10 138 Q82 72 176 118 T330 96 L330 210 L-10 210 Z" fill="url(#hc1-w1)" />
            <path d="M-10 164 Q105 112 204 148 T330 132 L330 210 L-10 210 Z" fill="url(#hc1-w2)" opacity="0.86" />
            <path d="M18 118 Q98 84 180 120" fill="none" stroke="#fff" strokeWidth="1.6" strokeOpacity="0.72" />
          </svg>
        </SilkCard>

        <SilkCard onClick={onEnterWorkspace}>
          <svg viewBox="0 0 320 200" preserveAspectRatio="xMidYMid slice">
            <defs>
              <linearGradient id="hc2-bg" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#dfe8f5" />
                <stop offset="100%" stopColor="#b7c6de" />
              </linearGradient>
              <linearGradient id="hc2-rib" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#ffffff" />
                <stop offset="45%" stopColor="#c3d3ea" />
                <stop offset="100%" stopColor="#869dc2" />
              </linearGradient>
              <filter id="hc2-sh">
                <feDropShadow dx="0" dy="10" stdDeviation="10" floodColor="#4e6894" floodOpacity="0.22" />
              </filter>
            </defs>
            <rect width="320" height="200" fill="url(#hc2-bg)" />
            <g filter="url(#hc2-sh)">
              <path
                d="M98 134 C68 92, 114 48, 154 78 C184 100, 198 46, 232 70 C258 88, 226 144, 184 134 C146 124, 128 164, 98 134 Z"
                fill="url(#hc2-rib)"
              />
              <path
                d="M114 122 C96 96, 126 68, 152 88 C176 106, 196 66, 218 82 C230 92, 206 128, 178 120 C150 112, 134 142, 114 122 Z"
                fill="rgba(255,255,255,0.62)"
              />
              <path d="M108 104 C132 72, 186 112, 224 80" fill="none" stroke="#fff" strokeWidth="2" strokeOpacity="0.78" />
            </g>
          </svg>
        </SilkCard>

        <SilkCard onClick={onEnterWorkspace}>
          <svg viewBox="0 0 320 200" preserveAspectRatio="xMidYMid slice">
            <defs>
              <linearGradient id="hc3-bg" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#eef3fa" />
                <stop offset="55%" stopColor="#dce4f2" />
                <stop offset="100%" stopColor="#cfd8ea" />
              </linearGradient>
              <radialGradient id="hc3-caustic" cx="62%" cy="62%" r="48%">
                <stop offset="0%" stopColor="#f7d6be" stopOpacity="0.45" />
                <stop offset="50%" stopColor="#b4d2ff" stopOpacity="0.32" />
                <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
              </radialGradient>
              <linearGradient id="hc3-ball" x1="0.1" y1="0.1" x2="0.9" y2="0.9">
                <stop offset="0%" stopColor="#ffffff" stopOpacity="0.96" />
                <stop offset="55%" stopColor="#ccd9ed" stopOpacity="0.82" />
                <stop offset="100%" stopColor="#9db2d3" stopOpacity="0.9" />
              </linearGradient>
            </defs>
            <rect width="320" height="200" fill="url(#hc3-bg)" />
            <ellipse cx="184" cy="118" rx="95" ry="62" fill="url(#hc3-caustic)" />
            <g transform="translate(160,100) rotate(-32)">
              <path d="M-4,-52 A52,52 0 1,0 -4,52 Z" fill="url(#hc3-ball)" stroke="#fff" strokeWidth="1.5" />
              <path d="M7,-46 A46,46 0 1,1 7,46 Z" fill="url(#hc3-ball)" opacity="0.9" stroke="#fff" strokeWidth="1.3" />
              <ellipse cx="-24" cy="-20" rx="14" ry="22" fill="#fff" opacity="0.42" transform="rotate(-18 -24 -20)" />
            </g>
          </svg>
        </SilkCard>

        <SilkCard onClick={onEnterWorkspace}>
          <svg viewBox="0 0 320 200" preserveAspectRatio="xMidYMid slice">
            <defs>
              <linearGradient id="hc4-bg" x1="0" y1="0" x2="0.8" y2="1">
                <stop offset="0%" stopColor="#e2ebf7" />
                <stop offset="60%" stopColor="#bacbe3" />
                <stop offset="100%" stopColor="#9cb2d3" />
              </linearGradient>
              <linearGradient id="hc4-hill" x1="0" y1="0" x2="0.4" y2="1">
                <stop offset="0%" stopColor="#f7faff" stopOpacity="0.94" />
                <stop offset="100%" stopColor="#8da4c8" stopOpacity="0.72" />
              </linearGradient>
            </defs>
            <rect width="320" height="200" fill="url(#hc4-bg)" />
            <path d="M-10 132 Q74 88 158 118 T330 108 L330 210 L-10 210 Z" fill="url(#hc4-hill)" />
            <path d="M-10 162 Q132 108 242 152 T330 144 L330 210 L-10 210 Z" fill="#a2b6d6" opacity="0.58" />
            <path d="M0 130 Q74 88 158 118 T320 108" fill="none" stroke="#fff" strokeWidth="1.4" strokeOpacity="0.8" />
          </svg>
        </SilkCard>
      </div>
    </div>
  );
};
