'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const INVOKE = new Set([
  'app:info',
  'app:get-lang',
  'app:set-lang',
  'app:open-repo',
  'app:check-update',
  'update:check',
  'update:get-config',
  'update:set-config',
  'update:download',
  'update:apply',
  'library:load',
  'library:load-meta',
  'library:load-chunk',
  'library:query-page',
  'library:query-paths',
  'library:sidebar-stats',
  'library:get-by-paths',
  'library:item-detail',
  'library:ai-candidates',
  'library:sample-catalog',
  'library:sample-items',
  'library:unindexed-spectral',
  'library:missing-items',
  'library:missing-paths-page',
  'library:sync-drives',
  'library:relink-prefix',
  'library:relink-from-roots',
  'library:relink-apply',
  'library:relink-cancel',
  'library:resolve-paths',
  'library:scope-items',
  'audio:diagnose-output',
  'audio:open-sound-settings',
  'library:unanalyzed-paths',
  'library:batch-op',
  'library:save',
  'library:save-delta',
  'library:fts-search',
  'db:stats',
  'db:vacuum',
  'db:reclaim-space',
  'db:export-json',
  'db:relink-paths',
  'dedupe:check-files',
  'dedupe:backfill-sigs',
  'dedupe:scan-library',
  'catalog:drives',
  'catalog:detect',
  'catalog:save',
  'catalog:load',
  'sidecar:read-dirs',
  'sidecar:write',
  'sidecar:export-batch',
  'basket:export',
  'ucs:table',
  'ucs:import-table',
  'ucs:reset-table',
  'spectral:extract',
  'spectral:put',
  'spectral:get',
  'spectral:search',
  'spectral:search-blend',
  'spectral:profile-match',
  'spectral:stats',
  'spectral:index-start',
  'spectral:index-cancel',
  'folder:diff-scan',
  'folder:watch-set',
  'folder:watch-list',
  'prefs:load-shared',
  'prefs:save-shared',
  'prefs:export-file',
  'prefs:import-file',
  'library:scan',
  // 文件夹拖进分类：扫成分类树（主文件夹 → 子文件夹）
  'library:scan-tree',
  'drag:inspect',
  'dialog:pick-files',
  'dialog:pick-folder',
  'audio:inspect',
  // 导入时批量读文件头（几毫秒）；波形峰值单独按需取，走工作线程
  'audio:probe',
  'audio:probe-batch',
  'audio:peaks',
  'audio:peaks-warm',
  'audio:peaks-put',
  'audio:window',
  'audio:tags',
  'audio:cues',
  'audio:spectrogram',
  'audio:trim',
  'audio:clip',
  'audio:save-wav',
  // 生成的底噪落到 <userData>\generated\ 里（数据目录可搬盘，所以由主进程决定位置）
  'synth:save',
  'synth:stage',
  'synth:open-folder',
  // 开着效果器时拖出去的版本，离线渲染好之后落到 cache\fx\ 里
  'audio:fx-wav',
  'audio:vst-temp-wav',
  'audio:bake-stream',
  'audio:save-converted',
  // 采样器渲染的版本，落到 cache\sampler\ 里
  'audio:sampler-wav',
  // 响度 / 峰值 / 频谱图（本地算，不用 ffmpeg）
  'audio:deep',
  // 找回丢失素材：批量探路径 + 把 UCS 字段写回 WAV
  'fs:exists',
  'audio:write-info',
  'audio:write-bwf-ixml',
  'subclips:counts',
  'subclips:list',
  'subclips:detect',
  'subclips:from-cues',
  'subclips:save',
  'subclips:update',
  'subclips:delete',
  'subclips:export-batch',
  // 批量工作流：复制到工程目录 / 按 UCS 改名 / 导出选片单
  'files:copy',
  'files:rename',
  'dialog:save-text',
  // 存储更换（搬 data\ 到别的盘）与清单备份
  'storage:info',
  'storage:migrate',
  'storage:reset',
  'backup:list',
  'backup:create',
  'backup:restore',
  'app:relaunch',
  'art:cover',
  'art:cover-batch',
  'file:exists',
  'shell:reveal',
  'shell:open',
  'cache:size',
  'cache:clear',
  'cache:prune',
  'window:theme',
  'window:set-icon',
  'window:get-icon',
  'window:pin',
  'window:pin-state',
  'window:curtain-set',
  'window:curtain-toggle',
  'window:curtain-state',
  'window:curtain-snap',
  'window:curtain-bar-drag-start',
  'window:curtain-bar-drag-move',
  'window:curtain-bar-drag-end',
  'import:scan-start',
  'import:scan-pause',
  'import:scan-cancel',
  'import:session-get',
  'import:session-save',
  'import:session-clear',
  'perf:get',
  'perf:set',
  'audio:channel-wav',
  'audio:split-channels',
  // Agent 检索：密钥存在主进程，渲染层只拿 hasKey
  'agent:config-load',
  'agent:config-save',
  'agent:profiles',
  'agent:profile-activate',
  'agent:profile-save',
  'agent:profile-delete',
  'agent:chat',
  'agent:chat-stream',
  'agent:test',
  'agent:roles-load',
  'agent:roles-save',
  'agent:cli-load',
  'agent:cli-save',
  'agent:balance',
  'codebuddy:status',
  'codebuddy:stop',
  'local-agents:scan',
  'local-agents:models',
  // 云端音频生成：同样只拿 hasKey / keyTail，密钥不出主进程
  'gen:profiles',
  'gen:profile-save',
  'gen:profile-activate',
  'gen:profile-delete',
  'gen:generate',
  'gen:balance',
  'records:lineage',
  'records:ancestry',
  'records:gen',
  'records:gen-clear',
  // 删掉生成出来的音频：挪进 <userData>\trash\，不是直接 unlink
  'gen:list',
  'gen:delete',
  'gen:restore',
  // 本机生成：桥接 SoundBox（127.0.0.1:17494），WAV 落到同一个 generated\
  'soundbox:status',
  'soundbox:models',
  'soundbox:runtime',
  'soundbox:runtime-install',
  'soundbox:model-download',
  'soundbox:model-job',
  'soundbox:launch',
  'soundbox:locate',
  'soundbox:generate',
  'soundbox:cancel',
  'soundbox:open-download',
  // 本机插件清单（只读）
  'plugins:scan',
  'vst:status',
  'vst:names',
  'vst:params',
  'vst:render',
  'vst:open-editor',
  'vst:close-editor',
  'vst:pin-editor',
  'vst:center-editor',
  'vst:live-cmd',
  'vst:live-snapshot',
  // 3.5.0 / 3.7.0 DAW & Wwise 深度联动（Wwise WAAPI / REAPER 真贴轨 / Pro Tools PTSL 25.6+ / 剪贴板）
  'daw:status',
  'daw:probe-all',
  'daw:wwise-status',
  'daw:wwise-import',
  'daw:copy-files',
  'daw:reaper-spot',
  'daw:pt-spot',
  'daw:deliver',
  'daw:hud-notify',
  'daw:quick-deliver',
  'daw:set-global-hotkey',
  'daw:undo-last',
  // 3.7.0 局域网隔空传音 & 本机开放共享仓库
  'lan:status',
  'lan:settings-save',
  'lan:peers',
  'lan:scan',
  'lan:probe-manual',
  'lan:trust-remove',
  'lan:repo-save',
  'lan:repo-add-targets',
  'lan:repo-local-browse',
  'lan:repo-remove-items',
  'lan:repo-delete',
  'lan:send',
  'lan:offer-respond',
  'lan:cancel-job',
  'lan:repo-auth',
  'lan:repo-browse',
  'lan:repo-peaks',
  'lan:repo-download',
  'lan:pick-folder',
  // Resolves only once the OS drag has ended, which is what tells the renderer
  // its own drag is over.
  'drag:start'
]);

const SEND = new Set([
  // 渲染层的「界面还活着」心跳，主进程用它判断窗口是不是卡住了
  'ui:alive',
  // 2.1.4 流式导入背压确认：渲染层吃下一批后再发下一批，彻底防止 10TB 大库 IPC 积压卡死
  'import:batch-ack'
]);

// 主进程推给渲染层的事件
const EVENTS = new Set([
  'app:lang-changed',
  'curtain:mode',
  'daw:global-deliver',
  'import:scan-progress',
  'import:scan-batch',
  'import:scan-done',
  'spectral:progress',
  'soundbox:progress',
  'folder:watch-event',
  'relink:progress',
  'update:progress',
  'agent:stream-chunk',
  'vst:hotkey',
  'vst:live-ready',
  'vst:live-pcm',
  'vst:live-ended',
  'lan:status-changed',
  'lan:peers-changed',
  'lan:incoming-offer',
  'lan:transfer-progress',
  'lan:receive-complete',
  'lan:history-changed'
]);

contextBridge.exposeInMainWorld('sb', {
  invoke(channel, ...args) {
    if (!INVOKE.has(channel)) return Promise.reject(new Error('blocked channel: ' + channel));
    return ipcRenderer.invoke(channel, ...args);
  },
  send(channel, ...args) {
    if (!SEND.has(channel)) return;
    ipcRenderer.send(channel, ...args);
  },
  /**
   * 订阅主进程发来的事件，返回取消订阅的函数。
   * 只认白名单里的通道，避免把整个 ipcRenderer 暴露给页面。
   */
  on(channel, cb) {
    if (!EVENTS.has(channel) || typeof cb !== 'function') return () => {};
    const handler = (_event, data) => {
      try { cb(data); } catch (err) { console.error('sb.on handler failed', err); }
    };
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  /**
   * Electron removed File.path; this is the supported replacement for turning
   * a dropped File into a real filesystem path.
   */
  getPathForFile(file) {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  }
});
