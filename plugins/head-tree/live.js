(function (hub) {
  'use strict';
  hub.createTreeLink = function (find, tree, changed) {
    const url = find('url');
    const toggle = find('live');
    const status = find('link');
    const latency = find('latency');
    let socket, retry, ping, sent, head;
    let role = 'starting', viewers = 0, enabled = false, publishing = false;
    function refresh() {
      const connected = role === 'live' && enabled;
      toggle.textContent = enabled ? '停止同步' : '开启实时同步';
      toggle.setAttribute('aria-pressed', String(enabled));
      status.dataset.live = String(connected && viewers > 0);
      const count = '已连接 ' + viewers + ' 个显示端';
      if (role === 'offline') status.textContent = '等待本地服务，请双击「启动插件中心.bat」。';
      else if (role === 'busy') status.textContent = '另一个控制中心正在同步，请先在那里停止。';
      else if (connected) status.textContent = viewers ? '同步中 · ' + count : '同步已开启 · 等待 VTS 加载网址';
      else status.textContent = enabled ? '正在同步…' : '本地服务就绪 · ' + count;
      changed();
    }
    function update(newHead) {
      if (newHead) head = newHead;
      if (!enabled || !head || socket?.readyState !== WebSocket.OPEN ||
          (role !== 'ready' && role !== 'live')) return;
      if (!publishing || newHead) {
        socket.send('head:' + head.toDataURL('image/png'));
        publishing = true;
      }
      socket.send('state:' + JSON.stringify(tree.snapshot()));
    }
    function stop() {
      if (publishing && socket.readyState === WebSocket.OPEN) socket.send('stop');
      enabled = publishing = false;
      refresh();
    }
    function connect() {
      socket = new WebSocket('ws://' + new URL(url.value).host + '/control');
      function measure() {
        if (socket.readyState !== WebSocket.OPEN) return;
        sent = performance.now();
        socket.send('ping');
      }
      socket.onopen = () => {
        measure();
        ping = setInterval(measure, 5000);
      };
      socket.onmessage = ({ data }) => {
        if (data === 'pong') {
          latency.textContent = '本机往返 ' + Math.round(performance.now() - sent) + ' ms';
          return;
        }
        if (!data.startsWith('status:')) return;
        const [, next, count] = data.split(':');
        role = next;
        viewers = Number(count);
        if (role === 'busy') enabled = publishing = false;
        if (enabled && role === 'ready' && !publishing) update();
        refresh();
      };
      socket.onclose = () => {
        clearInterval(ping);
        latency.textContent = '';
        publishing = false;
        if (role !== 'offline') {
          role = 'offline';
          refresh();
        }
        retry = setTimeout(connect, enabled ? 1200 : 3000);
      };
    }
    toggle.onclick = () => {
      if (enabled) return stop();
      enabled = true;
      update();
      refresh();
    };
    find('copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(url.value);
        find('copied').textContent = '已复制网址';
      } catch {
        url.focus();
        url.select();
        find('copied').textContent = '已选中网址，请按 Ctrl+C 复制';
      }
    };
    window.addEventListener('pagehide', () => {
      clearTimeout(retry);
      clearInterval(ping);
      socket.onclose = socket.onmessage = null;
      socket.close();
      role = 'starting';
      publishing = false;
    });
    window.addEventListener('pageshow', event => { if (event.persisted) connect(); });
    connect();
    return {
      update, stop,
      get enabled() { return enabled; },
      get ready() { return role === 'ready'; },
      get streaming() { return enabled && role === 'live' && viewers > 0; }
    };
  };
})(window.VTSHub);
