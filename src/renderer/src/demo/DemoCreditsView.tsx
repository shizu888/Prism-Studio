import React from 'react';
import { motion } from 'motion/react';
import { DEMO_CONTENT } from './demoTypes';

interface Props {
  portraitSrc: string;
}

/**
 * 一(3) · 空间退镜与团队大作业分工
 * - 左侧 52% 缩微海滨高清成片平稳浮现（支持实机渲染成片或自动回落高清对照图）；
 * - 右侧直接在浅雾云海之上呈现无边框 Apple Credits 排版权重（主创大字深墨 + 两位协作成员轻量柔灰，零编号、零方框）。
 */
export const DemoCreditsView: React.FC<Props> = ({ portraitSrc }) => {
  const lead = DEMO_CONTENT.members.find((m) => m.isLead) ?? DEMO_CONTENT.members[0];
  const peers = DEMO_CONTENT.members.filter((m) => m.id !== lead.id);

  return (
    <div className="demo-credits-shell">
      {/* 左侧 52% · 海滨高清成片退镜定格 */}
      <motion.div
        className="demo-credits-media"
        initial={{ opacity: 0, scale: 1.08, x: 76 }}
        animate={{ opacity: 1, scale: 1, x: 0 }}
        exit={{ opacity: 0, x: -110, scale: 0.94 }}
        transition={{ type: 'spring', bounce: 0, duration: 0.85 }}
      >
        <div className="demo-credits-photo-frame">
          <img src={portraitSrc} alt="海滨人像精修成片" className="demo-credits-photo" />
        </div>
        <motion.div
          className="demo-credits-photo-note"
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.32, duration: 0.52, ease: [0.22, 1, 0.36, 1] }}
        >
          <span>{DEMO_CONTENT.project.name}</span>
          <span className="demo-soft-dot" />
          <span>{DEMO_CONTENT.project.taskLabel}</span>
        </motion.div>
      </motion.div>

      {/* 右侧 48% · 无边框 Apple Credits 排版权重（仅团队大作业分工） */}
      <div className="demo-credits-typo">
        <motion.div
          className="demo-credits-kicker"
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.14, duration: 0.56, ease: [0.22, 1, 0.36, 1] }}
        >
          团队大作业分工
        </motion.div>

        {/* 主创主区：大号深墨字重 */}
        <motion.section
          className="demo-credits-lead"
          initial={{ opacity: 0, y: 22 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.24, duration: 0.66, ease: [0.22, 1, 0.36, 1] }}
        >
          <div className="demo-credits-lead-name">{lead.name}</div>
          <div className="demo-credits-lead-role">{lead.projectRole}</div>
          <p className="demo-credits-lead-duty">{lead.projectDuties}</p>
        </motion.section>

        <motion.div
          className="demo-credits-hairline"
          initial={{ scaleX: 0, opacity: 0 }}
          animate={{ scaleX: 1, opacity: 1 }}
          transition={{ delay: 0.4, duration: 0.62, ease: [0.22, 1, 0.36, 1] }}
        />

        {/* 两位队友轻量柔灰次区 */}
        <div className="demo-credits-peers">
          {peers.map((member, idx) => (
            <motion.section
              key={member.id}
              className="demo-credits-peer"
              initial={{ opacity: 0, y: 18 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{
                delay: 0.46 + idx * 0.14,
                duration: 0.6,
                ease: [0.22, 1, 0.36, 1]
              }}
            >
              <div className="demo-credits-peer-head">
                <span className="demo-credits-peer-name">{member.name}</span>
                <span className="demo-credits-peer-role">{member.projectRole}</span>
              </div>
              <p className="demo-credits-peer-duty">{member.projectDuties}</p>
            </motion.section>
          ))}
        </div>
      </div>
    </div>
  );
};
