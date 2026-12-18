(function (hub) {
  'use strict';

  const SIDE = 1280;
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

  function surface(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  // 只去除与取样点连通的近似色，保留被轮廓包住的眼白、饰品等。
  function removeRegion(pixels, mask, start, tolerance, queue) {
    const offset = start * 4;
    const red = pixels[offset], green = pixels[offset + 1], blue = pixels[offset + 2];
    let end = 0;
    function visit(index) {
      const i = index * 4;
      if (!mask[i + 3] || !pixels[i + 3]) return;
      const distance = Math.max(Math.abs(pixels[i] - red), Math.abs(pixels[i + 1] - green),
        Math.abs(pixels[i + 2] - blue));
      if (distance > tolerance) return;
      mask[i + 3] = 0;
      queue[end++] = index;
    }
    visit(start);
    for (let cursor = 0; cursor < end; cursor++) {
      const index = queue[cursor];
      if (index % SIDE) visit(index - 1);
      if ((index + 1) % SIDE) visit(index + 1);
      if (index >= SIDE) visit(index - SIDE);
      if (index + SIDE < queue.length) visit(index + SIDE);
    }
  }

  function createEditor(root, changed, report) {
    const find = (key) => root.querySelector('[data-id="' + key + '"]');
    const view = find('editor');
    const context = view.getContext('2d');
    const preview = find('head');
    const source = surface(SIDE, SIDE);
    const mask = surface(SIDE, SIDE);
    const cut = surface(SIDE, SIDE);
    const maskCtx = mask.getContext('2d', { willReadFrequently: true });
    const draft = preview.getContext('2d', { willReadFrequently: true });
    const radius = find('radius');
    const tolerance = find('tolerance');
    const brush = find('brush');
    let pixels, initial, circle, drag, sequence = 0;
    const edits = [];
    const queue = new Uint32Array(SIDE * SIDE);
    let mode = 'move';

    function draw() {
      context.clearRect(0, 0, SIDE, SIDE);
      context.drawImage(cut, 0, 0);
      const { x, y, r } = circle;
      context.beginPath();
      context.rect(0, 0, SIDE, SIDE);
      context.arc(x, y, r, 0, 2 * Math.PI);
      context.fillStyle = 'rgba(7, 12, 28, .64)';
      context.fill('evenodd');
      context.beginPath();
      context.arc(x, y, r, 0, 2 * Math.PI);
      context.lineWidth = 7;
      context.strokeStyle = '#82ffda';
      context.stroke();
      for (const sign of [-1, 1]) {
        context.beginPath();
        context.arc(x + sign * r, y, 19, 0, 2 * Math.PI);
        context.fillStyle = '#f2fffc';
        context.fill();
        context.stroke();
      }
      draft.clearRect(0, 0, 512, 512);
      draft.save();
      draft.beginPath();
      draft.arc(256, 256, 256, 0, 2 * Math.PI);
      draft.clip();
      draft.drawImage(cut, x - r, y - r, 2 * r, 2 * r, 0, 0, 512, 512);
      draft.restore();
      radius.value = r;
      find('percent').textContent = Math.round(r / (SIDE / 2) * 100) + '%';
      changed();
    }

    function paint(stroke) {
      maskCtx.globalCompositeOperation = stroke.restore ? 'source-over' : 'destination-out';
      maskCtx.lineCap = maskCtx.lineJoin = 'round';
      maskCtx.lineWidth = stroke.size;
      maskCtx.beginPath();
      const [start, ...rest] = stroke.points;
      maskCtx.moveTo(start.x, start.y);
      maskCtx.lineTo(start.x + 0.01, start.y);
      for (const p of rest) maskCtx.lineTo(p.x, p.y);
      maskCtx.stroke();
      maskCtx.globalCompositeOperation = 'source-over';
    }

    function composite() {
      const ctx = cut.getContext('2d');
      ctx.clearRect(0, 0, SIDE, SIDE);
      ctx.drawImage(source, 0, 0);
      ctx.globalCompositeOperation = 'destination-in';
      ctx.drawImage(mask, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      find('undo').disabled = !edits.length;
      draw();
    }

    function rebuild() {
      maskCtx.fillStyle = '#fff';
      maskCtx.fillRect(0, 0, SIDE, SIDE);
      for (const edit of edits) {
        if (edit.points) {
          paint(edit);
          continue;
        }
        const image = maskCtx.getImageData(0, 0, SIDE, SIDE);
        for (const seed of edit.seeds) {
          if (image.data[seed * 4 + 3]) removeRegion(pixels, image.data, seed, +tolerance.value, queue);
        }
        maskCtx.putImageData(image, 0, 0);
      }
      composite();
    }

    function setMode(value) {
      mode = value;
      view.style.cursor = mode === 'move' ? 'move' : 'crosshair';
      for (const b of root.querySelectorAll('[data-mode]')) {
        b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
      }
      find('brushRow').hidden = !['erase', 'restore'].includes(mode);
      find('hint').textContent = {
        move: '点按或拖动圆框，拖动两侧圆点调整大小。方向键微调，＋ / － 缩放。',
        sample: '点选要去除的背景色，可多次取色。调低容差可减少误删。',
        erase: '在残留的背景上涂抹，擦除后可用还原笔补回。',
        restore: '涂抹误删的头发或饰品，恢复原图内容。'
      }[mode];
    }

    async function load(file) {
      if (!file) return;
      const request = ++sequence;
      if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) return report('请选择 PNG、WebP 或 JPG 静态图片。');
      report('正在读取头像…');
      let image;
      try {
        image = await createImageBitmap(file);
        if (request !== sequence) return;
        const scale = SIDE / Math.max(image.width, image.height);
        const width = Math.max(1, Math.round(image.width * scale));
        const height = Math.max(1, Math.round(image.height * scale));
        const left = Math.floor((SIDE - width) / 2), top = Math.floor((SIDE - height) / 2);
        const ctx = source.getContext('2d', { willReadFrequently: true });
        ctx.clearRect(0, 0, SIDE, SIDE);
        ctx.drawImage(image, left, top, width, height);
        pixels = ctx.getImageData(0, 0, SIDE, SIDE).data;
        const corners = [top, top + height - 1].flatMap(y =>
          [left, left + width - 1].map(x => y * SIDE + x));
        // 原生透明图保留透明通道。实色图仅在至少三个角颜色接近时自动取色。
        let opaque = true;
        for (let y = top; y < top + height && opaque; y++) {
          for (let x = left; x < left + width; x++) {
            if (pixels[4 * (y * SIDE + x) + 3] < 255) {
              opaque = false;
              break;
            }
          }
        }
        const groups = corners.map(a => corners.filter(b =>
          [0, 1, 2].every(c => Math.abs(pixels[a * 4 + c] - pixels[b * 4 + c]) <= 16)));
        const group = groups.sort((a, b) => b.length - a.length)[0];
        edits.length = 0;
        if (opaque && group.length >= 3) edits.push({ seeds: group });
        drag = null;
        initial = { x: SIDE / 2, y: SIDE / 2, r: Math.max(32, Math.round(Math.min(width, height) * 0.48)) };
        circle = { ...initial };
        tolerance.value = 28;
        find('empty').hidden = true;
        find('tools').hidden = false;
        view.hidden = false;
        find('choose').textContent = '更换图片';
        setMode('move');
        rebuild();
        report(edits.length ? '已自动去除相近底色，请检查发丝和饰品。' : '已载入原图。需要去背景时，请选“取色去背”。');
      } catch {
        if (request === sequence) report('图片读取失败，请换一张完整的 PNG、WebP 或 JPG。');
      } finally {
        image?.close();
      }
    }

    function point(event) {
      const box = view.getBoundingClientRect();
      return {
        x: clamp(Math.floor((event.clientX - box.left) * SIDE / box.width), 0, SIDE - 1),
        y: clamp(Math.floor((event.clientY - box.top) * SIDE / box.height), 0, SIDE - 1)
      };
    }

    function position(x, y, r) {
      circle = { x: clamp(x, 0, SIDE), y: clamp(y, 0, SIDE), r: clamp(Math.round(r), 32, SIDE / 2) };
      draw();
    }

    view.onpointerdown = (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      const p = point(event);
      view.focus({ preventScroll: true });
      view.setPointerCapture(event.pointerId);
      if (mode === 'sample') {
        const index = p.y * SIDE + p.x;
        if (pixels[index * 4 + 3] && maskCtx.getImageData(p.x, p.y, 1, 1).data[3]) {
          edits.push({ seeds: [index] });
          rebuild();
        }
        return;
      }
      if (mode !== 'move') {
        const stroke = { restore: mode === 'restore', size: +brush.value, points: [p] };
        edits.push(stroke);
        drag = { stroke };
        paint(stroke);
        composite();
        return;
      }
      const dx = p.x - circle.x, dy = p.y - circle.y;
      const distance = Math.hypot(dx, dy);
      if (Math.abs(distance - circle.r) < Math.min(44, circle.r * 0.3)) {
        drag = { resize: true };
      } else {
        if (distance > circle.r) position(p.x, p.y, circle.r);
        drag = { dx: p.x - circle.x, dy: p.y - circle.y, start: p };
      }
    };
    view.onpointermove = (event) => {
      if (!drag || !view.hasPointerCapture(event.pointerId)) return;
      const p = point(event);
      if (drag.stroke) {
        const previous = drag.stroke.points.at(-1);
        drag.stroke.points.push(p);
        paint({ ...drag.stroke, points: [previous, p] });
        composite();
      } else if (drag.resize) {
        position(circle.x, circle.y, Math.hypot(p.x - circle.x, p.y - circle.y));
      } else {
        drag.moved = true;
        position(p.x - drag.dx, p.y - drag.dy, circle.r);
      }
    };
    view.onpointerup = () => {
      if (drag?.start && !drag.moved) position(drag.start.x, drag.start.y, circle.r);
      drag = null;
    };
    view.onlostpointercapture = () => { drag = null; };
    view.onkeydown = (event) => {
      const step = event.shiftKey ? 20 : 4;
      const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      if (delta[event.key]) {
        event.preventDefault();
        const [dx, dy] = delta[event.key];
        position(circle.x + dx, circle.y + dy, circle.r);
      } else if (['+', '=', '-'].includes(event.key)) {
        event.preventDefault();
        position(circle.x, circle.y, circle.r + (event.key === '-' ? -8 : 8));
      }
    };
    for (const b of root.querySelectorAll('[data-mode]')) b.onclick = () => setMode(b.dataset.mode);
    radius.oninput = () => position(circle.x, circle.y, +radius.value);
    tolerance.oninput = () => {
      if (!edits.some(edit => edit.seeds)) {
        report('请先用“取色去背”点选背景，再调节容差。');
        return;
      }
      rebuild();
    };
    find('reset').onclick = () => { circle = { ...initial }; setMode('move'); draw(); };
    find('original').onclick = () => {
      edits.length = 0;
      rebuild();
      setMode('move');
      report('已恢复原图背景。');
    };
    find('undo').onclick = () => {
      edits.pop();
      rebuild();
    };
    const fileInput = find('file');
    find('choose').onclick = find('empty').onclick = () => fileInput.click();
    fileInput.onchange = () => { load(fileInput.files[0]); fileInput.value = ''; };
    const area = find('area');
    area.ondragover = (event) => { event.preventDefault(); area.classList.add('over'); };
    area.ondragleave = () => area.classList.remove('over');
    area.ondrop = (event) => {
      event.preventDefault();
      area.classList.remove('over');
      load(event.dataTransfer.files[0]);
    };
    return () => {
      const data = draft.getImageData(0, 0, 512, 512).data;
      if (!data.some((v, i) => i % 4 === 3 && v > 32)) throw new Error('圆框内没有可见内容，请调整圆框或恢复原图。');
      const head = surface(512, 512);
      head.getContext('2d').drawImage(preview, 0, 0);
      return head;
    };
  }
  hub.createHeadEditor = createEditor;
})(window.VTSHub);
