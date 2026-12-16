// Dynamic parameterized Chinese -> English translation rules for runtime strings
const RULES = [
  // Counts & status pills
  [/^(\d[\d,]*)\s*条$/, '$1 items'],
  [/^已选\s*(\d[\d,]*)\s*条$/, '$1 selected'],
  [/^检测到\s*(\d[\d,]*)\s*条素材(?:路径|文件)缺失(?:（([^）]+)）)?$/, (_, n, note) => note ? `${n} missing asset files (${note.includes('盘符') ? 'drive or folder moved' : note})` : `${n} missing asset paths detected`],
  [/^检测到\s*(\d[\d,]*)\s*条素材路径丢失$/, '$1 missing asset paths detected'],
  [/^([A-Z0-9]+)\s*格式$/, '$1 Format'],
  [/^正在载入素材\s*([\d,]+)\s*\/\s*([\d,]+)[\u2026.]*$/, 'Loading assets $1 / $2…'],
  [/^评\s*(\d)\s*星（再点取消）$/, 'Rate $1★ (click again to clear)'],
  [/^评分\s*(.+?)\s*→\s*(\d)★$/, 'Rated $1 → $2★'],
  [/^修改备注\s*(.+)$/, 'Updated notes for $1'],
  // Import manager dynamic strings (flexible segment translation)
  [/^(?:目录\s*\d+|发现\s*\d+)(?:\s*·\s*.+)*$/, (m) => m
    .replace(/目录\s*(\d+)/g, 'Folders $1')
    .replace(/发现\s*(\d+)/g, 'Found $1')
    .replace(/新增\s*(\d+)/g, 'Added $1')
    .replace(/重复\s*(\d+)/g, 'Skipped $1')
    .replace(/元数据\s*(\d+)\/(\d+)/g, 'Meta $1/$2')
    .replace(/失败\s*(\d+)/g, 'Failed $1')
    .replace(/扫描:\s*/g, 'Scanning: ')
    .replace(/点击继续导入/g, 'Click to resume')],
  [/^目录\s*(\d+)$/, 'Folders $1'],
  [/^发现\s*(\d+)$/, 'Found $1'],
  [/^新增\s*(\d+)$/, 'Added $1'],
  [/^重复\s*(\d+)$/, 'Skipped $1'],
  [/^元数据\s*(\d+)\/(\d+)$/, 'Meta $1/$2'],
  [/^失败\s*(\d+)$/, 'Failed $1'],
  [/^扫描:\s*(.+)$/, 'Scanning: $1'],
  [/^开始导入\s*(\d+)\s*个路径[\u2026.]*$/, 'Starting import of $1 path(s)…'],
  [/^导入完成：新增\s*(\d[\d,]*)\s*条音频(.*)$/, (_, n, rest) => `Import complete: +${n} added${rest
    .replace(/，重新归类\s*(\d[\d,]*)\s*条/, ', $1 re-categorized')
    .replace(/（(\d[\d,]*)\s*条失败，可点圆环查看日志）/, ' ($1 failed — click orb for log)')}`],
  [/^全部\s*(\d[\d,]*)\s*条音频已在库中，已跳过重复$/, 'All $1 files already in library (skipped)'],
  [/^导入已取消（已保留\s*(\d[\d,]*)\s*条，可随时点「继续导入」续传剩余）$/, 'Import canceled (kept $1 items; click "Resume Import" anytime)'],
  [/^续传上次中断的任务（已入库\s*(\d[\d,]*)\s*条将自动跳过）$/, 'Resuming previous import ($1 already imported will be skipped)'],
  [/^扫描完成：共扫描\s*(\d[\d,]*)\s*个目录，发现\s*(\d[\d,]*)\s*个音频文件$/, 'Scan complete: $1 folder(s), $2 audio file(s) found'],
  [/^开始重试\s*(\d[\d,]*)\s*条失败音频$/, 'Retrying $1 failed item(s)'],
  [/^(任务已取消|导入完成)：新增\s*(\d+)(?:，重新归类\s*(\d+))?，跳过\s*(\d+)，元数据\s*(\d+)\/(\d+)，失败\s*(\d+)（耗时\s*([\d.]+)s）$/, (_, st, a, rb, sk, p, pt, fl, s) => `${st === '任务已取消' ? 'Import canceled' : 'Import finished'}: +${a}${rb ? `, re-cat ${rb}` : ''}, skipped ${sk}, meta ${p}/${pt}, failed ${fl} (${s}s)`],
  [/^失败:\s*(.+)$/, 'Failed: $1'],
  [/^异常:\s*(.+)$/, 'Error: $1'],
  [/^扫描跳过:\s*(.+)$/, 'Skipped: $1'],
  // A/B Compare dynamic strings
  [/^已开启双轨对比：A「(.+?)」⇄ B「(.+?)」（按 Tab 瞬切）$/, 'A/B Compare active: A "$1" ⇄ B "$2" (Tab to toggle)'],
  [/^已固定 A 轨「(.+?)」，请在列表中点击另一条素材载入 B 轨$/, 'Track A locked: "$1" — click another item to load Track B'],
  [/^已固定 A 轨「(.+?)」，点击任意其他素材即可载入 B 轨对比（按 Tab 瞬切）$/, 'Track A locked: "$1" — click any item for Track B (Tab to toggle)'],
  [/^已载入对比\s*([A-F])\s*轨：(.+)$/, 'Loaded Track $1: $2'],
  [/^已开启\s*(\d+)\s*轨对比（按 Tab 轮切独听）$/, 'Multi-Compare active with $1 tracks (Tab to cycle Solo)'],
  [/^多轨实时对比所选\s*(\d+)\s*条$/, 'Multi-Track Compare ($1 selected)'],
  [/^已固定 A 轨「(.+?)」，请在列表中点击其他素材加入对比（最多 6 轨）$/, 'Track A locked: "$1" — click items to add (up to 6 tracks)'],
  [/^已固定 A 轨「(.+?)」，点击其他素材加入对比（最多 6 轨，Tab 轮切）$/, 'Track A locked: "$1" — click items to add (up to 6, Tab cycles)'],
  [/^([A-F]):\s*正在生成波形[\u2026.]*$/, '$1: Generating waveform…'],
  [/^([A-F]):\s*等待选择素材$/, '$1: Waiting for audio'],
  [/^([▲▼◀▶])\s*收起窗帘$/, '$1 Collapse'],
  [/^淡入\s*([\d.]+(?:ms|s))\s*\/\s*淡出\s*([\d.]+(?:ms|s)).*$/, 'Fade In $1 / Out $2 (F fade-in · G fade-out)'],
  // Settings / DB / UCS / Updates / Sidecar / Relink
  [/^发现新版本\s*v([\d.]+)（当前\s*v([\d.]+)）→\s*点击「查看发布与版本进度」下载$/, 'Update available: v$1 (current v$2) → Click "View Releases"'],
  [/^当前已是最新版本\s*v([\d.]+)$/, 'You are on the latest version v$1'],
  [/^检查失败：(.+)$/, 'Update check failed: $1'],
  [/^引擎：SQLite WAL \+ FTS5\s*·\s*素材\s*([\d,]+)\s*条(?:\s*·\s*频谱指纹\s*([\d,]+)\s*条)?\s*·\s*体积\s*([\d.]+)\s*MB$/, (_, c, sp, mb) => `Engine: SQLite WAL + FTS5 · ${c} items${sp ? ` · ${sp} spectral` : ''} · ${mb} MB`],
  [/^当前表：(.+?)（v([\w.]+)\s*·\s*(\d+)\s*条官方 CatID）$/, (_, src, v, n) => `Active: ${src.includes('官方') ? 'UCS Official Bilingual' : src} (v${v} · ${n} CatIDs)`],
  [/^已从\s*(\d+)\s*个目录伴生清单恢复\s*(\d+)\s*条评分\/备注$/, 'Restored $2 ratings/notes from $1 folder sidecars'],
  [/^已写入\s*(\d+)\s*个目录的伴生清单（共\s*(\d+)\s*条评分\/备注）$/, 'Wrote sidecars to $1 folder(s) ($2 ratings/notes)'],
  [/^写入伴生清单失败：(.+)$/, 'Failed to write sidecars: $1'],
  [/^已同步技术筛选：(.+)$/, 'Tech filters synced: $1'],
  [/^已导入个性配置（(\d+)\s*项外观与规则设置）$/, 'Imported preferences ($1 settings applied)'],
  [/^已导出 JSON 备份（(\d+)\s*条）$/, 'Exported JSON backup ($1 items)'],
  [/^已导入自定义 UCS 表：(\d+)\s*条 CatID$/, 'Imported custom UCS table ($1 CatIDs)'],
  [/^已恢复内置 UCS v([\w.]+) 官方表（(\d+)\s*条）$/, 'Restored built-in UCS v$1 table ($2 CatIDs)'],
  [/^丢失音频\s*(\d+)\s*条\s*·\s*空分类\s*(\d+)\s*个\s*·\s*可清空分类\s*(\d+)\s*个$/, '$1 missing · $2 empty categories · $3 clearable categories'],
  [/^(\d+)\s*条素材，全部能找到文件$/, 'All $1 assets verified on disk'],
  [/^(\d+)\s*\/\s*(\d+)\s*条找不到文件，主要在：(.+)$/, '$1 / $2 files missing, mainly in: $3'],
  [/^已智能重定位\s*(\d+)\s*条(.*)$/, 'Smart-relinked $1 item(s)$2'],
  [/^智能重定位找回（(\d+)\s*\/\s*(\d+)\s*条）$/, 'Smart Relink ($1 / $2 missing)'],
  [/^重定位该库丢失素材\s*\((\d+)\)[\u2026.]*$/, 'Relink missing in library ($1)…'],
  [/^悬停\s*([\d.]+)\s*秒开始试听$/, 'Hover $1s to audition'],
  [/^变调\s*\/\s*变速：(.+?)（拖入 DAW 自动烘焙）$/, 'Varispeed: $1 (auto-baked on DAW drag)'],
  [/^正在独听\s*(.+?)\s*声道（单声道居中监听.*$/, 'Soloing $1 channel (mono center · drag pill directly to DAW)'],
  [/^已恢复全部\s*(.+?)\s*声道试听$/, 'Restored full $1 multi-channel playback'],
  [/^正在准备\s*(.+?)\s*单声道轨拖入 DAW[\u2026.]*$/, 'Preparing $1 mono track for DAW drag…'],
  [/^正在拆分全部\s*(\d+)\s*个单声道轨并拖入 DAW[\u2026.]*$/, 'Splitting all $1 mono tracks for DAW drag…'],
  [/^已无损拆分导出\s*(\d+)\s*条单声道 WAV（(.*?)）$/, 'Exported $1 lossless mono WAVs ($2)'],
  [/^缓存已清空（释放\s*(.+?)）$/, 'Cache cleared (freed $1)'],
  [/^(\d+)\s*核\s*·\s*([\d.]+)\s*GB RAM\s*·\s*(.+)$/, '$1 Cores · $2 GB RAM · $3'],
  [/^应用到已选\s*(\d+)\s*条（拖入 DAW 一并生效）$/, 'Apply to all $1 selected (baked together on DAW drag)'],
  [/^已为\s*(\d+)\s*条音频应用淡入淡出\s*\((.+?)\)，多选拖入 DAW 将一并烘焙$/, 'Applied fade ($2) to $1 items — baked together on DAW drag'],
  [/^已为\s*(\d+)\s*条音频设置曲线：(.+)$/, 'Set fade curve ($2) for $1 items'],
  [/^已清除\s*(\d+)\s*条音频的淡入淡出$/, 'Cleared fade on $1 items'],
  [/^(淡入|淡出|淡入淡出)曲线：(.+)$/, (_, side, c) => `${side === '淡入' ? 'Fade-In' : (side === '淡出' ? 'Fade-Out' : 'Fade')} curve: ${c}`],
  [/^删除 AI 生成文件 \((\d+)，可撤回\)$/, 'Delete $1 AI Generated Files (Undoable)'],
  [/^已安全删除\s*(\d+)\s*条 AI 生成文件（可按 Ctrl\+Z 撤回还原）$/, 'Safely deleted $1 AI generated file(s) (Ctrl+Z to undo)'],
  [/^已撤回恢复\s*(\d+)\s*条 AI 生成音效$/, 'Restored $1 AI generated file(s)'],
  [/^已刷新\s*([\d,]+)\s*条素材的离线 UCS 分类索引$/, 'Reindexed offline UCS tags for $1 assets'],
  [/^翻译成英文失败，已拦截生成以防白扣额度(.*)$/, 'English translation failed — generation blocked to protect credits$1'],
  [/^AI 认为当前候选中无高度匹配（(.+?)），已展示本地初筛$/, 'AI found no close matches ($1); showing local results']
];

export { RULES as EN_RULES_A };
