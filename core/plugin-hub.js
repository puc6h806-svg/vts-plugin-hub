(function (global) {
  'use strict';

  const NS = (global.VTSHub = global.VTSHub || {});
  if (!NS.VTSClient) {
    throw new Error('请先加载 core/vts-client.js');
  }

  /**
   * VTS 插件控制中心宿主：负责统一注册插件、分配共享 VTS 客户端上下文、管理全局运行态与急停
   */
  class PluginHub {
    constructor(vtsClient) {
      this.vts = vtsClient;
      this._entries = new Map();
      this._listeners = new Set();
    }

    register(spec) {
      return this.add(this.prepare(spec));
    }

    prepare(spec) {
      if (!spec || !spec.id || !spec.name || typeof spec.createController !== 'function') {
        throw new Error('插件注册失败：必须包含 id、name 与 createController');
      }

      if (this.get(spec.id)) throw new Error('相同 ID 的插件已加载。');
      const meta = {
        id: spec.id,
        name: spec.name,
        version: spec.version || '1.0.0',
        category: spec.category || '通用插件',
        icon: spec.icon || '🧩',
        description: spec.description || '',
        requiredPermissions: Array.isArray(spec.requiredPermissions) ? [...spec.requiredPermissions] : []
      };

      const hubContext = {
        vts: this.vts,
        log: (level, message) => this.vts.log(level, message, meta.name),
        notifyStateChange: () => this._emitChange(meta.id),
        storageKey: (subKey) => `vts_hub_plugin_${meta.id}_${subKey}`
      };

      const controller = spec.createController(hubContext);
      return { meta, controller };
    }

    add(entry) {
      const id = entry.meta.id;
      if (this.get(id)) throw new Error('相同 ID 的插件已加载。');
      this._entries.set(id, entry);
      this._emitChange(id);
      return entry;
    }

    getAll() {
      return Array.from(this._entries.values());
    }

    get(id) {
      return this._entries.get(id) || null;
    }

    onChange(fn) {
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    }

    _emitChange(pluginId) {
      this._listeners.forEach((fn) => {
        try {
          fn(pluginId);
        } catch (err) {
          console.error('[PluginHub] listener error:', err);
        }
      });
    }

    getRunningCount() {
      let count = 0;
      this._entries.forEach(({ controller }) => {
        const summary = controller && typeof controller.getRuntimeSummary === 'function'
          ? controller.getRuntimeSummary()
          : null;
        if (summary && summary.state === 'running') {
          count++;
        }
      });
      return count;
    }

    getActiveCount() {
      let count = 0;
      this._entries.forEach(({ controller }) => {
        const summary = controller && typeof controller.getRuntimeSummary === 'function'
          ? controller.getRuntimeSummary()
          : null;
        if (summary && (summary.state === 'running' || summary.state === 'loaded')) {
          count++;
        }
      });
      return count;
    }

    async stopAll() {
      const tasks = [];
      this._entries.forEach(({ controller }) => {
        if (controller && typeof controller.stop === 'function') {
          tasks.push(Promise.resolve().then(() => controller.stop()));
        }
      });
      await Promise.allSettled(tasks);
      this.vts.log('warn', '已执行全局急停，所有活跃插件已停止并清理道具', '系统');
      this._emitChange('*');
    }
  }

  const sharedVts = new NS.VTSClient();
  const hub = new PluginHub(sharedVts);

  NS.vts = sharedVts;
  NS.hub = hub;
  NS.PluginHub = PluginHub;
  NS.registerPlugin = (spec) => hub.register(spec);
})(window);
