import { useState } from 'react'
import { ImageDown, ImagePlus, Wand2 } from 'lucide-react'
import type { Prompt, PromptType } from '../lib/types.ts'
import {
  RATIOS,
  SAMPLE_IR,
  adapt,
  adaptAll,
  platformsFor,
  type AdaptedOutput,
  type GenMode,
  type ImageIR,
  type Platform,
} from '../lib/platforms.ts'
import { Field, Input, Select, Tabs, Textarea } from './ui.tsx'
import {
  ImportPromptSelect,
  StudioCompareList,
  StudioModeSwitch,
  StudioOutputPanel,
  StudioToolbar,
} from './StudioPanels.tsx'
import { VideoStudio } from './VideoStudio.tsx'
import { useStudioAdapter } from './studio/useStudioAdapter.ts'
import { useI18n } from '../hooks/useI18n.ts'
import type { I18nKey } from '../lib/i18n-dict.ts'

const SHAPE_LABEL: Record<string, I18nKey> = {
  tags: 'platformStudio.shape.tags',
  natural: 'platformStudio.shape.natural',
  instruction: 'platformStudio.shape.instruction',
}

const IMAGE_SOURCE_TYPES: PromptType[] = ['image', 'video']

/** 外层：在图像 / 视频两套工作台之间切换 */
export function PlatformStudio({ prompts }: { prompts: Prompt[] }) {
  const { t } = useI18n()
  const [media, setMedia] = useState<'image' | 'video'>('image')
  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <div className="flex items-center gap-3 border-b border-border px-4 py-2">
        <div className="flex items-center gap-1.5 text-[13px] font-semibold">
          <Wand2 size={15} className="text-accent" />
          {t('platformStudio.title')}
        </div>
        <div className="text-[12px] text-fg-subtle">{t('platformStudio.subtitle')}</div>
        <div className="ml-auto">
          <Tabs
            value={media}
            onChange={setMedia}
            tabs={[
              { value: 'image', label: t('platformStudio.tab.image') },
              { value: 'video', label: t('platformStudio.tab.video') },
            ]}
          />
        </div>
      </div>
      <div className="min-h-0 flex-1">
        {media === 'image' ? <ImageStudio prompts={prompts} /> : <VideoStudio prompts={prompts} />}
      </div>
    </div>
  )
}

function ImageStudio({ prompts }: { prompts: Prompt[] }) {
  const { t } = useI18n()
  const {
    ir,
    setIr,
    set,
    setPlatformId,
    compare,
    setCompare,
    copied,
    copy,
    candidates,
    activeId,
    output,
    platform,
    allOutputs,
    importablePrompts: imagePrompts,
    importFrom,
    saveToLibrary,
    switchMode,
  } = useStudioAdapter<ImageIR, GenMode, Platform, AdaptedOutput>({
    sample: SAMPLE_IR,
    initialPlatformId: 'midjourney',
    platformsFor,
    adapt,
    adaptAll,
    prompts,
    sourceTypes: IMAGE_SOURCE_TYPES,
    buildSave: ({ ir, output, platform }) => ({
      title: t(ir.mode === 'i2i' ? 'platformStudio.save.titleI2i' : 'platformStudio.save.title', {
        subject: ir.subject.slice(0, 20) || t('platformStudio.save.unnamed'),
        platform: platform.name,
      }),
      type: 'image',
      description: t('platformStudio.save.desc', {
        mode: t(ir.mode === 'i2i' ? 'platformStudio.modeName.i2i' : 'platformStudio.modeName.t2i'),
        params: output.params ?? '',
      }),
      tags: [t('platformStudio.save.tag'), platform.name],
    }),
  })

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      {/* 头部 */}
      <StudioToolbar
        left={
          <StudioModeSwitch
            value={ir.mode}
            onChange={(m) => switchMode(m)}
            options={[
              { value: 't2i', label: t('platformStudio.mode.t2i'), icon: <ImagePlus size={13} /> },
              { value: 'i2i', label: t('platformStudio.mode.i2i'), icon: <ImageDown size={13} /> },
            ]}
          />
        }
        options={candidates.map((p) => ({
          id: p.id,
          label: t('platformStudio.platformOption', { name: p.name, shape: t(SHAPE_LABEL[p.shape]) }),
        }))}
        value={activeId ?? ''}
        onSelect={setPlatformId}
        compare={compare}
        onToggleCompare={() => setCompare((c) => !c)}
        onSample={() => setIr({ ...SAMPLE_IR, mode: ir.mode })}
        compareTitle={t('platformStudio.compareTitle')}
      />

      <div className="flex min-h-0 flex-1">
        {/* 左：结构化描述 */}
        <div className="min-h-0 w-[380px] shrink-0 overflow-y-auto border-r border-border p-4">
          <div className="mb-3 flex items-center justify-between">
            <div className="text-[12px] text-fg-muted">{t('platformStudio.reuseDesc')}</div>
            <ImportPromptSelect prompts={imagePrompts} onPick={importFrom} />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Field label={t('platformStudio.field.subject')} wide>
              <Textarea
                rows={2}
                placeholder={t('platformStudio.placeholder.subject')}
                value={ir.subject}
                onChange={(e) => set('subject', e.target.value)}
              />
            </Field>

            <Field label={t('platformStudio.field.action')}>
              <Input
                placeholder="lighting a pipe"
                value={ir.action ?? ''}
                onChange={(e) => set('action', e.target.value)}
              />
            </Field>

            <Field label={t('platformStudio.field.environment')}>
              <Input
                placeholder="on a stormy harbor"
                value={ir.environment ?? ''}
                onChange={(e) => set('environment', e.target.value)}
              />
            </Field>

            <Field label={t('platformStudio.field.style')}>
              <Input placeholder="oil painting" value={ir.style ?? ''} onChange={(e) => set('style', e.target.value)} />
            </Field>

            <Field label={t('platformStudio.field.lighting')}>
              <Input
                placeholder="dramatic backlighting"
                value={ir.lighting ?? ''}
                onChange={(e) => set('lighting', e.target.value)}
              />
            </Field>

            <Field label={t('platformStudio.field.camera')}>
              <Input
                placeholder="medium shot, 85mm"
                value={ir.camera ?? ''}
                onChange={(e) => set('camera', e.target.value)}
              />
            </Field>

            <Field label={t('platformStudio.field.color')}>
              <Input
                placeholder="muted blues, melancholic"
                value={ir.color ?? ''}
                onChange={(e) => set('color', e.target.value)}
              />
            </Field>

            <Field label={t('platformStudio.field.quality')}>
              <Input
                placeholder="highly detailed, 8k"
                value={ir.quality ?? ''}
                onChange={(e) => set('quality', e.target.value)}
              />
            </Field>

            <Field label={t('platformStudio.field.textOnImage')} wide hint={t('platformStudio.hint.textOnImage')}>
              <Input
                placeholder={t('platformStudio.placeholder.textOnImage')}
                value={ir.textOnImage ?? ''}
                onChange={(e) => set('textOnImage', e.target.value)}
              />
            </Field>

            <Field label={t('platformStudio.field.negative')} wide>
              <Textarea
                rows={2}
                placeholder="text, watermark, extra fingers"
                value={ir.negative ?? ''}
                onChange={(e) => set('negative', e.target.value)}
              />
            </Field>

            {ir.mode === 'i2i' && (
              <>
                <div className="col-span-2 mt-1 flex items-center gap-2">
                  <div className="h-px flex-1 bg-border" />
                  <span className="text-[11px] font-medium uppercase tracking-wide text-fg-subtle">
                    {t('platformStudio.divider.i2i')}
                  </span>
                  <div className="h-px flex-1 bg-border" />
                </div>

                <Field label={t('platformStudio.field.imageUrl')} wide hint={t('platformStudio.hint.imageUrl')}>
                  <Input
                    placeholder="https://…"
                    value={ir.imageUrl ?? ''}
                    onChange={(e) => set('imageUrl', e.target.value)}
                  />
                </Field>

                <Field
                  label={t('platformStudio.field.editInstruction')}
                  wide
                  hint={t('platformStudio.hint.editInstruction')}
                >
                  <Textarea
                    rows={2}
                    placeholder={t('platformStudio.placeholder.editInstruction')}
                    value={ir.editInstruction ?? ''}
                    onChange={(e) => set('editInstruction', e.target.value)}
                  />
                </Field>

                <Field
                  label={t('platformStudio.field.keepUnchanged')}
                  wide
                  hint={t('platformStudio.hint.keepUnchanged')}
                >
                  <Input
                    placeholder={t('platformStudio.placeholder.keepUnchanged')}
                    value={ir.keepUnchanged ?? ''}
                    onChange={(e) => set('keepUnchanged', e.target.value)}
                  />
                </Field>

                <Field
                  label={t('platformStudio.field.strength', { value: (ir.strength ?? 0.5).toFixed(2) })}
                  wide
                  hint={t('platformStudio.hint.strength')}
                >
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={ir.strength ?? 0.5}
                    onChange={(e) => set('strength', Number(e.target.value))}
                    className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-surface-3 accent-accent"
                  />
                </Field>
              </>
            )}

            <div className="col-span-2 mt-1 flex items-center gap-2">
              <div className="h-px flex-1 bg-border" />
              <span className="text-[11px] font-medium uppercase tracking-wide text-fg-subtle">
                {t('platformStudio.divider.general')}
              </span>
              <div className="h-px flex-1 bg-border" />
            </div>

            <Field label={t('platformStudio.field.ratio')}>
              <Select value={ir.ratio ?? ''} onChange={(e) => set('ratio', e.target.value)} className="w-full">
                <option value="">{t('platformStudio.option.unspecified')}</option>
                {RATIOS.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label={t('platformStudio.field.emphasis', { value: (ir.emphasis ?? 1).toFixed(1) })}>
              <input
                type="range"
                min={0.5}
                max={2}
                step={0.1}
                value={ir.emphasis ?? 1}
                onChange={(e) => set('emphasis', Number(e.target.value))}
                className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-surface-3 accent-accent"
              />
            </Field>
          </div>
        </div>
        {/* 右：输出 */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {!compare && output && platform && (
            <StudioOutputPanel
              platform={platform}
              badges={[t(SHAPE_LABEL[platform.shape])]}
              output={output}
              copied={copied}
              onCopy={(k, text) => void copy(k, text)}
              onSave={() => void saveToLibrary()}
            />
          )}

          {compare && (
            <StudioCompareList
              title={t('platformStudio.compareSummary', {
                count: allOutputs.length,
                mode: t(ir.mode === 'i2i' ? 'platformStudio.modeName.i2i' : 'platformStudio.modeName.t2i'),
              })}
              items={allOutputs.map((x) => ({ ...x, badge: t(SHAPE_LABEL[x.platform.shape]) }))}
              copied={copied}
              onCopy={(k, text) => void copy(k, text)}
              onFocus={(id) => {
                setPlatformId(id)
                setCompare(false)
              }}
            />
          )}
        </div>
      </div>
    </div>
  )
}
