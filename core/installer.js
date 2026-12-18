(function (ns) {
  'use strict';
  const $ = id => document.getElementById(id);
  const button = $('chooseZip'), input = $('pluginZip'), dialog = $('installDialog');
  const dashboard = $('viewDashboard'), status = $('installStatus');
  const unavailable = '安装服务未连接。请双击本目录的「启动插件中心.bat」，稍后重试。';
  function report(message, error = false) {
    status.textContent = message;
    status.classList.toggle('error', error);
    if (error) ns.vts.log('error', message, '系统');
  }
  function resource(url, css, nodes) {
    return new Promise((resolve, reject) => {
      const el = document.createElement(css ? 'link' : 'script');
      if (css) { el.rel = 'stylesheet'; el.href = url; }
      else el.src = url;
      el.onload = resolve;
      el.onerror = () => reject(new Error('无法加载 ' + url));
      nodes.push(el);
      document.head.appendChild(el);
    });
  }

  async function prepare(pkg, nodes) {
    if (ns.hub.get(pkg.id)) throw new Error('该插件已经加载。');
    const base = 'plugins/' + pkg.id + '/';
    const original = ns.registerPlugin;
    let spec, failed = false;
    const onError = event => {
      if (!event.filename || nodes.some(node => node.src === event.filename)) failed = true;
    };
    window.addEventListener('error', onError);
    ns.registerPlugin = value => {
      if (spec || value?.id !== pkg.id) {
        failed = true;
        throw new Error('注册 ID 必须与 plugin.json 一致，且只能注册一次。');
      }
      spec = value;
    };
    try {
      for (const file of pkg.styles) await resource(base + file, true, nodes);
      for (const file of pkg.scripts) await resource(base + file, false, nodes);
      if (failed || !spec) throw new Error('插件脚本执行失败，请检查注册 ID 和入口脚本。');
      const declared = pkg.requiredPermissions || [];
      if ((spec.requiredPermissions || []).some(p => !declared.includes(p))) {
        throw new Error('插件请求的权限未在 plugin.json 中声明。');
      }
      const entry = ns.hub.prepare({ ...spec, name: pkg.name, version: pkg.version, requiredPermissions: declared });
      const c = entry.controller;
      if (!['mountUI', 'stop', 'getRuntimeSummary'].every(key => typeof c?.[key] === 'function') ||
          !['idle', 'loaded', 'running'].includes(c.getRuntimeSummary()?.state)) {
        throw new Error('控制器需实现 mountUI、stop 和有效的 getRuntimeSummary。');
      }
      return entry;
    } finally {
      ns.registerPlugin = original;
      window.removeEventListener('error', onError);
    }
  }

  function refresh(installed) {
    window.dispatchEvent(new CustomEvent('hub-plugins-added', { detail: { installed } }));
  }
  async function restore() {
    button.disabled = true;
    for (const pkg of ns.installed || []) {
      const nodes = [];
      try {
        ns.hub.add(await prepare(pkg, nodes));
      } catch (error) {
        nodes.forEach(el => el.remove());
        report(pkg.name + ' 加载失败。' + error.message, true);
      }
    }
    refresh(false);
    button.disabled = false;
  }

  async function install(file) {
    if (!file || button.disabled) return;
    if (!/\.zip$/i.test(file.name) || !file.size || file.size > 32 * 1024 * 1024) {
      return report('请选择一个非空 ZIP 插件包，最大 32 MB。', true);
    }
    button.disabled = true;
    report('正在检查 ' + file.name + '…');
    const nodes = [];
    let socket, pkg, entry, finished = false;
    function finish(message, error = false) {
      if (finished) return;
      finished = true;
      dialog.onclose = null;
      if (dialog.open) dialog.close();
      socket?.close();
      nodes.forEach(el => el.remove());
      button.disabled = false;
      report(message, error);
      if (!dashboard.classList.contains('hidden')) button.focus({ preventScroll: true });
    }
    try {
      ns.installKey = '';
      await resource('core/install-key.js?v=' + Date.now(), false, nodes);
      if (!ns.installKey) throw new Error();
      socket = new WebSocket('ws://127.0.0.1:8765/install');
      socket.onopen = () => socket.send(ns.installKey);
      socket.onclose = () => finish(pkg ? '安装连接中断，请刷新大厅检查后重试。' : unavailable, true);
      socket.onmessage = async ({ data }) => {
        try {
          if (data.startsWith('error:')) return finish(data.slice(6), true);
          if (data === 'ready') socket.send(file);
          if (data.startsWith('preview:')) {
            pkg = JSON.parse(data.slice(8));
            if (ns.hub.get(pkg.id)) return finish('插件已存在，未覆盖原文件。', true);
            $('packageName').textContent = pkg.name + ' · v' + pkg.version + ' · plugins/' + pkg.id + '/';
            $('packagePerms').textContent = '声明的 VTS 权限　' + (pkg.requiredPermissions.join('、') || '无');
            dialog.returnValue = 'cancel';
            dialog.onclose = () => {
              if (finished) return;
              if (dialog.returnValue !== 'install') return finish('已取消安装。');
              report('正在解压并注册 ' + pkg.name + '…');
              socket.send('install');
            };
            dialog.showModal();
          }
          if (data === 'load') {
            entry = await prepare(pkg, nodes);
            if (!finished) socket.send('commit');
          }
          if (data === 'done') {
            ns.hub.add(entry);
            nodes.length = 0;
            refresh(true);
            finish('已安装「' + pkg.name + '」，可从大厅或左侧导航进入。');
            ns.vts.log('success', status.textContent, '系统');
          }
        } catch (error) {
          finish('安装失败。' + error.message, true);
        }
      };
    } catch { finish(unavailable, true); }
  }
  button.onclick = () => input.click();
  input.onchange = () => { install(input.files[0]); input.value = ''; };
  dashboard.addEventListener('dragover', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    dashboard.classList.add('drag-zip');
  });
  dashboard.addEventListener('dragleave', event => {
    if (!dashboard.contains(event.relatedTarget)) dashboard.classList.remove('drag-zip');
  });
  dashboard.addEventListener('drop', event => {
    event.preventDefault();
    dashboard.classList.remove('drag-zip');
    if (event.dataTransfer.files.length !== 1) return report('请每次拖入一个 ZIP 插件包。', true);
    install(event.dataTransfer.files[0]);
  });
  restore();
})(window.VTSHub);
