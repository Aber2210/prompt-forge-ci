import { useState } from 'react'
import { ChevronLeft, ChevronRight, Database, Loader2, Lock } from 'lucide-react'
import type { Group, PromptType } from '../lib/types.ts'
import { normalizeUrl } from '../lib/importers.ts'
import { addSource, importBundle, importRawPrompts } from '../lib/actions.ts'
import { Button, Input, Modal } from './ui.tsx'
import { cn } from '../lib/utils.ts'
import { useUI } from '../store.ts'
import { ImportDecisionStep } from './import/ImportDecisionStep.tsx'
import { ImportPreviewStep } from './import/ImportPreviewStep.tsx'
import { SourceStep } from './import/SourceStep.tsx'
import { useImportParse } from './import/useImportParse.ts'
import { useImportPreview } from './import/useImportPreview.ts'
import { useI18n } from '../hooks/useI18n.ts'
import type { I18nKey } from '../lib/i18n.ts'

interface Props {
  open: boolean
  onClose: () => void
  groups: Group[]
}

const STEP_KEYS: readonly I18nKey[] = ['import.step.source', 'import.step.preview', 'import.step.group']

/** 解密错误由 hook 保持中文（测试断言），渲染时映射为当前语言；未知错误原样显示 */
const DECRYPT_ERROR_KEYS: Record<string, I18nKey> = {
  请输入解密口令: 'import.encrypted.errorEmpty',
  口令错误或备份包已损坏: 'import.encrypted.errorWrong',
}
const DECRYPT_INVALID_PREFIX = '已解密，但备份包内容无效：'

export function ImportDialog({ open, onClose, groups }: Props) {
  const toast = useUI((s) => s.toast)
  const setView = useUI((s) => s.setView)
  const { t } = useI18n()

  const [step, setStep] = useState<1 | 2 | 3>(1)

  const preview = useImportPreview()
  const parse = useImportParse({
    open,
    onParsed: (count) => {
      preview.start(count)
      setStep(2)
    },
  })

  const [groupId, setGroupId] = useState<string>('')
  const [groupMode, setGroupMode] = useState<'fixed' | 'auto' | 'none'>('none')
  const [extraTags, setExtraTags] = useState('')
  const [typeOverride, setTypeOverride] = useState<PromptType | ''>('')
  const [dedupe, setDedupe] = useState(true)
  const [saveAsSource, setSaveAsSource] = useState(false)
  const [importing, setImporting] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)

  const reset = () => {
    parse.resetParse()
    preview.resetPreview()
    setSaveAsSource(false)
    setProgress(null)
    setStep(1)
  }

  const doBundleImport = async () => {
    const bundle = parse.bundle
    if (!bundle) return
    setImporting(true)
    try {
      await importBundle(bundle.text)
      toast(t('import.toast.bundleImported'))
      reset()
      onClose()
    } catch (e) {
      toast(t('import.toast.failed', { msg: (e as Error).message }), 'error')
    } finally {
      setImporting(false)
    }
  }

  const doImport = async () => {
    const { effectivePicked, effectivePickedSet } = preview
    if (!effectivePicked.length) return
    setImporting(true)
    setProgress({ done: 0, total: effectivePicked.length })
    try {
      const chosen = parse.raws.filter((_, i) => effectivePickedSet.has(i))
      const common = {
        groupId: groupId || null,
        groupMode,
        dedupe,
        extraTags: extraTags
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean),
        typeOverride: typeOverride || null,
        onProgress: (done: number, total: number) => setProgress({ done, total }),
      }
      if (saveAsSource && parse.mode === 'url') {
        // 防御性复核：预览来源 URL 必须与当前输入 URL 一致（手改 URL 未重抓时拒绝把 A 条目挂到 B 源，F-34）
        if (!parse.fetchedUrl || parse.url.trim() !== parse.fetchedUrl.trim()) {
          toast(t('import.toast.urlChangedRefetch'), 'error')
          return
        }
        // 只导入预览里勾选的条目，源本身做记录供后续一键同步。
        // 原来走 syncSource 会重新抓取并导入 URL 下全部条目，预览勾选形同虚设
        const s = await addSource({
          name: parse.sourceName || t('import.defaultSourceName'),
          url: normalizeUrl(parse.url),
          format: parse.detectedFmt,
          headers: parse.headers,
        })
        const res = await importRawPrompts(chosen, { ...common, sourceId: s.id })
        toast(
          t('import.toast.sourceCreated', {
            name: s.name,
            added: res.added,
            updated: res.updated,
            skipped: res.skipped,
          }),
        )
      } else {
        const res = await importRawPrompts(chosen, common)
        toast(t('import.toast.done', { added: res.added, updated: res.updated, skipped: res.skipped }))
      }
      setView({ kind: 'all' })
      reset()
      onClose()
    } catch (e) {
      toast(t('import.toast.failed', { msg: (e as Error).message }), 'error')
    } finally {
      setImporting(false)
      setProgress(null)
    }
  }

  const allPicked = parse.raws.length > 0 && preview.picked.size === parse.raws.length
  const bundle = parse.bundle
  const decryptErrorText = (() => {
    const raw = parse.decryptError
    if (!raw) return ''
    const known = DECRYPT_ERROR_KEYS[raw]
    if (known) return t(known)
    if (raw.startsWith(DECRYPT_INVALID_PREFIX)) {
      return t('import.encrypted.errorInvalid', { msg: raw.slice(DECRYPT_INVALID_PREFIX.length) })
    }
    return raw
  })()

  return (
    <Modal
      open={open}
      onClose={
        importing
          ? () => {}
          : () => {
              reset()
              onClose()
            }
      }
      title={t('import.title')}
      width="max-w-3xl"
      footer={
        <>
          {bundle ? (
            <>
              <Button
                variant="ghost"
                disabled={importing}
                onClick={() => {
                  reset()
                }}
              >
                <ChevronLeft size={13} /> {t('import.btn.reselect')}
              </Button>
              <Button
                variant="ghost"
                disabled={importing}
                onClick={() => {
                  reset()
                  onClose()
                }}
              >
                {t('common.cancel')}
              </Button>
              <Button variant="primary" disabled={importing} onClick={() => void doBundleImport()}>
                {importing ? t('import.btn.importing') : t('import.btn.confirmBundle')}
              </Button>
            </>
          ) : (
            <>
              {step > 1 && (
                <Button variant="ghost" disabled={importing} onClick={() => setStep(step === 3 ? 2 : 1)}>
                  <ChevronLeft size={13} /> {t('import.btn.prev')}
                </Button>
              )}
              <Button
                variant="ghost"
                disabled={importing}
                onClick={() => {
                  reset()
                  onClose()
                }}
              >
                {t('common.cancel')}
              </Button>
              {step === 1 && (
                <Button variant="primary" disabled={!parse.raws.length} onClick={() => setStep(2)}>
                  {t('import.btn.nextPreview')} <ChevronRight size={13} />
                </Button>
              )}
              {step === 2 && (
                <Button variant="primary" disabled={!preview.effectivePicked.length} onClick={() => setStep(3)}>
                  {t('import.btn.nextDecision')} <ChevronRight size={13} />
                  {t('import.btn.countParen', { count: preview.effectivePicked.length })}
                </Button>
              )}
              {step === 3 && (
                <Button
                  variant="primary"
                  disabled={!preview.effectivePicked.length || importing}
                  onClick={() => void doImport()}
                >
                  {importing
                    ? t('import.btn.importing')
                    : t('import.btn.importCount', { count: preview.effectivePicked.length })}
                </Button>
              )}
            </>
          )}
        </>
      }
    >
      {/* 备份包体检：差异摘要确认面板（不落库，确认后才还原） */}
      {bundle ? (
        <div className="space-y-3">
          <div className="rounded-xl border border-border bg-surface-2 p-3">
            <div className="flex items-center gap-2 text-[13px] font-medium">
              <Database size={15} className="text-accent" />
              {t('import.bundle.title', { name: bundle.name })}
            </div>
            <div className="mt-1 text-[11.5px] text-fg-subtle">{t('import.bundle.desc')}</div>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              { label: t('import.bundle.added'), value: bundle.preview.added, tone: 'text-ok' },
              { label: t('import.bundle.updated'), value: bundle.preview.updated, tone: 'text-accent' },
              { label: t('import.bundle.skipped'), value: bundle.preview.skipped, tone: 'text-fg-muted' },
              { label: t('import.bundle.revived'), value: bundle.preview.revived, tone: 'text-warn' },
            ].map((s) => (
              <div key={s.label} className="rounded-xl border border-border bg-surface-2 px-3 py-2.5 text-center">
                <div className={`text-[20px] font-semibold tabular-nums ${s.tone}`}>{s.value}</div>
                <div className="mt-0.5 text-[11px] text-fg-subtle">{s.label}</div>
              </div>
            ))}
          </div>
          {(bundle.preview.versions || bundle.preview.projects) && (
            <div className="text-[11px] text-fg-muted">
              {t('import.bundle.contains')}
              {bundle.preview.versions ? t('import.bundle.versions', { count: bundle.preview.versions }) : ''}
              {bundle.preview.versions && bundle.preview.projects ? t('import.bundle.sep') : ''}
              {bundle.preview.projects ? t('import.bundle.projects', { count: bundle.preview.projects }) : ''}
              {t('import.bundle.restoreSuffix')}
            </div>
          )}
          <div className="text-[11px] leading-relaxed text-fg-subtle">
            {t('import.bundle.explain')}
            {bundle.preview.updated > 0 && bundle.preview.revived === 0 && t('import.bundle.overwriteNote')}
          </div>
        </div>
      ) : (
        <></>
      )}
      {!bundle && (
        <>
          {/* 步骤条 */}
          <div className="mb-4 flex items-center gap-2">
            {STEP_KEYS.map((stepKey, i) => {
              const n = (i + 1) as 1 | 2 | 3
              const state = step === n ? 'cur' : step > n ? 'done' : 'todo'
              return (
                <div key={stepKey} className="flex flex-1 items-center gap-2">
                  <button
                    disabled={importing || (n === 2 && !parse.raws.length) || (n === 3 && !parse.raws.length)}
                    onClick={() => setStep(n)}
                    className={cn(
                      'flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] transition-colors',
                      state === 'cur' && 'bg-accent/15 text-accent font-medium',
                      state === 'done' && 'text-fg-muted hover:bg-surface-2',
                      state === 'todo' && 'text-fg-subtle',
                      (importing || (n === 2 && !parse.raws.length) || (n === 3 && !parse.raws.length)) && 'opacity-50',
                    )}
                  >
                    <span
                      className={cn(
                        'flex h-4 w-4 items-center justify-center rounded-full text-[10px]',
                        state === 'cur'
                          ? 'bg-accent text-white'
                          : state === 'done'
                            ? 'bg-ok/20 text-ok'
                            : 'bg-surface-3 text-fg-subtle',
                      )}
                    >
                      {n}
                    </span>
                    {t(stepKey)}
                  </button>
                  {i < 2 && <div className="h-px flex-1 bg-border" />}
                </div>
              )
            })}
          </div>

          {/* ---------- 第 1 步：选择来源 ---------- */}
          {step === 1 && (
            <>
              <SourceStep
                mode={parse.mode}
                onModeChange={parse.setMode}
                url={parse.url}
                onUrlChange={parse.setUrl}
                format={parse.format}
                onFormatChange={parse.setFormat}
                proxy={parse.proxy}
                onProxyChange={parse.changeProxy}
                headers={parse.headers}
                onHeadersChange={parse.setHeaders}
                rawText={parse.rawText}
                onRawTextChange={parse.setRawText}
                file={parse.file}
                onFilePick={(f) => {
                  parse.setFile(f)
                  void parse.doFile(f)
                }}
                loading={parse.loading}
                parsedCount={parse.raws.length}
                detectedFmt={parse.detectedFmt}
                onFetch={() => void parse.doFetch()}
                onParseText={() => void parse.doParseText()}
                onPresetSelect={(name, url, format) => {
                  parse.setUrl(url)
                  parse.setFormat(format)
                  parse.setSourceName(name)
                }}
              />
              {/* 加密备份包：输入口令后手动解密，再走既有备份包体检预览 */}
              {parse.encrypted && (
                <form
                  className="mt-3 rounded-xl border border-border bg-surface-2 p-3"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void parse.decryptAndPreview()
                  }}
                >
                  <div className="flex items-center gap-2 text-[13px] font-medium">
                    <Lock size={15} className="text-accent" />
                    {t('import.encrypted.title', { name: parse.encrypted.name })}
                  </div>
                  <div className="mt-1 text-[11.5px] leading-relaxed text-fg-subtle">{t('import.encrypted.desc')}</div>
                  <div className="mt-2 flex gap-2">
                    <Input
                      type="password"
                      aria-label={t('import.encrypted.passphraseLabel')}
                      value={parse.passphrase}
                      onChange={(e) => parse.setPassphrase(e.target.value)}
                      placeholder={t('import.encrypted.passphrasePlaceholder')}
                      autoComplete="off"
                      disabled={parse.decrypting}
                    />
                    <Button variant="primary" type="submit" disabled={parse.decrypting}>
                      {parse.decrypting ? <Loader2 size={14} className="animate-spin" /> : null}
                      {parse.decrypting ? t('import.encrypted.decrypting') : t('import.encrypted.decrypt')}
                    </Button>
                  </div>
                  {parse.decryptError && (
                    <div role="alert" className="mt-1.5 text-[11.5px] text-danger">
                      {decryptErrorText}
                    </div>
                  )}
                </form>
              )}
            </>
          )}

          {/* ---------- 第 2 步：预览勾选 ---------- */}
          {step === 2 && parse.raws.length > 0 && (
            <ImportPreviewStep
              raws={parse.raws}
              mapping={parse.mapping}
              detectedFmt={parse.detectedFmt}
              picked={preview.picked}
              allPicked={allPicked}
              onTogglePicked={preview.togglePicked}
              onSetPicked={preview.setPickedValue}
              onToggleAll={() => preview.setAllPicked(parse.raws.length, allPicked)}
              cap={preview.cap}
              capN={preview.capN}
              onCapChange={preview.setCap}
              effectivePickedCount={preview.effectivePicked.length}
              previewLimit={preview.previewLimit}
              onExpandPreview={preview.setPreviewLimit}
            />
          )}

          {/* ---------- 第 3 步：归组导入选项 ---------- */}
          {step === 3 && parse.raws.length > 0 && (
            <ImportDecisionStep
              groups={groups}
              mode={parse.mode}
              pickedCount={preview.picked.size}
              effectivePickedCount={preview.effectivePicked.length}
              capN={preview.capN}
              groupId={groupId}
              onGroupIdChange={setGroupId}
              groupMode={groupMode}
              onGroupModeChange={setGroupMode}
              extraTags={extraTags}
              onExtraTagsChange={setExtraTags}
              typeOverride={typeOverride}
              onTypeOverrideChange={setTypeOverride}
              dedupe={dedupe}
              onDedupeChange={setDedupe}
              saveAsSource={saveAsSource}
              onSaveAsSourceChange={setSaveAsSource}
              sourceName={parse.sourceName}
              onSourceNameChange={parse.setSourceName}
              importing={importing}
              progress={progress}
            />
          )}
        </>
      )}
    </Modal>
  )
}
