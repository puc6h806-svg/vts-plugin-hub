(function (global) {
  'use strict';

  const NS = global.VTSHub;
  if (!NS || typeof NS.registerPlugin !== 'function') {
    throw new Error('请先加载 core/plugin-hub.js');
  }

  const MAX_GIF_BYTES = 5 * 1024 * 1024; // VTS 官方上限 5 MB
  const MIN_DIM = 64;
  const MAX_DIM = 2048;
  const ITEM_MOVE_INSTANCE_NOT_FOUND = 900;

  const DEFAULT_CONFIG = {
    axis: 'horizontal', // 'horizontal' (水平往返) | 'vertical' (垂直往返)
    fixedY: 0.0, // 水平模式下的垂直位置 Y (-1.20 ~ 1.20)
    minX: -0.9, // 水平模式左端点 (-1.40 ~ 1.30)
    maxX: 0.9, // 水平模式右端点 (-1.30 ~ 1.40)
    fixedX: -0.88, // 垂直模式下的水平位置 X (-1.40 ~ 1.40)
    minY: -0.82, // 垂直模式底部端点 (-1.20 ~ 1.10)
    maxY: 0.82, // 垂直模式顶部端点 (-1.10 ~ 1.20)
    speed: 0.3, // 移动速度 (0.05 ~ 1.80 坐标单位/秒)
    moveFps: 30, // 位置刷新帧率 (10 ~ 120 FPS)
    gifFps: 0, // GIF 动作帧率 (0 = 原图默认, 1 ~ 120 FPS)
    size: 0.25, // 道具大小 (0.05 ~ 1.00)
    rotation: 0, // 基础旋转角度 (-180 ~ 180 度)
    order: 12, // 图层顺序 (-100 ~ 100)
    defaultFacing: 'left', // GIF 原图默认朝向: 'left' | 'right'
    turnMode: 'auto' // 'auto' (折返自动翻转) | 'normal' (固定原图朝向) | 'mirrored' (固定水平镜像)
  };

  const PRESETS = [
    {
      label: '顶部横移',
      patch: { axis: 'horizontal', fixedY: 0.82, minX: -0.9, maxX: 0.9, rotation: 0, turnMode: 'auto' }
    },
    {
      label: '居中横移',
      patch: { axis: 'horizontal', fixedY: 0.0, minX: -0.9, maxX: 0.9, rotation: 0, turnMode: 'auto' }
    },
    {
      label: '底部横移',
      patch: { axis: 'horizontal', fixedY: -0.82, minX: -0.9, maxX: 0.9, rotation: 0, turnMode: 'auto' }
    },
    {
      label: '左侧升降',
      patch: { axis: 'vertical', fixedX: -0.88, minY: -0.82, maxY: 0.82, rotation: 0, turnMode: 'normal' }
    },
    {
      label: '右侧贴壁爬',
      patch: { axis: 'vertical', fixedX: 0.88, minY: -0.82, maxY: 0.82, rotation: 90, turnMode: 'auto' }
    }
  ];

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  class ScreenRoamController {
    constructor(hubContext) {
      this.id = 'screen-roam';
      this.name = '全图漫游';
      this.ctx = hubContext;
      this.vts = hubContext.vts;
      this.storageKey = hubContext.storageKey('config_v1');

      this.config = this._loadSavedConfig();
      this.gifData = null; // { originalName, safeFileName, base64, dataUrl, width, height, sizeBytes }

      this.instanceId = null;
      this.state = 'idle'; // idle | loaded | running
      this.direction = 'left';
      this.currentX = 0;
      this.currentY = 0;
      this._resetStartPose();

      this._moveTimer = null;
      this._liveUpdateTimer = null;
      this._gifFpsTimer = null;
      this._operations = Promise.resolve();
      this._session = 0;

      this._listeners = new Set();

      this.vts.on('status', ({ status }) => {
        if (status !== 'connected') return;
        this.vts
          .subscribeEvent('ItemEvent', { itemInstanceIDs: [], itemFileNames: [] })
          .catch((err) => this.ctx.log('warn', `无法订阅道具移除通知: ${err.message}`));
      });

      this.vts.on('event', ({ messageType, data }) => {
        if (
          messageType === 'ItemEvent' &&
          data?.itemInstanceID === this.instanceId &&
          ['Removed', 'ItemRemoved'].includes(data.itemEventType)
        ) {
          this._forgetItem();
        }
      });

      // VTS 断开时重置运行态
      this.vts.on('disconnect', () => {
        this._session++;
        this._forgetItem();
      });
    }

    onStateChange(fn) {
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    }

    _emitState() {
      const snapshot = this.getSnapshot();
      this._listeners.forEach((fn) => {
        try {
          fn(snapshot);
        } catch (err) {
          console.error('[ScreenRoam] listener error:', err);
        }
      });
      this.ctx.notifyStateChange();
    }

    getSnapshot() {
      return {
        state: this.state,
        direction: this.direction,
        instanceId: this.instanceId,
        currentX: this.currentX,
        currentY: this.currentY,
        config: { ...this.config },
        gifInfo: this.gifData
          ? {
              originalName: this.gifData.originalName,
              width: this.gifData.width,
              height: this.gifData.height,
              sizeBytes: this.gifData.sizeBytes,
              dataUrl: this.gifData.dataUrl
            }
          : null
      };
    }

    getRuntimeSummary() {
      const dirArrow = this._getDirectionArrow(this.direction);
      if (this.state === 'running') {
        const modeText = this.config.axis === 'vertical' ? '垂直漫游中' : '水平漫游中';
        return {
          state: 'running',
          statusText: `${modeText} ${dirArrow}`,
          canQuickToggle: true,
          quickActionLabel: '暂停'
        };
      }
      if (this.state === 'loaded') {
        return {
          state: 'loaded',
          statusText: `已暂停 (${this.currentX.toFixed(2)}, ${this.currentY.toFixed(2)})`,
          canQuickToggle: true,
          quickActionLabel: '继续'
        };
      }
      return {
        state: 'idle',
        statusText: this.gifData ? `已就绪: ${this.gifData.originalName}` : '待上传 GIF',
        canQuickToggle: Boolean(this.gifData && this.vts.isAuthenticated),
        quickActionLabel: '启动'
      };
    }

    async quickToggle() {
      if (this.state === 'running') {
        return this.pauseRoam();
      }
      if (this.gifData && this.vts.isAuthenticated) {
        return this.startRoam();
      }
    }

    async stop() {
      return this.unloadItem();
    }

    exportPreset() {
      return this.exportConfig();
    }

    importPreset(jsonText) {
      return this.importConfig(jsonText);
    }

    _getDirectionArrow(dir) {
      if (dir === 'right') return '→';
      if (dir === 'up') return '↑';
      if (dir === 'down') return '↓';
      return '←';
    }

    _resetStartPose() {
      if (this.config.axis === 'vertical') {
        this.direction = 'up';
        this.currentX = this.config.fixedX;
        this.currentY = this.config.minY;
      } else {
        this.direction = 'left';
        this.currentX = this.config.maxX;
        this.currentY = this.config.fixedY;
      }
    }

    _loadSavedConfig() {
      try {
        const raw = localStorage.getItem(this.storageKey);
        if (raw) {
          return this._sanitizeConfig({ ...DEFAULT_CONFIG, ...JSON.parse(raw) });
        }
      } catch (_) {}
      return { ...DEFAULT_CONFIG };
    }

    _saveConfig() {
      try {
        localStorage.setItem(this.storageKey, JSON.stringify(this.config));
      } catch (_) {}
    }

    _sanitizeConfig(cfg) {
      const axis = cfg.axis === 'vertical' ? 'vertical' : 'horizontal';

      const rawMinX = Number(cfg.minX);
      const rawMaxX = Number(cfg.maxX);
      const cMinX = clamp(Number.isFinite(rawMinX) ? rawMinX : DEFAULT_CONFIG.minX, -1.4, 1.3);
      const cMaxX = clamp(Number.isFinite(rawMaxX) ? rawMaxX : DEFAULT_CONFIG.maxX, -1.3, 1.4);
      const safeMinX = Math.min(cMinX, cMaxX - 0.1);
      const safeMaxX = Math.max(cMaxX, safeMinX + 0.1);

      const rawMinY = Number(cfg.minY);
      const rawMaxY = Number(cfg.maxY);
      const cMinY = clamp(Number.isFinite(rawMinY) ? rawMinY : DEFAULT_CONFIG.minY, -1.2, 1.1);
      const cMaxY = clamp(Number.isFinite(rawMaxY) ? rawMaxY : DEFAULT_CONFIG.maxY, -1.1, 1.2);
      const safeMinY = Math.min(cMinY, cMaxY - 0.1);
      const safeMaxY = Math.max(cMaxY, safeMinY + 0.1);

      const rawFixedY = Number(cfg.fixedY);
      const rawFixedX = Number(cfg.fixedX);
      const rawSpeed = Number(cfg.speed);
      const rawMoveFps = Number(cfg.moveFps);
      const rawGifFps = Number(cfg.gifFps);
      const rawSize = Number(cfg.size);
      const rawRotation = Number(cfg.rotation);
      const rawOrder = Number(cfg.order);

      const validTurnModes = ['auto', 'normal', 'mirrored'];
      const turnMode = validTurnModes.includes(cfg.turnMode) ? cfg.turnMode : DEFAULT_CONFIG.turnMode;

      return {
        axis,
        fixedY: Number(clamp(Number.isFinite(rawFixedY) ? rawFixedY : DEFAULT_CONFIG.fixedY, -1.2, 1.2).toFixed(2)),
        minX: Number(safeMinX.toFixed(2)),
        maxX: Number(safeMaxX.toFixed(2)),
        fixedX: Number(clamp(Number.isFinite(rawFixedX) ? rawFixedX : DEFAULT_CONFIG.fixedX, -1.4, 1.4).toFixed(2)),
        minY: Number(safeMinY.toFixed(2)),
        maxY: Number(safeMaxY.toFixed(2)),
        speed: Number(clamp(Number.isFinite(rawSpeed) ? rawSpeed : DEFAULT_CONFIG.speed, 0.05, 1.8).toFixed(2)),
        moveFps: Math.round(clamp(Number.isFinite(rawMoveFps) ? rawMoveFps : DEFAULT_CONFIG.moveFps, 10, 120)),
        gifFps: Math.round(clamp(Number.isFinite(rawGifFps) ? rawGifFps : DEFAULT_CONFIG.gifFps, 0, 120)),
        size: Number(clamp(Number.isFinite(rawSize) ? rawSize : DEFAULT_CONFIG.size, 0.05, 1.0).toFixed(2)),
        rotation: Math.round(clamp(Number.isFinite(rawRotation) ? rawRotation : DEFAULT_CONFIG.rotation, -180, 180)),
        order: Math.round(clamp(Number.isFinite(rawOrder) ? rawOrder : DEFAULT_CONFIG.order, -100, 100)),
        defaultFacing: cfg.defaultFacing === 'right' ? 'right' : 'left',
        turnMode
      };
    }

    async loadGifFile(file) {
      if (!file) {
        throw new Error('未选择文件');
      }

      const isGif = file.type === 'image/gif' || /\.gif$/i.test(file.name);
      if (!isGif) {
        throw new Error('仅支持 .gif 动态图文件');
      }

      if (file.size >= MAX_GIF_BYTES) {
        const mb = (file.size / (1024 * 1024)).toFixed(2);
        throw new Error(`GIF 体积为 ${mb} MB，超过了 VTube Studio 5 MB 的官方上限`);
      }

      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('读取 GIF 文件失败'));
        reader.readAsDataURL(file);
      });

      const dims = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
        img.onerror = () => reject(new Error('无法解析该 GIF 图像'));
        img.src = dataUrl;
      });

      if (
        dims.width < MIN_DIM ||
        dims.height < MIN_DIM ||
        dims.width > MAX_DIM ||
        dims.height > MAX_DIM
      ) {
        throw new Error(
          `GIF 尺寸为 ${dims.width}×${dims.height} px，VTube Studio 要求宽高必须在 ${MIN_DIM} ~ ${MAX_DIM} px 之间`
        );
      }

      const commaIdx = dataUrl.indexOf(',');
      const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
      const safeFileName = `roam-gif-${Date.now()}.gif`;

      this.gifData = {
        originalName: file.name,
        safeFileName,
        base64,
        dataUrl,
        width: dims.width,
        height: dims.height,
        sizeBytes: file.size
      };

      this.ctx.log(
        'success',
        `已加载 GIF: ${file.name} (${dims.width}×${dims.height}px, ${(file.size / 1024).toFixed(1)} KB)`
      );

      await this._enqueue(async () => {
        if (this.instanceId && this.vts.isAuthenticated) {
          const wasRunning = this.state === 'running';
          await this._spawnItem(false);
          if (wasRunning) await this._startRoam();
        } else {
          this._emitState();
        }
      });

      return this.getSnapshot().gifInfo;
    }

    _enqueue(operation) {
      const session = this._session;
      const next = this._operations.then(() => {
        if (session === this._session) return operation();
      });
      this._operations = next.catch(() => {});
      return next;
    }

    spawnItem() {
      return this._enqueue(() => this._spawnItem(false));
    }

    async _spawnItem(preservePosition = false) {
      if (!this.vts.isAuthenticated) {
        throw new Error('请先连接 VTube Studio');
      }
      const granted = await this.vts.ensurePermission('LoadCustomImagesAsItems');
      if (!granted) {
        throw new Error('缺少 LoadCustomImagesAsItems 权限，请在 VTS 弹窗中允许');
      }
      if (!this.gifData) {
        throw new Error('请先上传一个 GIF 文件');
      }

      const savedDir = this.direction;
      const savedX = this.currentX;
      const savedY = this.currentY;

      if (this.instanceId) {
        await this._unloadItem();
      }

      if (preservePosition) {
        this.direction = savedDir;
        if (this.config.axis === 'vertical') {
          this.currentX = this.config.fixedX;
          this.currentY = clamp(savedY, this.config.minY, this.config.maxY);
        } else {
          this.currentX = clamp(savedX, this.config.minX, this.config.maxX);
          this.currentY = this.config.fixedY;
        }
      } else {
        this._resetStartPose();
      }

      const flipped = this._shouldFlip(this.direction);

      this.ctx.log('info', `正在向 VTS 场景加载全图漫游道具 (${this.gifData.originalName})...`);
      const res = await this.vts.loadCustomItem({
        fileName: this.gifData.safeFileName,
        positionX: this.currentX,
        positionY: this.currentY,
        size: this.config.size,
        rotation: this.config.rotation,
        fadeTime: 0,
        order: this.config.order,
        failIfOrderTaken: false,
        smoothing: 0,
        censored: false,
        flipped,
        locked: false,
        unloadWhenPluginDisconnects: true,
        customDataBase64: this.gifData.base64,
        customDataAskUserFirst: false,
        customDataSkipAskingUserIfWhitelisted: true,
        customDataAskTimer: -1
      });

      if (!res || !res.instanceID) {
        throw new Error('VTS 未返回道具 instanceID');
      }

      this.instanceId = res.instanceID;
      this.state = 'loaded';

      if (this.config.gifFps > 0) {
        await this._tryUpdateGifFps(this.config.gifFps);
      }

      this.ctx.log('success', `全图漫游道具加载成功 (instanceID: ${this.instanceId})`);
      this._emitState();
      return this.instanceId;
    }

    startRoam() {
      return this._enqueue(() => this._startRoam());
    }

    async _startRoam() {
      if (!this.vts.isAuthenticated) throw new Error('请先连接 VTube Studio');
      if (this.state === 'running') return;
      if (!this.instanceId) await this._spawnItem(false);

      this._clearTimers();
      this.state = 'running';
      this._emitState();
      this.ctx.log(
        'info',
        this.config.axis === 'vertical' ? '开始垂直直线往返漫游' : '开始水平直线往返漫游'
      );
      this._scheduleMove(performance.now());
    }

    pauseRoam() {
      return this._enqueue(() => {
        if (this.state !== 'running') return;
        this._clearTimers();
        this.state = 'loaded';
        this._emitState();
        this.ctx.log(
          'info',
          `已暂停漫游 (当前位置 X=${this.currentX.toFixed(2)}, Y=${this.currentY.toFixed(2)})`
        );
      });
    }

    unloadItem() {
      return this._enqueue(() => this._unloadItem()).catch((err) => {
        this.ctx.log('error', `移除道具失败: ${err.message}`);
      });
    }

    async _unloadItem() {
      this._clearTimers();
      if (!this.instanceId) return;
      this.state = 'loaded';
      this._emitState();
      await this.vts.unloadItems([this.instanceId], false);
      this._forgetItem();
      this.ctx.log('info', '已从 VTS 场景移除全图漫游道具');
    }

    _forgetItem() {
      this._clearTimers();
      this.instanceId = null;
      this.state = 'idle';
      this._emitState();
    }

    updateConfig(partial) {
      const oldAxis = this.config.axis;
      const oldOrder = this.config.order;
      const oldGifFps = this.config.gifFps;

      this.config = this._sanitizeConfig({ ...this.config, ...partial });
      this._saveConfig();

      // 轴向或核心坐标变化时同步当前跟踪坐标
      if (this.config.axis !== oldAxis) {
        if (this.config.axis === 'vertical') {
          this.currentX = this.config.fixedX;
          this.currentY = clamp(this.currentY, this.config.minY, this.config.maxY);
          this.direction = 'up';
        } else {
          this.currentY = this.config.fixedY;
          this.currentX = clamp(this.currentX, this.config.minX, this.config.maxX);
          this.direction = 'left';
        }
      } else if (this.state === 'idle') {
        this._resetStartPose();
      } else if (this.state === 'loaded') {
        if (this.config.axis === 'vertical') {
          this.currentX = this.config.fixedX;
          this.currentY = clamp(this.currentY, this.config.minY, this.config.maxY);
        } else {
          this.currentY = this.config.fixedY;
          this.currentX = clamp(this.currentX, this.config.minX, this.config.maxX);
        }
      }

      const id = this.instanceId;

      if (id && this.config.order !== oldOrder) {
        const order = this.config.order;
        this._enqueue(() => {
          if (id === this.instanceId && order === this.config.order) return this._tryUpdateOrder(order);
        });
      }

      if (id && this.config.gifFps !== oldGifFps) {
        const targetGifFps = this.config.gifFps;
        clearTimeout(this._gifFpsTimer);
        this._gifFpsTimer = setTimeout(() => {
          this._enqueue(async () => {
            if (!this.instanceId || targetGifFps !== this.config.gifFps) return;
            if (targetGifFps > 0) {
              await this._tryUpdateGifFps(targetGifFps);
            } else {
              const wasRunning = this.state === 'running';
              await this._spawnItem(true);
              if (wasRunning) await this._startRoam();
            }
          });
        }, 80);
      }

      if (id && this.state === 'loaded') {
        clearTimeout(this._liveUpdateTimer);
        this._liveUpdateTimer = setTimeout(() => {
          this._enqueue(async () => {
            if (id === this.instanceId && this.state === 'loaded') {
              await this._setPosition(this.currentX, this.currentY, this.direction);
            }
          });
        }, 60);
      }

      this._emitState();
    }

    async _tryUpdateGifFps(fps) {
      if (!this.instanceId || !this.vts.isAuthenticated || fps <= 0) return;
      try {
        await this.vts.controlItemAnimation({
          itemInstanceID: this.instanceId,
          framerate: clamp(fps, 0.1, 120),
          frame: -1,
          brightness: -1,
          opacity: -1,
          setAutoStopFrames: false,
          autoStopFrames: [],
          setAnimationPlayState: false,
          animationPlayState: true
        });
      } catch (err) {
        this.ctx.log('warn', `修改 GIF 动画帧率提示: ${err.message}`);
      }
    }

    async _tryUpdateOrder(newOrder) {
      if (!this.instanceId || !this.vts.isAuthenticated) return;
      try {
        const res = await this.vts.moveItems([
          {
            itemInstanceID: this.instanceId,
            timeInSeconds: 0,
            fadeMode: 'linear',
            positionX: -1000,
            positionY: -1000,
            size: -1000,
            rotation: -1000,
            order: newOrder,
            setFlip: false,
            flip: false,
            userCanStop: false
          }
        ]);
        const moveResult = res && Array.isArray(res.movedItems) ? res.movedItems[0] : null;
        if (moveResult && moveResult.success === false) {
          this.ctx.log('warn', `修改图层顺序为 ${newOrder} 未生效（可能该层级被占用或 VTS 设置窗口未关闭）`);
        }
      } catch (err) {
        this.ctx.log('warn', `修改图层顺序提示: ${err.message}`);
      }
    }

    exportConfig() {
      return JSON.stringify(
        {
          pluginId: this.id,
          version: '1.0.0',
          config: this.config
        },
        null,
        2
      );
    }

    importConfig(jsonText) {
      const parsed = JSON.parse(jsonText);
      const nextCfg = parsed && parsed.config ? parsed.config : parsed;
      this.updateConfig(nextCfg);
      this.ctx.log('success', '已导入全图漫游参数配置');
      return this.config;
    }

    _shouldFlip(moveDir) {
      if (this.config.turnMode === 'normal') return false;
      if (this.config.turnMode === 'mirrored') return true;
      const equivDir = moveDir === 'right' || moveDir === 'up' ? 'right' : 'left';
      return equivDir !== this.config.defaultFacing;
    }

    _clearTimers() {
      if (this._moveTimer) {
        clearTimeout(this._moveTimer);
        this._moveTimer = null;
      }
      if (this._liveUpdateTimer) {
        clearTimeout(this._liveUpdateTimer);
        this._liveUpdateTimer = null;
      }
      if (this._gifFpsTimer) {
        clearTimeout(this._gifFpsTimer);
        this._gifFpsTimer = null;
      }
    }

    _scheduleMove(previousTime) {
      const id = this.instanceId;
      const moveIntervalMs = 1000 / clamp(this.config.moveFps || 30, 10, 120);
      const delay = Math.max(0, moveIntervalMs - (performance.now() - previousTime));
      const timer = setTimeout(() => {
        this._enqueue(async () => {
          if (this._moveTimer !== timer || this.instanceId !== id || this.state !== 'running') return;
          const now = performance.now();
          const dt = Math.max(0, (now - previousTime) / 1000);
          const { axis, speed, fixedX, fixedY, minX, maxX, minY, maxY } = this.config;

          let targetX;
          let targetY;
          let nextDir;

          if (axis === 'vertical') {
            const dir = this.direction === 'up' || this.direction === 'down' ? this.direction : 'up';
            const span = maxY - minY;
            const y = clamp(this.currentY, minY, maxY);
            const phase = dir === 'up' ? y - minY : span + maxY - y;
            const next = (phase + speed * dt) % (2 * span);
            nextDir = next < span ? 'up' : 'down';
            targetY = minY + (next < span ? next : 2 * span - next);
            targetX = fixedX;
          } else {
            const dir = this.direction === 'left' || this.direction === 'right' ? this.direction : 'left';
            const span = maxX - minX;
            const x = clamp(this.currentX, minX, maxX);
            const phase = dir === 'right' ? x - minX : span + maxX - x;
            const next = (phase + speed * dt) % (2 * span);
            nextDir = next < span ? 'right' : 'left';
            targetX = minX + (next < span ? next : 2 * span - next);
            targetY = fixedY;
          }

          if (await this._setPosition(targetX, targetY, nextDir)) {
            this._scheduleMove(now);
          }
        });
      }, delay);
      this._moveTimer = timer;
    }

    async _setPosition(x, y, direction) {
      const id = this.instanceId;
      try {
        const res = await this.vts.moveItems([
          {
            itemInstanceID: id,
            timeInSeconds: 0,
            fadeMode: 'linear',
            positionX: x,
            positionY: y,
            size: this.config.size,
            rotation: this.config.rotation,
            order: -1000,
            setFlip: true,
            flip: this._shouldFlip(direction),
            userCanStop: false
          }
        ]);
        const result = res?.movedItems?.find((item) => item.itemInstanceID === id);
        if (result?.success !== true) {
          const err = new Error(result ? `VTS 拒绝移动 (errorID: ${result.errorID})` : 'VTS 未确认道具移动');
          err.errorID = result?.errorID;
          throw err;
        }
      } catch (err) {
        if (id !== this.instanceId) return false;
        if (err.errorID === ITEM_MOVE_INSTANCE_NOT_FOUND) {
          this._forgetItem();
          this.ctx.log('info', '道具已从 VTS 移除，可重新加载并开始漫游');
        } else {
          this._clearTimers();
          this.state = 'loaded';
          this.ctx.log('error', `漫游已暂停: ${err.message}`);
          this._emitState();
        }
        return false;
      }

      if (id !== this.instanceId) return false;
      if (direction !== this.direction) {
        const turnMsgMap = {
          right: '到达左端点，转向右移',
          left: '到达右端点，转向左移',
          up: '到达下端点，转向上移',
          down: '到达上端点，转向下移'
        };
        if (turnMsgMap[direction]) {
          this.ctx.log('info', turnMsgMap[direction]);
        }
      }
      this.currentX = x;
      this.currentY = y;
      this.direction = direction;
      this._emitState();
      return true;
    }

    mountUI(container) {
      const presetButtonsHtml = PRESETS.map(
        (p, idx) => `<button type="button" class="sr-preset-btn" data-preset-idx="${idx}">${p.label}</button>`
      ).join('');

      container.innerHTML = `
        <div class="sr-grid">
          <!-- 左栏：GIF 上传、全图方位预设与 2D 交互舞台 -->
          <section class="card">
            <div class="card-header">
              <h2>1. 角色与全图交互舞台</h2>
              <span class="hint-tag">需 &lt; 5MB · 64~2048px</span>
            </div>

            <div class="sr-drop-zone" data-role="dropZone" tabindex="0">
              <input data-role="gifInput" type="file" accept=".gif,image/gif" hidden />
              <div data-role="dropPlaceholder" class="sr-drop-placeholder">
                <div class="sr-upload-icon">🎞️</div>
                <p class="sr-drop-title">点击选择或拖拽 GIF 文件到此处</p>
                <p class="sr-drop-desc">角色动作将直接继承 GIF 自身帧动画</p>
              </div>
              <div data-role="gifPreviewWrap" class="sr-gif-preview hidden">
                <img data-role="gifPreviewImg" alt="GIF 预览" />
                <div class="sr-gif-meta">
                  <strong data-role="gifFileName">-</strong>
                  <span data-role="gifFileDetail">-</span>
                </div>
                <button data-role="btnReupload" type="button" class="btn btn-ghost btn-sm">更换 GIF</button>
              </div>
            </div>

            <div class="sr-row">
              <span class="sr-field-label">运动轴向</span>
              <div class="segmented" role="radiogroup" aria-label="运动轴向">
                <label class="seg-item">
                  <input type="radio" name="srAxis" value="horizontal" />
                  <span>↔ 水平直线往返</span>
                </label>
                <label class="seg-item">
                  <input type="radio" name="srAxis" value="vertical" />
                  <span>↕ 垂直直线往返</span>
                </label>
              </div>
            </div>

            <div class="sr-presets-section">
              <span class="sr-presets-title">一键方位预设</span>
              <div class="sr-presets-bar">${presetButtonsHtml}</div>
            </div>

            <div class="sr-stage-wrap">
              <div class="sr-stage-header">
                <span>16:9 全屏轨道交互舞台（虚线为标准可视区）</span>
                <span data-role="roamStatePill" class="state-pill">未启动</span>
              </div>
              <div data-role="stageCanvas" class="sr-stage-canvas" title="点击或拖动可直接调整轨道位置">
                <div class="sr-stage-safebox"></div>
                <div data-role="trackLine" class="sr-track-line"></div>
                <div data-role="trackStartDot" class="sr-track-dot"></div>
                <div data-role="trackEndDot" class="sr-track-dot"></div>
                <div data-role="stageSprite" class="sr-stage-sprite">
                  <span data-role="stageSpriteArrow">←</span>
                </div>
              </div>
              <div class="sr-stage-tip">
                <span>💡 点击或拖动舞台可直接调整轨道位置</span>
                <span data-role="coordText" class="sr-coord-text">X: 0.00, Y: 0.00</span>
              </div>
            </div>

            <div class="sr-action-row">
              <button data-role="btnStart" class="btn btn-success" disabled>加载并开始漫游</button>
              <button data-role="btnPause" class="btn btn-warning" disabled>暂停</button>
              <button data-role="btnUnload" class="btn btn-danger" disabled>移除道具</button>
            </div>
          </section>

          <!-- 右栏：轨道边界、姿态转向与帧率参数 -->
          <section class="card">
            <div class="card-header">
              <h2>2. 全图轨道与姿态设置</h2>
              <span class="hint-tag">实时生效</span>
            </div>

            <div class="sr-row">
              <span class="sr-field-label">GIF 原图默认朝向</span>
              <div class="segmented" role="radiogroup" aria-label="GIF原图朝向">
                <label class="seg-item">
                  <input type="radio" name="srDefaultFacing" value="left" />
                  <span>← 朝左</span>
                </label>
                <label class="seg-item">
                  <input type="radio" name="srDefaultFacing" value="right" />
                  <span>朝右 →</span>
                </label>
              </div>
            </div>

            <div class="sr-row">
              <span class="sr-field-label">折返翻转模式</span>
              <div class="segmented" role="radiogroup" aria-label="折返翻转模式">
                <label class="seg-item">
                  <input type="radio" name="srTurnMode" value="auto" />
                  <span>自动翻转</span>
                </label>
                <label class="seg-item">
                  <input type="radio" name="srTurnMode" value="normal" />
                  <span>固定原图</span>
                </label>
                <label class="seg-item">
                  <input type="radio" name="srTurnMode" value="mirrored" />
                  <span>固定镜像</span>
                </label>
              </div>
            </div>

            <!-- 水平模式滑块组 -->
            <div data-role="groupHorizontal" class="sr-axis-group">
              <div class="slider-item">
                <div class="slider-head">
                  <label>轨道垂直高度 (Fixed Y)</label>
                  <span data-role="valFixedY" class="slider-val">0.00</span>
                </div>
                <input data-role="rngFixedY" type="range" min="-1.2" max="1.2" step="0.02" />
              </div>

              <div class="slider-item">
                <div class="slider-head">
                  <label>左折返端点 (Min X)</label>
                  <span data-role="valMinX" class="slider-val">-0.90</span>
                </div>
                <input data-role="rngMinX" type="range" min="-1.4" max="1.3" step="0.02" />
              </div>

              <div class="slider-item">
                <div class="slider-head">
                  <label>右折返端点 (Max X)</label>
                  <span data-role="valMaxX" class="slider-val">0.90</span>
                </div>
                <input data-role="rngMaxX" type="range" min="-1.3" max="1.4" step="0.02" />
              </div>
            </div>

            <!-- 垂直模式滑块组 -->
            <div data-role="groupVertical" class="sr-axis-group hidden">
              <div class="slider-item">
                <div class="slider-head">
                  <label>轨道水平位置 (Fixed X)</label>
                  <span data-role="valFixedX" class="slider-val">-0.88</span>
                </div>
                <input data-role="rngFixedX" type="range" min="-1.4" max="1.4" step="0.02" />
              </div>

              <div class="slider-item">
                <div class="slider-head">
                  <label>下折返端点 (Min Y 底部)</label>
                  <span data-role="valMinY" class="slider-val">-0.82</span>
                </div>
                <input data-role="rngMinY" type="range" min="-1.2" max="1.1" step="0.02" />
              </div>

              <div class="slider-item">
                <div class="slider-head">
                  <label>上折返端点 (Max Y 顶部)</label>
                  <span data-role="valMaxY" class="slider-val">0.82</span>
                </div>
                <input data-role="rngMaxY" type="range" min="-1.1" max="1.2" step="0.02" />
              </div>
            </div>

            <div class="sliders">
              <div class="slider-item">
                <div class="slider-head">
                  <label>移动速度</label>
                  <span data-role="valSpeed" class="slider-val">0.30</span>
                </div>
                <input data-role="rngSpeed" type="range" min="0.05" max="1.8" step="0.05" />
              </div>

              <div class="slider-item">
                <div class="slider-head">
                  <label>移动刷新帧率 (Move FPS)</label>
                  <span data-role="valMoveFps" class="slider-val">30 FPS</span>
                </div>
                <input data-role="rngMoveFps" type="range" min="10" max="120" step="5" />
              </div>

              <div class="slider-item">
                <div class="slider-head">
                  <label>GIF 动作帧率 (0 = 原图默认)</label>
                  <span data-role="valGifFps" class="slider-val">原图默认</span>
                </div>
                <input data-role="rngGifFps" type="range" min="0" max="120" step="1" />
              </div>

              <div class="slider-item">
                <div class="slider-head">
                  <label>基础旋转角度 (Rotation)</label>
                  <span data-role="valRotation" class="slider-val">0°</span>
                </div>
                <input data-role="rngRotation" type="range" min="-180" max="180" step="5" />
                <div class="sr-rot-shortcuts">
                  <button type="button" class="sr-rot-btn" data-rot="0">0°</button>
                  <button type="button" class="sr-rot-btn" data-rot="-90">-90°</button>
                  <button type="button" class="sr-rot-btn" data-rot="90">+90°</button>
                  <button type="button" class="sr-rot-btn" data-rot="180">180°</button>
                </div>
              </div>

              <div class="slider-item">
                <div class="slider-head">
                  <label>道具大小 (Size)</label>
                  <span data-role="valSize" class="slider-val">0.25</span>
                </div>
                <input data-role="rngSize" type="range" min="0.05" max="1.0" step="0.01" />
              </div>

              <div class="slider-item">
                <div class="slider-head">
                  <label>图层顺序 (正数在模型前，负数在后)</label>
                  <span data-role="valOrder" class="slider-val">12</span>
                </div>
                <input data-role="rngOrder" type="range" min="-50" max="50" step="1" />
              </div>
            </div>

            <div class="card-footer">
              <button data-role="btnResetCfg" type="button" class="btn btn-ghost btn-sm">恢复默认参数</button>
              <span class="footer-tip">与「底部爬行」可同时运行互不干扰</span>
            </div>
          </section>
        </div>
      `;

      const q = (role) => container.querySelector(`[data-role="${role}"]`);
      const dropZone = q('dropZone');
      const gifInput = q('gifInput');
      const dropPlaceholder = q('dropPlaceholder');
      const gifPreviewWrap = q('gifPreviewWrap');
      const gifPreviewImg = q('gifPreviewImg');
      const gifFileName = q('gifFileName');
      const gifFileDetail = q('gifFileDetail');
      const btnReupload = q('btnReupload');

      const axisRadios = container.querySelectorAll('input[name="srAxis"]');
      const facingRadios = container.querySelectorAll('input[name="srDefaultFacing"]');
      const turnModeRadios = container.querySelectorAll('input[name="srTurnMode"]');
      const presetBtns = container.querySelectorAll('.sr-preset-btn');
      const rotBtns = container.querySelectorAll('.sr-rot-btn');

      const stageCanvas = q('stageCanvas');
      const trackLine = q('trackLine');
      const trackStartDot = q('trackStartDot');
      const trackEndDot = q('trackEndDot');
      const stageSprite = q('stageSprite');
      const stageSpriteArrow = q('stageSpriteArrow');
      const roamStatePill = q('roamStatePill');
      const coordText = q('coordText');

      const btnStart = q('btnStart');
      const btnPause = q('btnPause');
      const btnUnload = q('btnUnload');

      const groupHorizontal = q('groupHorizontal');
      const groupVertical = q('groupVertical');

      const rngFixedY = q('rngFixedY');
      const rngMinX = q('rngMinX');
      const rngMaxX = q('rngMaxX');
      const rngFixedX = q('rngFixedX');
      const rngMinY = q('rngMinY');
      const rngMaxY = q('rngMaxY');
      const rngSpeed = q('rngSpeed');
      const rngMoveFps = q('rngMoveFps');
      const rngGifFps = q('rngGifFps');
      const rngRotation = q('rngRotation');
      const rngSize = q('rngSize');
      const rngOrder = q('rngOrder');

      const valFixedY = q('valFixedY');
      const valMinX = q('valMinX');
      const valMaxX = q('valMaxX');
      const valFixedX = q('valFixedX');
      const valMinY = q('valMinY');
      const valMaxY = q('valMaxY');
      const valSpeed = q('valSpeed');
      const valMoveFps = q('valMoveFps');
      const valGifFps = q('valGifFps');
      const valRotation = q('valRotation');
      const valSize = q('valSize');
      const valOrder = q('valOrder');
      const btnResetCfg = q('btnResetCfg');

      const formatGifFps = (fps) => (fps <= 0 ? '原图默认' : `${Math.round(fps)} FPS`);
      const mapXToPct = (x) => clamp(((x + 1.4) / 2.8) * 100, 0, 100);
      const mapYToPct = (y) => clamp(((1.2 - y) / 2.4) * 100, 0, 100);

      const renderGifPreview = (gifInfo) => {
        if (gifInfo) {
          gifPreviewImg.src = gifInfo.dataUrl;
          gifFileName.textContent = gifInfo.originalName;
          gifFileDetail.textContent = `${gifInfo.width}×${gifInfo.height} px · ${(gifInfo.sizeBytes / 1024).toFixed(1)} KB`;
          dropPlaceholder.classList.add('hidden');
          gifPreviewWrap.classList.remove('hidden');
        } else {
          dropPlaceholder.classList.remove('hidden');
          gifPreviewWrap.classList.add('hidden');
        }
      };

      const syncControls = (cfg) => {
        axisRadios.forEach((r) => {
          r.checked = r.value === cfg.axis;
        });
        facingRadios.forEach((r) => {
          r.checked = r.value === cfg.defaultFacing;
        });
        turnModeRadios.forEach((r) => {
          r.checked = r.value === cfg.turnMode;
        });

        const isVertical = cfg.axis === 'vertical';
        groupHorizontal.classList.toggle('hidden', isVertical);
        groupVertical.classList.toggle('hidden', !isVertical);

        rngFixedY.value = cfg.fixedY;
        valFixedY.textContent = cfg.fixedY.toFixed(2);
        rngMinX.value = cfg.minX;
        valMinX.textContent = cfg.minX.toFixed(2);
        rngMaxX.value = cfg.maxX;
        valMaxX.textContent = cfg.maxX.toFixed(2);

        rngFixedX.value = cfg.fixedX;
        valFixedX.textContent = cfg.fixedX.toFixed(2);
        rngMinY.value = cfg.minY;
        valMinY.textContent = cfg.minY.toFixed(2);
        rngMaxY.value = cfg.maxY;
        valMaxY.textContent = cfg.maxY.toFixed(2);

        rngSpeed.value = cfg.speed;
        valSpeed.textContent = cfg.speed.toFixed(2);
        rngMoveFps.value = cfg.moveFps;
        valMoveFps.textContent = `${cfg.moveFps} FPS`;
        rngGifFps.value = cfg.gifFps;
        valGifFps.textContent = formatGifFps(cfg.gifFps);

        rngRotation.value = cfg.rotation;
        valRotation.textContent = `${cfg.rotation}°`;
        rotBtns.forEach((b) => {
          b.classList.toggle('active', Number(b.dataset.rot) === cfg.rotation);
        });

        rngSize.value = cfg.size;
        valSize.textContent = cfg.size.toFixed(2);
        rngOrder.value = cfg.order;
        valOrder.textContent = String(cfg.order);
      };

      const syncSnapshot = (snap) => {
        const cfg = snap.config;
        renderGifPreview(snap.gifInfo);
        syncControls(cfg);

        if (cfg.axis === 'vertical') {
          const xPct = mapXToPct(cfg.fixedX);
          const topPct = mapYToPct(cfg.maxY);
          const bottomPct = mapYToPct(cfg.minY);
          trackLine.style.left = `${xPct}%`;
          trackLine.style.top = `${topPct}%`;
          trackLine.style.width = '3px';
          trackLine.style.height = `${Math.max(2, bottomPct - topPct)}%`;
          trackLine.style.transform = 'translateX(-50%)';

          trackStartDot.style.left = `${xPct}%`;
          trackStartDot.style.top = `${topPct}%`;
          trackEndDot.style.left = `${xPct}%`;
          trackEndDot.style.top = `${bottomPct}%`;
        } else {
          const leftPct = mapXToPct(cfg.minX);
          const rightPct = mapXToPct(cfg.maxX);
          const yPct = mapYToPct(cfg.fixedY);
          trackLine.style.left = `${leftPct}%`;
          trackLine.style.top = `${yPct}%`;
          trackLine.style.width = `${Math.max(2, rightPct - leftPct)}%`;
          trackLine.style.height = '3px';
          trackLine.style.transform = 'translateY(-50%)';

          trackStartDot.style.left = `${leftPct}%`;
          trackStartDot.style.top = `${yPct}%`;
          trackEndDot.style.left = `${rightPct}%`;
          trackEndDot.style.top = `${yPct}%`;
        }

        stageSprite.style.left = `${mapXToPct(snap.currentX)}%`;
        stageSprite.style.top = `${mapYToPct(snap.currentY)}%`;
        stageSpriteArrow.textContent = this._getDirectionArrow(snap.direction);
        coordText.textContent = `X: ${snap.currentX.toFixed(2)}, Y: ${snap.currentY.toFixed(2)}`;

        if (snap.state === 'running') {
          roamStatePill.className = 'state-pill state-running';
          roamStatePill.textContent = `${cfg.axis === 'vertical' ? '垂直漫游' : '水平漫游'} ${this._getDirectionArrow(snap.direction)}`;
        } else if (snap.state === 'loaded') {
          roamStatePill.className = 'state-pill state-loaded';
          roamStatePill.textContent = '已暂停';
        } else {
          roamStatePill.className = 'state-pill';
          roamStatePill.textContent = '未启动';
        }

        const ready = this.vts.isAuthenticated && Boolean(snap.gifInfo);
        btnStart.disabled = !ready || snap.state === 'running';
        btnStart.textContent = snap.state === 'loaded' ? '继续漫游' : '加载并开始漫游';
        btnPause.disabled = snap.state !== 'running';
        btnUnload.disabled = !snap.instanceId;
      };

      const handleGifSelection = async (file) => {
        if (!file) return;
        try {
          await this.loadGifFile(file);
        } catch (err) {
          this.ctx.log('error', err.message);
          alert(err.message);
        }
      };

      dropZone.addEventListener('click', (e) => {
        if (e.target === btnReupload) return;
        gifInput.click();
      });

      btnReupload.addEventListener('click', (e) => {
        e.stopPropagation();
        gifInput.click();
      });

      gifInput.addEventListener('change', () => {
        if (gifInput.files && gifInput.files[0]) {
          handleGifSelection(gifInput.files[0]);
          gifInput.value = '';
        }
      });

      dropZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropZone.classList.add('drag-over');
      });

      dropZone.addEventListener('dragleave', () => {
        dropZone.classList.remove('drag-over');
      });

      dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropZone.classList.remove('drag-over');
        if (e.dataTransfer.files && e.dataTransfer.files[0]) {
          handleGifSelection(e.dataTransfer.files[0]);
        }
      });

      axisRadios.forEach((r) => {
        r.addEventListener('change', () => {
          if (r.checked) {
            this.updateConfig({ axis: r.value });
          }
        });
      });

      facingRadios.forEach((r) => {
        r.addEventListener('change', () => {
          if (r.checked) {
            this.updateConfig({ defaultFacing: r.value });
          }
        });
      });

      turnModeRadios.forEach((r) => {
        r.addEventListener('change', () => {
          if (r.checked) {
            this.updateConfig({ turnMode: r.value });
          }
        });
      });

      presetBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          const preset = PRESETS[Number(btn.dataset.presetIdx)];
          if (!preset) return;
          this.updateConfig(preset.patch);
          this.ctx.log('info', `已应用方位预设：${preset.label}`);
        });
      });

      rotBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          this.updateConfig({ rotation: Number(btn.dataset.rot) });
        });
      });

      // 16:9 舞台交互拖动轨道位置
      let draggingStage = false;
      const applyStagePointer = (evt) => {
        const rect = stageCanvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const nx = clamp((evt.clientX - rect.left) / rect.width, 0, 1);
        const ny = clamp((evt.clientY - rect.top) / rect.height, 0, 1);
        const vtsX = -1.4 + nx * 2.8;
        const vtsY = 1.2 - ny * 2.4;

        if (this.config.axis === 'vertical') {
          this.updateConfig({ fixedX: Number(clamp(vtsX, -1.4, 1.4).toFixed(2)) });
        } else {
          this.updateConfig({ fixedY: Number(clamp(vtsY, -1.2, 1.2).toFixed(2)) });
        }
      };

      stageCanvas.addEventListener('pointerdown', (evt) => {
        draggingStage = true;
        if (stageCanvas.setPointerCapture) {
          try { stageCanvas.setPointerCapture(evt.pointerId); } catch (_) {}
        }
        applyStagePointer(evt);
      });

      stageCanvas.addEventListener('pointermove', (evt) => {
        if (!draggingStage) return;
        applyStagePointer(evt);
      });

      const stopStageDrag = (evt) => {
        if (!draggingStage) return;
        draggingStage = false;
        if (stageCanvas.releasePointerCapture) {
          try { stageCanvas.releasePointerCapture(evt.pointerId); } catch (_) {}
        }
      };

      stageCanvas.addEventListener('pointerup', stopStageDrag);
      stageCanvas.addEventListener('pointercancel', stopStageDrag);

      // 主控按钮
      btnStart.addEventListener('click', async () => {
        try {
          await this.startRoam();
        } catch (err) {
          this.ctx.log('error', err.message);
        }
      });

      btnPause.addEventListener('click', async () => {
        await this.pauseRoam();
      });

      btnUnload.addEventListener('click', async () => {
        await this.unloadItem();
      });

      // 滑块绑定
      const bindSlider = (inputEl, valEl, key, formatter) => {
        inputEl.addEventListener('input', () => {
          const num = Number(inputEl.value);
          valEl.textContent = formatter ? formatter(num) : num.toFixed(2);
          this.updateConfig({ [key]: num });
        });
      };

      bindSlider(rngFixedY, valFixedY, 'fixedY');
      bindSlider(rngMinX, valMinX, 'minX');
      bindSlider(rngMaxX, valMaxX, 'maxX');
      bindSlider(rngFixedX, valFixedX, 'fixedX');
      bindSlider(rngMinY, valMinY, 'minY');
      bindSlider(rngMaxY, valMaxY, 'maxY');
      bindSlider(rngSpeed, valSpeed, 'speed');
      bindSlider(rngMoveFps, valMoveFps, 'moveFps', (n) => `${Math.round(n)} FPS`);
      bindSlider(rngGifFps, valGifFps, 'gifFps', formatGifFps);
      bindSlider(rngRotation, valRotation, 'rotation', (n) => `${Math.round(n)}°`);
      bindSlider(rngSize, valSize, 'size');
      bindSlider(rngOrder, valOrder, 'order', (n) => String(Math.round(n)));

      btnResetCfg.addEventListener('click', () => {
        this.updateConfig({ ...DEFAULT_CONFIG });
        this.ctx.log('info', '已恢复全图漫游默认参数');
      });

      syncSnapshot(this.getSnapshot());

      const unsubState = this.onStateChange((snap) => syncSnapshot(snap));
      const unsubVts = this.vts.on('status', () => syncSnapshot(this.getSnapshot()));

      return () => {
        draggingStage = false;
        unsubState();
        unsubVts();
        container.innerHTML = '';
      };
    }
  }

  NS.ScreenRoamController = ScreenRoamController;

  NS.registerPlugin({
    id: 'screen-roam',
    name: '全图漫游',
    version: '1.0.0',
    category: '场景道具',
    icon: '🧭',
    description:
      '上传自定义 GIF 在全屏任意位置进行水平或垂直直线往返运动，内置 2D 可视化交互舞台、方位预设与旋转转向控制。',
    requiredPermissions: ['LoadCustomImagesAsItems'],
    createController: (hubContext) => new ScreenRoamController(hubContext)
  });
})(window);
