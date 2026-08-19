const TAU = Math.PI * 2;

function clamp(value, min = 0, max = 1) { return Math.max(min, Math.min(max, value)); }
function lerp(a, b, t) { return a + (b - a) * t; }

/** A dependency-free, depth-sorted neural field rendered on a 2D canvas. */
export class NeuralVisualizer {
  constructor(canvas, { count = 920 } = {}) {
    this.canvas = canvas;
    this.context = canvas.getContext('2d', { alpha: true });
    this.count = matchMedia('(max-width: 650px)').matches ? Math.round(count * .68) : count;
    this.state = 'idle';
    this.energy = 0;
    this.inputEnergy = 0;
    this.outputFrames = [];
    this.activity = 0;
    this.hotspots = [];
    this.lastHotspotAt = 0;
    this.lastFrameAt = null;
    this.rotation = 0;
    this.rotationSpeed = .045;
    this.thinkingLevel = 0;
    this.speakingLevel = 0;
    this.listeningLevel = 0;
    this.reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.points = this.createPoints();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();
    this.frame = this.frame.bind(this);
    this.animation = requestAnimationFrame(this.frame);
  }

  createPoints() {
    const points = [];
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let index = 0; index < this.count; index += 1) {
      const y = 1 - (index / (this.count - 1)) * 2;
      const radius = Math.sqrt(1 - y * y);
      const theta = golden * index;
      points.push({
        x: Math.cos(theta) * radius,
        y,
        z: Math.sin(theta) * radius,
        seed: Math.random() * TAU,
        size: .45 + Math.random() * 1.2,
        band: Math.random(),
      });
    }
    return points;
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const ratio = Math.min(devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(rect.width * ratio);
    this.canvas.height = Math.round(rect.height * ratio);
    this.context.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.width = rect.width;
    this.height = rect.height;
  }

  setState(state) {
    const next = state || 'idle';
    if (next === this.state) return;
    this.state = next;
    if (next === 'thinking') this.ensureHotspots(3);
  }

  setInputLevel(level) { this.inputEnergy = Math.max(this.inputEnergy, clamp(level * 4.2)); }

  queueOutput({ levels = [], duration = 0, delay = 0 }) {
    const starts = performance.now() + Math.max(0, delay * 1000);
    this.outputFrames.push({ levels, starts, duration: duration * 1000 });
    if (this.outputFrames.length > 24) this.outputFrames.shift();
  }

  triggerActivity() {
    this.activity = Math.max(this.activity, 1);
    this.ensureHotspots(3);
  }

  hotspotPosition() {
    const angle = Math.random() * TAU;
    const y = Math.random() * 1.6 - .8;
    const r = Math.sqrt(1 - y * y);
    return { x: Math.cos(angle) * r, y, z: Math.sin(angle) * r };
  }

  ensureHotspots(count) {
    while (this.hotspots.length < count) {
      const position = this.hotspotPosition();
      this.hotspots.push({
        ...position,
        tx: position.x,
        ty: position.y,
        tz: position.z,
        strength: 0,
        targetStrength: .6 + Math.random() * .35,
      });
    }
  }

  evolveHotspots(now) {
    if (now - this.lastHotspotAt < 1400) return;
    this.lastHotspotAt = now;
    this.ensureHotspots(3);

    // Move one active region at a time. Since its position is eased below, the
    // light appears to travel through the field rather than blinking elsewhere.
    const hotspot = this.hotspots[Math.floor(Math.random() * this.hotspots.length)];
    const target = this.hotspotPosition();
    hotspot.tx = target.x;
    hotspot.ty = target.y;
    hotspot.tz = target.z;
    hotspot.targetStrength = .55 + Math.random() * .4;

    // Occasionally crossfade a fresh region in while an older one recedes.
    if (this.hotspots.length < 5 && Math.random() > .55) {
      const position = this.hotspotPosition();
      this.hotspots.push({
        ...position,
        tx: position.x,
        ty: position.y,
        tz: position.z,
        strength: 0,
        targetStrength: .55 + Math.random() * .35,
      });
    } else if (this.hotspots.length > 3 && Math.random() > .65) {
      const fading = this.hotspots[Math.floor(Math.random() * this.hotspots.length)];
      fading.targetStrength = 0;
    }
  }

  updateHotspots(now, delta) {
    const active = this.thinkingLevel > .02 || this.activity > .02;
    if (active) this.evolveHotspots(now);
    const positionEase = 1 - Math.exp(-delta * .46);
    const lightEase = 1 - Math.exp(-delta * (active ? 1.6 : .7));

    for (const hotspot of this.hotspots) {
      hotspot.x = lerp(hotspot.x, hotspot.tx, positionEase);
      hotspot.y = lerp(hotspot.y, hotspot.ty, positionEase);
      hotspot.z = lerp(hotspot.z, hotspot.tz, positionEase);
      const length = Math.hypot(hotspot.x, hotspot.y, hotspot.z) || 1;
      hotspot.x /= length;
      hotspot.y /= length;
      hotspot.z /= length;
      const target = active ? hotspot.targetStrength : 0;
      hotspot.strength = lerp(hotspot.strength, target, lightEase);
    }
    this.hotspots = this.hotspots.filter((hotspot) => hotspot.targetStrength > 0 || hotspot.strength > .015);
  }

  outputLevel(now) {
    let level = 0;
    this.outputFrames = this.outputFrames.filter((frame) => now <= frame.starts + frame.duration + 100);
    for (const frame of this.outputFrames) {
      if (now < frame.starts || !frame.duration || !frame.levels.length) continue;
      const position = clamp((now - frame.starts) / frame.duration);
      const exact = position * (frame.levels.length - 1);
      const from = Math.floor(exact);
      level = Math.max(level, lerp(frame.levels[from], frame.levels[Math.min(from + 1, frame.levels.length - 1)], exact - from));
    }
    return clamp(level * 3.4);
  }

  frame(now) {
    const ctx = this.context;
    ctx.clearRect(0, 0, this.width, this.height);
    if (!this.width || !this.height) {
      this.animation = requestAnimationFrame(this.frame);
      return;
    }

    const delta = this.lastFrameAt === null ? 1 / 60 : Math.min(.05, (now - this.lastFrameAt) / 1000);
    this.lastFrameAt = now;
    const stateEase = 1 - Math.exp(-delta * 2.8);
    this.thinkingLevel = lerp(this.thinkingLevel, this.state === 'thinking' ? 1 : 0, stateEase);
    this.speakingLevel = lerp(this.speakingLevel, this.state === 'speaking' ? 1 : 0, stateEase);
    this.listeningLevel = lerp(this.listeningLevel, this.state === 'listening' ? 1 : 0, stateEase);
    this.activity *= Math.exp(-delta * .72);
    this.inputEnergy *= Math.exp(-delta * 10.5);
    this.updateHotspots(now, delta);

    const output = this.outputLevel(now);
    const audio = lerp(this.inputEnergy, output, this.speakingLevel);
    const ambient = .025 + this.thinkingLevel * .115 + this.listeningLevel * .025;
    const energyTarget = Math.max(audio, ambient);
    const energyEase = 1 - Math.exp(-delta * (energyTarget > this.energy ? 12 : 4.2));
    this.energy = lerp(this.energy, energyTarget, energyEase);

    const time = (this.reducedMotion ? 0 : now) * .001;
    const targetSpeed = this.reducedMotion ? 0 : lerp(.045, .11, this.thinkingLevel);
    const speedEase = 1 - Math.exp(-delta * 2.2);
    this.rotationSpeed = lerp(this.rotationSpeed, targetSpeed, speedEase);
    this.rotation = (this.rotation + this.rotationSpeed * delta) % TAU;
    const rotation = this.rotation;
    const tilt = -.14 + Math.sin(time * .11) * .05;
    const cosR = Math.cos(rotation), sinR = Math.sin(rotation);
    const cosT = Math.cos(tilt), sinT = Math.sin(tilt);
    const scale = Math.min(this.width, this.height) * .275;
    const cx = this.width / 2, cy = this.height / 2;
    const projected = [];

    for (let index = 0; index < this.points.length; index += 1) {
      const point = this.points[index];
      const wave =
        Math.sin(point.y * 8 + time * 1.05 + point.seed) * .035 +
        Math.sin((point.x + point.z) * 7 - time * .72 + point.seed * .3) * .025;
      const speechWave = Math.sin(point.y * 13 - time * 8 + point.seed) * this.energy * .1;
      const breathe = Math.sin(time * .7 + point.seed) * .008;
      const radial = 1 + wave + speechWave + breathe;
      let x = point.x * radial;
      let y = point.y * radial;
      let z = point.z * radial;

      let activation = 0;
      if (this.thinkingLevel > .01 || this.activity > .01) {
        for (const hotspot of this.hotspots) {
          const distance = (point.x - hotspot.x) ** 2 + (point.y - hotspot.y) ** 2 + (point.z - hotspot.z) ** 2;
          activation = Math.max(activation, Math.exp(-distance * 8) * hotspot.strength);
        }
        activation *= Math.max(this.activity, this.thinkingLevel * .85);
      }

      const rx = x * cosR - z * sinR;
      const rz = x * sinR + z * cosR;
      const ry = y * cosT - rz * sinT;
      const depth = y * sinT + rz * cosT;
      const perspective = 1 / (1.7 - depth * .24);
      projected.push({
        x: cx + rx * scale * perspective * 1.72,
        y: cy + ry * scale * perspective * 1.72,
        z: depth,
        alpha: clamp(.18 + (depth + 1) * .25 + activation * .7),
        size: point.size * (.75 + perspective) + activation * 1.8 + this.energy * .35,
        hue: 188 + (rx + 1) * 38 + activation * 62 + (point.band > .86 ? 28 : 0),
        activation,
      });
    }

    projected.sort((a, b) => a.z - b.z);
    ctx.globalCompositeOperation = 'lighter';

    // Sparse connections give the field anatomy without turning it into a rigid mesh.
    ctx.lineWidth = .45;
    for (let i = 3; i < projected.length; i += 7) {
      const a = projected[i];
      const b = projected[i - 3];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      if (distance > scale * .18) continue;
      ctx.strokeStyle = `hsla(${(a.hue + b.hue) / 2}, 92%, 61%, ${.035 + (a.activation + b.activation) * .11})`;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }

    for (const point of projected) {
      if (point.activation > .32 || (this.energy > .3 && point.z > .15)) {
        ctx.shadowBlur = 8 + point.activation * 13 + this.energy * 5;
        ctx.shadowColor = `hsl(${point.hue}, 100%, 65%)`;
      } else {
        ctx.shadowBlur = 0;
      }
      ctx.fillStyle = `hsla(${point.hue}, 96%, ${62 + point.activation * 16}%, ${point.alpha})`;
      ctx.beginPath(); ctx.arc(point.x, point.y, point.size, 0, TAU); ctx.fill();
    }
    ctx.shadowBlur = 0;
    ctx.globalCompositeOperation = 'source-over';
    this.animation = requestAnimationFrame(this.frame);
  }

  destroy() {
    cancelAnimationFrame(this.animation);
    this.resizeObserver.disconnect();
  }
}
