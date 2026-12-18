(() => {
  'use strict';
  const canvas = document.querySelector('canvas');
  const tree = window.VTSHub.createHeadTree(canvas, null, { paused: true });
  let pending = null, state = null, ready = false;
  function clear() {
    canvas.hidden = true;
    pending = state = null;
    ready = false;
    tree.activate(false);
    tree.setHead(null);
  }
  function render() {
    if (ready && state && tree.restore(state) && canvas.hidden) {
      tree.activate(true);
      canvas.hidden = false;
    }
  }
  function connect() {
    const socket = new WebSocket('ws://' + location.host + '/view');
    socket.onclose = () => {
      clear();
      setTimeout(connect, 1500);
    };
    socket.onmessage = ({ data }) => {
      if (data === 'clear') return clear();
      if (data.startsWith('head:data:image/png;base64,')) {
        const image = pending = new Image();
        state = null;
        ready = false;
        image.onload = () => {
          if (image !== pending) return;
          // 与控制中心一样，先将 PNG 还原为头像画布再缩放绘制。
          const head = document.createElement('canvas');
          head.width = head.height = 512;
          head.getContext('2d').drawImage(image, 0, 0, 512, 512);
          tree.setHead(head);
          ready = true;
          render();
        };
        image.onerror = () => { if (image === pending) clear(); };
        image.src = data.slice(5);
      } else if (data.startsWith('state:')) {
        try { state = JSON.parse(data.slice(6)); } catch { return; }
        render();
      }
    };
  }
  connect();
})();
