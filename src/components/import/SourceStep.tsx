import { ClipboardPaste, FileUp, Link2, Loader2 } from 'lucide-react'
import type { SourceFormat } from '../../lib/types.ts'
import type { ProxyMode } from '../../lib/importers.ts'
import { PRESET_SOURCES } from '../../lib/db.ts'
import { HAS_NATIVE_HTTP } from '../../lib/http.ts'
import { Button, Input, Label, Select, Tabs, Textarea } from '../ui.tsx'
import { useI18n } from '../../hooks/useI18n.ts'

interface Props {
  mode: 'url' | 'file' | 'text'
  onModeChange: (mode: 'url' | 'file' | 'text') => void
  url: string
  onUrlChange: (v: string) => void
  format: SourceFormat
  onFormatChange: (v: SourceFormat) => void
  proxy: ProxyMode
  onProxyChange: (v: ProxyMode) => void
  headers: string
  onHeadersChange: (v: string) => void
  rawText: string
  onRawTextChange: (v: string) => void
  file: File | null
  onFilePick: (f: File) => void
  loading: boolean
  parsedCount: number
  detectedFmt: SourceFormat
  onFetch: () => void
  onParseText: () => void
  onPresetSelect: (name: string, url: string, format: SourceFormat) => void
}

/** 第 1 步：选择来源（云端链接 / 本地文件 / 粘贴文本）与解析入口。 */
export function SourceStep({
  mode,
  onModeChange,
  url,
  onUrlChange,
  format,
  onFormatChange,
  proxy,
  onProxyChange,
  headers,
  onHeadersChange,
  rawText,
  onRawTextChange,
  file,
  onFilePick,
  loading,
  parsedCount,
  detectedFmt,
  onFetch,
  onParseText,
  onPresetSelect,
}: Props) {
  const { t } = useI18n()

  return (
    <div className="space-y-3">
      <Tabs
        value={mode}
        onChange={onModeChange}
        tabs={[
          {
            value: 'url',
            label: (
              <span className="inline-flex items-center gap-1">
                <Link2 size={13} /> {t('import.source.tab.url')}
              </span>
            ),
          },
          {
            value: 'file',
            label: (
              <span className="inline-flex items-center gap-1">
                <FileUp size={13} /> {t('import.source.tab.file')}
              </span>
            ),
          },
          {
            value: 'text',
            label: (
              <span className="inline-flex items-center gap-1">
                <ClipboardPaste size={13} /> {t('import.source.tab.text')}
              </span>
            ),
          },
        ]}
      />

      {mode === 'url' && (
        <>
          <div className="flex gap-2">
            <Input
              value={url}
              onChange={(e) => onUrlChange(e.target.value)}
              placeholder={t('import.source.urlPlaceholder')}
              className="h-9"
            />
            <Button variant="primary" onClick={onFetch} disabled={loading || !url.trim()}>
              {loading ? <Loader2 size={14} className="animate-spin" /> : null} {t('import.source.fetch')}
            </Button>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div>
              <Label>{t('common.format')}</Label>
              <Select
                value={format}
                onChange={(e) => onFormatChange(e.target.value as SourceFormat)}
                className="w-full"
              >
                <option value="auto">{t('import.source.formatAuto')}</option>
                <option value="json">JSON</option>
                <option value="jsonl">JSONL</option>
                <option value="csv">CSV</option>
                <option value="markdown">Markdown</option>
                <option value="yaml">YAML</option>
              </Select>
            </div>
            <div>
              <Label>{t('import.source.proxy')}</Label>
              <Select
                value={proxy}
                onChange={(e) => onProxyChange(e.target.value as ProxyMode)}
                className="w-full"
                disabled={HAS_NATIVE_HTTP}
              >
                {HAS_NATIVE_HTTP && <option value="direct">{t('import.source.desktopDirect')}</option>}
                {!HAS_NATIVE_HTTP && (
                  <>
                    <option value="direct">{t('import.source.proxyDirect')}</option>
                    <option value="allorigins">AllOrigins</option>
                    <option value="codetabs">CodeTabs</option>
                  </>
                )}
              </Select>
            </div>
            <div>
              <Label>{t('import.source.headers')}</Label>
              <Input
                value={headers}
                onChange={(e) => onHeadersChange(e.target.value)}
                placeholder='{"Authorization":"Bearer …"}'
              />
            </div>
          </div>
          <div>
            <Label>{t('import.source.presets')}</Label>
            <div className="flex flex-wrap gap-1.5">
              {PRESET_SOURCES.map((s) => (
                <button
                  key={s.url}
                  onClick={() => onPresetSelect(s.name, s.url, s.format)}
                  className="rounded-lg border border-border px-2 py-1 text-[11.5px] text-fg-muted hover:border-accent hover:text-fg"
                  title={s.description}
                >
                  {s.name}
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      {mode === 'file' && (
        <div>
          <label
            className="flex h-24 cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed border-border text-[12.5px] text-fg-muted hover:border-accent hover:text-fg"
            onDragOver={(e) => {
              e.preventDefault()
              e.dataTransfer.dropEffect = 'copy'
            }}
            onDrop={(e) => {
              // 不 preventDefault 的话浏览器会把文件当导航打开，整页跳走
              e.preventDefault()
              const f = e.dataTransfer.files?.[0]
              if (f) onFilePick(f)
            }}
          >
            <FileUp size={20} />
            {file ? file.name : t('import.source.dropHint')}
            <input
              type="file"
              accept=".json,.jsonl,.ndjson,.csv,.tsv,.md,.markdown,.yaml,.yml,.txt"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) onFilePick(f)
              }}
            />
          </label>
          <div className="mt-1 text-[11px] text-fg-subtle">{t('import.source.fileSupport')}</div>
        </div>
      )}

      {mode === 'text' && (
        <>
          <Textarea
            value={rawText}
            onChange={(e) => onRawTextChange(e.target.value)}
            placeholder={t('import.source.textPlaceholder')}
            className="min-h-[160px] font-mono text-[12px]"
          />
          <div className="flex items-center gap-2">
            <Select value={format} onChange={(e) => onFormatChange(e.target.value as SourceFormat)}>
              <option value="auto">{t('import.source.formatAuto')}</option>
              <option value="json">JSON</option>
              <option value="jsonl">JSONL</option>
              <option value="csv">CSV</option>
              <option value="markdown">Markdown</option>
              <option value="yaml">YAML</option>
            </Select>
            <Button onClick={onParseText} disabled={loading || !rawText.trim()}>
              {t('import.source.parse')}
            </Button>
          </div>
        </>
      )}

      {parsedCount > 0 && (
        <div className="rounded-lg bg-surface-2 px-2.5 py-1.5 text-[11.5px] text-fg-muted">
          {t('import.source.parsed', { count: parsedCount, fmt: detectedFmt })}
        </div>
      )}
    </div>
  )
}
