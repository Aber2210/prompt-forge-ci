import { useEffect, useRef, useState } from 'react'
import type { RawPrompt, SourceFormat } from '../../lib/types.ts'
import {
  detectFormat,
  fetchText,
  parsePromptsDetailed,
  readFileText,
  type FieldMapping,
  type ProxyMode,
} from '../../lib/importers.ts'
import { decryptBundleJson, isEncryptedBundle } from '../../lib/bundle-crypto.ts'
import { previewBundle, setProxy as saveProxySetting, type ImportResult } from '../../lib/actions.ts'
import { getSetting } from '../../lib/db.ts'
import { HAS_NATIVE_HTTP } from '../../lib/http.ts'
import { useUI } from '../../store.ts'
import { useI18n } from '../../hooks/useI18n.ts'

/** 备份包体检预览（解析后先展示差异摘要，确认后才写库） */
interface BundlePreview {
  text: string
  preview: ImportResult
  name: string
}

type ImportMode = 'url' | 'file' | 'text'

interface Options {
  open: boolean
  /** 解析成功后的回调（由容器重置勾选并进入预览步骤） */
  onParsed: (count: number) => void
}

/** 文本是否为加密封套 JSON（仅识别顶层封套，普通提示词 JSON 不命中，也不触发大文本重复解析） */
function looksLikeEncryptedBundle(text: string): boolean {
  const t = text.trim()
  if (!t.startsWith('{')) return false
  try {
    return isEncryptedBundle(JSON.parse(t))
  } catch {
    return false
  }
}

/**
 * 导入入口与解析：来源选择（链接 / 文件 / 粘贴）、格式识别、解析结果与备份包体检。
 * 仅负责「文本 → 原始条目/字段映射/备份预览」，不涉及勾选与落库决策。
 *
 * 加密备份包：识别封套后不进入 parsePromptsDetailed，只暂存密文与来源名；
 * 口令仅存在组件内存中，由用户主动点击「解密并预览」触发一次 PBKDF2 派生，
 * 不放进 effect 依赖、不写 DB/localStorage/日志；切换来源或重置即清理。
 */
export function useImportParse({ open, onParsed }: Options) {
  const toast = useUI((s) => s.toast)
  const { t } = useI18n()
  const [mode, setMode] = useState<ImportMode>('url')
  const [url, setUrl] = useState('')
  // 当前非空预览/解析结果对应的已抓取 URL：手改 URL 后旧预览立即失效并清空，防 A 条目存到 B 源下（F-34）
  const [fetchedUrl, setFetchedUrl] = useState<string | null>(null)
  const [format, setFormat] = useState<SourceFormat>('auto')
  // 代理偏好统一走 Dexie settings（与设置面板/自动同步同源）。
  // 原来读 localStorage['pf:proxy']，两边互不相认，表现为「设置时好时坏」
  const [proxy, setProxy] = useState<ProxyMode>('direct')
  useEffect(() => {
    if (!open) return
    void getSetting<ProxyMode>('proxy', 'direct').then(setProxy)
  }, [open])
  const [headers, setHeaders] = useState('')
  const [rawText, setRawText] = useState('')
  const [file, setFile] = useState<File | null>(null)

  const [loading, setLoading] = useState(false)
  const [raws, setRaws] = useState<RawPrompt[]>([])
  const [parseErrors, setParseErrors] = useState<{ syntax: number; invalidItem: number } | null>(null)
  const [mapping, setMapping] = useState<FieldMapping>([])
  const [detectedFmt, setDetectedFmt] = useState<SourceFormat>('auto')
  const [sourceName, setSourceName] = useState('')
  const [bundle, setBundle] = useState<BundlePreview | null>(null)

  // 加密备份包待解密状态：密文 + 来源名常驻；口令/错误只属于本次交互
  const [encrypted, setEncrypted] = useState<{ text: string; name: string } | null>(null)
  const [passphrase, setPassphrase] = useState('')
  const [decrypting, setDecrypting] = useState(false)
  const [decryptError, setDecryptError] = useState('')
  // 异步解密代次：重置/切换来源后让在途解密结果失效，避免把旧包写进新流程
  const decryptSeq = useRef(0)
  // 抓取/解析代次：切模式、换 URL 重抓或重置时让旧的在途响应失效，避免迟到结果写回新预览
  const fetchSeq = useRef(0)

  const changeProxy = (v: ProxyMode) => {
    setProxy(v)
    void saveProxySetting(v)
  }

  const clearEncryptedState = () => {
    decryptSeq.current++
    setEncrypted(null)
    setPassphrase('')
    setDecryptError('')
    setDecrypting(false)
  }

  /** 进入「加密备份包待解密」状态：清空旧的解析结果/备份预览，避免误用上一份数据 */
  const beginEncrypted = (text: string, name: string) => {
    setRaws([])
    setMapping([])
    setParseErrors(null)
    setBundle(null)
    setEncrypted({ text, name })
  }

  const resetParse = () => {
    clearEncryptedState()
    setRaws([])
    setFile(null)
    setRawText('')
    setUrl('')
    setSourceName('')
    setFetchedUrl(null)
    fetchSeq.current++
    clearPreviewData()
  }

  // 清空预览数据（raws/mapping/bundle/解析告警）：切模式或新抓取失败时必须清旧预览，防止以 URL B 导入来源 A 条目（F-34）
  const clearPreviewData = () => {
    setRaws([])
    setMapping([])
    setBundle(null)
    setParseErrors(null)
  }

  const changeMode = (m: ImportMode) => {
    clearEncryptedState()
    fetchSeq.current++
    clearPreviewData()
    setFetchedUrl(null)
    setMode(m)
  }

  /** 替换裸 URL setter：手动改 URL 偏离已抓取来源时清空旧预览、终止在途迟到写回（F-34） */
  const changeUrl = (next: string) => {
    setUrl(next)
    if (next !== fetchedUrl) {
      setFetchedUrl(null)
      fetchSeq.current++
      clearPreviewData()
      clearEncryptedState()
      setLoading(false)
    }
  }

  const changeRawText = (v: string) => {
    setRawText(v)
    // 编辑粘贴内容后旧密文/口令已不对应，清理掉加密态让用户重新解析
    if (encrypted) clearEncryptedState()
  }

  const loadText = async (text: string, name: string, seq?: number): Promise<number> => {
    const fmt = format === 'auto' ? detectFormat(text) : format
    setDetectedFmt(fmt)
    const { prompts: parsed, mapping: fmap, parseErrors: perr } = await parsePromptsDetailed(text, format, name)
    if (seq !== undefined && seq !== fetchSeq.current) return 0
    if (!parsed.length) throw new Error('没有解析到任何条目，请检查内容格式')
    setRaws(parsed)
    setMapping(fmap)
    setParseErrors(perr ?? null)
    setBundle(null)
    if (!sourceName) setSourceName(name.replace(/\.\w+$/, ''))
    // JSONL 存在解析失败行时明确提示跳过条数，不把系统性失败静默显示成「全部成功」（M-062）
    const errTotal = perr ? perr.syntax + perr.invalidItem : 0
    if (errTotal > 0) toast(t('import.toast.parseSkippedLines', { count: errTotal }), 'info')
    onParsed(parsed.length)
    return parsed.length
  }

  const doFetch = async () => {
    if (!url.trim()) return
    const seq = ++fetchSeq.current
    setLoading(true)
    clearEncryptedState()
    // 开始抓取新 URL 即清空旧来源预览并禁用 Next；失败路径同样保证 raws 为空（F-34/M-045）
    setFetchedUrl(null)
    clearPreviewData()
    try {
      const text = await fetchText(url, headers, proxy)
      if (seq !== fetchSeq.current) return
      setFetchedUrl(url)
      const name = url.split('/').pop() || '云端导入'
      if (looksLikeEncryptedBundle(text)) {
        beginEncrypted(text, name)
        toast(t('import.toast.encryptedDetected'), 'info')
        return
      }
      // 用 loadText 的返回值：raws 是 setState 后的旧值，首次恒为空串
      const n = await loadText(text, name, seq)
      if (seq !== fetchSeq.current) return
      toast(t('import.toast.parsed', { count: n }), 'info')
    } catch (e) {
      if (seq !== fetchSeq.current) return
      clearPreviewData()
      // 桌面端已经没有 CORS 问题，提示「换代理」只会误导
      toast(
        HAS_NATIVE_HTTP
          ? t('import.toast.fetchFailedDesktop', { msg: (e as Error).message })
          : t('import.toast.fetchFailedProxy', { msg: (e as Error).message }),
        'error',
      )
    } finally {
      if (seq === fetchSeq.current) setLoading(false)
    }
  }

  const doFile = async (f: File) => {
    setLoading(true)
    clearEncryptedState()
    try {
      const text = await readFileText(f)
      if (/\.json$/i.test(f.name) && /"format"\s*:\s*"prompt-forge"/.test(text)) {
        // 备份包体检：先算差异摘要（新增/更新/跳过/复活），用户确认后才写库。
        // 原来直接 importBundle，恢复错包时没有任何后悔机会
        const preview = await previewBundle(text)
        setBundle({ text, preview, name: f.name })
        return
      }
      if (looksLikeEncryptedBundle(text)) {
        beginEncrypted(text, f.name)
        return
      }
      await loadText(text, f.name)
    } catch (e) {
      toast(t('import.toast.parseFailed', { msg: (e as Error).message }), 'error')
    } finally {
      setLoading(false)
    }
  }

  const doParseText = async () => {
    setLoading(true)
    clearEncryptedState()
    try {
      if (looksLikeEncryptedBundle(rawText)) {
        beginEncrypted(rawText, '粘贴导入')
        toast(t('import.toast.encryptedDetected'), 'info')
        return
      }
      await loadText(rawText, '粘贴导入')
    } catch (e) {
      toast(t('import.toast.parseFailed', { msg: (e as Error).message }), 'error')
    } finally {
      setLoading(false)
    }
  }

  /**
   * 用户点击「解密并预览」时手动触发：只派生一次密钥，解密成功后直接走既有备份包体检。
   * 口令错误可原地重试；错误文案不泄露加密细节。
   */
  const decryptAndPreview = async () => {
    if (!encrypted || decrypting) return
    if (!passphrase.trim()) {
      setDecryptError('请输入解密口令')
      return
    }
    const seq = ++decryptSeq.current
    setDecrypting(true)
    setDecryptError('')
    try {
      const plain = await decryptBundleJson(encrypted.text, passphrase)
      if (seq !== decryptSeq.current) return
      let preview: ImportResult
      try {
        preview = await previewBundle(plain)
      } catch (e) {
        if (seq !== decryptSeq.current) return
        setDecryptError(`已解密，但备份包内容无效：${(e as Error).message}`)
        return
      }
      if (seq !== decryptSeq.current) return
      // 解密成功：立刻丢弃密文引用与内存中的口令，只保留明文供体检预览/确认导入
      setBundle({ text: plain, preview, name: encrypted.name })
      setEncrypted(null)
      setPassphrase('')
      setDecryptError('')
    } catch (e) {
      if (seq !== decryptSeq.current) return
      setDecryptError((e as Error).message || '口令错误或备份包已损坏')
    } finally {
      if (seq === decryptSeq.current) setDecrypting(false)
    }
  }

  return {
    mode,
    setMode: changeMode,
    url,
    setUrl: changeUrl,
    fetchedUrl,
    format,
    setFormat,
    proxy,
    changeProxy,
    headers,
    setHeaders,
    rawText,
    setRawText: changeRawText,
    file,
    setFile,
    loading,
    raws,
    parseErrors,
    mapping,
    detectedFmt,
    sourceName,
    setSourceName,
    bundle,
    encrypted,
    passphrase,
    setPassphrase,
    decrypting,
    decryptError,
    decryptAndPreview,
    resetParse,
    doFetch,
    doFile,
    doParseText,
  }
}
