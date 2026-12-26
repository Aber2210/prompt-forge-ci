/**
 * 测试用内存 OPFS：只实现资产存储用到的目录/文件句柄与可写流接口（getDirectoryHandle /
 * getFileHandle / removeEntry / getFile / createWritable(write/close/abort)）。
 * 用于在 jsdom（无真实 OPFS）中验证分块写入、失败清理与中止。
 */

interface FileNode {
  kind: 'file'
  bytes: Uint8Array
}

interface DirNode {
  kind: 'dir'
  children: Map<string, FileNode | DirNode>
}

const ROOT_DIR = 'prompt-forge'
const ASSETS_DIR = 'assets'

function dirNode(): DirNode {
  return { kind: 'dir', children: new Map() }
}

function fileNode(): FileNode {
  return { kind: 'file', bytes: new Uint8Array(0) }
}

async function chunkToBytes(chunk: unknown): Promise<Uint8Array> {
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk)
  if (chunk instanceof Blob) return new Uint8Array(await chunk.arrayBuffer())
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk.slice(0))
  if (ArrayBuffer.isView(chunk)) {
    const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    const copy = new Uint8Array(view.byteLength)
    copy.set(view)
    return copy
  }
  throw new Error('fake OPFS: 不支持的写入块类型')
}

export interface FakeOpfs {
  /** 失败/清理时被 removeEntry 的路径（相对 prompt-forge） */
  removed: string[]
  /** 被 writable.abort() 中断的路径 */
  aborted: string[]
  /** 每次 writable.write 的路径与字节数（用于断言分块写入） */
  writeChunks: { path: string; bytes: number }[]
  getBytes(projectId: string, filename: string): Uint8Array | undefined
  listFiles(projectId: string): string[]
  restore(): void
}

export function installFakeOpfs(): FakeOpfs {
  const root = dirNode()
  const removed: string[] = []
  const aborted: string[] = []
  const writeChunks: { path: string; bytes: number }[] = []

  function handleFor(node: DirNode | FileNode, path: string): unknown {
    const join = (name: string) => (path ? `${path}/${name}` : name)
    if (node.kind === 'file') {
      return {
        kind: 'file',
        async getFile() {
          return new File([node.bytes.slice()], path.split('/').pop() ?? 'file')
        },
        async createWritable() {
          let chunks: Uint8Array[] = []
          let closed = false
          return {
            async write(chunk: unknown) {
              const bytes = await chunkToBytes(chunk)
              if (closed) throw new Error('writable already closed')
              writeChunks.push({ path, bytes: bytes.byteLength })
              chunks.push(bytes)
            },
            async close() {
              if (closed) return
              closed = true
              const total = chunks.reduce((n, c) => n + c.byteLength, 0)
              const merged = new Uint8Array(total)
              let offset = 0
              for (const c of chunks) {
                merged.set(c, offset)
                offset += c.byteLength
              }
              node.bytes = merged
              chunks = []
            },
            async abort() {
              closed = true
              chunks = []
              aborted.push(path)
            },
          }
        },
      }
    }

    const dirHandle: Record<string, unknown> = {
      kind: 'directory',
      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        const existing = node.children.get(name)
        if (existing) {
          if (existing.kind !== 'dir') throw new Error(`不是目录：${join(name)}`)
          return handleFor(existing, join(name))
        }
        if (!options?.create) throw new Error(`目录不存在：${join(name)}`)
        const child = dirNode()
        node.children.set(name, child)
        return handleFor(child, join(name))
      },
      async getFileHandle(name: string, options?: { create?: boolean }) {
        const existing = node.children.get(name)
        if (existing) {
          if (existing.kind !== 'file') throw new Error(`不是文件：${join(name)}`)
          return handleFor(existing, join(name))
        }
        if (!options?.create) throw new Error(`文件不存在：${join(name)}`)
        const child = fileNode()
        node.children.set(name, child)
        return handleFor(child, join(name))
      },
      async removeEntry(name: string, options?: { recursive?: boolean }) {
        const existing = node.children.get(name)
        if (!existing) throw new Error(`条目不存在：${join(name)}`)
        if (existing.kind === 'dir' && existing.children.size > 0 && !options?.recursive) {
          throw new Error(`目录非空：${join(name)}`)
        }
        node.children.delete(name)
        removed.push(join(name))
      },
    }
    return dirHandle
  }

  function resolveDir(path: string): DirNode | undefined {
    let cur: DirNode | FileNode | undefined = root
    for (const seg of path.split('/')) {
      if (!seg) continue
      if (!cur || cur.kind !== 'dir') return undefined
      cur = cur.children.get(seg)
    }
    return cur?.kind === 'dir' ? cur : undefined
  }

  const original = Object.getOwnPropertyDescriptor(navigator, 'storage')
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => handleFor(root, '') },
  })

  return {
    removed,
    aborted,
    writeChunks,
    getBytes(projectId, filename) {
      const dir = resolveDir(`${ROOT_DIR}/${ASSETS_DIR}/${projectId}`)
      const node = dir?.children.get(filename)
      return node?.kind === 'file' ? node.bytes.slice() : undefined
    },
    listFiles(projectId) {
      const dir = resolveDir(`${ROOT_DIR}/${ASSETS_DIR}/${projectId}`)
      if (!dir) return []
      return [...dir.children.entries()].filter(([, n]) => n.kind === 'file').map(([name]) => name)
    },
    restore() {
      if (original) Object.defineProperty(navigator, 'storage', original)
      else Reflect.deleteProperty(navigator, 'storage')
    },
  }
}
