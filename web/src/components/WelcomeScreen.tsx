import { IconArrowRight, IconChat, IconPulse, IconSparkles } from './icons';

export interface WelcomeScreenProps {
  onEnter: () => void;
}

/**
 * Full-screen welcome shown once per device, with a hand-drawn SVG stadium scene.
 * It sits above the match centre while the live connection warms up underneath.
 */
export function WelcomeScreen({ onEnter }: WelcomeScreenProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex flex-col overflow-y-auto bg-pitch-950/95 backdrop-blur-2xl"
      role="dialog"
      aria-modal="true"
      aria-labelledby="welcome-title"
    >
      <div className="safe-top mx-auto flex min-h-full w-full max-w-3xl flex-1 flex-col justify-center px-5 py-8 sm:px-8">
        <div className="overflow-hidden rounded-[2rem] border border-white/10 bg-pitch-900/80 shadow-[0_40px_120px_-40px_rgba(80,50,220,0.65)]">
          <div className="relative px-5 pb-2 pt-5 sm:px-8 sm:pt-8">
            <p className="text-[11px] font-semibold uppercase tracking-[0.24em] text-neon-cyan">
              Real-time T20 match centre
            </p>
            <h1
              id="welcome-title"
              className="mt-2 max-w-md font-display text-3xl font-bold leading-[1.05] text-white sm:text-5xl"
            >
              Every ball. <span className="grad-text">Every roar.</span> Live.
            </h1>
            <p className="mt-3 max-w-lg text-sm leading-relaxed text-slate-400 sm:text-base">
              Ball-by-ball commentary, over predictions, grounded AI answers and a live fan chat — built for one
              hand, on any connection.
            </p>
          </div>

          <svg
            viewBox="0 0 640 250"
            role="img"
            aria-label="Illustration of a floodlit cricket stadium with a rising orange ball"
            className="h-auto w-full"
          >
            <defs>
              <linearGradient id="skyGrad" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" stopColor="#2b1b7a" />
                <stop offset="0.55" stopColor="#5b2bb8" />
                <stop offset="1" stopColor="#ff7a3c" />
              </linearGradient>
              <linearGradient id="pitchGrad" x1="0" y1="0" x2="1" y2="0">
                <stop offset="0" stopColor="#1f7a5c" />
                <stop offset="0.5" stopColor="#2aa36f" />
                <stop offset="1" stopColor="#175c46" />
              </linearGradient>
              <radialGradient id="ballGrad" cx="0.35" cy="0.3" r="0.8">
                <stop offset="0" stopColor="#ffb07a" />
                <stop offset="1" stopColor="#ea5a14" />
              </radialGradient>
              <radialGradient id="floodGrad" cx="0.5" cy="0.5" r="0.5">
                <stop offset="0" stopColor="#fff3c4" stopOpacity="0.9" />
                <stop offset="1" stopColor="#fff3c4" stopOpacity="0" />
              </radialGradient>
            </defs>
            <rect width="640" height="250" fill="url(#skyGrad)" />
            <circle cx="90" cy="42" r="70" fill="url(#floodGrad)" opacity="0.55" />
            <circle cx="550" cy="42" r="70" fill="url(#floodGrad)" opacity="0.5" />
            {/* floodlight towers */}
            <g stroke="#e7dcff" strokeOpacity="0.65" strokeWidth="2">
              <path d="M84 142V38M556 142V38" />
              <path d="M60 40h48M532 40h48" />
            </g>
            <g fill="#fff8dc">
              {[66, 78, 90, 102].map((x) => (
                <circle key={`l-${x}`} cx={x} cy={30} r="3" />
              ))}
              {[538, 550, 562, 574].map((x) => (
                <circle key={`r-${x}`} cx={x} cy={30} r="3" />
              ))}
            </g>
            {/* stadium stands */}
            <path d="M0 152 Q160 104 320 128 Q480 104 640 152 L640 190 L0 190 Z" fill="#140f3b" opacity="0.9" />
            <path
              d="M18 154 Q170 114 320 134 Q470 114 622 154"
              fill="none"
              stroke="#8b6cff"
              strokeOpacity="0.55"
              strokeWidth="2"
              strokeDasharray="4 6"
            />
            {[70, 120, 180, 250, 320, 390, 460, 520, 570].map((x, index) => (
              <circle
                key={x}
                cx={x}
                cy={132 - Math.abs(320 - x) * 0.095 + (index % 2) * 6}
                r="2.6"
                fill={index % 3 === 0 ? '#ffb07a' : '#cfc2ff'}
                opacity="0.85"
              />
            ))}
            {/* outfield */}
            <ellipse cx="320" cy="214" rx="330" ry="72" fill="url(#pitchGrad)" />
            <ellipse cx="320" cy="214" rx="270" ry="55" fill="none" stroke="#d9ffe9" strokeOpacity="0.28" strokeWidth="2" />
            {/* pitch */}
            <path d="M292 250 L312 168 L328 168 L348 250 Z" fill="#e4cf9e" opacity="0.9" />
            <path d="M300 238h40M306 190h28" stroke="#fff" strokeOpacity="0.55" strokeWidth="1.5" />
            {/* stumps */}
            <g stroke="#fff8ec" strokeWidth="2.4" strokeLinecap="round">
              <path d="M314 186v-18M320 186v-18M326 186v-18" />
            </g>
            {/* rising ball with seam + timing arc */}
            <path d="M148 92 Q300 18 470 86" fill="none" stroke="#ffd9bd" strokeOpacity="0.55" strokeWidth="2" strokeDasharray="3 7" />
            <circle cx="470" cy="86" r="30" fill="#ff8a3d" opacity="0.18" />
            <circle cx="470" cy="86" r="19" fill="url(#ballGrad)" />
            <path d="M457 78 Q470 86 483 78" fill="none" stroke="#7a2c08" strokeWidth="1.6" strokeDasharray="2 3" />
            <path d="M457 94 Q470 86 483 94" fill="none" stroke="#7a2c08" strokeWidth="1.6" strokeDasharray="2 3" />
            {/* motion streaks */}
            <g stroke="#ffd2a8" strokeLinecap="round" strokeOpacity="0.6">
              <path d="M508 70l34-8" strokeWidth="2.4" />
              <path d="M506 86l40 0" strokeWidth="2" />
              <path d="M505 102l30 8" strokeWidth="1.6" />
            </g>
          </svg>

          <div className="px-5 pb-6 pt-3 sm:px-8 sm:pb-8">
            <ul className="grid gap-2.5 text-sm text-slate-300 sm:grid-cols-3">
              <li className="glass-soft flex items-center gap-2.5 rounded-2xl px-3 py-2.5">
                <IconSparkles className="h-4 w-4 shrink-0 text-neon-cyan" />
                Grounded AI with proof balls
              </li>
              <li className="glass-soft flex items-center gap-2.5 rounded-2xl px-3 py-2.5">
                <IconPulse className="h-4 w-4 shrink-0 text-neon-lime" />
                Reconnect without missing a ball
              </li>
              <li className="glass-soft flex items-center gap-2.5 rounded-2xl px-3 py-2.5">
                <IconChat className="h-4 w-4 shrink-0 text-neon-pink" />
                Predict overs &amp; chat live
              </li>
            </ul>
            <button
              type="button"
              onClick={onEnter}
              className="btn btn-primary mt-5 w-full text-base"
              autoFocus
            >
              Enter the match centre
              <IconArrowRight className="h-4 w-4" />
            </button>
            <p className="mt-3 text-center text-[11px] text-slate-500">
              Free to watch · no sign-in needed to follow the scorecard
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
