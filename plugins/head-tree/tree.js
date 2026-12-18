// 此函数也会随头像嵌入独立网页道具，内部只使用浏览器自带 API。
window.VTSHub.createHeadTree = function createHeadTree(canvas, head, options) {
  const ctx = canvas.getContext('2d', { willReadFrequently: !!options.loop });
  ctx.scale(canvas.width / 900, canvas.height / 1000);
  const tau = Math.PI * 2;
  const palettes = [
    ['#69f5ce', '#fff1aa', '#ff8093'],
    ['#90cdff', '#f6f3ff', '#b69eff'],
    ['#ff889d', '#ffdc8d', '#fff4da']
  ];
  let theme = options.theme ?? 0, time = 0, spread = options.scattered ? 1 : 0;
  let target = spread, wave = -10, sway = -10;
  let last = Date.now(), frame = 0, active = false, frozen = !!options.paused;
  let rotation = 0, speed = options.speed ?? 1, layers = options.layers ?? 7;
  const pieces = [];
  function build(countLayers) {
    layers = countLayers;
    pieces.length = 0;
    for (let layer = 0; layer < layers; layer++) {
      const count = 3 + layer * 3;
      for (let i = 0; i < count; i++) {
        const angle = tau * i / count + layer * 1.37;
        pieces.push({ layer, angle });
      }
    }
  }

  function glow(x, y, radius, color) {
    const light = ctx.createRadialGradient(x, y, 0, x, y, radius);
    light.addColorStop(0, color + '80');
    light.addColorStop(1, color + '00');
    ctx.fillStyle = light;
    ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }

  function star(x, y, size, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const radius = i % 2 ? size * 0.26 : size;
      const angle = i * tau / 8;
      ctx.lineTo(x + Math.cos(angle) * radius, y + Math.sin(angle) * radius);
    }
    ctx.closePath();
    ctx.fill();
  }

  function draw() {
    const colors = palettes[theme];
    const swingTime = time - sway;
    const tilt = Math.sin(swingTime * 8) * Math.exp(-swingTime * 1.45) * 150;
    ctx.clearRect(0, 0, 900, 1000);
    ctx.save();
    ctx.strokeStyle = colors[0] + (options.loop ? 'ee' : '75');
    ctx.lineWidth = options.loop ? 4 : 2;
    ctx.beginPath();
    ctx.ellipse(450, 910, 308, 39, 0, 0, tau);
    ctx.stroke();
    if (!options.loop) glow(450, 899, 98, colors[0]);
    const points = pieces.map(({ layer, angle }, index) => {
      const height = layer / (layers - 1);
      // 每层挂件数都是 3 的倍数。导出时转过 120° 即可首尾衔接。
      const offset = options.loop ? time * tau / 3 : rotation;
      const phase = angle + offset;
      const radius = 42 + height * 295;
      const pulse = time - wave - layer * 0.105;
      const bounce = pulse > 0 && pulse < 0.65 ? Math.sin(pulse * Math.PI / 0.65) * 52 : 0;
      const slot = options.loop ? Math.floor(index / 3) * 3 + 1 : index;
      const latitude = 1 - (slot + 0.5) * 2 / pieces.length;
      const ring = Math.sqrt(1 - latitude * latitude) * 350;
      const azimuth = slot * 2.39996 + offset + (index - slot) * tau / 3;
      const x = Math.cos(phase) * radius + tilt * (1 - height) ** 2;
      const z = Math.sin(phase) * radius;
      return {
        x: 450 + x * (1 - spread) + Math.cos(azimuth) * ring * spread,
        y: (211 + height * 585 + z * 0.185) * (1 - spread) + (520 - latitude * 350) * spread - bounce,
        z: z * (1 - spread) + ring * Math.sin(azimuth) * spread,
        phase: options.loop && spread ? azimuth : phase, index, layer
      };
    });
    // 先绘制远处挂件，让前排头像正确遮住后排。
    points.sort((a, b) => a.z - b.z);
    for (const p of points) {
      const depth = p.z / 350;
      const size = (104 + depth * 33) * (1 - spread * 0.25);
      const color = colors[options.loop ? p.layer % 3 : p.index % 3];
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(Math.sin(p.phase + (options.loop ? time * tau : time)) * 0.09);
      ctx.globalAlpha = Math.min(1, 0.78 + depth * 0.46);
      if (head) {
        ctx.drawImage(head, -size / 2, -size / 2, size, size);
      } else {
        const glass = ctx.createRadialGradient(-17, -23, 2, 0, 0, size * 0.42);
        glass.addColorStop(0, '#fff');
        glass.addColorStop(0.19, color);
        glass.addColorStop(0.78, color + '55');
        glass.addColorStop(1, color + 'bd');
        ctx.fillStyle = glass;
        ctx.beginPath();
        ctx.arc(0, 0, size * 0.42, 0, tau);
        ctx.fill();
      }
      const lightX = size * 0.43;
      glow(lightX, -38, 17, color);
      star(lightX, -38, 6 + 3 * Math.sin(p.phase * 4), color);
      ctx.restore();
    }
    glow(450 + tilt, 94, 90, colors[1]);
    star(450 + tilt, 94, 62, colors[1]);
    star(450 + tilt, 94, 31, '#fff');
    ctx.restore();
  }

  // 两个窗口共用本机时钟，切到后台、晚加入或刷新时仍可追上当前动作。
  function advance() {
    const now = Date.now();
    if (!frozen && !options.loop) {
      const delta = Math.max(0, now - last) / 1000;
      time += delta;
      rotation += delta * 0.42 * speed;
      spread += (target - spread) * (1 - Math.exp(-5 * delta));
    }
    last = now;
  }

  function tick() {
    advance();
    draw();
    frame = requestAnimationFrame(tick);
  }

  function sync() {
    cancelAnimationFrame(frame);
    advance();
    draw();
    if (active && !frozen) frame = requestAnimationFrame(tick);
  }

  function action(name) {
    advance();
    if (name === 'theme') theme = (theme + 1) % palettes.length;
    if (name === 'pause') frozen = !frozen;
    if (name === 'spread') {
      target = 1 - target;
      if (frozen) spread = target;
    }
    if (name === 'sway' || name === 'wave') {
      frozen = false;
      if (name === 'sway') sway = time;
      else wave = time;
    }
    sync();
  }

  build(layers);
  sync();
  return {
    action,
    configure(rate, countLayers) {
      advance();
      speed = rate;
      if (layers !== countLayers) build(countLayers);
      sync();
    },
    snapshot() {
      advance();
      return { last, time, rotation, speed, layers, theme, frozen, spread, target, wave, sway };
    },
    restore(data) {
      const keys = ['last','time','rotation','speed','layers','theme','spread','target','wave','sway'];
      if (!data || !keys.every(key => Number.isFinite(data[key])) ||
          !Number.isInteger(data.layers) || data.layers < 4 || data.layers > 9 ||
          !Number.isInteger(data.theme) || !palettes[data.theme] || typeof data.frozen !== 'boolean' ||
          data.speed < 0.25 || data.speed > 2.5 || data.spread < 0 || data.spread > 1 ||
          ![0, 1].includes(data.target) || data.time < data.wave || data.time < data.sway) return false;
      if (layers !== data.layers) build(data.layers);
      ({ last, time, rotation, speed, theme, frozen, spread, target, wave, sway } = data);
      sync();
      return true;
    },
    renderFrame(progress) { time = progress; draw(); },
    setHead(value) { head = value; sync(); },
    activate(value) { active = value; sync(); },
    get layers() { return layers; },
    get speed() { return speed; },
    get count() { return pieces.length; },
    get paused() { return frozen; },
    get scattered() { return Boolean(target); },
    get theme() { return theme; }
  };
};
