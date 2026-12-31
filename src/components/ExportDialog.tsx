import { useEffect, useMemo, useState } from 'react'
import { Download, Loader2 } from 'lucide-react'
import type { Group, ProjectBundle, Prompt, Source } from '../lib/types.ts'
import { downloadFile, buildGroupPathMap } from '../lib/utils.ts'
import { toCsv, toJsonBundleAsync, toMarkdown, exportPreview, CSV_COLUMNS, CSV_DEFAULT_COLS } from '../lib/exporters.ts'
import { encryptBundleJson } from '../lib/bundle-crypto.ts'
import { buildProjectBundles } from '../lib/project-bundles.ts'

import { Button, Checkbox, Input, Label, Modal, Select } from './ui.tsx'
import { useUI } from '../store.ts'
import { useI18n } from '../hooks/useI18n.ts'

import { db } from '../lib/db.ts'

// 设置页的两个重面板只在切到对应标签时加载，避免拖进首屏主包

export function ExportDialog({
  open,
  onClose,
  scoped,
  all,
  groups,
  sources,
  scopeLabel,
  selected,
}: {
  open: boolean
  onClose: () => void
  scoped: Prompt[]
  all: Prompt[]
  groups: Group[]
  sources: Source[]
  scopeLabel: string
  /** 已选中的条目（多选模式下可导出选中项） */
  selected?: Prompt[]
}) {
  // 默认「全部」：导出常被当成备份入口，默认只导当前筛选会静默漏数据。
  // 每次打开重置为全部，避免上一次的筛选选择被沿用成一次不完整的备份。
  const [scope, setScope] = useState<'filtered' | 'all' | 'selected'>('all')
  // 仅 JSON 备份包使用的可选加密口令（留空 = 明文导出）；只存在内存中，不落盘
  const [passphrase, setPassphrase] = useState('')
  const [encrypting, setEncrypting] = useState(false)
  // 每次打开都回到「全部」并清空口令，避免上一次的筛选选择/口令被沿用
  useEffect(() => {
    if (open) {
      setScope('all')
      setPassphrase('')
      setEncrypting(false)
    }
  }, [open])
  const [fmt, setFmt] = useState<'json' | 'csv' | 'markdown'>('json')
  // 默认含版本历史：JSON 完整备份默认保护版本（用户可取消勾选减小体积），N96 G0-SCOPE 收敛
  const [withVersions, setWithVersions] = useState(true)
  const [csvCols, setCsvCols] = useState<Set<string>>(new Set(CSV_DEFAULT_COLS))
  const toggleCsvCol = (key: string) =>
    setCsvCols((prev) => {
      const n = new Set(prev)
      if (n.has(key)) n.delete(key)
      else n.add(key)
      return n
    })
  const [mdFm, setMdFm] = useState(false)
  const toast = useUI((s) => s.toast)
  const { t } = useI18n()

  const selCount = selected?.length ?? 0
  const list = scope === 'all' ? all : scope === 'selected' ? (selected ?? []) : scoped
  const groupPaths = useMemo(() => buildGroupPathMap(groups), [groups])
  const groupName = (id: string | null) => (id ? (groupPaths.get(id) ?? '') : '')

  // 预览样本（前 3 条）随选项即时重算，计算量与列表规模无关
  const previewText = exportPreview(fmt, list, groupName, {
    cols: CSV_COLUMNS.filter((c) => csvCols.has(c.key)).map((c) => c.key),
    frontmatter: mdFm,
    groups,
    sources,
  })

  const doExport = async () => {
    if (encrypting) return
    if (!list.length) {
      toast(t('export.toast.empty'), 'error')
      return
    }
    if (fmt === 'csv' && csvCols.size === 0) {
      toast(t('export.toast.noColumns'), 'error')
      return
    }
    const stamp = new Date().toISOString().slice(0, 10)
    const encryptJson = fmt === 'json' && !!passphrase.trim()
    if (fmt === 'json') {
      // 勾选时才读版本表：不勾选就是纯内存导出，不产生额外 IO
      const versions = withVersions ? await db.versions.toArray() : undefined
      // 全量导出时带上视频项目（v3）；筛选导出不夹带无关项目
      let bundles: ProjectBundle[] | undefined
      if (scope === 'all') {
        const [projects, shots] = await Promise.all([db.projects.toArray(), db.shots.toArray()])
        bundles = buildProjectBundles(projects, shots)
      }
      const plain = await toJsonBundleAsync(list, groups, sources, versions, bundles)
      if (encryptJson) {
        setEncrypting(true)
        try {
          const encrypted = await encryptBundleJson(plain, passphrase)
          downloadFile(`prompt-forge-${stamp}.json`, encrypted)
        } catch (e) {
          toast(t('export.toast.encryptFailed', { msg: (e as Error).message }), 'error')
          return
        } finally {
          setEncrypting(false)
        }
      } else {
        downloadFile(`prompt-forge-${stamp}.json`, plain)
      }
    }
    if (fmt === 'csv') {
      // 按 CSV_COLUMNS 目录序取勾选列，导出形状不受勾选先后影响
      const cols = CSV_COLUMNS.filter((c) => csvCols.has(c.key)).map((c) => c.key)
      downloadFile(`prompt-forge-${stamp}.csv`, toCsv(list, groupName, cols), 'text/csv')
    }
    if (fmt === 'markdown')
      downloadFile(`prompt-forge-${stamp}.md`, toMarkdown(list, groupName, { frontmatter: mdFm }), 'text/markdown')
    toast(
      encryptJson
        ? t('export.toast.doneEncrypted', { count: list.length })
        : t('export.toast.done', { count: list.length }),
    )
    onClose()
  }

  return (
    <Modal
      open={open}
      onClose={encrypting ? () => {} : onClose}
      title={t('topbar.export')}
      width="max-w-md"
      footer={
        <>
          <Button variant="ghost" disabled={encrypting} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" disabled={encrypting} onClick={() => void doExport()}>
            {encrypting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
            {encrypting ? t('export.btn.encrypting') : t('topbar.export')}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div>
          <Label htmlFor="export-scope-select">{t('export.scope')}</Label>
          <Select
            id="export-scope-select"
            value={scope}
            onChange={(e) => setScope(e.target.value as 'filtered' | 'all' | 'selected')}
            className="w-full"
          >
            {selCount > 0 && <option value="selected">{t('export.scope.selected', { count: selCount })}</option>}
            <option value="filtered">{t('export.scope.filtered', { count: scoped.length, label: scopeLabel })}</option>
            <option value="all">{t('export.scope.all', { count: all.length })}</option>
          </Select>
          {fmt === 'json' && scope !== 'all' && (
            <div className="mt-1.5 text-[11px] leading-relaxed text-warn">
              {t('export.scope.warn', { scoped: scoped.length, total: all.length })}
            </div>
          )}
        </div>
        <div>
          <Label htmlFor="export-format-select">{t('common.format')}</Label>
          <Select
            id="export-format-select"
            value={fmt}
            onChange={(e) => setFmt(e.target.value as 'json' | 'csv' | 'markdown')}
            className="w-full"
          >
            <option value="json">{t('export.format.json')}</option>
            <option value="csv">{t('export.format.csv')}</option>
            <option value="markdown">{t('export.format.markdown')}</option>
          </Select>
          {(fmt === 'csv' || fmt === 'markdown') && (
            <div
              role="note"
              className="mt-1.5 rounded-md border border-warn/40 bg-warn/10 p-2 text-[11.5px] leading-relaxed text-fg-muted"
            >
              {t(fmt === 'csv' ? 'export.csvLossyHint' : 'export.mdLossyHint')}
            </div>
          )}
          {fmt === 'json' && (
            <label className="mt-1.5 flex items-start gap-2 text-[12px] text-fg-muted">
              <Checkbox checked={withVersions} onChange={setWithVersions} />
              <span>
                {t('export.withVersions')}
                <span className="mt-0.5 block text-[11px] leading-relaxed text-fg-subtle">
                  {t('export.withVersionsHint')}
                </span>
              </span>
            </label>
          )}
          {fmt === 'json' && (
            <div className="mt-2">
              <Label htmlFor="export-passphrase-input">{t('export.passphrase')}</Label>
              <Input
                id="export-passphrase-input"
                type="password"
                aria-label={t('export.passphrase')}
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                placeholder={t('export.passphrasePlaceholder')}
                autoComplete="off"
                disabled={encrypting}
              />
              <div className="mt-1.5 text-[11px] leading-relaxed text-fg-subtle">{t('export.passphraseHint')}</div>
            </div>
          )}
        </div>
        {fmt === 'csv' && (
          <div>
            <div className="flex items-center justify-between">
              <Label>{t('export.columns', { selected: csvCols.size, total: CSV_COLUMNS.length })}</Label>
              <div className="flex gap-2 text-[11px] text-fg-muted">
                <button
                  type="button"
                  className="hover:text-fg"
                  onClick={() => setCsvCols(new Set(CSV_COLUMNS.map((c) => c.key)))}
                >
                  {t('export.selectAll')}
                </button>
                <button type="button" className="hover:text-fg" onClick={() => setCsvCols(new Set(CSV_DEFAULT_COLS))}>
                  {t('export.resetDefault')}
                </button>
              </div>
            </div>
            <div className="mt-1.5 grid grid-cols-3 gap-y-1.5">
              {CSV_COLUMNS.map((c) => (
                <div key={c.key} className="flex items-center gap-1.5 text-left text-xs text-fg-muted hover:text-fg">
                  <Checkbox
                    checked={csvCols.has(c.key)}
                    onChange={() => toggleCsvCol(c.key)}
                    aria-label={t(c.labelKey)}
                  />
                  <span className="cursor-pointer select-none truncate" onClick={() => toggleCsvCol(c.key)}>
                    {t(c.labelKey)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
        {fmt === 'markdown' && (
          <div
            role="checkbox"
            aria-checked={mdFm}
            tabIndex={0}
            className="flex cursor-pointer items-start gap-2 text-left text-xs text-fg-muted hover:text-fg"
            onClick={() => setMdFm((v) => !v)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                setMdFm((v) => !v)
              }
            }}
          >
            <Checkbox checked={mdFm} onChange={() => setMdFm((v) => !v)} />
            <span>{t('export.markdownFrontmatter')}</span>
          </div>
        )}
        <div>
          <Label>{t('export.preview')}</Label>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-surface-2 p-2.5 text-[10.5px] leading-relaxed text-fg-muted">
            {previewText}
          </pre>
        </div>
        <div className="rounded-lg bg-surface-2 p-2.5 text-[11.5px] leading-relaxed text-fg-muted">
          {t('export.note')}
        </div>
      </div>
    </Modal>
  )
}
