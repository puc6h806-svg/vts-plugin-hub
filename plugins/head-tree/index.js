(function (hub) {
  'use strict';

  const layout = `
    <div class="ht-editor card">
      <div class="ht-row">
        <h3>皮套头像</h3>
        <input data-id="file" type="file" accept="image/png,image/webp,image/jpeg" aria-label="选择皮套图片" hidden>
        <button class="btn btn-ghost" data-id="choose">选择图片</button>
      </div>
      <div class="ht-area ht-grid" data-id="area">
        <button class="ht-empty" data-id="empty">
          <span class="ht-target" aria-hidden="true"></span>
          <strong>点击或拖入皮套图片</strong>
          <span>PNG · WebP · JPG</span>
        </button>
        <canvas data-id="editor" width="1280" height="1280" tabindex="0" hidden
          aria-label="圆框选区，方向键移动，加减键调整大小" aria-describedby="ht-instructions"></canvas>
      </div>
      <div data-id="tools" hidden>
        <div class="ht-modes" role="group" aria-label="头像编辑工具">
          <button data-mode="move">移动圆框</button><button data-mode="sample">取色去背</button>
          <button data-mode="erase">擦除</button><button data-mode="restore">还原笔</button>
        </div>
        <p id="ht-instructions" data-id="hint"></p>
        <label>圆框大小<input type="range" data-id="radius" min="32" max="640" name="radius"><span data-id="percent"></span></label>
        <label>去背容差<input type="range" data-id="tolerance" min="0" max="140" value="28" name="tolerance"></label>
        <label data-id="brushRow" hidden>画笔大小<input type="range" data-id="brush" min="5" max="160" value="46" name="brush"></label>
        <div class="ht-row ht-links">
          <button data-id="undo">撤销</button><button data-id="original">恢复原图</button><button data-id="reset">重置圆框</button>
        </div>
      </div>
      <div class="ht-confirm">
        <canvas data-id="head" class="ht-grid" width="512" height="512" aria-label="透明头像预览"></canvas>
        <div>
          <p data-id="status" role="status">棋盘格表示透明区域。可直接使用已抠好的头像。</p>
          <button class="btn btn-primary" data-id="apply" disabled>确认并上传到树上</button>
        </div>
      </div>
    </div>
    <div class="ht-output card">
      <div class="ht-row">
        <h3 data-id="title">圣诞树预览 · 示例挂件</h3>
        <button class="btn btn-ghost" data-effect="pause">暂停旋转</button>
      </div>
      <div class="ht-stage">
        <canvas data-id="stage" width="900" height="1000" aria-label="头颅圣诞树动态预览"></canvas>
      </div>
      <div class="ht-modes" role="group" aria-label="圣诞树互动">
        <button data-effect="theme">换色</button><button data-effect="sway">摇晃</button>
        <button data-effect="wave">波动</button><button data-effect="spread">散开</button>
      </div>
      <div class="ht-adjust">
        <label>旋转速度<input type="range" name="speed" data-id="speed" min="0.25" max="2.5" step="0.25" value="1" autocomplete="off"><span data-id="rate">1×</span></label>
        <label>头像数量<input type="range" name="layers" data-id="layers" min="4" max="9" value="7" autocomplete="off"><span data-id="count">84</span></label>
      </div>
      <div class="ht-live">
        <div class="ht-row">
          <h3>VTS 实时网页道具</h3>
          <button class="btn btn-primary" data-id="live" aria-pressed="false" disabled>开启实时同步</button>
        </div>
        <div class="ht-row">
          <p data-id="link" role="status">正在连接本地服务…</p>
          <span data-id="latency"></span>
        </div>
        <p>确认头像并开启同步，无需连接 VTS API。添加 Web Item，粘贴下方网址并开启透明背景。建议尺寸 900&nbsp;×&nbsp;1000。</p>
        <div class="ht-row">
          <input data-id="url" type="url" name="treeUrl" aria-label="Web Item 本机网址" readonly autocomplete="off" spellcheck="false" value="http://127.0.0.1:8765/tree">
          <button class="btn btn-ghost" data-id="copy">复制网址</button>
        </div>
        <p data-id="copied" role="status"></p>
      </div>
      <h3>其他导出方式</h3>
      <p>通过 API 发送的 GIF 和静态图、离线网页均独立运行，不跟随实时操作。</p>
      <div class="ht-row ht-actions">
        <button class="btn btn-ghost" data-id="animated" disabled>发送循环 GIF</button>
        <button class="btn btn-ghost" data-id="vts" disabled>发送静态图</button>
        <button class="btn btn-ghost" data-id="playback" hidden>暂停 VTS 动画</button>
        <button class="btn btn-ghost-danger" data-id="remove" hidden>移除 VTS 道具</button>
        <button class="btn btn-ghost" data-id="cancel" hidden>取消发送</button>
      </div>
      <progress data-id="progress" max="1" aria-label="生成动态树" hidden></progress>
      <p data-id="message" role="status"></p>
      <div class="ht-row ht-actions">
        <button class="btn btn-ghost" data-id="html" disabled>导出离线网页</button>
        <button class="btn btn-ghost" data-id="png" disabled>保存透明头像</button>
      </div>
    </div>`;

  function download(url, name) {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
  }

  function exportPage(head, tree) {
    // 仅嵌入裁剪后的 PNG。独立文件可在 VTS 的浏览器进程中离线运行。
    const html = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>头颅圣诞树</title>
<style>body{margin:0;background:transparent}canvas{display:block;width:100vw;height:100vh;object-fit:contain;cursor:pointer}</style>
<canvas width="900" height="1000" tabindex="0" role="button" aria-label="头颅圣诞树，点击散开或聚拢，空格暂停，数字 1 至 3 换色、摇晃、波动"></canvas>
<script>
const canvas = document.querySelector('canvas');
const image = new Image();
image.onload = () => {
  const create = ${hub.createHeadTree.toString()};
  const tree = create(canvas, image, { speed: ${tree.speed}, layers: ${tree.layers}, paused: matchMedia('(prefers-reduced-motion: reduce)').matches });
  for (let i = 0; i < ${tree.theme}; i++) tree.action('theme');
  if (${tree.scattered}) tree.action('spread');
  tree.activate(true);
  canvas.onclick = () => tree.action('spread');
  document.onkeydown = event => {
    const effect = { ' ': 'pause', Enter: 'spread', '1': 'theme', '2': 'sway', '3': 'wave' }[event.key];
    if (effect && !event.repeat) {
      event.preventDefault();
      tree.action(effect);
    }
  };
};
image.src = '${head.toDataURL()}';
</script></html>`;
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
    download(url, '头颅圣诞树.html');
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function createController(context) {
    const { vts, log, notifyStateChange } = context;
    const root = document.createElement('section');
    root.className = 'head-tree';
    root.innerHTML = layout;
    const find = key => root.querySelector('[data-id="' + key + '"]');
    const stage = find('stage');
    const tree = hub.createHeadTree(stage, null, { paused: matchMedia('(prefers-reduced-motion: reduce)').matches });
    const apply = find('apply');
    const send = find('vts');
    const animated = find('animated');
    const playback = find('playback');
    const progress = find('progress');
    const message = find('message');
    let head = null;
    let item = null;
    let operation = null;
    let sending = null;
    const live = hub.createTreeLink(find, tree, sync);
    const crop = hub.createHeadEditor(root, () => {
      if (head && apply.disabled) {
        find('title').textContent = '圣诞树预览 · 等待应用修改';
        find('status').textContent = '检查透明头像，确认后更新树上的挂件。';
        message.textContent = '';
      }
      apply.disabled = false;
      updateOutputs();
    }, text => { find('status').textContent = text; });

    function updateOutputs() {
      const pending = !head || !apply.disabled;
      find('live').disabled = !live.enabled && (pending || !live.ready);
      find('html').disabled = find('png').disabled = pending;
      send.hidden = animated.hidden = !!item;
      send.disabled = animated.disabled = !!operation || pending;
      find('remove').hidden = !item;
      find('remove').disabled = playback.disabled = !!operation;
      playback.hidden = !item?.animated;
      playback.textContent = item?.paused ? '继续 VTS 动画' : '暂停 VTS 动画';
      find('cancel').hidden = !sending;
      find('cancel').disabled = !!sending?.signal.aborted;
    }

    function sync() {
      root.querySelector('[data-effect="pause"]').textContent = tree.paused ? '开始旋转' : '暂停旋转';
      root.querySelector('[data-effect="spread"]').textContent = tree.scattered ? '聚拢' : '散开';
      updateOutputs();
      notifyStateChange();
    }

    apply.onclick = () => {
      try {
        head = crop();
        tree.setHead(head);
        live.update(head);
        apply.disabled = true;
        find('title').textContent = '圣诞树预览';
        find('status').textContent = '头像已应用。可继续调整圆框，再次确认后更新。';
        message.textContent = item ? '如需更新 API 发送的道具，请先移除再发送。' : '';
        sync();
      } catch (error) {
        find('status').textContent = error.message;
      }
    };
    for (const button of root.querySelectorAll('[data-effect]')) {
      button.onclick = () => { tree.action(button.dataset.effect); live.update(); sync(); };
    }
    find('speed').oninput = find('layers').oninput = () => {
      tree.configure(find('speed').valueAsNumber, find('layers').valueAsNumber);
      find('rate').textContent = tree.speed + '×';
      find('count').textContent = tree.count;
      find('layers').setAttribute('aria-valuetext', tree.count + ' 个头像');
      live.update();
    };
    find('layers').setAttribute('aria-valuetext', tree.count + ' 个头像');
    find('png').onclick = () => download(head.toDataURL(), '头颅圣诞树-透明头像.png');
    find('html').onclick = () => {
      exportPage(head, tree);
      message.textContent = '网页道具内点击可散开或聚拢，空格暂停，数字 1、2、3 分别换色、摇晃、波动。';
    };

    async function removeItem() {
      if (!item) return;
      const current = item;
      await vts.unloadItems([current.id], false);
      if (item === current) item = null;
      message.textContent = '已移除 VTS 圣诞树。';
    }

    async function base64(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.onerror = () => reject(new Error('读取动画失败，请重试。'));
        reader.readAsDataURL(blob);
      });
    }

    async function upload(dynamic, signal) {
      if (!vts.isAuthenticated) throw new Error('请先点击顶部的“连接 VTS”，再发送圣诞树。');
      const avatar = head;
      const settings = { theme: tree.theme, scattered: tree.scattered, layers: tree.layers };
      let data = dynamic ? null : stage.toDataURL('image/png').split(',')[1];
      message.textContent = '正在确认图片权限，如 VTS 弹出“LoadCustomImagesAsItems”，请点击允许。';
      if (!await vts.ensurePermission('LoadCustomImagesAsItems')) throw new Error('VTS 未授予图片权限。请重新发送并在 VTS 中允许 LoadCustomImagesAsItems。');
      signal.throwIfAborted();
      if (dynamic) {
        progress.hidden = false;
        const gif = await hub.encodeHeadTree(avatar, settings, signal, (fraction, height) => {
          if (fraction === 0) {
            message.textContent = '正在生成透明动画（' + height * 0.9 + ' × ' + height + '）…';
          }
          progress.value = fraction;
        });
        data = await base64(gif);
        progress.hidden = true;
      }
      signal.throwIfAborted();
      message.textContent = '正在发送到 VTS，如再次提示图片权限，请在 VTS 中确认…';
      const result = await vts.loadCustomItem({
        fileName: 'head-tree-' + Date.now() + (dynamic ? '.gif' : '.png'),
        customDataBase64: data, customDataAskUserFirst: false,
        positionX: 0, positionY: 0, size: 0.45, rotation: 0, order: 15,
        fadeTime: 0, failIfOrderTaken: false, unloadWhenPluginDisconnects: true
      }, { signal });
      if (!result?.instanceID) throw new Error('VTS 未返回道具编号，请检查场景。');
      item = { id: result.instanceID, animated: dynamic, paused: false };
      // 提交后取消时，等待 VTS 返回具体实例，再只清理这一个道具。
      if (signal.aborted) {
        await removeItem();
        return;
      }
      message.textContent = dynamic ? '已发送透明循环动画。更改配色或形态后，请移除再发送。' : '已发送当前画面的透明 PNG。';
      log('success', dynamic ? '动态圣诞树已加载' : '静态圣诞树已加载');
    }

    async function togglePlayback() {
      if (!item?.animated) return;
      const current = item;
      const play = current.paused;
      const response = await vts.controlItemAnimation({
        itemInstanceID: current.id, setAnimationPlayState: true, animationPlayState: play,
        framerate: -1, frame: -1, brightness: -1, opacity: -1, setAutoStopFrames: false
      });
      if (current !== item) return;
      current.paused = !(response?.animationPlaying ?? play);
      message.textContent = current.paused ? 'VTS 动画已暂停。' : 'VTS 动画正在播放。';
    }

    function run(task) {
      if (operation) return operation;
      operation = Promise.resolve().then(task).catch(error => {
        if (error.name === 'AbortError') return;
        if (error.errorID === 850) item = null;
        message.textContent = error.message;
        log('error', error.message);
      }).finally(() => {
        if (sending?.signal.aborted && !item) {
          message.textContent = vts.isAuthenticated ? '已取消发送。' : 'VTS 已断开连接。';
        }
        sending = null;
        progress.hidden = true;
        operation = null;
        sync();
      });
      sync();
      return operation;
    }

    function startUpload(dynamic) {
      if (operation || item || !head || !apply.disabled) return;
      sending = new AbortController();
      run(() => upload(dynamic, sending.signal));
    }

    function cancelUpload() {
      if (!sending) return;
      sending.abort();
      message.textContent = '正在取消发送…';
      updateOutputs();
    }

    async function stop() {
      live.stop();
      cancelUpload();
      if (operation) await operation;
      if (item) await run(removeItem);
    }

    animated.onclick = () => startUpload(true);
    send.onclick = () => startUpload(false);
    find('cancel').onclick = cancelUpload;
    find('remove').onclick = () => run(removeItem);
    playback.onclick = () => run(togglePlayback);
    vts.on('event', ({ messageType, data }) => {
      if (item && messageType === 'ItemEvent' && data?.itemInstanceID === item.id &&
          ['Removed', 'ItemRemoved'].includes(data.itemEventType)) {
        item = null;
        message.textContent = '已移除 VTS 圣诞树。';
        sync();
      }
    });
    vts.on('disconnect', () => {
      sending?.abort();
      if (item || operation) message.textContent = 'VTS 已断开连接。';
      item = null;
      sync();
    });
    return {
      mountUI(container) {
        container.append(root);
        tree.activate(true);
        sync();
        return () => { tree.activate(false); root.remove(); };
      },
      getRuntimeSummary() {
        const playing = item?.animated && !item.paused;
        let statusText = head ? '头像已就绪' : '等待头像';
        if (item) statusText = item.animated ? (playing ? '动画播放中' : '动画已暂停') : '静态树已加载';
        if (live.enabled) statusText = live.streaming ? '网页同步中' : '等待显示端';
        return {
          state: live.enabled || playing ? 'running' : operation || item ? 'loaded' : 'idle',
          statusText: operation ? '处理中…' : statusText,
          canQuickToggle: (live.enabled || !!item) && !operation,
          quickActionLabel: live.enabled ? (item ? '停止圣诞树' : '停止同步') : item ? '移除圣诞树' : '等待发送'
        };
      },
      quickToggle: stop,
      stop
    };
  }

  hub.registerPlugin({
    id: 'head-tree', name: '头颅圣诞树', version: '1.2.0', category: '场景道具', icon: '🎄',
    description: '用皮套头像组成透明圣诞树，通过 Web Item 实时同步到 VTS，也可发送 GIF 或静态图。',
    requiredPermissions: ['LoadCustomImagesAsItems'], createController
  });
})(window.VTSHub);
