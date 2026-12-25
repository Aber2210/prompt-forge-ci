/** 生成服务配置弹窗（从 StudioDialogs.tsx 拆出，行为不变）。 */
import { useEffect, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import type { GenerationKind, StudioProvider } from '../../lib/generation.ts'
import { loadProviderStore, newProvider, saveProviderStore, validateProviders } from '../../lib/providers.ts'
import {
  PROVIDER_PRESETS,
  presetBridgeHint,
  presetById,
  presetDescription,
  presetTokenLabel,
  providerFromPreset,
} from '../../lib/providerpresets.ts'
import { Button, Checkbox, IconButton, Input, Modal, Select } from '../ui.tsx'
import { useUI } from '../../store.ts'
import { cn } from '../../lib/utils.ts'
import { allowHostForTrustedEndpoint, httpFetch } from '../../lib/http.ts'
import { IS_TAURI } from '../../lib/platform.ts'
import { HAS_SECRET_VAULT, originOfUrl, providerTokenRef, vaultOps } from '../../lib/secret-vault.ts'
import { useI18n } from '../../hooks/useI18n.ts'

/* ---------------- 生成服务配置 ---------------- */

type ProviderDraft = StudioProvider & { clearToken?: boolean }

export function ProviderDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n()
  const toast = useUI((s) => s.toast)
  const [draft, setDraft] = useState<ProviderDraft[]>([])
  const [presetId, setPresetId] = useState('')
  const [health, setHealth] = useState<Record<string, { state: 'testing' | 'ok' | 'fail'; text: string }>>({})

  useEffect(() => {
    if (!open) return
    void loadProviderStore().then((s) => {
      setDraft(s.providers.map((p) => ({ ...p, capabilities: [...p.capabilities] })))
    })
  }, [open])

  const update = (id: string, patch: Partial<ProviderDraft>) => {
    setDraft((ds) => ds.map((p) => (p.id === id ? { ...p, ...patch } : p)))
  }

  const toggleCap = (id: string, kind: GenerationKind) => {
    setDraft((ds) =>
      ds.map((p) => {
        if (p.id !== id) return p
        const has = p.capabilities.includes(kind)
        return { ...p, capabilities: has ? p.capabilities.filter((c) => c !== kind) : [...p.capabilities, kind] }
      }),
    )
  }

  const testHealth = async (p: StudioProvider) => {
    if (!p.healthUrl) return
    setHealth((h) => ({ ...h, [p.id]: { state: 'testing', text: t('studio.provider.testing') } }))
    try {
      await allowHostForTrustedEndpoint(p.healthUrl)
      let res: Response
      if (HAS_SECRET_VAULT) {
        // 桌面安全凭据库：草稿里新输入的令牌先写入 vault（绑定 endpoint 来源），
        // 健康检查经 pf_fetch + authRef 注入，不再把 token 拼进前端请求头。
        let hasToken = p.hasToken === true
        const typed = p.token?.trim() ?? ''
        if (typed) {
          const origin = originOfUrl(p.endpoint)
          if (!origin) throw new Error(t('studio.provider.invalidEndpoint'))
          await vaultOps.set(providerTokenRef(p.id), typed, 'bearer', origin)
          hasToken = true
          update(p.id, { token: '', hasToken: true, clearToken: false })
        }
        const healthOrigin = originOfUrl(p.healthUrl)
        const endpointOrigin = originOfUrl(p.endpoint)
        // 令牌只注入与生成端点完全同源的健康检查地址（与轮询/下载同一边界）
        const authRefs =
          hasToken && healthOrigin && endpointOrigin && healthOrigin === endpointOrigin ? [providerTokenRef(p.id)] : []
        res = await httpFetch(p.healthUrl, {
          headers: {},
          signal: AbortSignal.timeout(4000),
          ...(authRefs.length ? { authRefs } : {}),
        })
      } else {
        const headers: Record<string, string> = {}
        if (p.token?.trim()) headers.authorization = `Bearer ${p.token.trim()}`
        res = await httpFetch(p.healthUrl, { headers, signal: AbortSignal.timeout(4000) })
      }
      const text = await res.text()
      let body: Record<string, unknown> | null = null
      try {
        body = JSON.parse(text) as Record<string, unknown>
      } catch {
        /* 非 JSON 也按可达处理 */
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      if (body?.ok === false) throw new Error(String(body.error || t('studio.provider.serviceFailed')))
      if (body?.comfy === false) {
        setHealth((h) => ({ ...h, [p.id]: { state: 'fail', text: t('studio.provider.bridgeComfyDown') } }))
        return
      }
      setHealth((h) => ({
        ...h,
        [p.id]: {
          state: 'ok',
          text: body?.comfy === true ? t('studio.provider.bridgeComfyOk') : t('studio.provider.ok'),
        },
      }))
    } catch (e) {
      setHealth((h) => ({
        ...h,
        [p.id]: { state: 'fail', text: (e as Error).message || t('studio.provider.connectFailed') },
      }))
    }
  }

  const save = async () => {
    const error = validateProviders(draft)
    if (error) {
      toast(error, 'error')
      return
    }
    await saveProviderStore({
      version: 1,
      providers: draft.map((p) => ({
        ...p,
        name: p.name.trim(),
        endpoint: p.endpoint.trim(),
        healthUrl: p.healthUrl?.trim() || undefined,
        token: p.token?.trim() || undefined,
      })),
    })
    toast(t('studio.provider.savedToast'))
    onClose()
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('studio.provider.title')}
      width="max-w-2xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" onClick={() => void save()}>
            {t('ui.save')}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {IS_TAURI && (
          <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[11.5px] leading-relaxed text-warn">
            <span className="font-medium">{t('studio.provider.desktopWarnTitle')}</span>
            {t('studio.provider.desktopWarnBeforeCode')}
            <code>npm run bridge:comfyui</code> {t('studio.provider.desktopWarnAfterCode')}
          </div>
        )}
        {draft.length === 0 && (
          <div className="rounded-lg border border-dashed border-border p-4 text-[12px] leading-relaxed text-fg-subtle">
            {t('studio.provider.empty')}
          </div>
        )}

        {draft.map((p) => (
          <div key={p.id} className="space-y-2 rounded-xl border border-border p-3">
            <div className="flex items-center gap-2">
              <Input
                value={p.name}
                onChange={(e) => update(p.id, { name: e.target.value })}
                placeholder={t('studio.provider.namePlaceholder')}
                className="h-8 text-[12px]"
              />
              <IconButton
                title={t('studio.provider.deleteTitle')}
                className="text-danger"
                onClick={() => setDraft((ds) => ds.filter((x) => x.id !== p.id))}
              >
                <Trash2 size={13} />
              </IconButton>
            </div>
            <Input
              value={p.endpoint}
              onChange={(e) => update(p.id, { endpoint: e.target.value })}
              placeholder="http://127.0.0.1:8188/generate"
              className="h-8 font-mono text-[12px]"
            />
            <Input
              type="password"
              value={p.token ?? ''}
              onChange={(e) => update(p.id, { token: e.target.value, clearToken: false })}
              placeholder={
                HAS_SECRET_VAULT && p.hasToken
                  ? t('common.secretStoredPlaceholder')
                  : (presetTokenLabel(p.preset) ?? t('studio.provider.tokenPlaceholder'))
              }
              className="h-8 font-mono text-[12px]"
            />
            {HAS_SECRET_VAULT && p.hasToken && (
              <div className="flex items-center justify-between gap-2 text-[11px] text-fg-subtle">
                <span>{p.token?.trim() ? t('studio.provider.tokenOverwriteHint') : t('common.savedHint')}</span>
                <button
                  type="button"
                  onClick={() => update(p.id, { token: '', hasToken: false, clearToken: true })}
                  className="shrink-0 text-fg-muted hover:text-danger"
                >
                  {t('studio.provider.clear')}
                </button>
              </div>
            )}
            <div className="flex items-center gap-2">
              <Input
                value={p.healthUrl ?? ''}
                onChange={(e) => update(p.id, { healthUrl: e.target.value })}
                placeholder={t('studio.provider.healthPlaceholder')}
                className="h-8 text-[12px]"
              />
              <Button
                size="sm"
                variant="outline"
                disabled={!p.healthUrl || health[p.id]?.state === 'testing'}
                onClick={() => void testHealth(p)}
              >
                {t('studio.provider.test')}
              </Button>
            </div>
            {health[p.id] && (
              <div
                className={cn(
                  'text-[10.5px]',
                  health[p.id].state === 'ok'
                    ? 'text-ok'
                    : health[p.id].state === 'fail'
                      ? 'text-danger'
                      : 'text-fg-subtle',
                )}
              >
                {health[p.id].text}
              </div>
            )}
            <div className="flex gap-2">
              <Input
                type="number"
                min={10}
                max={600}
                value={Math.round(p.timeoutMs / 1000)}
                onChange={(e) =>
                  update(p.id, { timeoutMs: Math.max(10, Math.min(600, Number(e.target.value) || 120)) * 1000 })
                }
                className="h-8 w-20 text-[12px]"
              />
              <span className="self-center text-[11px] text-fg-subtle">{t('studio.provider.seconds')}</span>
            </div>
            <div className="flex gap-4 text-[12px] text-fg-muted">
              <label className="flex items-center gap-1.5">
                <Checkbox checked={p.capabilities.includes('keyframe')} onChange={() => toggleCap(p.id, 'keyframe')} />
                {t('studio.provider.cap.keyframe')}
              </label>
              <label className="flex items-center gap-1.5">
                <Checkbox checked={p.capabilities.includes('clip')} onChange={() => toggleCap(p.id, 'clip')} />
                {t('studio.provider.cap.clip')}
              </label>
            </div>
            {presetById(p.preset) && (
              <div className="space-y-1">
                <div className="text-[10.5px] leading-relaxed text-fg-subtle">{presetDescription(p.preset)}</div>
                {presetById(p.preset)!.requiresBridge && (
                  <div className="rounded bg-warn/10 px-2 py-1 text-[10.5px] leading-relaxed text-warn">
                    {presetBridgeHint(p.preset)}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}

        <div className="flex items-center gap-2">
          <Select
            value={presetId}
            onChange={(e) => {
              const id = e.target.value
              if (!id) return
              setDraft((ds) => [...ds, providerFromPreset(id)])
              setPresetId('')
            }}
            className="h-9 flex-1 text-[12px]"
          >
            <option value="">{t('studio.provider.fromPreset')}</option>
            {PROVIDER_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <Button variant="outline" onClick={() => setDraft((ds) => [...ds, newProvider()])}>
            <Plus size={13} /> {t('studio.provider.custom')}
          </Button>
        </div>

        <p className="text-[10.5px] leading-relaxed text-fg-subtle">{t('studio.provider.note')}</p>
      </div>
    </Modal>
  )
}
