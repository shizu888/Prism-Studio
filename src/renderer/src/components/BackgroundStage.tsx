import React, { useEffect, useImperativeHandle, useRef } from 'react';
import { usePrismStore } from '../store/prismStore';
import { StageAudio, type PlayOptions, type StageTrack } from '../audio/stageAudio';

/**
 * 待机 / 云海循环素材结构：0~9s 为原片，9~10s 原片尾部渐溶回原片 0~1s。
 * 首播从 0s 起（与开机 / 融化末帧衔接），之后每圈都从 1s 处接续，末帧与 1s 画面严格连续，正向无缝循环。
 */
const LOOP_START_SEC = 1.0;

/** 音频交叠时间表（秒）：声音比画面更早开始等功率交叉淡化，让旧音轨顺着自然余韵退场，零断层零突兀 */
const AUDIO_XFADE = {
  openingToIdleLead: 2.4,
  openingToIdleFadeIn: 2.8,
  openingToIdleFadeOut: 2.4,
  enterMeltFadeIn: 0.14,
  enterMeltFadeOut: 2.4,
  meltToBgLead: 5.2,
  meltToBgFadeIn: 2.0,
  meltToBgFadeOut: 3.6,
  returnHome: 2.2
};

export interface BackgroundStageHandle {
  triggerEnterWorkspace: () => void;
  triggerReturnHome: () => void;
  revealHomeEarly: () => void;
  enterSilentWorkspace: () => void;
}

interface Props {
  silentWorkspaceBoot?: boolean;
  onHomeUiVisibilityChange: (state: 'hidden' | 'visible' | 'exiting') => void;
  onWorkspaceVisibleChange: (visible: boolean) => void;
}

export const BackgroundStage = React.forwardRef<BackgroundStageHandle, Props>(
  ({ silentWorkspaceBoot = false, onHomeUiVisibilityChange, onWorkspaceVisibleChange }, ref) => {
    const cloudMotion = usePrismStore((s) => s.cloudMotion);
    const audioMuted = usePrismStore((s) => s.audioMuted);
    const setAppStage = usePrismStore((s) => s.setAppStage);

    const vidOpeningRef = useRef<HTMLVideoElement | null>(null);
    const vidIdleARef = useRef<HTMLVideoElement | null>(null);
    const vidIdleBRef = useRef<HTMLVideoElement | null>(null);
    const vidMeltRef = useRef<HTMLVideoElement | null>(null);
    const vidBgARef = useRef<HTMLVideoElement | null>(null);
    const vidBgBRef = useRef<HTMLVideoElement | null>(null);
    const imgHomeRef = useRef<HTMLImageElement | null>(null);

    // 独立声音轨（Web Audio 引擎：样本级无缝循环 + 等功率交叉淡化）
    const audioRef = useRef<StageAudio | null>(null);

    const stateRef = useRef({
      stage: 'opening' as 'opening' | 'home' | 'melting' | 'workspace',
      homeUiShown: false,
      openingHandoff: false,
      openingAudioHandoff: false,
      meltHandoff: false,
      meltAudioHandoff: false,
      idleSlot: 0,
      idleArmed: false,
      bgSlot: 0,
      bgArmed: false,
      transitionSeq: 0
    });

    const cloudMotionRef = useRef(cloudMotion);
    cloudMotionRef.current = cloudMotion;
    const audioMutedRef = useRef(audioMuted);
    audioMutedRef.current = audioMuted;

    // 同步静音状态（主增益平滑过渡，不硬切）
    useEffect(() => {
      audioRef.current?.setMuted(audioMuted);
    }, [audioMuted]);

    // 同步云海动/静省电开关
    useEffect(() => {
      const st = stateRef.current;
      if (st.stage !== 'workspace') return;
      const bgA = vidBgARef.current;
      const bgB = vidBgBRef.current;
      if (!bgA || !bgB) return;
      if (!cloudMotion) {
        st.bgArmed = false;
        bgA.pause();
        bgB.pause();
        bgA.style.transition = 'opacity 500ms ease';
        bgB.style.transition = 'opacity 500ms ease';
        bgA.style.opacity = '0';
        bgB.style.opacity = '0';
      } else {
        const cur = st.bgSlot === 0 ? bgA : bgB;
        cur.play().catch(() => {});
        cur.style.transition = 'opacity 500ms ease';
        cur.style.opacity = '1';
      }
    }, [cloudMotion]);

    const switchAudioTo = (track: StageTrack, opts: PlayOptions) => {
      audioRef.current?.play(track, opts);
    };

    const setOp = (el: HTMLElement | null, val: number, ms: number) => {
      if (!el) return;
      el.style.transition = `opacity ${ms}ms ease`;
      el.style.opacity = String(val);
    };

    // 暴露外部控制：进入工作台、返回首页 & 开场温柔提前显露首页按钮
    useImperativeHandle(ref, () => ({
      revealHomeEarly: () => {
        const st = stateRef.current;
        if (st.stage === 'opening' && !st.homeUiShown) {
          st.homeUiShown = true;
          onHomeUiVisibilityChange('visible');
        }
      },

      enterSilentWorkspace: () => {
        const st = stateRef.current;
        st.transitionSeq++;
        st.stage = 'workspace';
        st.homeUiShown = false;
        st.idleArmed = false;
        st.bgArmed = false;
        setAppStage('workspace');
        onHomeUiVisibilityChange('hidden');
        onWorkspaceVisibleChange(true);

        [vidOpeningRef.current, vidIdleARef.current, vidIdleBRef.current, vidMeltRef.current].forEach((v) => {
          if (!v) return;
          v.pause();
          v.style.transition = 'none';
          v.style.opacity = '0';
        });
        if (imgHomeRef.current) {
          imgHomeRef.current.style.transition = 'none';
          imgHomeRef.current.style.opacity = '0';
        }
        const bgCur = st.bgSlot === 0 ? vidBgARef.current : vidBgBRef.current;
        if (bgCur && cloudMotionRef.current) {
          bgCur.style.zIndex = '4';
          try {
            bgCur.currentTime = 0;
          } catch {}
          bgCur.style.transition = 'none';
          bgCur.style.opacity = '1';
          bgCur.play().catch(() => {});
        }
      },

      triggerEnterWorkspace: () => {
        const st = stateRef.current;
        if (st.stage !== 'home' && !(st.stage === 'opening' && st.homeUiShown)) return;

        const fromOpening = st.stage === 'opening';
        const seq = ++st.transitionSeq;
        st.stage = 'melting';
        st.meltHandoff = false;
        st.meltAudioHandoff = false;
        st.idleArmed = false;
        setAppStage('melting');

        // ① 首页按钮与 4 张卡优雅向下滑落退场（0.72s 明显下滑感，非突兀消失）
        onHomeUiVisibilityChange('exiting');

        // ② 独立音轨立刻交叠：融化音效快速起声跟上画面，旧底音等功率缓慢退场，不留空洞也不叠爆
        switchAudioTo('melt', {
          fadeIn: AUDIO_XFADE.enterMeltFadeIn,
          fadeOut: AUDIO_XFADE.enterMeltFadeOut
        });

        // ③ 交接点 2：把预加载的融化视频盖在上方，0.22s 极速柔顺淡入开播，0.25s 后释放底层待机
        const melt = vidMeltRef.current;
        if (melt) {
          melt.style.zIndex = '9';
          try {
            melt.currentTime = 0;
          } catch {}
          melt.play().catch(() => {});
          requestAnimationFrame(() => {
            setOp(melt, 1, 220);
          });
        }

        setTimeout(() => {
          if (stateRef.current.transitionSeq !== seq) return;
          if (fromOpening && vidOpeningRef.current) {
            setOp(vidOpeningRef.current, 0, 200);
            vidOpeningRef.current.pause();
          }
          [vidIdleARef.current, vidIdleBRef.current].forEach((v) => {
            if (!v) return;
            setOp(v, 0, 200);
            v.pause();
            try {
              v.currentTime = 0;
            } catch {}
          });
          setOp(imgHomeRef.current, 0, 500);
          if (melt) melt.style.zIndex = '5';
        }, 260);

        // ④ UI 先行：待首页 UI 刚滑出底边（~0.76s），不等 logo 融化播完即让工作台四周 UI 从屏外缓缓向里滑入
        setTimeout(() => {
          if (
            stateRef.current.transitionSeq === seq &&
            (stateRef.current.stage === 'melting' || stateRef.current.stage === 'workspace')
          ) {
            onWorkspaceVisibleChange(true);
          }
        }, 760);
      },

      triggerReturnHome: () => {
        const st = stateRef.current;
        if (st.stage === 'opening' || st.stage === 'home') return;
        const seq = ++st.transitionSeq;
        st.stage = 'home';
        st.idleArmed = false;
        st.bgArmed = false;
        setAppStage('home');

        onWorkspaceVisibleChange(false);
        switchAudioTo('idle', { fadeIn: AUDIO_XFADE.returnHome, fadeOut: AUDIO_XFADE.returnHome });

        const idleCur = st.idleSlot === 0 ? vidIdleARef.current : vidIdleBRef.current;
        const idleOther = st.idleSlot === 0 ? vidIdleBRef.current : vidIdleARef.current;
        if (idleCur) {
          idleCur.style.zIndex = '7';
          try {
            idleCur.currentTime = 0;
          } catch {}
          idleCur.play().catch(() => {});
          setOp(idleCur, 1, 450);
        }
        if (idleOther) {
          idleOther.style.zIndex = '6';
          setOp(idleOther, 0, 200);
          idleOther.pause();
        }
        setOp(imgHomeRef.current, 1, 450);
        setOp(vidMeltRef.current, 0, 400);
        [vidBgARef.current, vidBgBRef.current].forEach((v) => {
          if (v) {
            setOp(v, 0, 420);
            setTimeout(() => {
              if (stateRef.current.transitionSeq === seq && stateRef.current.stage === 'home') {
                v.pause();
                try {
                  v.currentTime = 0;
                } catch {}
              }
            }, 460);
          }
        });
        setTimeout(() => {
          if (
            vidMeltRef.current &&
            stateRef.current.transitionSeq === seq &&
            stateRef.current.stage === 'home'
          ) {
            vidMeltRef.current.pause();
          }
        }, 460);

        setTimeout(() => {
          if (stateRef.current.transitionSeq === seq && stateRef.current.stage === 'home') {
            onHomeUiVisibilityChange('visible');
          }
        }, 480);
      }
    }));

    // 生命周期：开机原速启动 + 60fps 精准交接巡检
    useEffect(() => {
      let rafId = 0;
      const st = stateRef.current;

      // 开机立即起播（若为 --demo 单窗演示模式，底层真软件静默直达工作台云海态，避免开机音轨穿帮）
      const audio = new StageAudio(audioMutedRef.current);
      audioRef.current = audio;

      if (silentWorkspaceBoot) {
        st.stage = 'workspace';
        st.bgArmed = false;
        setAppStage('workspace');
        onHomeUiVisibilityChange('hidden');
        onWorkspaceVisibleChange(true);
        if (imgHomeRef.current) {
          imgHomeRef.current.style.transition = 'none';
          imgHomeRef.current.style.opacity = '0';
        }
        const bgA = vidBgARef.current;
        if (bgA && cloudMotionRef.current) {
          bgA.style.zIndex = '4';
          bgA.currentTime = 0;
          bgA.style.transition = 'none';
          bgA.style.opacity = '1';
          bgA.play().catch(() => {});
        }
      } else {
        const opening = vidOpeningRef.current;
        if (opening) {
          opening.currentTime = 0;
          opening.play().catch(() => {});
          requestAnimationFrame(() => setOp(opening, 1, 300));
        }
        // 开机音轨自带由静到响的起势，只需极短防爆音淡入，并按画面当前进度对齐起播
        audio.play('opening', { fadeIn: 0.03, fadeOut: 0.3, offset: opening?.currentTime ?? 0 });
      }

      /**
       * 双副本无缝正向循环：
       * 剩余 0.6s 时把备用副本预先定位到 1s 处并暂停待命（首帧已解码就绪，压在当前副本下方）；
       * 当前副本播到最后一帧时备用副本起播，当前副本 140ms 极短淡出遮掉起播抖动。
       * 两帧画面本身严格连续，因此既无回跳“咯噔”，也无半透明重影。
       */
      const handleSeamlessLoop = (
        vidA: HTMLVideoElement | null,
        vidB: HTMLVideoElement | null,
        slotKey: 'idleSlot' | 'bgSlot',
        armKey: 'idleArmed' | 'bgArmed',
        baseZ: number
      ) => {
        if (!vidA || !vidB) return;
        const cur = st[slotKey] === 0 ? vidA : vidB;
        const next = st[slotKey] === 0 ? vidB : vidA;
        if (!cur.duration || !isFinite(cur.duration)) return;
        const rem = cur.duration - cur.currentTime;

        const armNext = () => {
          cur.style.zIndex = String(baseZ + 1);
          next.style.zIndex = String(baseZ);
          next.pause();
          try {
            next.currentTime = LOOP_START_SEC;
          } catch {}
          next.style.transition = 'none';
          next.style.opacity = '1';
        };

        if (!st[armKey] && rem <= 0.6 && !cur.paused && !cur.ended) {
          st[armKey] = true;
          armNext();
          return;
        }

        // 兜底：若窗口最小化/切后台导致错过 0.6s 预备窗口而直接 cur.ended，仍立即就位并接续播放，绝不卡死
        if (cur.ended || (st[armKey] && rem <= 0.045)) {
          if (!st[armKey]) armNext();
          st[armKey] = false;
          next.play().catch(() => {});
          cur.style.transition = 'opacity 140ms linear';
          cur.style.opacity = '0';
          st[slotKey] = 1 - st[slotKey];
          setTimeout(() => {
            const active = st[slotKey] === 0 ? vidA : vidB;
            if (active !== cur) cur.pause();
          }, 200);
        }
      };

      const tick = () => {
        // 1. 交接点 1：开机片 -> 首页循环（声音提前 1.6s 开始交叠，画面提前 0.5s 拉起底层、0.45s 淡出开机）
        const opening = vidOpeningRef.current;
        if (st.stage === 'opening' && opening && opening.duration) {
          const cur = opening.currentTime;
          const rem = Math.max(0, opening.duration - cur);

          if (!st.homeUiShown && cur >= 6.8) {
            st.homeUiShown = true;
            onHomeUiVisibilityChange('visible');
          }

          if (!st.openingAudioHandoff && rem <= AUDIO_XFADE.openingToIdleLead) {
            st.openingAudioHandoff = true;
            switchAudioTo('idle', {
              fadeIn: AUDIO_XFADE.openingToIdleFadeIn,
              fadeOut: Math.min(AUDIO_XFADE.openingToIdleFadeOut, Math.max(0.5, rem))
            });
          }

          if (!st.openingHandoff && rem <= 0.5) {
            st.openingHandoff = true;
            const idleCur = st.idleSlot === 0 ? vidIdleARef.current : vidIdleBRef.current;
            if (idleCur) {
              idleCur.style.zIndex = '7';
              try {
                idleCur.currentTime = 0;
              } catch {}
              idleCur.style.transition = 'none';
              idleCur.style.opacity = '1';
              idleCur.play().catch(() => {});
            }
            setOp(opening, 0, 450);
            setTimeout(() => {
              if (st.stage === 'opening') {
                st.stage = 'home';
                setAppStage('home');
                opening.pause();
              }
            }, 480);
          }
        }

        // 2. 首页循环双副本无缝接班
        if (st.stage === 'home') {
          handleSeamlessLoop(vidIdleARef.current, vidIdleBRef.current, 'idleSlot', 'idleArmed', 6);
        }

        // 3. 交接点 3：融化片 -> 工作台云海循环
        //    声音：融化音效后半段本就逐渐消散，提前 4.5s 让云海底音 3s 等功率缓缓铺入，无缝承接
        //    画面：提前 0.5s 拉起底层云海，0.45s 淡出融化
        const melt = vidMeltRef.current;
        if (st.stage === 'melting' && melt && melt.duration) {
          const rem = Math.max(0, melt.duration - melt.currentTime);
          if (!st.meltAudioHandoff && rem <= AUDIO_XFADE.meltToBgLead && melt.currentTime > 0.5) {
            st.meltAudioHandoff = true;
            switchAudioTo('bg', {
              fadeIn: AUDIO_XFADE.meltToBgFadeIn,
              fadeOut: Math.min(AUDIO_XFADE.meltToBgFadeOut, Math.max(0.8, rem - 0.5))
            });
          }
          if (!st.meltHandoff && rem <= 0.5) {
            st.meltHandoff = true;
            st.bgArmed = false;
            if (cloudMotionRef.current) {
              const bgCur = st.bgSlot === 0 ? vidBgARef.current : vidBgBRef.current;
              if (bgCur) {
                bgCur.style.zIndex = '4';
                try {
                  bgCur.currentTime = 0;
                } catch {}
                bgCur.style.transition = 'none';
                bgCur.style.opacity = '1';
                bgCur.play().catch(() => {});
              }
            }
            setOp(melt, 0, 450);
            setTimeout(() => {
              if (st.stage === 'melting') {
                st.stage = 'workspace';
                setAppStage('workspace');
                melt.pause();
                try {
                  melt.currentTime = 0;
                } catch {}
                onWorkspaceVisibleChange(true);
              }
            }, 480);
          }
        }

        // 4. 工作台云海循环双副本无缝接班
        if (st.stage === 'workspace' && cloudMotionRef.current) {
          handleSeamlessLoop(vidBgARef.current, vidBgBRef.current, 'bgSlot', 'bgArmed', 3);
        }

        rafId = requestAnimationFrame(tick);
      };

      rafId = requestAnimationFrame(tick);
      return () => {
        cancelAnimationFrame(rafId);
        audio.dispose();
        if (audioRef.current === audio) audioRef.current = null;
      };
    }, []);

    return (
      <>
        <div className="stage-root">
          <img
            className="stage-media"
            style={{ zIndex: 1, opacity: 1 }}
            src="./assets/bg_workspace.jpg"
            alt=""
          />
          <img
            ref={imgHomeRef}
            className="stage-media"
            style={{ zIndex: 2, opacity: 1 }}
            src="./assets/bg_home.jpg"
            alt=""
          />

          <video
            ref={vidBgARef}
            className="stage-media"
            style={{ zIndex: 3, opacity: 0 }}
            muted
            playsInline
            preload="auto"
            src="./media/04_bg_loop.mp4"
          />
          <video
            ref={vidBgBRef}
            className="stage-media"
            style={{ zIndex: 4, opacity: 0 }}
            muted
            playsInline
            preload="auto"
            src="./media/04_bg_loop.mp4"
          />

          <video
            ref={vidMeltRef}
            className="stage-media"
            style={{ zIndex: 5, opacity: 0 }}
            muted
            playsInline
            preload="auto"
            src="./media/03_melt.mp4"
          />

          <video
            ref={vidIdleARef}
            className="stage-media"
            style={{ zIndex: 6, opacity: 0 }}
            muted
            playsInline
            preload="auto"
            src="./media/02_home_idle.mp4"
          />
          <video
            ref={vidIdleBRef}
            className="stage-media"
            style={{ zIndex: 7, opacity: 0 }}
            muted
            playsInline
            preload="auto"
            src="./media/02_home_idle.mp4"
          />

          <video
            ref={vidOpeningRef}
            className="stage-media"
            style={{ zIndex: 8, opacity: 0 }}
            muted
            playsInline
            preload="auto"
            src="./media/01_opening.mp4"
          />
        </div>
      </>
    );
  }
);
