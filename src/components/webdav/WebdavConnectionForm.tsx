import { useState } from 'react'
import { Eye, EyeOff, Server } from 'lucide-react'
import type { WebdavConfig } from '../../lib/types.ts'
import { cn } from '../../lib/utils.ts'
import { DATA_FILE, hasPlainHttpWebdavTransport } from '../../lib/webdav.ts'
import { HAS_NATIVE_HTTP } from '../../lib/http.ts'
import type { I18nKey } from '../../lib/i18n.ts'
import { Checkbox, Input, Label, Select } from '../ui.tsx'
import { useI18n } from '../../hooks/useI18n.ts'

const PRESETS: { name: string; url: string; tipKey: I18nKey }[] = [
  {
    name: '坚果云',
    url: 'https://dav.jianguoyun.com/dav/',
    tipKey: 'webdav.preset.jianguoyun.tip',
  },
  {
    name: 'Nextcloud',
    url: 'https://你的域名/remote.php/dav/files/用户名/',
    tipKey: 'webdav.preset.nextcloud.tip',
  },
  { name: 'ownCloud', url: 'https://你的域名/remote.php/webdav/', tipKey: 'webdav.preset.owncloud.tip' },
  {
    name: '群晖 DSM',
    url: 'https://你的域名:5006/',
    tipKey: 'webdav.preset.synology.tip',
  },
  {
    name: 'Box / 4shared / Yandex',
    url: 'https://webdav.yandex.com/',
    tipKey: 'webdav.preset.other.tip',
  },
]

interface Props {
  cfg: WebdavConfig
  onChange: <K extends keyof WebdavConfig>(k: K, v: WebdavConfig[K]) => void
  allowPrivate: boolean
  onToggleAllowPrivate: (v: boolean) => void
  /** 标记清除已保存的密码/请求头/同步口令（点「保存」后落库；浏览器与桌面安全凭据库语义一致） */
  onClearCredential?: (field: 'password' | 'headers' | 'passphrase') => void
}

/** WebDAV 连接配置与凭据表单（服务器 / 连接模式 / 同步保护 / 自动同步）。 */
export function WebdavConnectionForm({ cfg, onChange, allowPrivate, onToggleAllowPrivate, onClearCredential }: Props) {
  const [showPass, setShowPass] = useState(false)
  const set = onChange
  const { t } = useI18n()
  // 非环回 http:// 明文传输：账号密码以 Basic Auth 明文过网，保存/测试前二次确认
  const isPlainHttp = hasPlainHttpWebdavTransport(cfg)

  return (
    <>
      {/* 服务器 */}
      <div className="space-y-2.5 rounded-xl border border-border p-3">
        <div className="flex items-center gap-1.5 text-[13px] font-semibold">
          <Server size={14} /> {t('webdav.section.server')}
        </div>
        <div>
          <Label>{t('webdav.server.url')}</Label>
          <Input
            value={cfg.url}
            onChange={(e) => set('url', e.target.value)}
            placeholder="https://dav.jianguoyun.com/dav/"
          />
          {isPlainHttp && <div className="mt-1 text-[11px] text-warn">{t('webdav.server.plainHttpWarn')}</div>}
          <label className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-fg-muted">
            <Checkbox checked={allowPrivate} onChange={onToggleAllowPrivate} />
            {t('webdav.server.allowPrivate')}
          </label>
        </div>
        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <Label>{t('webdav.server.remoteDir')}</Label>
            <Input value={cfg.remoteDir} onChange={(e) => set('remoteDir', e.target.value)} placeholder="PromptForge" />
          </div>
          <div>
            <Label>{t('webdav.server.dataFile')}</Label>
            <Input
              value={`${(cfg.remoteDir || 'PromptForge').replace(/^\/+|\/+$/g, '')}/${DATA_FILE}`}
              readOnly
              className="text-fg-subtle"
            />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <Label>{t('webdav.server.username')}</Label>
            <Input
              value={cfg.username}
              onChange={(e) => set('username', e.target.value)}
              placeholder={t('webdav.server.usernamePlaceholder')}
              autoComplete="off"
            />
          </div>
          <div>
            <Label>
              {t('webdav.server.password')}
              {cfg.hasPassword && <span className="ml-1.5 text-[10.5px] font-normal text-ok">{t('common.saved')}</span>}
            </Label>
            <div className="relative">
              <Input
                type={showPass ? 'text' : 'password'}
                value={cfg.password}
                onChange={(e) => set('password', e.target.value)}
                placeholder={
                  cfg.hasPassword ? t('common.secretStoredPlaceholder') : t('webdav.server.appPasswordPlaceholder')
                }
                autoComplete="off"
                className="pr-8"
              />
              <button
                type="button"
                onClick={() => setShowPass(!showPass)}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-fg-subtle hover:text-fg"
              >
                {showPass ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
            {cfg.hasPassword && (
              <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-fg-subtle">
                <span>{cfg.password ? t('webdav.server.passwordOverwrite') : t('common.savedHint')}</span>
                {onClearCredential && (
                  <button
                    type="button"
                    onClick={() => onClearCredential('password')}
                    className="shrink-0 text-fg-muted hover:text-danger"
                  >
                    {t('topbar.clear')}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
        <div>
          <Label>{t('webdav.server.presets')}</Label>
          <div className="flex flex-wrap gap-1.5">
            {PRESETS.map((p) => (
              <button
                key={p.name}
                onClick={() => set('url', p.url)}
                title={t(p.tipKey)}
                className="rounded-lg border border-border px-2 py-1 text-[11.5px] text-fg-muted hover:border-accent hover:text-fg"
              >
                {p.name}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 连接模式 */}
      <div className="space-y-2.5 rounded-xl border border-border p-3">
        <div className="text-[13px] font-semibold">{t('webdav.section.mode')}</div>
        {HAS_NATIVE_HTTP ? (
          <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-2.5 text-[11.5px] leading-relaxed">
            <span className="font-medium">{t('webdav.mode.desktopTitle')}</span>
            {t('webdav.mode.desktopDesc')}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => set('mode', 'direct')}
                className={cn(
                  'rounded-xl border p-2.5 text-left transition-colors',
                  cfg.mode === 'direct' ? 'border-accent bg-accent/10' : 'border-border hover:border-fg-subtle',
                )}
              >
                <div className="text-[12.5px] font-medium">{t('webdav.mode.direct')}</div>
                <div className="mt-0.5 text-[11px] leading-relaxed text-fg-subtle">{t('webdav.mode.directDesc')}</div>
              </button>
              <button
                onClick={() => set('mode', 'proxy')}
                className={cn(
                  'rounded-xl border p-2.5 text-left transition-colors',
                  cfg.mode === 'proxy' ? 'border-accent bg-accent/10' : 'border-border hover:border-fg-subtle',
                )}
              >
                <div className="text-[12.5px] font-medium">{t('webdav.mode.proxy')}</div>
                <div className="mt-0.5 text-[11px] leading-relaxed text-fg-subtle">{t('webdav.mode.proxyDesc')}</div>
              </button>
            </div>
            {cfg.mode === 'proxy' && (
              <div>
                <Label>{t('webdav.mode.proxyUrl')}</Label>
                <Input
                  value={cfg.proxyUrl}
                  onChange={(e) => set('proxyUrl', e.target.value)}
                  placeholder="http://127.0.0.1:8787"
                />
              </div>
            )}
            <details className="text-[11.5px] text-fg-muted">
              <summary className="cursor-pointer text-fg-subtle hover:text-fg">{t('webdav.proxyHelp.summary')}</summary>
              <div className="mt-1.5 space-y-1.5 leading-relaxed">
                <p>{t('webdav.proxyHelp.p1')}</p>
                <p>{t('webdav.proxyHelp.p2')}</p>
                <pre className="overflow-auto rounded-lg bg-surface-2 p-2 font-mono text-[11px]">
                  {t('webdav.proxyHelp.cmd')}
                </pre>
                <p>
                  {t('webdav.proxyHelp.p3Before')}
                  <strong>{t('webdav.proxyHelp.p3Bold')}</strong>
                  {t('webdav.proxyHelp.p3After')}
                </p>
                <p>{t('webdav.proxyHelp.p4')}</p>
              </div>
            </details>
          </>
        )}
        <div>
          <Label>
            {t('common.customHeadersOptional')}
            {cfg.hasHeaders && <span className="ml-1.5 text-[10.5px] font-normal text-ok">{t('common.saved')}</span>}
          </Label>
          <Input
            value={cfg.headers ?? ''}
            onChange={(e) => set('headers', e.target.value)}
            placeholder={cfg.hasHeaders ? t('common.savedKeepPlaceholder') : '{"Authorization": "Bearer xxx"}'}
          />
          {cfg.hasHeaders && (
            <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-fg-subtle">
              <span>{cfg.headers ? t('common.headersOverwrite') : t('common.savedHint')}</span>
              {onClearCredential && (
                <button
                  type="button"
                  onClick={() => onClearCredential('headers')}
                  className="shrink-0 text-fg-muted hover:text-danger"
                >
                  {t('topbar.clear')}
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 同步保护 */}
      <div className="space-y-2.5 rounded-xl border border-border p-3">
        <div className="text-[13px] font-semibold">{t('webdav.section.protection')}</div>
        <div>
          <Label>
            {t('webdav.passphrase.label')}
            {cfg.hasPassphrase && <span className="ml-1.5 text-[10.5px] font-normal text-ok">{t('common.saved')}</span>}
          </Label>
          <Input
            type="password"
            value={cfg.passphrase ?? ''}
            onChange={(e) => set('passphrase', e.target.value)}
            placeholder={cfg.hasPassphrase ? t('common.secretStoredPlaceholder') : t('webdav.passphrase.placeholder')}
            autoComplete="new-password"
          />
          {cfg.hasPassphrase ? (
            <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-fg-subtle">
              <span>{cfg.passphrase ? t('webdav.passphrase.overwrite') : t('common.savedHint')}</span>
              {onClearCredential && (
                <button
                  type="button"
                  onClick={() => onClearCredential('passphrase')}
                  className="shrink-0 text-fg-muted hover:text-danger"
                >
                  {t('topbar.clear')}
                </button>
              )}
            </div>
          ) : (
            <div className="mt-1 text-[11px] leading-relaxed text-fg-subtle">{t('webdav.passphrase.hint')}</div>
          )}
        </div>
        <label className="flex items-start gap-2 text-[12.5px] text-fg-muted">
          <Checkbox checked={!!cfg.allowBulkDelete} onChange={(v) => set('allowBulkDelete', v)} />
          <span>
            {t('webdav.allowBulkDelete.label')}
            <span className="mt-0.5 block text-[11px] leading-relaxed text-fg-subtle">
              {t('webdav.allowBulkDelete.hint')}
            </span>
          </span>
        </label>
      </div>

      {/* 自动同步 */}
      <div className="space-y-2.5 rounded-xl border border-border p-3">
        <div className="text-[13px] font-semibold">{t('webdav.section.auto')}</div>
        <label className="flex items-center gap-2 text-[12.5px] text-fg-muted">
          <Checkbox checked={cfg.auto} onChange={(v) => set('auto', v)} />
          {t('webdav.auto.enable')}
        </label>
        <div className="flex items-center gap-2">
          <span className="text-[12.5px] text-fg-muted">{t('webdav.auto.interval')}</span>
          <Select value={String(cfg.intervalMin)} onChange={(e) => set('intervalMin', Number(e.target.value))}>
            {[5, 10, 15, 30, 60, 120].map((m) => (
              <option key={m} value={m}>
                {t('common.minutes', { count: m })}
              </option>
            ))}
          </Select>
        </div>
        <label className="flex items-center gap-2 text-[12.5px] text-fg-muted">
          <Checkbox checked={cfg.rotateBackups} onChange={(v) => set('rotateBackups', v)} />
          {t('webdav.auto.rotate')}
        </label>
        {cfg.rotateBackups && (
          <div className="flex items-center gap-2">
            <span className="text-[12.5px] text-fg-muted">{t('webdav.auto.keep')}</span>
            <Select value={String(cfg.keepBackups)} onChange={(e) => set('keepBackups', Number(e.target.value))}>
              {[5, 10, 20, 50].map((n) => (
                <option key={n} value={n}>
                  {t('webdav.auto.copies', { count: n })}
                </option>
              ))}
            </Select>
          </div>
        )}
      </div>
    </>
  )
}
