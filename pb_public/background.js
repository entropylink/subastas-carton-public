/* Fondo "Pentágono de Maná" — obra original inspirada en el concepto de los
   cinco colores de MTG (blanco, azul, negro, rojo, verde) dispuestos en el
   pentágono del "color pie", con sus líneas de alianza (anillo) y enemistad
   (pentagrama interior) y motas de maná ascendiendo. Canvas 2D autocontenido,
   sin arte ni símbolos de Wizards. Se dibuja DETRÁS de todo, tenue, legible en
   claro/oscuro, y estático si el usuario pidió reduce-motion. */
(function () {
  if (document.getElementById("mana-bg")) return;

  const canvas = document.createElement("canvas");
  canvas.id = "mana-bg";
  Object.assign(canvas.style, {
    position: "fixed", inset: "0", width: "100%", height: "100%",
    zIndex: "-1", pointerEvents: "none",
  });
  const ctx = canvas.getContext("2d");
  const prependBG = () => document.body.prepend(canvas);
  if (document.body) prependBG(); else document.addEventListener("DOMContentLoaded", prependBG);

  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const isDark = () => {
    const t = document.documentElement.getAttribute("data-theme");
    if (t) return t === "dark";
    return matchMedia("(prefers-color-scheme: dark)").matches;
  };

  // Los cinco colores de maná en orden del color pie (arriba, horario):
  // Blanco, Azul, Negro, Rojo, Verde. Enemigos = vértices no adyacentes.
  const MANA = [
    { r: 232, g: 220, b: 174 }, // blanco (crema dorada)
    { r: 74,  g: 144, b: 217 }, // azul
    { r: 120, g: 110, b: 158 }, // negro (violeta-gris, para que brille)
    { r: 210, g: 82,  b: 78 },  // rojo
    { r: 96,  g: 176, b: 108 }, // verde
  ];
  const rgba = (c, a) => `rgba(${c.r},${c.g},${c.b},${a})`;

  let W, H, DPR, cx, cy, R, t = 0;
  const motas = [];

  function resize() {
    DPR = Math.min(devicePixelRatio || 1, 2);
    W = innerWidth; H = innerHeight;
    canvas.width = W * DPR; canvas.height = H * DPR;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    cx = W / 2; cy = H * 0.42;
    R = Math.min(W, H) * 0.34; // radio del pentágono
    motas.length = 0;
    const n = Math.round(Math.min(W, H) / 22);
    for (let i = 0; i < n; i++) motas.push(nuevaMota(true));
  }

  function nuevaMota(inicial) {
    const col = MANA[(Math.random() * 5) | 0];
    return {
      x: Math.random() * W,
      y: inicial ? Math.random() * H : H + 10,
      vy: 0.15 + Math.random() * 0.4,
      vx: (Math.random() - 0.5) * 0.25,
      r: 0.6 + Math.random() * 1.8,
      col,
      fase: Math.random() * Math.PI * 2,
    };
  }

  // Vértice i del pentágono (0 = arriba)
  function vert(i, rad) {
    const ang = -Math.PI / 2 + (i * 2 * Math.PI) / 5;
    return { x: cx + Math.cos(ang) * rad, y: cy + Math.sin(ang) * rad };
  }

  function draw() {
    const dark = isDark();

    // Lienzo base: degradado cálido tenue
    const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(W, H) * 0.8);
    if (dark) {
      bg.addColorStop(0, "#1b1712");
      bg.addColorStop(1, "#120f0c");
    } else {
      bg.addColorStop(0, "#fdfaf6");
      bg.addColorStop(1, "#f3ece2");
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    ctx.globalCompositeOperation = "lighter";

    // Pentagrama interior (enemigos: i → i+2) — líneas finas cruzadas
    const lineA = dark ? 0.10 : 0.055;
    ctx.lineWidth = 1;
    for (let i = 0; i < 5; i++) {
      const a = vert(i, R), b = vert((i + 2) % 5, R);
      const g = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
      g.addColorStop(0, rgba(MANA[i], lineA));
      g.addColorStop(1, rgba(MANA[(i + 2) % 5], lineA));
      ctx.strokeStyle = g;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
    // Anillo de alianza (adyacentes: i → i+1)
    for (let i = 0; i < 5; i++) {
      const a = vert(i, R), b = vert((i + 1) % 5, R);
      const g = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
      g.addColorStop(0, rgba(MANA[i], lineA * 1.3));
      g.addColorStop(1, rgba(MANA[(i + 1) % 5], lineA * 1.3));
      ctx.strokeStyle = g;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }

    // Cinco orbes de maná con bloom, respirando
    for (let i = 0; i < 5; i++) {
      const v = vert(i, R);
      const pulso = reduce ? 1 : 1 + 0.12 * Math.sin(t * 0.6 + i * 1.3);
      const rad = R * 0.30 * pulso;
      const glow = ctx.createRadialGradient(v.x, v.y, 0, v.x, v.y, rad);
      const peak = dark ? 0.42 : 0.34;
      glow.addColorStop(0, rgba(MANA[i], peak));
      glow.addColorStop(0.35, rgba(MANA[i], peak * 0.45));
      glow.addColorStop(1, rgba(MANA[i], 0));
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(v.x, v.y, rad, 0, Math.PI * 2); ctx.fill();

      // Núcleo brillante
      const core = ctx.createRadialGradient(v.x, v.y, 0, v.x, v.y, rad * 0.16);
      core.addColorStop(0, rgba(MANA[i], dark ? 0.9 : 0.7));
      core.addColorStop(1, rgba(MANA[i], 0));
      ctx.fillStyle = core;
      ctx.beginPath(); ctx.arc(v.x, v.y, rad * 0.16, 0, Math.PI * 2); ctx.fill();
    }

    // Motas de maná ascendiendo
    for (const m of motas) {
      if (!reduce) {
        m.y -= m.vy;
        m.x += m.vx + Math.sin(t + m.fase) * 0.15;
        if (m.y < -10) Object.assign(m, nuevaMota(false));
      }
      const tw = reduce ? 0.5 : 0.35 + 0.35 * (0.5 + 0.5 * Math.sin(t * 2 + m.fase));
      const g = ctx.createRadialGradient(m.x, m.y, 0, m.x, m.y, m.r * 3);
      g.addColorStop(0, rgba(m.col, (dark ? 0.55 : 0.4) * tw));
      g.addColorStop(1, rgba(m.col, 0));
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(m.x, m.y, m.r * 3, 0, Math.PI * 2); ctx.fill();
    }

    ctx.globalCompositeOperation = "source-over";
  }

  let raf = null, corriendo = false, ultimo = 0;
  // ~30 fps basta para un fondo sutil y ahorra batería/CPU
  function loop(ahora) {
    raf = requestAnimationFrame(loop);
    if (ahora - ultimo < 33) return;
    ultimo = ahora;
    t += 0.033;
    draw();
  }
  function start() {
    if (corriendo) return;
    corriendo = true;
    if (reduce) draw(); else loop();
  }
  function stop() {
    corriendo = false;
    if (raf) cancelAnimationFrame(raf);
    raf = null;
  }

  addEventListener("resize", () => { resize(); if (reduce) draw(); });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stop(); else start();
  });
  // Redibujar al cambiar de tema (el toggle del sistema o data-theme)
  matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => { if (reduce) draw(); });

  resize();
  start();
})();
