(function (global) {
  'use strict';

  const NS = global.VTSHub;
  if (!NS || typeof NS.registerPlugin !== 'function') {
    throw new Error('请先加载 core/plugin-hub.js');
  }

  const CONFIG_STORAGE_KEY = 'vts_bottom_patrol_config_v1';
  const MAX_GIF_BYTES = 5 * 1024 * 1024; // VTS 官方上限 5 MB
  const MIN_DIM = 64;
  const MAX_DIM = 2048;
  const ITEM_MOVE_INSTANCE_NOT_FOUND = 900;

  const DEFAULT_CONFIG = {
    leftX: -0.9,
    rightX: 0.9,
    bottomY: -0.82,
    size: 0.25,
    speed: 0.25, // 坐标单位 / 秒
    moveFps: 30, // 巡逻位置刷新帧率 (10 ~ 120 FPS)
    gifFps: 0, // GIF 自身动画播放帧率 (0 = 使用 GIF 原图默认帧率，1 ~ 120 = 指定 FPS)
    order: 10,
    defaultFacing: 'left' // GIF 原图默认朝向: 'left' | 'right'
  };

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  class BottomCrawlController {
    constructor(hubContext) {
      this.id = 'bottom-crawl';
      this.name = '底部爬行';
      this.ctx = hubContext;
      this.vts = hubContext.vts;

      this.config = this._loadSavedConfig();
      this.gifData = null; // { originalName, safeFileName, base64, dataUrl, width, height, sizeBytes }

      this.instanceId = null;
      this.state = 'idle'; // idle | loaded | running
      this.direction = 'left'; // 当前移动方向：先向左，到最左端自动转向右端

      this.currentX = this.config.rightX;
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
          console.error('[BottomCrawl] listener error:', err);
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

    /**
     * 控制中心标准运行态摘要
     */
    getRuntimeSummary() {
      if (this.state === 'running') {
        return {
          state: 'running',
          statusText: this.direction === 'right' ? '向右爬行中 →' : '← 向左爬行中',
          canQuickToggle: true,
          quickActionLabel: '暂停'
        };
      }
      if (this.state === 'loaded') {
        return {
          state: 'loaded',
          statusText: `已暂停 (X=${this.currentX.toFixed(2)})`,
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
        return this.pausePatrol();
      }
      if (this.gifData && this.vts.isAuthenticated) {
        return this.startPatrol();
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

    _loadSavedConfig() {
      try {
        const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
        if (raw) {
          return this._sanitizeConfig({ ...DEFAULT_CONFIG, ...JSON.parse(raw) });
        }
      } catch (_) {}
      return { ...DEFAULT_CONFIG };
    }

    _saveConfig() {
      try {
        localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(this.config));
      } catch (_) {}
    }

    _sanitizeConfig(cfg) {
      const rawLeft = Number(cfg.leftX);
      const rawRight = Number(cfg.rightX);
      const leftX = clamp(Number.isFinite(rawLeft) ? rawLeft : DEFAULT_CONFIG.leftX, -1.5, 0.5);
      const rightX = clamp(Number.isFinite(rawRight) ? rawRight : DEFAULT_CONFIG.rightX, -0.5, 1.5);
      const safeLeft = Math.min(leftX, rightX - 0.1);
      const safeRight = Math.max(rightX, safeLeft + 0.1);

      const rawY = Number(cfg.bottomY);
      const rawSize = Number(cfg.size);
      const rawSpeed = Number(cfg.speed);
      const rawMoveFps = Number(cfg.moveFps);
      const rawGifFps = Number(cfg.gifFps);
      const rawOrder = Number(cfg.order);

      return {
        leftX: Number(safeLeft.toFixed(2)),
        rightX: Number(safeRight.toFixed(2)),
        bottomY: Number(clamp(Number.isFinite(rawY) ? rawY : DEFAULT_CONFIG.bottomY, -1.2, 1.2).toFixed(2)),
        size: Number(clamp(Number.isFinite(rawSize) ? rawSize : DEFAULT_CONFIG.size, 0.05, 1.0).toFixed(2)),
        speed: Number(clamp(Number.isFinite(rawSpeed) ? rawSpeed : DEFAULT_CONFIG.speed, 0.05, 1.5).toFixed(2)),
        moveFps: Math.round(clamp(Number.isFinite(rawMoveFps) ? rawMoveFps : DEFAULT_CONFIG.moveFps, 10, 120)),
        gifFps: Math.round(clamp(Number.isFinite(rawGifFps) ? rawGifFps : DEFAULT_CONFIG.gifFps, 0, 120)),
        order: Math.round(clamp(Number.isFinite(rawOrder) ? rawOrder : DEFAULT_CONFIG.order, -100, 100)),
        defaultFacing: cfg.defaultFacing === 'right' ? 'right' : 'left'
      };
    }

    /**
     * 校验并读取本地上传的 GIF 文件
     */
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

      // VTS 要求 fileName 仅含字母、数字和连字符
      const safeFileName = `patrol-gif-${Date.now()}.gif`;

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

      // 若当前场景中已在运行或已加载，自动热更新新 GIF
      await this._enqueue(async () => {
        if (this.instanceId && this.vts.isAuthenticated) {
          const wasRunning = this.state === 'running';
          await this._spawnItem();
          if (wasRunning) await this._startPatrol();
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
      // 一个请求失败后，后续移除或重新开始仍须能够执行。
      this._operations = next.catch(() => {});
      return next;
    }

    spawnItem() {
      return this._enqueue(() => this._spawnItem());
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
      const savedX = clamp(this.currentX, this.config.leftX, this.config.rightX);

      if (this.instanceId) {
        await this._unloadItem();
      }

      if (preservePosition) {
        this.direction = savedDir;
        this.currentX = savedX;
      } else {
        // 默认从右端出发向左移动（到达最左端后自动转向右端）
        this.direction = 'left';
        this.currentX = this.config.rightX;
      }
      const flipped = this._shouldFlip(this.direction);

      this.ctx.log('info', `正在向 VTS 场景加载 GIF 道具 (${this.gifData.originalName})...`);
      const res = await this.vts.loadCustomItem({
        fileName: this.gifData.safeFileName,
        positionX: this.currentX,
        positionY: this.config.bottomY,
        size: this.config.size,
        rotation: 0,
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

      this.ctx.log('success', `GIF 道具加载成功 (instanceID: ${this.instanceId})`);
      this._emitState();
      return this.instanceId;
    }

    /**
     * 开始/继续底部往返巡逻
     */
    startPatrol() {
      return this._enqueue(() => this._startPatrol());
    }

    async _startPatrol() {
      if (!this.vts.isAuthenticated) throw new Error('请先连接 VTube Studio');
      if (this.state === 'running') return;
      if (!this.instanceId) await this._spawnItem();

      this._clearTimers();
      this.state = 'running';
      this._emitState();
      this.ctx.log('info', '开始底部往返巡逻');
      this._scheduleMove(performance.now());
    }

    pausePatrol() {
      return this._enqueue(() => {
        if (this.state !== 'running') return;
        this._clearTimers();
        this.state = 'loaded';
        this._emitState();
        this.ctx.log('info', `已暂停巡逻 (当前位置 X = ${this.currentX.toFixed(2)})`);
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
      // 与移动共用请求队列。进入此处时，上一条即时定位已返回。
      await this.vts.unloadItems([this.instanceId], false);
      this._forgetItem();
      this.ctx.log('info', '已从 VTS 场景移除 GIF 道具');
    }

    _forgetItem() {
      this._clearTimers();
      this.instanceId = null;
      this.state = 'idle';
      this._emitState();
    }

    updateConfig(partial) {
      const oldOrder = this.config.order;
      const oldGifFps = this.config.gifFps;
      this.config = this._sanitizeConfig({ ...this.config, ...partial });
      this._saveConfig();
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
              // 从自定义帧率恢复为 0（GIF 原图默认帧率）需原位重载道具
              const wasRunning = this.state === 'running';
              await this._spawnItem(true);
              if (wasRunning) await this._startPatrol();
            }
          });
        }, 80);
      }

      if (id && this.state === 'loaded') {
        clearTimeout(this._liveUpdateTimer);
        this._liveUpdateTimer = setTimeout(() => {
          this._enqueue(async () => {
            if (id === this.instanceId && this.state === 'loaded') {
              const x = clamp(this.currentX, this.config.leftX, this.config.rightX);
              await this._setPosition(x, this.direction);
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
          version: '1.1.0',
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
      this.ctx.log('success', '已导入巡逻参数配置');
      return this.config;
    }

    _shouldFlip(moveDir) {
      return moveDir !== this.config.defaultFacing;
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
          const { leftX, rightX, speed } = this.config;
          const width = rightX - leftX;
          const x = clamp(this.currentX, leftX, rightX);
          // 将走过的距离折回到左右边界，标签页计时延迟时也保持往返方向。
          const phase = this.direction === 'right' ? x - leftX : width + rightX - x;
          const next = (phase + (speed * (now - previousTime)) / 1000) % (2 * width);
          const direction = next < width ? 'right' : 'left';
          const target = leftX + (next < width ? next : 2 * width - next);
          if (await this._setPosition(target, direction)) {
            this._scheduleMove(now);
          }
        });
      }, delay);
      this._moveTimer = timer;
    }

    async _setPosition(x, direction) {
      const id = this.instanceId;
      try {
        const res = await this.vts.moveItems([
          {
            itemInstanceID: id,
            timeInSeconds: 0,
            fadeMode: 'linear',
            positionX: x,
            positionY: this.config.bottomY,
            size: this.config.size,
            rotation: 0,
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
          this.ctx.log('info', '道具已从 VTS 移除，可重新加载并开始巡逻');
        } else {
          this._clearTimers();
          this.state = 'loaded';
          this.ctx.log('error', `巡逻已暂停: ${err.message}`);
          this._emitState();
        }
        return false;
      }

      if (id !== this.instanceId) return false;
      if (direction !== this.direction) {
        this.ctx.log('info', direction === 'right' ? '到达最左端，转向右端' : '到达最右端，转向左端');
      }
      this.currentX = x;
      this.direction = direction;
      this._emitState();
      return true;
    }

    /**
     * 挂载底部爬行专属工作台 UI
     */
    mountUI(container) {
      container.innerHTML = `
        <div class="bc-grid">
          <!-- 左栏：GIF 上传、预览与控制 -->
          <section class="card">
            <div class="card-header">
              <h2>1. 上传 GIF 角色</h2>
              <span class="hint-tag">需 &lt; 5MB · 64~2048px</span>
            </div>

            <div class="bc-drop-zone" data-role="dropZone" tabindex="0">
              <input data-role="gifInput" type="file" accept=".gif,image/gif" hidden />
              <div data-role="dropPlaceholder" class="bc-drop-placeholder">
                <div class="bc-upload-icon">🎞️</div>
                <p class="bc-drop-title">点击选择或拖拽 GIF 文件到此处</p>
                <p class="bc-drop-desc">角色动作将直接继承 GIF 自身帧动画</p>
              </div>
              <div data-role="gifPreviewWrap" class="bc-gif-preview hidden">
                <img data-role="gifPreviewImg" alt="GIF 预览" />
                <div class="bc-gif-meta">
                  <strong data-role="gifFileName">-</strong>
                  <span data-role="gifFileDetail">-</span>
                </div>
                <button data-role="btnReupload" type="button" class="btn btn-ghost btn-sm">更换 GIF</button>
              </div>
            </div>

            <div class="bc-facing-row">
              <span class="bc-field-label">GIF 原图默认朝向</span>
              <div class="segmented" role="radiogroup" aria-label="GIF原图朝向">
                <label class="seg-item">
                  <input type="radio" name="bcDefaultFacing" value="left" />
                  <span>← 朝左</span>
                </label>
                <label class="seg-item">
                  <input type="radio" name="bcDefaultFacing" value="right" />
                  <span>朝右 →</span>
                </label>
              </div>
            </div>

            <div class="bc-stage-preview">
              <div class="bc-stage-label">
                <span>底部巡逻轨道预览</span>
                <span data-role="patrolStateText" class="bc-state-pill">未启动</span>
              </div>
              <div class="bc-stage-track">
                <span class="bc-edge-mark bc-edge-left">最左端</span>
                <div data-role="stageRange" class="bc-stage-range"></div>
                <div data-role="stageSprite" class="bc-stage-sprite" title="当前估算位置">
                  <span data-role="stageSpriteArrow">←</span>
                </div>
                <span class="bc-edge-mark bc-edge-right">最右端</span>
              </div>
            </div>

            <div class="bc-action-row">
              <button data-role="btnStart" class="btn btn-success" disabled>加载并开始巡逻</button>
              <button data-role="btnPause" class="btn btn-warning" disabled>暂停</button>
              <button data-role="btnUnload" class="btn btn-danger" disabled>移除道具</button>
            </div>
          </section>

          <!-- 右栏：移动与外观参数 -->
          <section class="card">
            <div class="card-header">
              <h2>2. 巡逻参数设置</h2>
              <span class="hint-tag">实时生效</span>
            </div>

            <div class="sliders">
              <div class="slider-item">
                <div class="slider-head">
                  <label>移动速度</label>
                  <span data-role="valSpeed" class="slider-val">0.25</span>
                </div>
                <input data-role="rngSpeed" type="range" min="0.05" max="1.5" step="0.05" />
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
                  <label>底部垂直位置 (Y)</label>
                  <span data-role="valBottomY" class="slider-val">-0.82</span>
                </div>
                <input data-role="rngBottomY" type="range" min="-1.1" max="1.1" step="0.02" />
              </div>

              <div class="slider-item">
                <div class="slider-head">
                  <label>最左端边界 (Left X)</label>
                  <span data-role="valLeftX" class="slider-val">-0.90</span>
                </div>
                <input data-role="rngLeftX" type="range" min="-1.4" max="0.2" step="0.02" />
              </div>

              <div class="slider-item">
                <div class="slider-head">
                  <label>最右端边界 (Right X)</label>
                  <span data-role="valRightX" class="slider-val">0.90</span>
                </div>
                <input data-role="rngRightX" type="range" min="-0.2" max="1.4" step="0.02" />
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
                  <span data-role="valOrder" class="slider-val">10</span>
                </div>
                <input data-role="rngOrder" type="range" min="-50" max="50" step="1" />
              </div>
            </div>

            <div class="card-footer">
              <button data-role="btnResetCfg" type="button" class="btn btn-ghost btn-sm">恢复默认参数</button>
              <span class="footer-tip">切换界面后后台继续爬行不中断</span>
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
      const facingRadios = container.querySelectorAll('input[name="bcDefaultFacing"]');

      const patrolStateText = q('patrolStateText');
      const stageRange = q('stageRange');
      const stageSprite = q('stageSprite');
      const stageSpriteArrow = q('stageSpriteArrow');

      const btnStart = q('btnStart');
      const btnPause = q('btnPause');
      const btnUnload = q('btnUnload');

      const rngSpeed = q('rngSpeed');
      const rngMoveFps = q('rngMoveFps');
      const rngGifFps = q('rngGifFps');
      const rngBottomY = q('rngBottomY');
      const rngLeftX = q('rngLeftX');
      const rngRightX = q('rngRightX');
      const rngSize = q('rngSize');
      const rngOrder = q('rngOrder');

      const valSpeed = q('valSpeed');
      const valMoveFps = q('valMoveFps');
      const valGifFps = q('valGifFps');
      const valBottomY = q('valBottomY');
      const valLeftX = q('valLeftX');
      const valRightX = q('valRightX');
      const valSize = q('valSize');
      const valOrder = q('valOrder');
      const btnResetCfg = q('btnResetCfg');

      const formatGifFps = (fps) => (fps <= 0 ? '原图默认' : `${Math.round(fps)} FPS`);

      const mapXToPercent = (x) => {
        const norm = (x + 1.4) / 2.8;
        return Math.min(96, Math.max(4, norm * 92 + 4));
      };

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

      const syncSliders = (cfg) => {
        rngSpeed.value = cfg.speed;
        valSpeed.textContent = cfg.speed.toFixed(2);

        rngMoveFps.value = cfg.moveFps;
        valMoveFps.textContent = `${cfg.moveFps} FPS`;

        rngGifFps.value = cfg.gifFps;
        valGifFps.textContent = formatGifFps(cfg.gifFps);

        rngBottomY.value = cfg.bottomY;
        valBottomY.textContent = cfg.bottomY.toFixed(2);

        rngLeftX.value = cfg.leftX;
        valLeftX.textContent = cfg.leftX.toFixed(2);

        rngRightX.value = cfg.rightX;
        valRightX.textContent = cfg.rightX.toFixed(2);

        rngSize.value = cfg.size;
        valSize.textContent = cfg.size.toFixed(2);

        rngOrder.value = cfg.order;
        valOrder.textContent = String(cfg.order);

        facingRadios.forEach((r) => {
          r.checked = r.value === cfg.defaultFacing;
        });
      };

      const syncSnapshot = (snap) => {
        renderGifPreview(snap.gifInfo);
        syncSliders(snap.config);

        const leftPct = mapXToPercent(snap.config.leftX);
        const rightPct = mapXToPercent(snap.config.rightX);
        stageRange.style.left = `${leftPct}%`;
        stageRange.style.width = `${Math.max(2, rightPct - leftPct)}%`;

        const curPct = mapXToPercent(snap.currentX);
        stageSprite.style.left = `${curPct}%`;
        stageSpriteArrow.textContent = snap.direction === 'right' ? '→' : '←';

        if (snap.state === 'running') {
          patrolStateText.textContent = snap.direction === 'right' ? '向右爬行中 →' : '← 向左爬行中';
        } else if (snap.state === 'loaded') {
          patrolStateText.textContent = '已暂停';
        } else {
          patrolStateText.textContent = '未启动';
        }

        const ready = this.vts.isAuthenticated && Boolean(snap.gifInfo);
        btnStart.disabled = !ready || snap.state === 'running';
        btnStart.textContent = snap.state === 'loaded' ? '继续巡逻' : '加载并开始巡逻';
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

      facingRadios.forEach((radio) => {
        radio.addEventListener('change', () => {
          if (radio.checked) {
            this.updateConfig({ defaultFacing: radio.value });
          }
        });
      });

      btnStart.addEventListener('click', async () => {
        try {
          await this.startPatrol();
        } catch (err) {
          this.ctx.log('error', err.message);
        }
      });

      btnPause.addEventListener('click', async () => {
        await this.pausePatrol();
      });

      btnUnload.addEventListener('click', async () => {
        await this.unloadItem();
      });

      const bindSlider = (inputEl, valEl, key, isInt = false) => {
        inputEl.addEventListener('input', () => {
          const num = Number(inputEl.value);
          valEl.textContent = isInt ? String(Math.round(num)) : num.toFixed(2);
          this.updateConfig({ [key]: num });
        });
      };

      bindSlider(rngSpeed, valSpeed, 'speed');
      rngMoveFps.addEventListener('input', () => {
        const num = Math.round(Number(rngMoveFps.value));
        valMoveFps.textContent = `${num} FPS`;
        this.updateConfig({ moveFps: num });
      });
      rngGifFps.addEventListener('input', () => {
        const num = Math.round(Number(rngGifFps.value));
        valGifFps.textContent = formatGifFps(num);
        this.updateConfig({ gifFps: num });
      });
      bindSlider(rngBottomY, valBottomY, 'bottomY');
      bindSlider(rngLeftX, valLeftX, 'leftX');
      bindSlider(rngRightX, valRightX, 'rightX');
      bindSlider(rngSize, valSize, 'size');
      bindSlider(rngOrder, valOrder, 'order', true);

      btnResetCfg.addEventListener('click', () => {
        this.updateConfig({ ...DEFAULT_CONFIG });
        this.ctx.log('info', '已恢复默认巡逻参数');
      });

      // 立即按当前运行快照初始化界面
      syncSnapshot(this.getSnapshot());

      const unsubState = this.onStateChange((snap) => syncSnapshot(snap));
      const unsubVts = this.vts.on('status', () => syncSnapshot(this.getSnapshot()));

      return () => {
        unsubState();
        unsubVts();
        container.innerHTML = '';
      };
    }
  }

  NS.BottomCrawlController = BottomCrawlController;

  NS.registerPlugin({
    id: 'bottom-crawl',
    name: '底部爬行',
    version: '1.1.0',
    category: '场景道具',
    icon: '🐌',
    description:
      '上传自定义 GIF 角色在屏幕底部往返爬行，到达最左/最右端自动水平翻转转向，支持独立调节移动帧率与动作帧率。',
    requiredPermissions: ['LoadCustomImagesAsItems'],
    createController: (hubContext) => new BottomCrawlController(hubContext)
  });
})(window);
