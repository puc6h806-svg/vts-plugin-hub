(function (global) {
  'use strict';

  const NS = global.VTSHub;
  if (!NS || !NS.vts || !NS.hub) {
    alert('控制中心核心模块加载失败，请确认文件完整。');
    return;
  }

  const vts = NS.vts;
  const hub = NS.hub;

  const CONN_STORAGE_KEY = 'vts_hub_connection_v1';
  const LOG_COLLAPSE_KEY = 'vts_hub_log_collapsed_v1';
  const MAX_LOG_ENTRIES = 300;

  // 状态
  let activeView = 'dashboard'; // 'dashboard' | '<pluginId>'
  let currentUnmountFn = null;
  let searchKeyword = '';
  let selectedCategory = '全部';
  let activeLogSource = '全部';
  const logBuffer = [];

  // DOM 引用
  const $ = (id) => document.getElementById(id);

  const navDashboard = $('navDashboard');
  const navTotalCount = $('navTotalCount');
  const sidebarPluginList = $('sidebarPluginList');

  const topbarDashboardTitle = $('topbarDashboardTitle');
  const topbarWorkbenchCrumb = $('topbarWorkbenchCrumb');
  const btnBackDashboard = $('btnBackDashboard');
  const topbarPluginIcon = $('topbarPluginIcon');
  const topbarPluginName = $('topbarPluginName');

  const elHost = $('vtsHost');
  const elPort = $('vtsPort');
  const permBadge = $('permBadge');
  const permCountText = $('permCountText');
  const connBadge = $('connBadge');
  const connText = $('connText');
  const btnConnect = $('btnConnect');
  const btnStopAll = $('btnStopAll');

  const viewDashboard = $('viewDashboard');
  const kpiTotalPlugins = $('kpiTotalPlugins');
  const kpiRunningPlugins = $('kpiRunningPlugins');
  const kpiConnState = $('kpiConnState');
  const kpiPermCount = $('kpiPermCount');
  const searchPluginInput = $('searchPluginInput');
  const categoryTabs = $('categoryTabs');
  const pluginCardsGrid = $('pluginCardsGrid');

  const viewWorkbench = $('viewWorkbench');
  const wbIcon = $('wbIcon');
  const wbName = $('wbName');
  const wbVersion = $('wbVersion');
  const wbStatePill = $('wbStatePill');
  const wbDesc = $('wbDesc');
  const btnWbExport = $('btnWbExport');
  const btnWbImport = $('btnWbImport');
  const wbImportFile = $('wbImportFile');
  const btnWbStop = $('btnWbStop');
  const pluginMountRoot = $('pluginMountRoot');

  const logDrawer = $('logDrawer');
  const logFilterTabs = $('logFilterTabs');
  const btnClearLog = $('btnClearLog');
  const btnToggleLog = $('btnToggleLog');
  const hubLogBox = $('hubLogBox');

  function loadConnectionPrefs() {
    try {
      const raw = localStorage.getItem(CONN_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.host) elHost.value = parsed.host;
        if (parsed.port) elPort.value = parsed.port;
      }
    } catch (_) {}
  }

  function saveConnectionPrefs() {
    try {
      localStorage.setItem(
        CONN_STORAGE_KEY,
        JSON.stringify({
          host: (elHost.value || 'localhost').trim(),
          port: Number(elPort.value) || 8001
        })
      );
    } catch (_) {}
  }

  function getStateLabel(state) {
    if (state === 'running') return '运行中';
    if (state === 'loaded') return '已暂停';
    return '空闲';
  }

  // ---- 日志抽屉渲染与筛选 ----
  function createLogLineElement(entry) {
    const line = document.createElement('div');
    line.className = `log-line log-${entry.level || 'info'}`;

    const timeSpan = document.createElement('span');
    timeSpan.className = 'log-time';
    timeSpan.textContent = `[${entry.time}]`;

    const srcSpan = document.createElement('span');
    srcSpan.className = 'log-source';
    srcSpan.textContent = `[${entry.source || '系统'}]`;

    const msgSpan = document.createElement('span');
    msgSpan.textContent = entry.message;

    line.appendChild(timeSpan);
    line.appendChild(srcSpan);
    line.appendChild(msgSpan);
    return line;
  }

  function shouldShowLog(entry) {
    return activeLogSource === '全部' || (entry.source || '系统') === activeLogSource;
  }

  function renderAllLogs() {
    hubLogBox.innerHTML = '';
    logBuffer.forEach((entry) => {
      if (shouldShowLog(entry)) {
        hubLogBox.appendChild(createLogLineElement(entry));
      }
    });
    hubLogBox.scrollTop = hubLogBox.scrollHeight;
  }

  function appendLogEntry(entry) {
    logBuffer.push(entry);
    if (logBuffer.length > MAX_LOG_ENTRIES) {
      logBuffer.shift();
      if (shouldShowLog(entry)) {
        renderAllLogs();
        return;
      }
    }
    if (shouldShowLog(entry)) {
      hubLogBox.appendChild(createLogLineElement(entry));
      hubLogBox.scrollTop = hubLogBox.scrollHeight;
    }
  }

  function renderLogFilterTabs() {
    const sources = ['全部', '系统'];
    hub.getAll().forEach(({ meta }) => {
      if (!sources.includes(meta.name)) {
        sources.push(meta.name);
      }
    });

    if (!sources.includes(activeLogSource)) {
      activeLogSource = '全部';
    }

    logFilterTabs.innerHTML = '';
    sources.forEach((src) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `log-tab${src === activeLogSource ? ' active' : ''}`;
      btn.textContent = src;
      btn.addEventListener('click', () => {
        activeLogSource = src;
        renderLogFilterTabs();
        renderAllLogs();
      });
      logFilterTabs.appendChild(btn);
    });
  }

  function applyLogCollapseState(collapsed) {
    logDrawer.classList.toggle('collapsed', collapsed);
    btnToggleLog.textContent = collapsed ? '展开' : '折叠';
  }

  // ---- 侧边栏与 KPI 渲染 ----
  function renderSidebar() {
    const entries = hub.getAll();
    navTotalCount.textContent = String(entries.length);
    navDashboard.classList.toggle('active', activeView === 'dashboard');

    sidebarPluginList.innerHTML = '';
    entries.forEach(({ meta, controller }) => {
      const summary = controller.getRuntimeSummary ? controller.getRuntimeSummary() : { state: 'idle' };
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `nav-item${activeView === meta.id ? ' active' : ''}`;
      btn.title = meta.description || meta.name;

      const iconSpan = document.createElement('span');
      iconSpan.className = 'nav-icon';
      iconSpan.textContent = meta.icon;

      const labelSpan = document.createElement('span');
      labelSpan.className = 'nav-label';
      labelSpan.textContent = meta.name;

      const dotSpan = document.createElement('span');
      dotSpan.className = `runtime-dot state-${summary.state || 'idle'}`;
      dotSpan.title = summary.statusText || getStateLabel(summary.state);

      btn.appendChild(iconSpan);
      btn.appendChild(labelSpan);
      btn.appendChild(dotSpan);
      btn.addEventListener('click', () => openPluginWorkbench(meta.id));
      sidebarPluginList.appendChild(btn);
    });
  }

  function renderKPIs() {
    const total = hub.getAll().length;
    const running = hub.getRunningCount();
    const active = hub.getActiveCount();
    const permCount = vts.grantedPermissions.size;

    kpiTotalPlugins.textContent = String(total);
    kpiRunningPlugins.textContent = String(running);
    kpiPermCount.textContent = String(permCount);

    if (vts.status === 'connected') {
      kpiConnState.textContent = '已连接';
      kpiConnState.className = 'kpi-value kpi-success';
    } else if (vts.status === 'connecting' || vts.status === 'authenticating') {
      kpiConnState.textContent = '连接中';
      kpiConnState.className = 'kpi-value';
    } else {
      kpiConnState.textContent = '未连接';
      kpiConnState.className = 'kpi-value kpi-muted';
    }

    btnStopAll.disabled = active === 0;
  }

  function renderCategoryTabs() {
    const entries = hub.getAll();
    const categories = ['全部'];
    entries.forEach(({ meta }) => {
      if (meta.category && !categories.includes(meta.category)) {
        categories.push(meta.category);
      }
    });

    if (!categories.includes(selectedCategory)) {
      selectedCategory = '全部';
    }

    categoryTabs.innerHTML = '';
    categories.forEach((cat) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cat-tab${cat === selectedCategory ? ' active' : ''}`;
      btn.textContent = cat;
      btn.addEventListener('click', () => {
        selectedCategory = cat;
        renderCategoryTabs();
        renderPluginCards();
      });
      categoryTabs.appendChild(btn);
    });
  }

  function renderPluginCards() {
    const entries = hub.getAll();
    const kw = searchKeyword.trim().toLowerCase();

    const filtered = entries.filter(({ meta }) => {
      const matchCat = selectedCategory === '全部' || meta.category === selectedCategory;
      if (!matchCat) return false;
      if (!kw) return true;
      const haystack = `${meta.name} ${meta.description} ${meta.category} ${meta.id}`.toLowerCase();
      return haystack.includes(kw);
    });

    pluginCardsGrid.innerHTML = '';

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = entries.length === 0 ? '暂无已归档插件' : '没有匹配当前搜索或分类条件的插件';
      pluginCardsGrid.appendChild(empty);
      return;
    }

    filtered.forEach(({ meta, controller }) => {
      const summary = controller.getRuntimeSummary
        ? controller.getRuntimeSummary()
        : { state: 'idle', statusText: '空闲', canQuickToggle: false, quickActionLabel: '启动' };

      const card = document.createElement('article');
      card.className = 'plugin-card';

      const permTagsHtml =
        meta.requiredPermissions.length > 0
          ? meta.requiredPermissions
              .map((p) => {
                const ok = vts.hasPermission(p);
                return `<span class="perm-tag${ok ? ' granted' : ''}">${ok ? '✓ ' : ''}${p}</span>`;
              })
              .join('')
          : '<span class="perm-tag">无需额外权限</span>';

      card.innerHTML = `
        <div class="plugin-card-head">
          <div class="plugin-card-title">
            <div class="plugin-icon-box"></div>
            <div>
              <h3></h3>
              <div class="plugin-submeta">
                <span></span>
                <span>·</span>
                <span></span>
              </div>
            </div>
          </div>
          <span class="state-pill state-${summary.state || 'idle'}">${getStateLabel(summary.state)}</span>
        </div>
        <p class="plugin-desc"></p>
        <div class="perm-tags">${permTagsHtml}</div>
        <div class="plugin-runtime-bar">
          <span class="runtime-dot state-${summary.state || 'idle'}"></span>
          <span class="runtime-text"></span>
        </div>
        <div class="plugin-card-actions">
          <button type="button" class="btn btn-ghost btn-quick"></button>
          <button type="button" class="btn btn-primary btn-enter">进入控制台 →</button>
        </div>
      `;

      card.querySelector('.plugin-icon-box').textContent = meta.icon;
      card.querySelector('.plugin-card-title h3').textContent = meta.name;
      const subSpans = card.querySelectorAll('.plugin-submeta span');
      subSpans[0].textContent = meta.category;
      subSpans[2].textContent = `v${meta.version}`;
      card.querySelector('.plugin-desc').textContent = meta.description;
      card.querySelector('.runtime-text').textContent = summary.statusText || getStateLabel(summary.state);

      const btnQuick = card.querySelector('.btn-quick');
      btnQuick.textContent = summary.quickActionLabel || '启动';
      btnQuick.disabled = !summary.canQuickToggle;
      if (summary.state === 'running') {
        btnQuick.className = 'btn btn-warning btn-quick';
      } else if (summary.canQuickToggle) {
        btnQuick.className = 'btn btn-success btn-quick';
      }

      btnQuick.addEventListener('click', async () => {
        if (typeof controller.quickToggle === 'function') {
          try {
            await controller.quickToggle();
          } catch (err) {
            vts.log('error', err.message, meta.name);
          }
        }
      });

      card.querySelector('.btn-enter').addEventListener('click', () => {
        openPluginWorkbench(meta.id);
      });

      pluginCardsGrid.appendChild(card);
    });
  }

  function updateWorkbenchHeader() {
    if (activeView === 'dashboard') return;
    const entry = hub.get(activeView);
    if (!entry) return;
    const { meta, controller } = entry;
    const summary = controller.getRuntimeSummary ? controller.getRuntimeSummary() : { state: 'idle' };

    wbIcon.textContent = meta.icon;
    wbName.textContent = meta.name;
    wbVersion.textContent = `v${meta.version}`;
    wbDesc.textContent = meta.description;
    wbStatePill.className = `state-pill state-${summary.state || 'idle'}`;
    wbStatePill.textContent = summary.statusText || getStateLabel(summary.state);

    btnWbExport.disabled = typeof controller.exportPreset !== 'function';
    btnWbImport.disabled = typeof controller.importPreset !== 'function';
    btnWbStop.disabled = summary.state === 'idle';
  }

  function refreshAllChrome() {
    renderSidebar();
    renderKPIs();
    if (activeView === 'dashboard') {
      renderPluginCards();
    } else {
      updateWorkbenchHeader();
    }
  }

  // ---- 视图切换 ----
  function unmountCurrentWorkbench() {
    if (typeof currentUnmountFn === 'function') {
      try {
        currentUnmountFn();
      } catch (err) {
        console.error('[HubApp] unmount error:', err);
      }
      currentUnmountFn = null;
    }
    pluginMountRoot.innerHTML = '';
  }

  function openDashboard() {
    unmountCurrentWorkbench();
    activeView = 'dashboard';

    topbarDashboardTitle.classList.remove('hidden');
    topbarWorkbenchCrumb.classList.add('hidden');
    viewWorkbench.classList.add('hidden');
    viewDashboard.classList.remove('hidden');

    renderCategoryTabs();
    refreshAllChrome();
  }

  function openPluginWorkbench(pluginId) {
    const entry = hub.get(pluginId);
    if (!entry) {
      openDashboard();
      return;
    }

    if (activeView === pluginId && typeof currentUnmountFn === 'function') {
      return;
    }

    unmountCurrentWorkbench();
    activeView = pluginId;

    topbarDashboardTitle.classList.add('hidden');
    topbarWorkbenchCrumb.classList.remove('hidden');
    topbarPluginIcon.textContent = entry.meta.icon;
    topbarPluginName.textContent = entry.meta.name;
    const chapter = ['bottom-crawl', 'screen-roam', 'head-tree', 'stream-timer'].includes(pluginId)
      ? pluginId : 'install';
    $('wbGuide').href = 'guide.html#' + chapter;

    viewDashboard.classList.add('hidden');
    viewWorkbench.classList.remove('hidden');

    updateWorkbenchHeader();
    renderSidebar();

    if (typeof entry.controller.mountUI === 'function') {
      currentUnmountFn = entry.controller.mountUI(pluginMountRoot);
    }
  }

  // ---- VTS 状态与权限同步 ----
  function updateConnectionUI({ status, detail }) {
    connBadge.className = `status-badge status-${status}`;
    if (status === 'connected') {
      connText.textContent = '已连接就绪';
      btnConnect.textContent = '断开连接';
      btnConnect.className = 'btn btn-ghost-danger';
      btnConnect.disabled = false;
    } else if (status === 'connecting' || status === 'authenticating') {
      connText.textContent = detail || '连接中...';
      btnConnect.textContent = '连接中...';
      btnConnect.disabled = true;
    } else {
      connText.textContent = '未连接';
      btnConnect.textContent = '连接 VTS';
      btnConnect.className = 'btn btn-primary';
      btnConnect.disabled = false;
    }
    refreshAllChrome();
  }

  function updatePermissionBadge(list) {
    const perms = Array.isArray(list) ? list : Array.from(vts.grantedPermissions);
    permCountText.textContent = String(perms.length);
    permBadge.title = perms.length > 0 ? `已授权限:\n${perms.join('\n')}` : '当前尚未同步或未授予额外权限';
    refreshAllChrome();
  }

  // ---- 事件监听绑定 ----
  vts.on('log', appendLogEntry);
  vts.on('status', updateConnectionUI);
  vts.on('permissions', updatePermissionBadge);
  hub.onChange(() => refreshAllChrome());
  window.addEventListener('hub-plugins-added', ({ detail }) => {
    if (detail.installed) {
      searchKeyword = searchPluginInput.value = '';
      selectedCategory = '全部';
    }
    renderCategoryTabs();
    renderLogFilterTabs();
    refreshAllChrome();
  });

  navDashboard.addEventListener('click', openDashboard);
  btnBackDashboard.addEventListener('click', openDashboard);

  btnConnect.addEventListener('click', async () => {
    if (vts.status === 'connected') {
      await hub.stopAll();
      vts.disconnect();
      return;
    }
    saveConnectionPrefs();
    const host = (elHost.value || 'localhost').trim();
    const port = Number(elPort.value) || 8001;
    try {
      await vts.connect(host, port);
    } catch (_) {
      // 错误已记录在日志中
    }
  });

  btnStopAll.addEventListener('click', async () => {
    await hub.stopAll();
  });

  searchPluginInput.addEventListener('input', () => {
    searchKeyword = searchPluginInput.value || '';
    renderPluginCards();
  });

  // 工作台顶部工具栏按钮
  btnWbExport.addEventListener('click', () => {
    const entry = hub.get(activeView);
    if (!entry || typeof entry.controller.exportPreset !== 'function') return;
    const content = entry.controller.exportPreset();
    const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `vts-${entry.meta.id}-preset.json`;
    a.click();
    URL.revokeObjectURL(url);
    vts.log('success', `已导出配置预设 vts-${entry.meta.id}-preset.json`, entry.meta.name);
  });

  btnWbImport.addEventListener('click', () => {
    wbImportFile.click();
  });

  wbImportFile.addEventListener('change', () => {
    const file = wbImportFile.files && wbImportFile.files[0];
    const entry = hub.get(activeView);
    if (!file || !entry || typeof entry.controller.importPreset !== 'function') {
      wbImportFile.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      try {
        entry.controller.importPreset(reader.result);
      } catch (err) {
        vts.log('error', `导入配置失败: ${err.message}`, entry.meta.name);
        alert('配置文件格式无效');
      }
    };
    reader.readAsText(file);
    wbImportFile.value = '';
  });

  btnWbStop.addEventListener('click', async () => {
    const entry = hub.get(activeView);
    if (!entry || typeof entry.controller.stop !== 'function') return;
    await entry.controller.stop();
  });

  // 日志抽屉交互
  btnClearLog.addEventListener('click', () => {
    logBuffer.length = 0;
    hubLogBox.innerHTML = '';
  });

  btnToggleLog.addEventListener('click', () => {
    const nextCollapsed = !logDrawer.classList.contains('collapsed');
    applyLogCollapseState(nextCollapsed);
    try {
      localStorage.setItem(LOG_COLLAPSE_KEY, nextCollapsed ? '1' : '0');
    } catch (_) {}
  });

  // 页面关闭前优雅断开 VTS（自动清理临时道具）
  window.addEventListener('beforeunload', () => {
    if (vts.ws && vts.ws.readyState === WebSocket.OPEN) {
      vts.disconnect();
    }
  });

  // ---- 初始化启动 ----
  loadConnectionPrefs();
  try {
    applyLogCollapseState(localStorage.getItem(LOG_COLLAPSE_KEY) === '1');
  } catch (_) {}
  renderLogFilterTabs();
  openDashboard();
  vts.log('info', 'VTS 插件控制中心已就绪。请确认 VTube Studio 已开启 API 开关，然后点击「连接 VTS」。', '系统');
})(window);
