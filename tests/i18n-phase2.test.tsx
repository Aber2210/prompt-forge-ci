import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { LANG_KEY, setLang, translate } from '../src/lib/i18n.ts'
import { en, zh, type I18nKey } from '../src/lib/i18n-dict.ts'
import { ExportDialog } from '../src/components/ExportDialog.tsx'
import { SourcesDialog } from '../src/components/SourcesDialog.tsx'
import { WebdavConnectionForm } from '../src/components/webdav/WebdavConnectionForm.tsx'
import { PersistenceSection } from '../src/components/safety/PersistenceSection.tsx'
import { ImportPreviewStep } from '../src/components/import/ImportPreviewStep.tsx'
import type { Prompt, Source, WebdavConfig } from '../src/lib/types.ts'
import type { SafetyStatus } from '../src/lib/persistence-core.ts'

/** 每个用例后复位：存储由 tests/setup.ts 统一清空，这里保证语言回到默认中文、DOM lang 复原 */
afterEach(() => {
  setLang('zh')
  localStorage.removeItem(LANG_KEY)
  document.documentElement.lang = ''
})

const PHASE2_PREFIXES = ['common.', 'import.', 'export.', 'webdav.', 'sources.', 'safety.', 'settings.'] as const

function phase2Keys(): I18nKey[] {
  const keys = Object.keys(zh) as I18nKey[]
  return keys.filter(
    (k) => PHASE2_PREFIXES.some((p) => k.startsWith(p)) && k !== 'settings.language' && k !== 'settings.languageHint',
  )
}

const NOW = 1_700_000_000_000

function makePrompt(): Prompt {
  return {
    id: 'pm_i18n',
    title: '示例条目',
    content: '正文',
    type: 'text',
    tags: [],
    groupId: null,
    sourceId: null,
    variables: [],
    status: 'active',
    favorite: 0,
    pinned: 0,
    usageCount: 0,
    contentHash: 'h',
    createdAt: NOW,
    updatedAt: NOW,
  }
}

function makeConfig(overrides: Partial<WebdavConfig> = {}): WebdavConfig {
  return {
    url: 'https://dav.example.com/dav/',
    remoteDir: 'PromptForge',
    username: 'user',
    password: '',
    mode: 'direct',
    proxyUrl: 'http://127.0.0.1:8787',
    auto: false,
    intervalMin: 15,
    rotateBackups: false,
    keepBackups: 10,
    ...overrides,
  }
}

function makeSafetyStatus(overrides: Partial<SafetyStatus> = {}): SafetyStatus {
  return {
    persistSupported: true,
    persisted: false,
    usage: 1024,
    quota: 10 * 1024 * 1024,
    fsAccess: true,
    target: 'opfs',
    fileName: null,
    permission: 'prompt',
    lastSnapshotAt: 0,
    lastSnapshotBytes: 0,
    opfsCount: 0,
    auto: false,
    intervalMin: 15,
    ...overrides,
  }
}

function makeSource(): Source {
  return {
    id: 'src_1',
    name: '示例源',
    url: 'https://example.com/prompts.json',
    format: 'json',
    kind: 'remote',
    enabled: 1,
    itemCount: 3,
    lastSyncAt: NOW,
    lastSyncStatus: 'ok',
    createdAt: NOW,
  }
}

describe('i18n 阶段 2 字典', () => {
  it('阶段 2 各分组均有 zh/en 成对且非空', () => {
    const keys = phase2Keys()
    expect(keys.length).toBeGreaterThanOrEqual(250)
    for (const prefix of PHASE2_PREFIXES) {
      expect(
        keys.some((k) => k.startsWith(prefix)),
        prefix,
      ).toBe(true)
    }
    for (const key of keys) {
      expect(typeof zh[key], `zh:${key}`).toBe('string')
      expect(zh[key].trim().length, `zh:${key}`).toBeGreaterThan(0)
      expect(typeof en[key], `en:${key}`).toBe('string')
      expect(en[key].trim().length, `en:${key}`).toBeGreaterThan(0)
    }
  })

  it('关键中文文案与管理前逐字一致（含标点/空格/全角括号）', () => {
    expect(zh['import.title']).toBe('导入提示词')
    expect(zh['export.passphrase']).toBe('加密口令（可选）')
    expect(zh['webdav.status.ok']).toBe('已同步')
    expect(zh['sources.title']).toBe('源管理')
    expect(zh['safety.section.maintenance']).toBe('⑤ 存储维护')
    expect(zh['safety.persist.title']).toBe('浏览器持久化配额')
    expect(zh['safety.section.opfs']).toBe('④ OPFS 轮转历史')
    expect(zh['safety.about.title']).toBe('关于 Tauri / 云端数据库')
    expect(zh['safety.about.colon']).toBe('：')
    expect(zh['settings.tab.safety']).toBe('数据安全')
    expect(zh['import.decision.capNote']).toBe('（已选 {picked} 条，被「仅导入前 {cap} 条」限制）')
    expect(zh['export.scope.warn']).toBe(
      '当前只导出 {scoped} / {total} 条。作为备份使用时请选择「全部条目」， 否则其余条目不会进入备份包。',
    )
  })

  it('插值在 zh/en 下均正常替换', () => {
    expect(translate('zh', 'import.toast.sourceCreated', { name: '甲', added: 1, updated: 2, skipped: 3 })).toBe(
      '已创建源「甲」，导入 1 条（更新 2，跳过 3）',
    )
    expect(translate('en', 'import.toast.sourceCreated', { name: 'A', added: 1, updated: 2, skipped: 3 })).toBe(
      'Created source "A" and imported 1 (updated 2, skipped 3)',
    )
    expect(translate('zh', 'export.scope.filtered', { count: 3, label: '全部' })).toBe('当前筛选结果（3 条）· 全部')
    expect(translate('zh', 'safety.maintenance.done', { versions: 1, trashed: 2, orphans: 3, presets: 4 })).toBe(
      '清理完成：版本历史 1 条、回收站 2 条、孤儿版本 3 条、孤儿预设 4 条',
    )
  })
})

describe('阶段 2 组件中英文切换', () => {
  it('ExportDialog：标题/标签/按钮随语言切换，zh 保持原文', () => {
    const prompt = makePrompt()
    render(
      <ExportDialog
        open
        onClose={() => {}}
        scoped={[prompt]}
        all={[prompt]}
        groups={[]}
        sources={[]}
        scopeLabel="全部"
      />,
    )
    expect(screen.getByText('包含版本历史')).toBeTruthy()
    expect(screen.getByLabelText('加密口令（可选）')).toBeTruthy()
    expect(screen.getByRole('button', { name: '导出' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Include version history')).toBeTruthy()
    expect(screen.getByLabelText('Encryption passphrase (optional)')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Export' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()

    act(() => {
      setLang('zh')
    })
    expect(screen.getByText('包含版本历史')).toBeTruthy()
    expect(screen.getByRole('button', { name: '导出' })).toBeTruthy()
  })

  it('WebdavConnectionForm：服务器/同步保护/自动同步文案随语言切换', () => {
    render(
      <WebdavConnectionForm
        cfg={makeConfig()}
        onChange={() => {}}
        allowPrivate={false}
        onToggleAllowPrivate={() => {}}
      />,
    )
    expect(screen.getByText('服务器')).toBeTruthy()
    expect(screen.getByText('同步保护')).toBeTruthy()
    expect(screen.getByText('自动同步')).toBeTruthy()
    expect(screen.getByText('WebDAV 地址')).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Server')).toBeTruthy()
    expect(screen.getByText('Sync protection')).toBeTruthy()
    expect(screen.getByText('Auto sync')).toBeTruthy()
    expect(screen.getByText('WebDAV URL')).toBeTruthy()
  })

  it('SourcesDialog：中文保持原样，切换英文后标题与表单文案变化', () => {
    render(<SourcesDialog open onClose={() => {}} sources={[makeSource()]} groups={[]} />)
    expect(screen.getByText('源管理')).toBeTruthy()
    expect(screen.getByText('新增源')).toBeTruthy()
    expect(screen.getByText('启用')).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Manage sources')).toBeTruthy()
    expect(screen.getByText('Add source')).toBeTruthy()
    expect(screen.getByText('Enabled')).toBeTruthy()
  })

  it('PersistenceSection：安全面板存储层文案随语言切换', () => {
    render(
      <PersistenceSection
        st={makeSafetyStatus()}
        busy=""
        onBusyChange={() => {}}
        onMsg={() => {}}
        onRefresh={() => {}}
      />,
    )
    expect(screen.getByText('浏览器持久化配额')).toBeTruthy()
    expect(screen.getByText('① 存储层')).toBeTruthy()
    expect(screen.getByText('申请')).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Browser persistent storage quota')).toBeTruthy()
    expect(screen.getByText('① Storage layer')).toBeTruthy()
    expect(screen.getByText('Request')).toBeTruthy()
  })

  it('ImportPreviewStep：导入预览文案随语言切换', () => {
    render(
      <ImportPreviewStep
        raws={[{ title: '', content: '内容' }]}
        mapping={[{ source: 'name', target: 'title' }]}
        detectedFmt="json"
        picked={new Set([0])}
        allPicked
        onTogglePicked={() => {}}
        onSetPicked={() => {}}
        onToggleAll={() => {}}
        cap=""
        capN={0}
        onCapChange={() => {}}
        effectivePickedCount={1}
        previewLimit={300}
        onExpandPreview={() => {}}
      />,
    )
    expect(screen.getByText('识别格式：json')).toBeTruthy()
    expect(screen.getByText('字段映射：')).toBeTruthy()
    expect(screen.getByText('（无标题）')).toBeTruthy()
    expect(screen.getByText('全选 / 取消（共 1 条，已选 1）')).toBeTruthy()

    act(() => {
      setLang('en')
    })
    expect(screen.getByText('Detected format: json')).toBeTruthy()
    expect(screen.getByText('Field mapping:')).toBeTruthy()
    expect(screen.getByText('(Untitled)')).toBeTruthy()
    expect(screen.getByText('Select / deselect all (1 total, 1 selected)')).toBeTruthy()
  })
})
