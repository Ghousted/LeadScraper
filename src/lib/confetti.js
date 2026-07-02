// ============================================================================
// Apex Sales — confetti.js
// One-shot CSS particle burst. Pure DOM/CSS, no deps.
// Respects prefers-reduced-motion by no-op'ing.
// Usage: import { burst } from "./lib/confetti.js";  burst();
// ============================================================================

const COLORS = ["#ffe228", "#34b357", "#4f5bd5", "#e09a1b", "#d6453f", "#0A66C2"];
const COUNT = 30;
const DURATION = 900; // ms

/** @param {{ x?: number, y?: number }} [opts] */
export function burst(opts = {}) {
  // Respect reduced-motion preference.
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const cx = opts.x ?? window.innerWidth / 2;
  const cy = opts.y ?? window.innerHeight * 0.38;

  // Inject keyframes once.
  if (!document.getElementById("apex-confetti-kf")) {
    const style = document.createElement("style");
    style.id = "apex-confetti-kf";
    style.textContent = `
      @keyframes apex-confetti-fly {
        0%   { transform: translate(0, 0) rotate(0deg) scale(1);   opacity: 1; }
        80%  { opacity: 1; }
        100% { transform: translate(var(--dx), var(--dy)) rotate(var(--rot)) scale(0.4); opacity: 0; }
      }
    `;
    document.head.appendChild(style);
  }

  const host = document.createElement("div");
  host.style.cssText = `
    position:fixed; inset:0; pointer-events:none; z-index:99999; overflow:hidden;
  `;
  document.body.appendChild(host);

  for (let i = 0; i < COUNT; i++) {
    const p = document.createElement("div");
    const size = 6 + Math.random() * 6;
    const angle = Math.random() * Math.PI * 2;
    const dist = 60 + Math.random() * 120;
    const dx = Math.round(Math.cos(angle) * dist);
    const dy = Math.round(Math.sin(angle) * dist - 80); // bias upward
    const rot = (Math.random() - 0.5) * 720;
    const delay = Math.random() * 140;
    const color = COLORS[i % COLORS.length];

    p.style.cssText = `
      position:absolute;
      left:${cx}px; top:${cy}px;
      width:${size}px; height:${size}px;
      border-radius:${Math.random() > 0.5 ? "50%" : "2px"};
      background:${color};
      --dx:${dx}px; --dy:${dy}px; --rot:${rot}deg;
      animation:apex-confetti-fly ${DURATION}ms ease-out ${delay}ms forwards;
    `;
    host.appendChild(p);
  }

  setTimeout(() => host.remove(), DURATION + 200);
}
