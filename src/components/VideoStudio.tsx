import { Film, Video } from 'lucide-react'
import type { Prompt, PromptType } from '../lib/types.ts'
import {
  CAMERA_MOVES,
  SAMPLE_VIDEO_IR,
  VIDEO_RATIOS,
  adaptVideo,
  adaptVideoAll,
  cameraMoveLabel,
  videoPlatformsFor,
  type VideoIR,
  type VideoMode,
  type VideoOutput,
  type VideoPlatform,
} from '../lib/video-platforms.ts'
import { Field, Input, Select, Textarea } from './ui.tsx'
import {
  ImportPromptSelect,
  StudioCompareList,
  StudioModeSwitch,
  StudioOutputPanel,
  StudioToolbar,
} from './StudioPanels.tsx'
import { useStudioAdapter } from './studio/useStudioAdapter.ts'
import { useI18n } from '../hooks/useI18n.ts'

const VIDEO_SOURCE_TYPES: PromptType[] = ['video']

export function VideoStudio({ prompts }: { prompts: Prompt[] }) {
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
    importablePrompts: videoPrompts,
    importFrom,
    saveToLibrary,
    switchMode,
  } = useStudioAdapter<VideoIR, VideoMode, VideoPlatform, VideoOutput>({
    sample: SAMPLE_VIDEO_IR,
    initialPlatformId: 'sora-2',
    platformsFor: videoPlatformsFor,
    adapt: adaptVideo,
    adaptAll: adaptVideoAll,
    prompts,
    sourceTypes: VIDEO_SOURCE_TYPES,
    buildSave: ({ ir, output, platform }) => ({
      title: t(ir.mode === 'i2v' ? 'videoStudio.save.titleI2v' : 'videoStudio.save.title', {
        subject: ir.subject.slice(0, 18) || t('videoStudio.save.unnamed'),
        platform: platform.name,
      }),
      type: 'video',
      description: t('videoStudio.save.desc', {
        mode: t(ir.mode === 'i2v' ? 'videoStudio.modeName.i2v' : 'videoStudio.modeName.t2v'),
        params: output.params ?? '',
      }),
      tags: [t('videoStudio.save.tagPlatform'), platform.name, t('videoStudio.save.tagVideo')],
    }),
  })

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 头部 */}
      <StudioToolbar
        left={
          <StudioModeSwitch
            value={ir.mode}
            onChange={(m) => switchMode(m)}
            options={[
              { value: 't2v', label: t('videoStudio.mode.t2v'), icon: <Video size={13} /> },
              { value: 'i2v', label: t('videoStudio.mode.i2v'), icon: <Film size={13} /> },
            ]}
          />
        }
        options={candidates.map((p) => ({ id: p.id, label: p.name }))}
        value={activeId ?? ''}
        onSelect={setPlatformId}
        compare={compare}
        onToggleCompare={() => setCompare((c) => !c)}
        onSample={() => setIr({ ...SAMPLE_VIDEO_IR, mode: ir.mode })}
      />

      <div className="flex min-h-0 flex-1">
        {/* 左：结构化描述 */}
        <div className="min-h-0 w-[380px] shrink-0 overflow-y-auto border-r border-border p-4">
          <div className="mb-3 flex items-center justify-between">
            <div className="text-[12px] text-fg-muted">{t('videoStudio.reuseDesc')}</div>
            <ImportPromptSelect prompts={videoPrompts} onPick={importFrom} />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Field label={t('videoStudio.field.subject')} wide>
              <Textarea
                rows={2}
                placeholder={t('videoStudio.placeholder.subject')}
                value={ir.subject}
                onChange={(e) => set('subject', e.target.value)}
              />
            </Field>

            <Field label={t('videoStudio.field.action')} wide hint={t('videoStudio.hint.action')}>
              <Textarea
                rows={2}
                placeholder={t('videoStudio.placeholder.action')}
                value={ir.action ?? ''}
                onChange={(e) => set('action', e.target.value)}
              />
            </Field>

            <Field label={t('videoStudio.field.cameraMove')} wide hint={t('videoStudio.hint.cameraMove')}>
              <Select
                value={ir.cameraMove ?? 'static'}
                onChange={(e) => set('cameraMove', e.target.value as VideoIR['cameraMove'])}
                className="w-full"
              >
                {CAMERA_MOVES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {cameraMoveLabel(c.value)}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label={t('videoStudio.field.cameraAngle')}>
              <Input
                placeholder="close-up, 35mm"
                value={ir.cameraAngle ?? ''}
                onChange={(e) => set('cameraAngle', e.target.value)}
              />
            </Field>

            <Field label={t('videoStudio.field.environment')}>
              <Input
                placeholder={t('videoStudio.placeholder.environment')}
                value={ir.environment ?? ''}
                onChange={(e) => set('environment', e.target.value)}
              />
            </Field>

            <Field label={t('videoStudio.field.sceneMotion')}>
              <Input
                placeholder={t('videoStudio.placeholder.sceneMotion')}
                value={ir.sceneMotion ?? ''}
                onChange={(e) => set('sceneMotion', e.target.value)}
              />
            </Field>

            <Field label={t('videoStudio.field.lighting')}>
              <Input
                placeholder={t('videoStudio.placeholder.lighting')}
                value={ir.lighting ?? ''}
                onChange={(e) => set('lighting', e.target.value)}
              />
            </Field>

            <Field label={t('videoStudio.field.style')}>
              <Input
                placeholder={t('videoStudio.placeholder.style')}
                value={ir.style ?? ''}
                onChange={(e) => set('style', e.target.value)}
              />
            </Field>

            <Field label={t('videoStudio.field.audio')} hint={t('videoStudio.hint.audio')}>
              <Input
                placeholder={t('videoStudio.placeholder.audio')}
                value={ir.audio ?? ''}
                onChange={(e) => set('audio', e.target.value)}
              />
            </Field>

            <Field label={t('videoStudio.field.dialogue')}>
              <Input
                placeholder="Barista: It finally made it."
                value={ir.dialogue ?? ''}
                onChange={(e) => set('dialogue', e.target.value)}
              />
            </Field>

            <Field label={t('videoStudio.field.negative')} wide>
              <Textarea
                rows={2}
                placeholder={t('videoStudio.placeholder.negative')}
                value={ir.negative ?? ''}
                onChange={(e) => set('negative', e.target.value)}
              />
            </Field>

            {ir.mode === 'i2v' && (
              <>
                <div className="col-span-2 mt-1 flex items-center gap-2">
                  <div className="h-px flex-1 bg-border" />
                  <span className="text-[11px] font-medium uppercase tracking-wide text-fg-subtle">
                    {t('videoStudio.divider.i2v')}
                  </span>
                  <div className="h-px flex-1 bg-border" />
                </div>

                <Field label={t('videoStudio.field.imageUrl')} wide>
                  <Input
                    placeholder="https://…"
                    value={ir.imageUrl ?? ''}
                    onChange={(e) => set('imageUrl', e.target.value)}
                  />
                </Field>

                <Field label={t('videoStudio.field.tailImageUrl')} wide hint={t('videoStudio.hint.tailImageUrl')}>
                  <Input
                    placeholder={t('videoStudio.placeholder.tailImageUrl')}
                    value={ir.tailImageUrl ?? ''}
                    onChange={(e) => set('tailImageUrl', e.target.value)}
                  />
                </Field>

                <Field label={t('videoStudio.field.motionStrength')} wide hint={t('videoStudio.hint.motionStrength')}>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={ir.motionStrength ?? 0.5}
                    onChange={(e) => set('motionStrength', Number(e.target.value))}
                    className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-surface-3 accent-accent"
                  />
                </Field>
              </>
            )}

            <div className="col-span-2 mt-1 flex items-center gap-2">
              <div className="h-px flex-1 bg-border" />
              <span className="text-[11px] font-medium uppercase tracking-wide text-fg-subtle">
                {t('videoStudio.divider.general')}
              </span>
              <div className="h-px flex-1 bg-border" />
            </div>

            <Field label={t('videoStudio.field.duration')} hint={t('videoStudio.hint.duration')}>
              <Input
                type="number"
                min={1}
                max={60}
                value={ir.duration ?? 5}
                onChange={(e) => set('duration', Number(e.target.value))}
              />
            </Field>

            <Field label={t('videoStudio.field.ratio')}>
              <Select value={ir.ratio ?? ''} onChange={(e) => set('ratio', e.target.value)} className="w-full">
                <option value="">{t('videoStudio.option.unspecified')}</option>
                {VIDEO_RATIOS.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </div>
        {/* 右：输出 */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {!compare && output && platform && (
            <StudioOutputPanel
              platform={platform}
              output={output}
              copied={copied}
              onCopy={(k, text) => void copy(k, text)}
              onSave={() => void saveToLibrary()}
            />
          )}

          {compare && (
            <StudioCompareList
              title={t('videoStudio.compareSummary', {
                count: allOutputs.length,
                mode: t(ir.mode === 'i2v' ? 'videoStudio.modeName.i2v' : 'videoStudio.modeName.t2v'),
              })}
              items={allOutputs}
              copied={copied}
              onCopy={(k, text) => void copy(k, text)}
              onFocus={(id) => {
                setPlatformId(id)
                setCompare(false)
              }}
              showNegative={false}
            />
          )}
        </div>
      </div>
    </div>
  )
}
