# VTube Studio 开放 API 开发规则与控制中心接入规范

本项目遵循 **VTube Studio Public API (`VTubeStudioPublicAPI` v1.0)** 官方规范，并定义 **VTS 插件控制中心 (`VTSHub`)** 的统一插件归档与接入协议。

---

## 一、VTS Public API 核心约束

### 1. 连接与封包规范
- **通信协议**：WebSocket，默认地址 `ws://localhost:8001`（可在 VTS 设置中修改端口）。
- **前置开启**：必须在 VTube Studio 设置中开启 `Allow Plugin API access`（允许插件 API 访问）。
- **统一消息格式**：
  ```json
  {
    "apiName": "VTubeStudioPublicAPI",
    "apiVersion": "1.0",
    "requestID": "唯一请求ID",
    "messageType": "请求类型",
    "data": {}
  }
  ```

### 2. 鉴权与多插件共享权限规范
- **统一单连接认证**：由控制中心 `core/vts-client.js` 维护唯一 WebSocket 连接与授权 Token（`localStorage` 键 `vts_control_center_token_v1`），提供 128×128 PNG `pluginIcon`。
- **按需权限申请**：每次发送自定义图片或 GIF 前调用 `vts.ensurePermission('LoadCustomImagesAsItems')`。通过具名请求确认当前会话权限，并合并并发申请。若 `ItemLoadRequest` 返回错误 9，清除对应缓存，获准后仅重试一次。

### 3. GIF 道具加载、移动与动画控制规范
- **`ItemLoadRequest` (`customDataBase64`)**：
  - 原始文件体积 **< 5 MB**；宽高须在 **64×64 ~ 2048×2048 px** 之间；GIF 帧数 **1 ~ 1024 帧**，各帧尺寸一致。
  - `customDataBase64` 仅含纯 Base64 字符串（去掉 `data:image/gif;base64,` 前缀）。
  - `fileName` 仅允许英文字母、数字和连字符 `-`（加 `.gif` 后缀）。
- **`ItemMoveRequest`**：
  - 按真实时间差折返计算坐标，使用 `timeInSeconds: 0` 即时定位，避免异步过渡与低速 30 秒上限冲突；常规移动 `order` 传 `-1000`（不修改层级），防止设置弹窗打开或层级占用时拒绝移动。
  - 使用 `setFlip: true` 与 `flip: true/false` 实现水平镜像转向。
- **`ItemAnimationControlRequest`**：
  - `framerate` 范围 `0.1 ~ 120` FPS；无需更改的 `frame`、`brightness`、`opacity` 传 `-1`。
- **`ItemUnloadRequest`**：
  - 卸载、更换或急停时通过 `instanceIDs` 精准清理道具。

---

## 二、控制中心插件接入契约 (`window.VTSHub.registerPlugin`)

所有归档到 `plugins/<插件ID>/` 下的插件必须兼容 **`file://` 双击直接打开**（禁止使用 ES Module `import/export` 与本地 `fetch()`），采用标准 IIFE 注册：

```js
window.VTSHub.registerPlugin({
  id: 'your-plugin-id',
  name: '插件显示名称',
  version: '1.0.0',
  category: '插件分类',
  icon: '🧩',
  description: '一句话功能简介',
  requiredPermissions: ['LoadCustomImagesAsItems'],
  createController: (hubContext) => {
    // hubContext = { vts, log(level, msg), notifyStateChange(), storageKey(subKey) }
    return {
      getRuntimeSummary() {
        return {
          state: 'idle', // 'idle' | 'loaded' | 'running'
          statusText: '空闲',
          canQuickToggle: false,
          quickActionLabel: '启动'
        };
      },
      async quickToggle() {},
      async stop() {},
      exportPreset() { return '{}'; },
      importPreset(jsonText) {},
      mountUI(container) {
        // 挂载 DOM 并返回 cleanup() 解绑事件与订阅
        return () => { container.innerHTML = ''; };
      }
    };
  }
});
```
