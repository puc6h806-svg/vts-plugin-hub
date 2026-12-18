(function (hub) {
  'use strict';

  const MAX_BYTES = 4900000;
  const ALPHA_CUTOFF = 96;
  const FRAMES = 84;
  const DELAY_CS = 6;

  function colorKey(data, i) {
    return ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
  }

  // 全部帧共用一张调色板，0 号索引专门留给透明背景。
  function makePalette(data) {
    const counts = new Uint32Array(32768);
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] >= ALPHA_CUTOFF) counts[colorKey(data, i)]++;
    }
    const samples = [];
    counts.forEach((count, key) => {
      if (count) samples.push({ rgb: [key >> 10, (key >> 5) & 31, key & 31], count });
    });

    function box(colors) {
      let weight = 0;
      const min = [31, 31, 31], max = [0, 0, 0];
      for (const { rgb, count } of colors) {
        weight += count;
        for (let c = 0; c < 3; c++) {
          min[c] = Math.min(min[c], rgb[c]);
          max[c] = Math.max(max[c], rgb[c]);
        }
      }
      const widths = max.map((value, c) => value - min[c]);
      const longest = Math.max(...widths);
      return { colors, weight, axis: widths.indexOf(longest), score: longest * Math.sqrt(weight) };
    }

    const boxes = [box(samples)];
    while (boxes.length < 255) {
      boxes.sort((a, b) => b.score - a.score);
      if (boxes[0].score === 0) break;
      const { colors, axis, weight } = boxes.shift();
      colors.sort((a, b) => a.rgb[axis] - b.rgb[axis]);
      let cut = 0, sum = 0;
      while (cut < colors.length - 1 && sum < weight / 2) sum += colors[cut++].count;
      boxes.push(box(colors.slice(0, cut)), box(colors.slice(cut)));
    }

    const palette = new Uint8Array(256 * 3);
    boxes.forEach(({ colors, weight }, index) => {
      for (let c = 0; c < 3; c++) {
        const sum = colors.reduce((total, sample) => total + sample.rgb[c] * sample.count, 0);
        palette[(index + 1) * 3 + c] = Math.round(sum * 255 / (weight * 31));
      }
    });
    const lookup = new Uint8Array(32768);
    function nearest(key) {
      const r = (key >> 10) * 255 / 31;
      const g = ((key >> 5) & 31) * 255 / 31;
      const b = (key & 31) * 255 / 31;
      let best = Infinity;
      for (let index = 1; index <= boxes.length; index++) {
        const offset = index * 3;
        const distance = (r - palette[offset]) ** 2 + (g - palette[offset + 1]) ** 2 +
          (b - palette[offset + 2]) ** 2;
        if (distance < best) {
          best = distance;
          lookup[key] = index;
        }
      }
      return lookup[key];
    }
    return {
      palette,
      map(pixels, indices) {
        for (let i = 0; i < indices.length; i++) {
          const offset = i * 4;
          const key = colorKey(pixels, offset);
          indices[i] = pixels[offset + 3] < ALPHA_CUTOFF ? 0 : lookup[key] || nearest(key);
        }
      }
    };
  }

  // GIF89a，完整帧 + disposal 2，确保移动后旧轮廓回到透明。
  function createWriter(width, height, palette) {
    const bytes = new Uint8Array(MAX_BYTES);
    let length = 0;
    function write(...values) {
      bytes.set(values, length);
      length += values.length;
    }
    function word(n) { write(n & 255, n >> 8); }
    function ascii(text) { for (const char of text) write(char.charCodeAt(0)); }
    ascii('GIF89a');
    word(width);
    word(height);
    write(0xf7, 0, 0, ...palette);
    write(0x21, 0xff, 11);
    ascii('NETSCAPE2.0');
    write(3, 1, 0, 0, 0);
    const dictionary = new Map();

    function addFrame(indices) {
      write(0x21, 0xf9, 4, 9, DELAY_CS, 0, 0, 0, 0x2c, 0, 0, 0, 0);
      word(width);
      word(height);
      write(0, 8);
      let block = length++;
      let bits = 0, pending = 0, codeSize = 9, next = 258;
      function emit(code) {
        pending |= code << bits;
        bits += codeSize;
        while (bits >= 8) {
          if (length - block === 256) {
            bytes[block] = 255;
            block = length++;
          }
          bytes[length++] = pending & 255;
          pending >>>= 8;
          bits -= 8;
        }
        // 解码端读完当前码后才会新增上一项。
        if (next === 1 << codeSize && codeSize < 12) codeSize++;
      }
      dictionary.clear();
      emit(256);
      let prefix = indices[0];
      for (let i = 1; i < indices.length; i++) {
        const key = (prefix << 8) | indices[i];
        const known = dictionary.get(key);
        if (known !== undefined) {
          prefix = known;
          continue;
        }
        emit(prefix);
        if (next < 4096) {
          dictionary.set(key, next++);
        } else {
          emit(256);
          dictionary.clear();
          next = 258;
          codeSize = 9;
        }
        prefix = indices[i];
      }
      emit(prefix);
      emit(257);
      if (bits) {
        if (length - block === 256) {
          bytes[block] = 255;
          block = length++;
        }
        bytes[length++] = pending & 255;
      }
      if (length + 2 > MAX_BYTES) return false;
      bytes[block] = length - block - 1;
      write(0);
      return true;
    }
    return {
      addFrame,
      finish() { write(0x3b); return new Blob([bytes.subarray(0, length)], { type: 'image/gif' }); }
    };
  }

  hub.encodeHeadTree = async function (head, settings, signal, progress) {
    // 复杂头像压缩率较低。超限就降低画布尺寸重试，保持帧率和循环时长。
    for (const height of [540, 420, 320, 240]) {
      const canvas = document.createElement('canvas');
      canvas.width = height * 0.9;
      canvas.height = height;
      const renderer = hub.createHeadTree(canvas, head, { ...settings, paused: true, loop: true });
      const ctx = canvas.getContext('2d');
      const indices = new Uint8Array(canvas.width * height);
      let palette, writer;
      for (let frame = 0; frame < FRAMES; frame++) {
        if (frame % 3 === 0) {
          progress(frame / FRAMES, height);
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        signal.throwIfAborted();
        renderer.renderFrame(frame / FRAMES);
        const pixels = ctx.getImageData(0, 0, canvas.width, height).data;
        if (!frame) {
          palette = makePalette(pixels);
          writer = createWriter(canvas.width, height, palette.palette);
        }
        palette.map(pixels, indices);
        if (!writer.addFrame(indices)) break;
        if (frame === FRAMES - 1) return writer.finish();
      }
    }
    throw new Error('动画超过 VTS 体积限制，请缩小头像主体或简化图片后重试。');
  };
})(window.VTSHub);
