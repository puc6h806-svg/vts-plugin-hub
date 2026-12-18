(function (global) {
  'use strict';

  const NS = (global.VTSHub = global.VTSHub || {});
  global.VTSPluginKit = NS; // 向后兼容别名

  const API_NAME = 'VTubeStudioPublicAPI';
  const API_VERSION = '1.0';
  const TOKEN_STORAGE_KEY = 'vts_control_center_token_v1';
  const IMAGE_PERMISSION = 'LoadCustomImagesAsItems';

  /**
   * 生成符合 VTube Studio 规范的 128x128 PNG 纯 Base64 插件中心图标
   */
  function generateHubIconBase64() {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 128;
      canvas.height = 128;
      const ctx = canvas.getContext('2d');

      const grad = ctx.createLinearGradient(0, 0, 128, 128);
      grad.addColorStop(0, '#4f46e5');
      grad.addColorStop(1, '#ec4899');
      ctx.fillStyle = grad;
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(0, 0, 128, 128, 24);
      } else {
        ctx.rect(0, 0, 128, 128);
      }
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 38px "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('VTS', 64, 52);

      ctx.font = 'bold 20px "Segoe UI", sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.fillText('HUB', 64, 90);

      const dataUrl = canvas.toDataURL('image/png');
      return dataUrl.replace(/^data:image\/png;base64,/, '');
    } catch (e) {
      return '';
    }
  }

  class VTSClient {
    constructor(options = {}) {
      this.pluginName = options.pluginName || 'VTS Plugin Control Center';
      this.pluginDeveloper = options.pluginDeveloper || 'VTS Plugin Hub';
      this.pluginIcon = options.pluginIcon || generateHubIconBase64();

      this.ws = null;
      this.status = 'disconnected'; // disconnected | connecting | authenticating | connected
      this.isAuthenticated = false;
      this.grantedPermissions = new Set();
      this._permissionRequests = new Map();

      this._reqSeq = 0;
      this._pending = new Map();
      this._listeners = {
        status: new Set(),
        log: new Set(),
        event: new Set(),
        disconnect: new Set(),
        permissions: new Set()
      };
    }

    on(type, fn) {
      if (this._listeners[type]) {
        this._listeners[type].add(fn);
      }
      return () => this.off(type, fn);
    }

    off(type, fn) {
      if (this._listeners[type]) {
        this._listeners[type].delete(fn);
      }
    }

    _emit(type, payload) {
      if (!this._listeners[type]) return;
      this._listeners[type].forEach((fn) => {
        try {
          fn(payload);
        } catch (err) {
          console.error('[VTSClient] listener error:', err);
        }
      });
    }

    _setStatus(status, detail = '') {
      this.status = status;
      this._emit('status', { status, detail });
    }

    log(level, message, source = '系统') {
      const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      this._emit('log', { time, level, source, message });
    }

    _log(level, message) {
      this.log(level, message, '系统');
    }

    async connect(host = 'localhost', port = 8001) {
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        this.disconnect();
      }

      const url = `ws://${host}:${port}`;
      this._setStatus('connecting', `正在连接 ${url} ...`);
      this.log('info', `尝试连接 VTube Studio: ${url}`, '系统');

      await new Promise((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(url);
        this.ws = ws;

        const connectTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { ws.close(); } catch (_) {}
            reject(new Error('连接超时，请确认 VTube Studio 已启动并开启 API 访问'));
          }
        }, 6000);

        ws.onopen = () => {
          if (!settled) {
            settled = true;
            clearTimeout(connectTimer);
            this.log('success', 'WebSocket 连接已建立，开始认证...', '系统');
            resolve();
          }
        };

        ws.onerror = () => {
          if (!settled) {
            settled = true;
            clearTimeout(connectTimer);
            reject(new Error(`无法连接到 ${url}，请检查 VTS 是否开启 API 及端口是否正确`));
          }
        };

        ws.onmessage = (evt) => {
          if (this.ws === ws) this._handleMessage(evt.data);
        };

        ws.onclose = () => {
          if (this.ws !== ws) return;
          const wasActive = this.status !== 'disconnected';
          this._rejectAllPending(new Error('WebSocket 连接已断开'));
          this.ws = null;
          this.isAuthenticated = false;
          this.grantedPermissions.clear();
          this._permissionRequests.clear();
          this._emit('permissions', Array.from(this.grantedPermissions));
          this._setStatus('disconnected', '已断开连接');
          if (wasActive) {
            this.log('warn', '与 VTube Studio 的连接已断开', '系统');
            this._emit('disconnect', {});
          }
        };
      });

      try {
        this._setStatus('authenticating', '等待 VTS 授权认证...');
        await this.authenticate();
        this.log('success', '控制中心认证成功', '系统');

        this._setStatus('authenticating', '同步已授 API 权限...');
        await this.refreshPermissions();

        this._setStatus('connected', '已连接并就绪');
        return true;
      } catch (err) {
        this.log('error', `认证失败: ${err.message}`, '系统');
        this.disconnect();
        throw err;
      }
    }

    disconnect() {
      const wasActive = this.status !== 'disconnected';
      if (this.ws) {
        try {
          this.ws.close();
        } catch (_) {}
        this.ws = null;
      }
      this._rejectAllPending(new Error('主动断开连接'));
      this.isAuthenticated = false;
      this.grantedPermissions.clear();
      this._permissionRequests.clear();
      this._emit('permissions', []);
      this._setStatus('disconnected', '已断开连接');
      if (wasActive) {
        this._emit('disconnect', {});
      }
    }

    _rejectAllPending(err) {
      this._pending.forEach((item) => {
        clearTimeout(item.timer);
        item.reject(err);
      });
      this._pending.clear();
    }

    _handleMessage(raw) {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (e) {
        this.log('error', '收到无法解析的 JSON 消息', '系统');
        return;
      }

      const reqId = msg.requestID;
      if (reqId && this._pending.has(reqId)) {
        const entry = this._pending.get(reqId);
        this._pending.delete(reqId);
        clearTimeout(entry.timer);

        if (msg.messageType === 'APIError') {
          const errId = msg.data && msg.data.errorID;
          const errMsg = (msg.data && msg.data.message) || '未知 VTS API 错误';
          const error = new Error(`[Error ${errId}] ${errMsg}`);
          error.errorID = errId;
          error.raw = msg;
          entry.reject(error);
        } else {
          entry.resolve(msg.data || {});
        }
        return;
      }

      // 事件推送
      if (msg.messageType && msg.messageType.endsWith('Event')) {
        this._emit('event', msg);
      }
    }

    sendRequest(messageType, data = {}, timeoutMs = 15000) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('尚未连接到 VTube Studio'));
      }

      const requestID = `req_${Date.now()}_${++this._reqSeq}`;
      const payload = {
        apiName: API_NAME,
        apiVersion: API_VERSION,
        requestID,
        messageType,
        data
      };

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this._pending.has(requestID)) {
            this._pending.delete(requestID);
            reject(new Error(`请求 ${messageType} 超时（请检查 VTS 是否有待确认的授权弹窗）`));
          }
        }, timeoutMs);

        this._pending.set(requestID, { resolve, reject, timer });
        this.ws.send(JSON.stringify(payload));
      });
    }

    async authenticate() {
      let token = '';
      try {
        token = localStorage.getItem(TOKEN_STORAGE_KEY) || '';
      } catch (_) {}

      if (token) {
        try {
          const authRes = await this.sendRequest('AuthenticationRequest', {
            pluginName: this.pluginName,
            pluginDeveloper: this.pluginDeveloper,
            authenticationToken: token
          });
          if (authRes && authRes.authenticated) {
            this.isAuthenticated = true;
            return true;
          }
          this.log('warn', '本地缓存的 Token 已失效，重新向 VTS 申请授权...', '系统');
        } catch (err) {
          this.log('warn', `缓存 Token 认证未通过 (${err.message})，尝试重新申请...`, '系统');
        }
        try { localStorage.removeItem(TOKEN_STORAGE_KEY); } catch (_) {}
      }

      this.log('info', '请在 VTube Studio 弹窗中点击“允许”以授权插件控制中心...', '系统');
      const tokenReqData = {
        pluginName: this.pluginName,
        pluginDeveloper: this.pluginDeveloper
      };
      if (this.pluginIcon) {
        tokenReqData.pluginIcon = this.pluginIcon;
      }

      const tokenRes = await this.sendRequest('AuthenticationTokenRequest', tokenReqData, 60000);
      token = tokenRes.authenticationToken;
      if (!token) {
        throw new Error('未获取到有效的 authenticationToken');
      }

      try {
        localStorage.setItem(TOKEN_STORAGE_KEY, token);
      } catch (_) {}

      const finalAuth = await this.sendRequest('AuthenticationRequest', {
        pluginName: this.pluginName,
        pluginDeveloper: this.pluginDeveloper,
        authenticationToken: token
      });

      if (!finalAuth || !finalAuth.authenticated) {
        throw new Error((finalAuth && finalAuth.reason) || 'VTS 拒绝了认证请求');
      }

      this.isAuthenticated = true;
      return true;
    }

    async refreshPermissions() {
      if (!this.isAuthenticated) return [];
      try {
        const res = await this.sendRequest('PermissionRequest', {
          requestedPermission: ''
        });
        this.grantedPermissions.clear();
        if (Array.isArray(res.permissions)) {
          res.permissions.forEach((p) => {
            const name = p && (p.name || p.permission);
            if (name && p.granted === true) {
              this.grantedPermissions.add(name);
            }
          });
        }
        const list = Array.from(this.grantedPermissions);
        this._emit('permissions', list);
        return list;
      } catch (_) {
        return Array.from(this.grantedPermissions);
      }
    }

    hasPermission(permissionName) {
      return this.grantedPermissions.has(permissionName);
    }

    _setPermission(name, granted) {
      if (this.hasPermission(name) === granted) return;
      if (granted) this.grantedPermissions.add(name);
      else this.grantedPermissions.delete(name);
      this._emit('permissions', Array.from(this.grantedPermissions));
    }

    ensurePermission(name) {
      // 权限可以在会话中被撤回。已授权时 VTS 会立即响应具名请求。
      const pending = this._permissionRequests.get(name);
      if (pending) return pending;
      const request = this._requestPermission(name).finally(() => {
        if (this._permissionRequests.get(name) === request) this._permissionRequests.delete(name);
      });
      this._permissionRequests.set(name, request);
      return request;
    }

    async _requestPermission(name) {
      const socket = this.ws;
      if (!this.isAuthenticated) throw new Error('请先连接 VTube Studio。');
      if (!this.hasPermission(name)) this.log('info', `请在 VTube Studio 弹窗中允许权限：${name}`);
      try {
        const res = await this.sendRequest('PermissionRequest', { requestedPermission: name }, 60000);
        if (socket !== this.ws) throw new Error('VTS 连接已更换，请重新发送。');
        const entry = Array.isArray(res.permissions)
          ? res.permissions.find(p => p && (p.name || p.permission) === name)
          : null;
        const matches = !res.requestedPermission || res.requestedPermission === name;
        const granted = matches && res.grantSuccess !== false &&
          (entry ? entry.granted === true : (res.grantSuccess ?? res.granted) === true);
        this._setPermission(name, granted);
        if (!granted) this.log('warn', `权限未获批：${name}`);
        return granted;
      } catch (error) {
        if (socket === this.ws) this._setPermission(name, false);
        if (error.errorID === 1101) throw new Error('请关闭 VTS 的 API 权限设置窗口，再点击发送。');
        if (error.errorID === 1102) throw new Error('VTS 无法读写插件权限文件，请检查 VTS 日志。');
        if (error.errorID === 8) throw new Error('VTS 登录授权已失效，请断开连接并重新连接 VTS。');
        throw error;
      }
    }

    async loadCustomItem(params, { signal } = {}) {
      const socket = this.ws;
      for (let attempt = 0; attempt < 2; attempt++) {
        signal?.throwIfAborted();
        if (socket !== this.ws || !this.isAuthenticated) throw new Error('VTS 连接已更换，请重新发送。');
        try {
          return await this.sendRequest('ItemLoadRequest', params, 30000);
        } catch (error) {
          if (error.errorID !== 9 || !params.customDataBase64 || socket !== this.ws) throw error;
          this._setPermission(IMAGE_PERMISSION, false);
          signal?.throwIfAborted();
          if (attempt === 1) {
            throw new Error('[Error 9] VTS 仍拒绝加载图片。请断开并重新连接 VTS，允许控制中心认证和自定义图片权限后再发送。');
          }
          this.log('warn', 'VTS 拒绝加载自定义图片，正在重新申请权限。');
          if (!await this.ensurePermission(IMAGE_PERMISSION)) {
            throw new Error('VTS 未允许自定义图片道具，本次发送已停止。');
          }
        }
      }
    }

    async moveItems(itemsToMove) {
      return this.sendRequest('ItemMoveRequest', { itemsToMove }, 10000);
    }

    async controlItemAnimation(params) {
      return this.sendRequest('ItemAnimationControlRequest', params, 10000);
    }

    async unloadItems(instanceIDs, unloadAllLoadedByThisPlugin = false) {
      return this.sendRequest('ItemUnloadRequest', {
        unloadAllInScene: false,
        unloadAllLoadedByThisPlugin,
        allowUnloadingItemsLoadedByUserOrOtherPlugins: false,
        instanceIDs: instanceIDs || [],
        fileNames: []
      });
    }

    async subscribeEvent(eventName, config = {}) {
      return this.sendRequest('EventSubscriptionRequest', {
        eventName,
        subscribe: true,
        config
      });
    }
  }

  NS.VTSClient = VTSClient;
})(window);
