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
    this.audioMotion = 0;
    this.voiceOrbit = 0;
    this.inputEnergy = 0;
    this.outputFrames = [];
    this.activity = 0;
    this.hotspots = [];
    this.connections = [];
    this.lastHotspotAt = 0;
    this.lastFrameAt = null;
    this.rotation = 0;
    this.rotationSpeed = .045;
    this.thinkingLevel = 0;
    this.speakingLevel = 0;
    this.listeningLevel = 0;
    this.awakeLevel = 0;
    this.engagementBurst = 0;
    this.engagementBurstAt = null;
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
    const wasQuiet = this.state === 'off' || this.state === 'armed';
    const becomesActive = next !== 'off' && next !== 'armed';
    if (wasQuiet && becomesActive) this.engagementBurstAt = performance.now();
    this.state = next;
    if (next === 'thinking') this.ensureHotspots(3);
  }

  setInputLevel(level) { this.inputEnergy = Math.max(this.inputEnergy, clamp(level * 4.2)); }

  queueOutput({ levels = [], waveforms = [], duration = 0, delay = 0 }) {
    const starts = performance.now() + Math.max(0, delay * 1000);
    this.outputFrames.push({ levels, waveforms, starts, duration: duration * 1000 });
    if (this.outputFrames.length > 24) this.outputFrames.shift();
  }

  triggerActivity() {
    this.activity = Math.max(this.activity, 1);
    this.ensureHotspots(3);
    this.createConnections(performance.now(), 2);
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

  nearestPoint(position) {
    let nearest = 0;
    let nearestDistance = Infinity;
    for (let index = 0; index < this.points.length; index += 1) {
      const point = this.points[index];
      const distance =
        (point.x - position.x) ** 2 +
        (point.y - position.y) ** 2 +
        (point.z - position.z) ** 2;
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = index;
      }
    }
    return nearest;
  }

  createConnections(now, count = 1) {
    this.ensureHotspots(3);
    for (let index = 0; index < count; index += 1) {
      const fromHotspot = this.hotspots[Math.floor(Math.random() * this.hotspots.length)];
      let toHotspot = fromHotspot;
      while (toHotspot === fromHotspot && this.hotspots.length > 1) {
        toHotspot = this.hotspots[Math.floor(Math.random() * this.hotspots.length)];
      }
      const from = this.nearestPoint(fromHotspot);
      const to = this.nearestPoint(toHotspot);
      if (from === to) continue;
      this.connections.push({
        from,
        to,
        born: now + index * 120,
        life: 2500 + Math.random() * 1300,
        phase: Math.random(),
        bend: Math.random() * 2 - 1,
      });
    }
    if (this.connections.length > 18) this.connections.splice(0, this.connections.length - 18);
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
    this.createConnections(now, 1 + (Math.random() > .6 ? 1 : 0));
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

  outputWaveform(now) {
    for (const frame of this.outputFrames) {
      if (now < frame.starts || now > frame.starts + frame.duration || !frame.waveforms?.length) continue;
      const position = clamp((now - frame.starts) / frame.duration);
      return frame.waveforms[Math.min(frame.waveforms.length - 1, Math.floor(position * frame.waveforms.length))];
    }
    return null;
  }

  drawVoiceOrbit(ctx, cx, cy, radius) {
    if (this.voiceOrbit < .008) return;
    const waveform = this.currentWaveform;
    const peak = waveform?.reduce((largest, sample) => Math.max(largest, Math.abs(sample)), 0) ?? 0;
    const alpha = this.voiceOrbit * .46;
    const gradient = ctx.createLinearGradient(cx - radius, cy, cx + radius, cy);
    gradient.addColorStop(0, `hsla(188, 100%, 67%, ${alpha})`);
    gradient.addColorStop(.52, `hsla(226, 100%, 69%, ${alpha})`);
    gradient.addColorStop(1, `hsla(307, 100%, 68%, ${alpha})`);
    ctx.strokeStyle = gradient;
    ctx.lineWidth = .55 + this.audioMotion * .25;
    ctx.shadowBlur = 3 + this.audioMotion * 3;
    ctx.shadowColor = `rgba(88, 221, 255, ${alpha})`;

    ctx.beginPath();
    const steps = waveform?.length ?? 96;
    for (let step = 0; step <= steps; step += 1) {
      const progress = step / steps;
      const angle = progress * TAU;
      const sample = waveform?.[step % steps] ?? 0;
      // Normalize only the shape; the scheduled RMS envelope still controls
      // visual strength. Tapering the ends closes the PCM slice without a seam.
      const taper = Math.sin(progress * Math.PI) ** .65;
      const displacement = peak > .001 ? (sample / peak) * taper * (3 + this.audioMotion * 13) : 0;
      const waveformRadius = radius + displacement;
      const x = cx + Math.cos(angle) * waveformRadius;
      const y = cy + Math.sin(angle) * waveformRadius;
      if (step === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.shadowBlur = 0;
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
    this.awakeLevel = lerp(this.awakeLevel, this.state === 'off' ? 0 : 1, stateEase);
    this.thinkingLevel = lerp(this.thinkingLevel, this.state === 'thinking' ? 1 : 0, stateEase);
    this.speakingLevel = lerp(this.speakingLevel, this.state === 'speaking' ? 1 : 0, stateEase);
    const engaged = ['engaged', 'thinking', 'speaking'].includes(this.state);
    this.listeningLevel = lerp(this.listeningLevel, engaged ? 1 : 0, stateEase);
    this.activity *= Math.exp(-delta * .72);
    if (this.engagementBurstAt !== null) {
      const burstAge = Math.max(0, (now - this.engagementBurstAt) / 1000);
      const attackProgress = clamp(burstAge / .32);
      const smoothAttack = attackProgress * attackProgress * (3 - 2 * attackProgress);
      const decay = Math.exp(-Math.max(0, burstAge - .32) * 1.65);
      this.engagementBurst = smoothAttack * decay;
      if (burstAge > 4) {
        this.engagementBurst = 0;
        this.engagementBurstAt = null;
      }
    }
    this.inputEnergy *= Math.exp(-delta * 10.5);
    this.updateHotspots(now, delta);

    const output = this.outputLevel(now);
    this.currentWaveform = this.outputWaveform(now);
    const orbitTarget = this.speakingLevel * clamp(output * 3.6);
    const orbitEase = 1 - Math.exp(-delta * (orbitTarget > this.voiceOrbit ? 15 : 3.2));
    this.voiceOrbit = lerp(this.voiceOrbit, orbitTarget, orbitEase);
    // The microphone is always open in wake-word mode, but ambient sound must
    // not wake the visual field. Input energy only reaches the animation after
    // the engine has moved into an engaged/listening state.
    const engagedInput = this.inputEnergy * this.listeningLevel;
    const audio = clamp(lerp(engagedInput, output * 1.35, this.speakingLevel));
    const audioEase = 1 - Math.exp(-delta * (audio > this.audioMotion ? 18 : 6.5));
    this.audioMotion = lerp(this.audioMotion, audio, audioEase);
    const ambient = this.awakeLevel * (.012 + this.thinkingLevel * .115 + this.listeningLevel * .03);
    const energyTarget = Math.max(audio, ambient);
    const energyEase = 1 - Math.exp(-delta * (energyTarget > this.energy ? 12 : 4.2));
    this.energy = lerp(this.energy, energyTarget, energyEase);

    const time = (this.reducedMotion ? 0 : now) * .001;
    const activeSpeed = lerp(.018, lerp(.045, .16, this.thinkingLevel), this.listeningLevel);
    const targetSpeed = this.reducedMotion ? 0 : activeSpeed * this.awakeLevel;
    const speedEase = 1 - Math.exp(-delta * 2.2);
    this.rotationSpeed = lerp(this.rotationSpeed, targetSpeed, speedEase);
    this.rotation = (this.rotation + this.rotationSpeed * delta) % TAU;
    const rotation = this.rotation;
    const tilt = -.14 + Math.sin(time * .11) * .05 * this.awakeLevel;
    const cosR = Math.cos(rotation), sinR = Math.sin(rotation);
    const cosT = Math.cos(tilt), sinT = Math.sin(tilt);
    const presenceScale =
      lerp(.64, lerp(.87, 1.1, this.listeningLevel), this.awakeLevel) +
      this.engagementBurst * .08;
    const scale = Math.min(this.width, this.height) * .275 * presenceScale;
    const cx = this.width / 2, cy = this.height / 2;
    const projected = [];
    const projectedByIndex = [];

    for (let index = 0; index < this.points.length; index += 1) {
      const point = this.points[index];
      // Listening and thinking share the same slow organic surface flow.
      // Sharper rhythmic deformation is kept separate below and belongs only
      // to actual sound.
      const motion = this.awakeLevel * lerp(.32, 1, this.listeningLevel);
      const wave =
        (Math.sin(point.y * 8 + time * 1.05 + point.seed) * .035 +
        Math.sin((point.x + point.z) * 7 - time * .72 + point.seed * .3) * .025) * motion;
      const speechStrength = this.audioMotion * lerp(.075, .24, this.speakingLevel);
      const speechWave = Math.sin(point.y * 13 - time * 9.5 + point.seed) * speechStrength;
      const audioExpansion = this.audioMotion * lerp(.008, .045, this.speakingLevel);
      const breathe = Math.sin(time * .7 + point.seed) * .008 * motion;
      const awakening = this.engagementBurst * (.075 + Math.sin(point.seed * 1.7 + time * 3.2) * .035);
      const radial = 1 + wave + speechWave + audioExpansion + breathe + awakening;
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
      const wakeScan =
        this.awakeLevel * (1 - this.listeningLevel) *
        Math.exp(-((point.y - Math.sin(time * .32) * .62) ** 2) * 34) * .28;

      const rx = x * cosR - z * sinR;
      const rz = x * sinR + z * cosR;
      const ry = y * cosT - rz * sinT;
      const depth = y * sinT + rz * cosT;
      const perspective = 1 / (1.7 - depth * .24);
      const projectedPoint = {
        x: cx + rx * scale * perspective * 1.72,
        y: cy + ry * scale * perspective * 1.72,
        z: depth,
        alpha: clamp((.18 + (depth + 1) * .25 + activation * .7 + wakeScan * .35) * lerp(.62, 1, this.awakeLevel * lerp(.55, 1, this.listeningLevel))),
        size: point.size * (.75 + perspective) + activation * 1.8 + this.energy * .35 + wakeScan * .55,
        hue: 188 + (rx + 1) * 38 + activation * 62 + (point.band > .86 ? 28 : 0),
        activation,
      };
      projected.push(projectedPoint);
      projectedByIndex[index] = projectedPoint;
    }

    projected.sort((a, b) => a.z - b.z);
    ctx.globalCompositeOperation = 'lighter';
    const orbitRadius = scale * 1.13;

    // Thinking creates short-lived synapses between firing regions. Each line
    // grows from its source, carries a signal pulse, and fades naturally while
    // staying attached to the rotating surface.
    const thoughtIntensity = this.awakeLevel * Math.max(this.thinkingLevel, this.activity * .8);
    this.connections = this.connections.filter((connection) => now - connection.born < connection.life);
    if (thoughtIntensity > .01) {
      for (const connection of this.connections) {
        const age = now - connection.born;
        if (age < 0) continue;
        const from = projectedByIndex[connection.from];
        const to = projectedByIndex[connection.to];
        if (!from || !to) continue;
        const grow = this.reducedMotion ? 1 : clamp(age / 480);
        const fade = clamp((connection.life - age) / 850);
        const opacity = thoughtIntensity * fade * (.13 + (from.activation + to.activation) * .16);
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const distance = Math.hypot(dx, dy) || 1;
        const curve = Math.min(38, distance * .13) * connection.bend;
        const control = {
          x: (from.x + to.x) / 2 - (dy / distance) * curve,
          y: (from.y + to.y) / 2 + (dx / distance) * curve,
        };
        const along = (position) => {
          const inverse = 1 - position;
          return {
            x: inverse * inverse * from.x + 2 * inverse * position * control.x + position * position * to.x,
            y: inverse * inverse * from.y + 2 * inverse * position * control.y + position * position * to.y,
          };
        };

        ctx.lineWidth = .65 + thoughtIntensity * .5;
        ctx.strokeStyle = `hsla(${lerp(from.hue, to.hue, .5)}, 100%, 68%, ${opacity})`;
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        for (let step = 1; step <= 16; step += 1) {
          const point = along((step / 16) * grow);
          ctx.lineTo(point.x, point.y);
        }
        ctx.stroke();

        const pulsePosition = this.reducedMotion ? .5 : ((age / 820 + connection.phase) % 1);
        if (pulsePosition <= grow) {
          const pulse = along(pulsePosition);
          ctx.shadowBlur = 13;
          ctx.shadowColor = `hsl(${lerp(from.hue, to.hue, pulsePosition)}, 100%, 72%)`;
          ctx.fillStyle = `hsla(${lerp(from.hue, to.hue, pulsePosition)}, 100%, 78%, ${fade * thoughtIntensity * .9})`;
          ctx.beginPath();
          ctx.arc(pulse.x, pulse.y, 1.2 + thoughtIntensity, 0, TAU);
          ctx.fill();
          ctx.shadowBlur = 0;
        }
      }
    }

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
      const colorPresence = this.awakeLevel * lerp(.45, 1, this.listeningLevel);
      const saturation = lerp(3, 96, colorPresence);
      const lightness = lerp(49, 62 + point.activation * 16, colorPresence);
      ctx.fillStyle = `hsla(${point.hue}, ${saturation}%, ${lightness}%, ${point.alpha})`;
      ctx.beginPath(); ctx.arc(point.x, point.y, point.size, 0, TAU); ctx.fill();
    }
    // Kept fully visible over the field: this is emitted voice, not a physical
    // hoop passing behind the sphere.
    this.drawVoiceOrbit(ctx, cx, cy, orbitRadius);
    ctx.shadowBlur = 0;
    ctx.globalCompositeOperation = 'source-over';
    this.animation = requestAnimationFrame(this.frame);
  }

  destroy() {
    cancelAnimationFrame(this.animation);
    this.resizeObserver.disconnect();
  }
}
