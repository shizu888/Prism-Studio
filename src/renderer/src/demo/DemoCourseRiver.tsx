import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { DEMO_CONTENT, type DemoMemberSpec } from './demoTypes';

interface Props {
  mode: 'member' | 'handoff';
  member: DemoMemberSpec;
  paused: boolean;
}

/**
 * 自动发光光帘对比画布：
 * - 无粗重边框，自然悬浮于浅雾云海之上；
 * - 按节拍自动左右扫过对比原图与实验结果，并自动轮播该同学认领的 1–2 组不重复平时实验；
 * - 按 Space 可随时定格在任意对比位置，也支持在需要时用指针轻拖光帘讲细节。
 */
const LabCurtainCanvas: React.FC<{
  member: DemoMemberSpec;
  paused: boolean;
}> = ({ member, paused }) => {
  const [pairIdx, setPairIdx] = useState(0);
  const [ratio, setRatio] = useState(0.5);
  const [dragging, setDragging] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const draggingRef = useRef(dragging);
  draggingRef.current = dragging;
  const pairIdxRef = useRef(pairIdx);
  pairIdxRef.current = pairIdx;

  // 切换同学时复位到第一组实验
  useEffect(() => {
    setPairIdx(0);
    setRatio(0.18);
  }, [member.id]);

  // 自动丝滑扫屏与双组实验轮播（支持 Space 原地冻结与指针介入）
  useEffect(() => {
    const pairs = member.labPairs;
    if (pairs.length === 0) return;

    let raf = 0;
    let lastTs = performance.now();
    let phaseMs = 0;
    const CYCLE_MS = 8600; // 每组实验约 8.6 秒完成“左→右→中停顿”一轮流畅扫屏

    const tick = (now: number) => {
      const dt = Math.min(60, Math.max(0, now - lastTs));
      lastTs = now;

      if (!pausedRef.current && !draggingRef.current) {
        phaseMs += dt;
        if (phaseMs >= CYCLE_MS) {
          phaseMs = 0;
          if (pairs.length > 1) {
            const next = (pairIdxRef.current + 1) % pairs.length;
            pairIdxRef.current = next;
            setPairIdx(next);
          }
        }

        // 0..1.0s 停在左侧看结果前情 -> 1.0..4.2s 扫向右展示结果 -> 4.2..6.8s 回中展示对称对比 -> 6.8..8.6s 停驻
        let r = 0.5;
        if (phaseMs < 900) {
          r = 0.16;
        } else if (phaseMs < 4100) {
          const t = (phaseMs - 900) / 3200;
          const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
          r = 0.16 + 0.72 * e;
        } else if (phaseMs < 5000) {
          r = 0.88;
        } else if (phaseMs < 6900) {
          const t = (phaseMs - 5000) / 1900;
          const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
          r = 0.88 - 0.38 * e;
        } else {
          r = 0.5;
        }
        setRatio(r);
      }

      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [member.id, member.labPairs.length]);

  const activePair = member.labPairs[pairIdx] ?? member.labPairs[0];
  if (!activePair) return null;

  const updateFromClientX = (clientX: number) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const next = Math.max(0.04, Math.min(0.96, (clientX - rect.left) / Math.max(1, rect.width)));
    setRatio(next);
  };

  return (
    <div className="demo-lab-curtain-col">
      <AnimatePresence mode="wait">
        <motion.div
          key={activePair.id}
          className="demo-lab-curtain-wrap"
          initial={{ opacity: 0, scale: 0.975 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.985 }}
          transition={{ duration: 0.44, ease: [0.22, 1, 0.36, 1] }}
        >
          <div
            ref={stageRef}
            className="demo-lab-curtain-stage"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              setDragging(true);
              updateFromClientX(e.clientX);
            }}
            onPointerMove={(e) => {
              if (!dragging) return;
              updateFromClientX(e.clientX);
            }}
            onPointerUp={() => setDragging(false)}
            onPointerCancel={() => setDragging(false)}
          >
            {/* 底层：处理后 / 结果图（按原图真实比例撑开，零黑边） */}
            <img
              src={activePair.afterSrc}
              alt={activePair.afterLabel}
              className="demo-lab-img-base"
              draggable={false}
            />

            {/* 顶层裁剪：处理前 / 原图（与底层 100% 像素对齐，随光帘左右揭示） */}
            <img
              src={activePair.beforeSrc}
              alt={activePair.beforeLabel}
              className="demo-lab-img-before"
              style={{ clipPath: `inset(0 ${(1 - ratio) * 100}% 0 0)` }}
              draggable={false}
            />

            {/* 发光竖向光帘 */}
            <div className="demo-curtain-line" style={{ left: `${ratio * 100}%` }}>
              <span className="demo-curtain-handle" />
            </div>

            {/* 左右极简标签 */}
            <div className="demo-curtain-badge left">{activePair.beforeLabel}</div>
            <div className="demo-curtain-badge right">{activePair.afterLabel}</div>
          </div>

          <div className="demo-lab-meta-row">
            <div>
              <div className="demo-lab-pair-title">{activePair.title}</div>
              <div className="demo-lab-pair-caption">{activePair.caption}</div>
            </div>

            {member.labPairs.length > 1 && (
              <div className="demo-lab-switcher" onMouseDown={(e) => e.stopPropagation()}>
                {member.labPairs.map((pair, idx) => (
                  <button
                    key={pair.id}
                    type="button"
                    className={`demo-lab-dot-btn ${idx === pairIdx ? 'active' : ''}`}
                    onClick={() => {
                      setPairIdx(idx);
                      setRatio(0.5);
                    }}
                    title={pair.title}
                  />
                ))}
              </div>
            )}
          </div>
        </motion.div>
      </AnimatePresence>
    </div>
  );
};

/**
 * 第二部分 · 个人平时实验汇报与换人待命中断态
 * - 顶栏共享极细「平时实验脉络」进度轨（仅列本学期 4 个独立平时实验，与期末大作业彻底区分）；
 * - 仅高亮当前同学认领的不重复实验；
 * - 换人中断态回归纯净云海，给下一位同学留出从容走位接话筒的停顿。
 */
export const DemoCourseRiver: React.FC<Props> = ({ mode, member, paused }) => {
  const claimedSet = new Set(member.claimedLabIds);

  return (
    <div className="demo-course-root">
      {/* 共享顶栏：全学期 4 个独立平时实验进度轨 */}
      <motion.div
        className="demo-lab-track-bar"
        initial={{ opacity: 0, y: -12 }}
        animate={{ opacity: mode === 'handoff' ? 0.56 : 1, y: 0 }}
        transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
      >
        <span className="demo-lab-track-prefix">平时实验脉络</span>
        <div className="demo-lab-track-items">
          {DEMO_CONTENT.courseLabs.map((lab, idx) => {
            const active = mode === 'member' && claimedSet.has(lab.id);
            return (
              <React.Fragment key={lab.id}>
                {idx > 0 && <span className="demo-lab-track-sep">·</span>}
                <span className={`demo-lab-track-item ${active ? 'active' : ''}`}>
                  <span className="demo-lab-track-code">{lab.code}</span>
                  <span>{lab.shortName}</span>
                </span>
              </React.Fragment>
            );
          })}
        </div>
      </motion.div>

      <AnimatePresence mode="wait">
        {mode === 'handoff' ? (
          /* 换人中断态：纯净云海待命 */
          <motion.div
            key={`handoff-${member.id}`}
            className="demo-handoff-stage"
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 1.03 }}
            transition={{ type: 'spring', bounce: 0, duration: 0.62 }}
          >
            <div className="demo-handoff-orb" />
            <div className="demo-handoff-order">下一位汇报 · {member.orderLabel}</div>
            <div className="demo-handoff-name">{member.name}</div>
            <div className="demo-handoff-focus">{member.labFocusTitle}</div>
            <div className="demo-handoff-hint">接过话筒站位后，再次向下滚动滚轮进入汇报</div>
          </motion.div>
        ) : (
          /* 个人平时实验汇报态：左光帘无框对比 + 右错峰收获短句 */
          <motion.div
            key={`member-${member.id}`}
            className="demo-member-layout"
            initial={{ opacity: 0, x: 56 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -56 }}
            transition={{ type: 'spring', bounce: 0, duration: 0.68 }}
          >
            <LabCurtainCanvas member={member} paused={paused} />

            <div className="demo-member-typo">
              <motion.div
                className="demo-member-eyebrow"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.06, duration: 0.36 }}
              >
                课程汇报 · {member.orderLabel}
              </motion.div>

              <motion.h2
                className="demo-member-name"
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.1, duration: 0.38 }}
              >
                {member.name}
              </motion.h2>

              <motion.div
                className="demo-member-focus"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.14, duration: 0.36 }}
              >
                {member.labFocusTitle}
              </motion.div>

              <div className="demo-member-reflections">
                {member.reflections.map((line, i) => (
                  <motion.p
                    key={i}
                    className="demo-reflection-line"
                    initial={{ opacity: 0, y: 14 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{
                      delay: 0.2 + i * 0.1,
                      duration: 0.42,
                      ease: [0.22, 1, 0.36, 1]
                    }}
                  >
                    <span className="demo-reflection-bar" />
                    <span>{line}</span>
                  </motion.p>
                ))}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
