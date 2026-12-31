/**
 * 备份包导入/体检与全局清理（清空全部数据、代理设置）。
 * 从 actions.ts 拆出；外部调用方仍经由 actions.ts 门面导入。
 *
 * 备份导入与 WebDAV 备份/同步共用同一条解析校验管线（parseSyncBundleDetailed + applyBundle），
 * 不再维护第二套字段映射（旧 bundleToRaws）：同一份导出包无论从哪个入口进入，
 * 字段上限/形状校验/rating 归一/SSRF url 收敛/哈希重算完全一致。
 * 语义显式区分：
 *   - ImportDialog 备份包还原：合并式（按包内 id 更新/新增，本地其余条目保留；包内版本历史与项目一并还原，本地其他版本保留）
 *   - WebDAV 备份恢复（restoreBackup）：整库还原（authoritative）
 */
import { db, SEED_DONE_SETTING_KEY, setSetting } from './db.ts'
import type { Prompt, PromptVersion, SyncBundle } from './types.ts'
import { canonicalEqual } from './canon.ts'
import { applyBundle, invalidateWebdavConfigCache } from './sync.ts'
import { parseBackupSmart } from './worker-client.ts'
import { publishPromptsChanged } from './prompts-broadcast.ts'
import { vaultClear } from './secret-vault.ts'
import { clearLlmSessionKey } from './llm-key-session.ts'
import { clearAssetStore } from './assets.ts'
import { setAllowPrivate } from './http.ts'
import { engine } from './search.ts'
import { setAllPrompts, toast } from './uibridge.ts'
import { getLang, translate } from './i18n.ts'
import type { ImportResult } from './import-actions.ts'
import type { ProxyMode } from './importers.ts'

/* ---------------- 备份包（统一管线） ---------------- */

/** 解析统一走 worker-client.ts 的 parseBackupSmart：主线程与 Worker 共用 worker-tasks.ts 的 parseBackupText */
interface BackupImportResult extends ImportResult {
  versions: number
  projects: number
}

/** 预览统计：按包内 id 与本地当前记录比对（与导入写库语义一致） */
async function summarizeBackup(bundle: SyncBundle, versions?: PromptVersion[]): Promise<BackupImportResult> {
  const existing = await db.prompts.bulkGet(bundle.prompts.map((p) => p.id))
  const byId = new Map<string, Prompt>()
  bundle.prompts.forEach((p, i) => {
    const hit = existing[i]
    if (hit) byId.set(p.id, hit)
  })
  let added = 0
  let updated = 0
  let skipped = 0
  let revived = 0
  const ids: string[] = []
  for (const p of bundle.prompts) {
    const prev = byId.get(p.id)
    if (!prev) {
      added++
      ids.push(p.id)
      continue
    }
    // 与 applyBundle backupMerge 一致：本地 updatedAt 严格较新时不覆盖，计入 skipped（PM-02）
    const localNewer = (prev.updatedAt ?? prev.createdAt ?? 0) > (p.updatedAt ?? p.createdAt ?? 0)
    if (canonicalEqual(prev, p) || localNewer) {
      skipped++
      continue
    }
    updated++
    if ((prev.status === 'trashed' || prev.status === 'archived') && p.status === 'active') revived++
  }
  return {
    added,
    updated,
    skipped,
    conflicted: 0,
    revived,
    ids,
    versions: versions?.length ?? 0,
    projects: bundle.projects?.length ?? 0,
  }
}

/**
 * 备份包体检：不落库，仅按统一解析管线校验并统计「新增/更新/跳过/复活」与版本/项目数量。
 */
export async function previewBundle(json: string): Promise<BackupImportResult> {
  // 大备份（≥256 KiB）在 Worker 内完成 JSON.parse 与字段级校验，避免主线程长任务（DEV-14）
  const { bundle, versions } = await parseBackupSmart(json)
  return summarizeBackup(bundle, versions)
}

/**
 * 备份包合并还原：按包内 id 合并（新 id 新增、同 id 覆盖、未变化跳过），
 * 本地其余条目保留；包内版本历史与视频项目一并还原（版本按合并写入，不清空本地其他条目的历史）。
 */
export async function importBundle(json: string): Promise<BackupImportResult> {
  const { bundle, versions } = await parseBackupSmart(json)
  const stats = await summarizeBackup(bundle, versions)
  // 备份合并还原走 backupMerge：本地较新不覆盖、恢复行清本地墓碑并防旧墓碑二次删除（PM-02）
  await applyBundle(bundle, 0, false, versions, { mergeVersions: true, backupMerge: true })
  const lang = getLang()
  toast(
    translate(lang, 'domain.toast.importDone', {
      added: stats.added,
      updated: stats.updated,
      skipped: stats.skipped,
    }) +
      (stats.revived ? translate(lang, 'domain.toast.importDoneRevived', { count: stats.revived }) : '') +
      (stats.versions ? translate(lang, 'domain.toast.importDoneVersions', { count: stats.versions }) : '') +
      (stats.projects ? translate(lang, 'domain.toast.importDoneProjects', { count: stats.projects }) : ''),
  )
  return stats
}

export async function clearAllData(vaultDeps?: { useVault: boolean; clearVault: () => Promise<void> }): Promise<void> {
  // LR-24：桌面凭据库清理放在本地表清空之前。默认走 vaultClear（非 vault 环境内部直接返回不抛错）；
  // 原生确认被拒或凭据清理失败时直接抛出中止，绝不出现「本地库已清空但凭据仍在」或半清空。
  if (!vaultDeps || vaultDeps.useVault) {
    await (vaultDeps ? vaultDeps.clearVault() : vaultClear())
  }
  // 全部表清空放进单个事务：中途失败（配额/权限）整体回滚，不会留下半清空的库
  await db.transaction(
    'rw',
    [
      db.prompts,
      db.groups,
      db.tags,
      db.sources,
      db.versions,
      db.tombstones,
      // Studio 项目与分镜资产：清空数据必须一并清掉，否则会留下指向不存在条目的孤儿项目
      db.projects,
      db.shots,
      db.assets,
      db.runs,
      db.projectVersions,
      db.plans,
      // settings 里存着 WebDAV 密码（webdav:config）等配置——
      // 「清空全部数据」必须连凭据一起清掉，否则用户以为已抹除、密码还留在库里
      db.settings,
    ],
    async () => {
      await db.prompts.clear()
      await db.groups.clear()
      await db.tags.clear()
      await db.sources.clear()
      await db.versions.clear()
      await db.tombstones.clear()
      await db.projects.clear()
      await db.shots.clear()
      await db.assets.clear()
      await db.runs.clear()
      await db.projectVersions.clear()
      await db.plans.clear()
      await db.settings.clear()
      // PM-10：清空数据保留「用户已主动清空」持久标记，防止重启/下次进入自动重播示例数据
      await db.settings.put({ key: SEED_DONE_SETTING_KEY, value: true })
    },
  )
  // 资产文件在 OPFS：只清表会留下无引用的媒体，必须在事务提交后删除
  await clearAssetStore()
  // 安全凭据库已在事务前清空（见函数开头 LR-24 顺序保证）
  // 同步模块缓存的凭据/配置也要失效，否则清空后仍能用旧凭据同步
  invalidateWebdavConfigCache()
  // 浏览器/非 Windows 桌面：LLM API Key 只存在会话内存，也要一并清除
  clearLlmSessionKey()
  engine.setAll([])
  setAllPrompts([])
  // Table.clear() 不逐行触发 deleting 钩子：显式通知其它标签同步清空 store.prompts 与搜索索引
  publishPromptsChanged()
}

export async function setProxy(mode: ProxyMode) {
  await setSetting('proxy', mode)
}

/** 持久化「允许访问内网」开关并同步到网络层（WebDAV 面板唯一写入口） */
export async function saveNetAllowPrivate(allow: boolean) {
  await setSetting('net:allowPrivate', allow)
  setAllowPrivate(allow)
}
