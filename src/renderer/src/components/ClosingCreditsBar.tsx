import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { usePrismStore } from '../store/prismStore';

/**
 * 实机第 4 拍电影级收尾落款条（F10 一键触发，折叠右侧面板切回单图纯净态后浮现）
 */
export const ClosingCreditsBar: React.FC = () => {
  const visible = usePrismStore((s) => s.closingCreditsVisible);
  const demoOverlayActive = usePrismStore((s) => s.demoOverlayActive);

  return (
    <AnimatePresence>
      {visible && !demoOverlayActive && (
        <motion.div
          key="closing-credits"
          className="closing-credits-bar"
          initial={{ opacity: 0, y: 22, filter: 'blur(8px)' }}
          animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
          exit={{ opacity: 0, y: 14, filter: 'blur(6px)' }}
          transition={{ type: 'spring', bounce: 0, duration: 0.72 }}
        >
          从繁杂的面板，到只留一点；从一段动画，到此刻眼前的真实。
        </motion.div>
      )}
    </AnimatePresence>
  );
};
