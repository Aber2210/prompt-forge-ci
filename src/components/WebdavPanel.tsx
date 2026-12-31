import { useCallback, useEffect, useState } from 'react'
import { AlertCircle, Cloud, CloudOff, Eraser, Loader2 } from 'lucide-react'
import type { DavEntry, WebdavConfig } from '../lib/types.ts'
import { cn, relativeTime } from '../lib/utils.ts'
import {
  autoSyncOnStart,
  clearWebdavCredentials,
  getWebdavConfig,
  listBackups,
  loadConflicts,
  restoreBackup,
  saveWebdavConfig,
  startAutoSync,
  syncNow,
  testWebdavDraft,
  UNSIGNED_RESTORE_CONFIRM,
  type SyncConflict,
} from '../lib/sync.ts'
import { DATA_FILE, WebdavError, exists, hasPlainHttpWebdavTransport } from '../lib/webdav.ts'
import { resolveSyncConflict, saveNetAllowPrivate, type ConflictChoice } from '../lib/actions.ts'
import { getSetting } from '../lib/db.ts'
import { HAS_NATIVE_HTTP } from '../lib/http.ts'
import { HAS_SECRET_VAULT } from '../lib/secret-vault.ts'
import { takeOpenFailure, takeSealFailure } from '../lib/secrets.ts'
import { Button, useConfirm } from './ui.tsx'
import { useUI } from '../store.ts'
import { WebdavConflictList } from './webdav/WebdavConflictList.tsx'
import { WebdavConnectionForm } from './webdav/WebdavConnectionForm.tsx'
import { WebdavSyncSection } from './webdav/WebdavSyncSection.tsx'
import { useI18n } from '../hooks/useI18n.ts'

type DraftConfig = WebdavConfig & {
  clearPassword?: boolean
  clearHeaders?: boolean
  clearPassphrase?: boolean
}

export function WebdavPanel() {
  const toast = useUI((s) => s.toast)
  const sync = useUI((s) => s.sync)
  const { confirm, node: dialogNode } = useConfirm()
  const { t } = useI18n()

  const [cfg, setCfg] = useState<DraftConfig | null>(null)
  const [testing, setTesting] = useState(false)
  const [busy, setBusy] = useState<'' | 'bi' | 'push' | 'pull'>('')
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null)
  const [remote, setRemote] = useState<DavEntry | null>(null)
  const [backups, setBackups] = useState<DavEntry[]>([])
  const [loadingBackups, setLoadingBackups] = useState(false)
  const [allowPrivate, setAllowPrivateState] = useState(false)
  const [conflicts, setConflicts] = useState<SyncConflict[]>([])
  const [openConflict, setOpenConflict] = useState<string | null>(null)
  const [credWarn, setCredWarn] = useState(false)

  // 逐条改判：写库（keepLocal 不写）后从面板消失；同时清除留档，避免刷新后冲突角标复活
  const resolve = async (cf: SyncConflict, choice: ConflictChoice) => {
    await resolveSyncConflict(cf, choice)
    // PM-16：以持久层留档为准回写列表（未执行写库的改判留档仍在），并同步顶栏 conflictCount 角标
    const next = await loadConflicts()
    setConflicts(next)
    useUI.getState().setConflictCount(next.length)
    if (openConflict === cf.id) setOpenConflict(null)
  }

  const load = useCallback(async () => {
    const c = await getWebdavConfig()
    setCfg(c)
    // 凭据解密失败（多为 data/ 目录被拷到其他设备）：提示重新输入，只报一次
    if (takeOpenFailure()) setCredWarn(true)
    // DPAPI 加密异常降级明文（非 Windows 桌面/系统库问题）：提示凭据未加密保存，只报一次
    if (takeSealFailure()) setCredWarn(true)
    return c
  }, [])

  // 内网目标开关（M-2）：本地读取一次，改动即写回并同步到网络层
  useEffect(() => {
    void getSetting<boolean>('net:allowPrivate', false).then((v) => setAllowPrivateState(v === true))
  }, [])

  const toggleAllowPrivate = (v: boolean) => {
    setAllowPrivateState(v)
    void saveNetAllowPrivate(v)
  }

  const refreshRemote = useCallback(async (c: WebdavConfig) => {
    if (!c.url) return
    try {
      setRemote(await exists(c, DATA_FILE))
    } catch {
      setRemote(null)
    }
  }, [])

  const refreshBackups = useCallback(async (c: WebdavConfig) => {
    if (!c.url) return
    setLoadingBackups(true)
    try {
      setBackups(await listBackups(c))
    } catch {
      setBackups([])
    } finally {
      setLoadingBackups(false)
    }
  }, [])

  useEffect(() => {
    void (async () => {
      const c = await load()
      await refreshRemote(c)
      void refreshBackups(c)
    })()
    // PM-16：面板挂载即读 settings 中的落盘冲突留档（不只显示当次会话同步返回的 conflictItems），
    // 重开面板不再误显示空列表，同时让顶栏角标与留档实际条数一致。
    let alive = true
    void loadConflicts()
      .then((list) => {
        if (!alive) return
        setConflicts(list)
        useUI.getState().setConflictCount(list.length)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [load, refreshRemote, refreshBackups])

  if (!cfg) return <div className="py-6 text-center text-[13px] text-fg-subtle">{t('common.loading')}</div>

  const set = <K extends keyof WebdavConfig>(k: K, v: WebdavConfig[K]) => setCfg({ ...cfg, [k]: v })

  // 标记清除字段（保存时删除对应 vault 条目；浏览器端清空落盘值）
  const clearCredential = (field: 'password' | 'headers' | 'passphrase') => {
    setCfg(
      field === 'password'
        ? { ...cfg, password: '', hasPassword: false, clearPassword: true }
        : field === 'headers'
          ? { ...cfg, headers: '', hasHeaders: false, clearHeaders: true }
          : { ...cfg, passphrase: '', hasPassphrase: false, clearPassphrase: true },
    )
  }

  // 非环回 http:// 明文传输：账号密码以 Basic Auth 明文过网，保存/测试前二次确认
  const isPlainHttp = hasPlainHttpWebdavTransport(cfg)

  const doSave = async () => {
    try {
      const next = await saveWebdavConfig(cfg)
      setCfg(next)
      toast(t('webdav.toast.saved'))
      await refreshRemote(next)
      startAutoSync()
      if (next.auto) void autoSyncOnStart()
    } catch (e) {
      toast((e as Error).message || t('common.saveFailed'), 'error')
    }
  }

  const save = () => {
    if (isPlainHttp) {
      confirm(t('webdav.confirm.plainHttpSave'), () => void doSave())
      return
    }
    void doSave()
  }

  const doTest = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      // 测试连接不持久化草稿配置、不删除已存 vault 凭据（新草稿凭据走临时 vault 引用测试后清理，F-30）
      const r = await testWebdavDraft(cfg)
      setTestResult({ ok: true, msg: t('webdav.test.ok', { dir: r.dir, entries: r.entries }) })
    } catch (e) {
      setTestResult({ ok: false, msg: (e as Error).message })
    } finally {
      setTesting(false)
    }
  }

  const test = () => {
    if (isPlainHttp) {
      confirm(t('webdav.confirm.plainHttpTest'), () => void doTest())
      return
    }
    void doTest()
  }

  const run = (dir: 'bi' | 'push' | 'pull') => {
    const go = async () => {
      setBusy(dir)
      setConflicts([])
      setOpenConflict(null)
      try {
        const c = await saveWebdavConfig(cfg)
        await syncNow(dir === 'bi' ? 'bidirectional' : dir === 'push' ? 'push' : 'pull')
        // PM-16：同步结束后统一以落盘留档为准刷新列表并同步顶栏角标，不回退成当次 ≤20 条明细或空列表
        const nextConflicts = await loadConflicts()
        setConflicts(nextConflicts)
        useUI.getState().setConflictCount(nextConflicts.length)
        await refreshRemote(c)
        await refreshBackups(c)
        toast(t('webdav.toast.syncDone'))
      } catch (e) {
        toast(t('common.syncFailed', { msg: (e as WebdavError).message }), 'error')
      } finally {
        setBusy('')
      }
    }
    // 覆盖类操作先确认，确认后走同一执行体；非环回 http 明文传输在任一同步前也需二次确认
    const proceed = () => {
      if (dir === 'push') confirm(t('webdav.confirm.push'), () => void go())
      else if (dir === 'pull') confirm(t('webdav.confirm.pull'), () => void go())
      else void go()
    }
    if (isPlainHttp) {
      confirm(t('webdav.confirm.plainHttpSync'), proceed)
      return
    }
    proceed()
  }

  // 清除已保存的 WebDAV 密码、自定义请求头与同步口令（M-5：共享电脑 / 交接设备前的手动清理入口）
  const clearCreds = () => {
    confirm(t('webdav.confirm.clearCreds'), () => {
      void clearWebdavCredentials()
        .then((next) => {
          setCfg(next)
          toast(t('webdav.toast.credsCleared'))
        })
        .catch((e: Error) => toast(e.message || t('webdav.toast.clearFailed'), 'error'))
    })
  }

  // 备份恢复：覆盖本地数据前先确认；未签名备份需再次确认后跳过验签
  const restore = (b: DavEntry) => {
    confirm(t('webdav.confirm.restore', { name: b.displayName }), () => {
      void restoreBackup(cfg, b.displayName)
        .then(() => toast(t('webdav.toast.restored')))
        .catch((e: Error) => {
          if ((e as { code?: string }).code !== 'UNSIGNED_BUNDLE') {
            toast(e.message, 'error')
            return
          }
          confirm(t('webdav.confirm.unsigned', { name: b.displayName }), () => {
            void restoreBackup(cfg, b.displayName, {
              allowUnsigned: true,
              confirm: UNSIGNED_RESTORE_CONFIRM,
            })
              .then(() => toast(t('webdav.toast.restoredUnsigned')))
              .catch((e2: Error) => toast(e2.message, 'error'))
          })
        })
    })
  }

  const statusColor =
    sync.status === 'ok'
      ? 'text-ok'
      : sync.status === 'error'
        ? 'text-danger'
        : sync.status === 'syncing'
          ? 'text-warn'
          : 'text-fg-subtle'
  const statusIcon =
    sync.status === 'syncing' ? (
      <Loader2 size={14} className="animate-spin" />
    ) : sync.status === 'error' ? (
      <CloudOff size={14} />
    ) : sync.status === 'ok' ? (
      <Cloud size={14} />
    ) : (
      <Cloud size={14} />
    )

  return (
    <div className="space-y-4">
      {/* 状态条 */}
      <div
        className={cn(
          'flex items-center gap-2 rounded-xl border p-3',
          sync.status === 'error' ? 'border-danger/40 bg-danger/5' : 'border-border bg-surface-2',
        )}
      >
        <span className={statusColor}>{statusIcon}</span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium">
            {sync.status === 'idle'
              ? t('webdav.status.idle')
              : sync.status === 'syncing'
                ? t('webdav.status.syncing')
                : sync.status === 'ok'
                  ? t('webdav.status.ok')
                  : t('webdav.status.error')}
            {remote && (
              <span className="ml-2 font-normal text-fg-subtle">
                {t('webdav.remoteInfo', {
                  size: Math.round(remote.size / 1024),
                  time: remote.lastModified ? relativeTime(remote.lastModified) : '—',
                })}
              </span>
            )}
          </div>
          {sync.message && (
            <div className={cn('truncate text-[11.5px]', sync.status === 'error' ? 'text-danger' : 'text-fg-muted')}>
              {sync.message}
            </div>
          )}
        </div>
        {sync.lastSyncAt > 0 && (
          <span className="shrink-0 text-[11px] text-fg-subtle">{relativeTime(sync.lastSyncAt)}</span>
        )}
      </div>

      <WebdavConflictList
        conflicts={conflicts}
        openConflict={openConflict}
        onToggle={(id) => setOpenConflict(openConflict === id ? null : id)}
        onResolve={resolve}
      />

      <WebdavConnectionForm
        cfg={cfg}
        onChange={set}
        allowPrivate={allowPrivate}
        onToggleAllowPrivate={toggleAllowPrivate}
        onClearCredential={clearCredential}
      />

      <WebdavSyncSection
        hasUrl={!!cfg.url}
        busy={busy}
        testing={testing}
        testResult={testResult}
        backups={backups}
        loadingBackups={loadingBackups}
        onSave={save}
        onTest={test}
        onRun={run}
        onRefreshBackups={() => void refreshBackups(cfg)}
        onRestoreBackup={restore}
      />

      {credWarn && (
        <div className="flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/5 p-2.5 text-[11.5px] leading-relaxed">
          <AlertCircle size={14} className="mt-0.5 shrink-0 text-warn" />
          <div>{t('webdav.credWarn')}</div>
        </div>
      )}

      <div className="flex items-start gap-2 rounded-lg bg-surface-2 p-2.5 text-[11.5px] leading-relaxed text-fg-muted">
        <AlertCircle size={14} className="mt-0.5 shrink-0" />
        <div className="flex-1">
          {HAS_SECRET_VAULT ? (
            <>
              {t('webdav.credNote.dpapiPrefix')}
              <b>{t('webdav.credNote.dpapiBold')}</b>
              {t('webdav.credNote.dpapiAfter')}
              <b>{t('webdav.credNote.appPasswordBold')}</b>
              {t('webdav.credNote.appPasswordTailVault')}
            </>
          ) : HAS_NATIVE_HTTP ? (
            <>
              {t('webdav.credNote.dpapiPrefixNative')}
              <b>{t('webdav.credNote.dpapiBold')}</b>
              {t('webdav.credNote.dpapiAfterNative')}
              <b>{t('webdav.credNote.appPasswordBold')}</b>
              {t('webdav.credNote.appPasswordTail')}
            </>
          ) : (
            <>
              {t('webdav.credNote.browserBefore')}
              <b>{t('webdav.credNote.plaintextBold')}</b>
              {t('webdav.credNote.browserAfter')}
              <b>{t('webdav.credNote.appPasswordBold')}</b>
              {t('webdav.credNote.appPasswordTail')}
            </>
          )}
          <div className="mt-1.5">
            <Button size="xs" variant="outline" onClick={clearCreds}>
              <Eraser size={11} /> {t('webdav.creds.clear')}
            </Button>
          </div>
          <div className="mt-1.5">
            {t('webdav.merge.beforeDifferent')}
            <b>{t('webdav.merge.different')}</b>
            {t('webdav.merge.betweenDifferentAndNewer')}
            <b>{t('webdav.merge.newer')}</b>
            {t('webdav.merge.betweenNewerAndNot')}
            <b>{t('webdav.merge.not')}</b>
            {t('webdav.merge.afterNot')}
          </div>
        </div>
      </div>
      {dialogNode}
    </div>
  )
}
