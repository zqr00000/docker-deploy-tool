import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import {
  Card,
  Select,
  Button,
  Space,
  Typography,
  message,
  Input,
  Table,
  Tag,
  Tooltip,
  Progress,
  List,
  Empty,
  Spin,
  Modal,
  Popconfirm
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import {
  SwapOutlined,
  FolderOutlined,
  FileOutlined,
  ArrowUpOutlined,
  ArrowLeftOutlined,
  ArrowRightOutlined,
  ReloadOutlined,
  HomeOutlined,
  LinkOutlined,
  LoadingOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  ClockCircleOutlined,
  ClearOutlined,
  CloudUploadOutlined,
  CloudDownloadOutlined,
  FolderAddOutlined,
  FileAddOutlined,
  EditOutlined,
  DeleteOutlined,
  FileTextOutlined
} from '@ant-design/icons'
import { useServers } from '../../context/ServerContext'
// Monaco 本地化配置（side-effect：配置 loader 与 worker，必须在编辑器挂载前执行）
import '../../components/monaco-setup'
import Editor from '@monaco-editor/react'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import * as yaml from 'js-yaml'

const { Text, Title } = Typography

// YAML 实时语法检查：通过 Monaco marker（红色波浪线）在编辑器中即时标出错误
const YAML_CHECK_OWNER = 'yaml-live-check'
const validateYamlModel = (editor: monaco.editor.IStandaloneCodeEditor) => {
  const model = editor.getModel()
  if (!model || model.getLanguageId() !== 'yaml') return
  try {
    yaml.load(model.getValue())
    monaco.editor.setModelMarkers(model, YAML_CHECK_OWNER, [])
  } catch (e) {
    const err = e as { mark?: { line: number; column: number }; reason?: string; message?: string }
    const line = (err?.mark?.line ?? 0) + 1
    const col = (err?.mark?.column ?? 0) + 1
    monaco.editor.setModelMarkers(model, YAML_CHECK_OWNER, [{
      severity: monaco.MarkerSeverity.Error,
      message: (err?.reason || err?.message || 'YAML 语法错误') + (err?.mark ? ` (第 ${line} 行 第 ${col} 列)` : ''),
      startLineNumber: line,
      startColumn: col,
      endLineNumber: line,
      endColumn: col + 1
    }])
  }
}

// 根据文件名/扩展名识别 Monaco 语言（用于高亮与语法检查）
const langForFile = (name: string): string => {
  const lower = (name || '').toLowerCase()
  const ext = lower.split('.').pop() || ''
  if (ext === 'conf' && (lower.includes('nginx') || lower.includes('apache') || lower.includes('httpd'))) return 'ini'
  const byExt: Record<string, string> = {
    json: 'json', jsonc: 'json', yaml: 'yaml', yml: 'yaml',
    ini: 'ini', cfg: 'ini', conf: 'ini', properties: 'properties', env: 'ini',
    sh: 'shell', bash: 'shell', zsh: 'shell', py: 'python',
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', css: 'css', less: 'less', scss: 'scss',
    html: 'html', htm: 'html', xml: 'xml', xhtml: 'xml', plist: 'xml',
    md: 'markdown', markdown: 'markdown', sql: 'sql', toml: 'toml',
    log: 'log', out: 'log', err: 'log', 'error': 'log', debug: 'log',
    java: 'java', go: 'go', rs: 'rust', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp',
    php: 'php', rb: 'ruby', swift: 'swift', kt: 'kotlin', lua: 'lua'
  }
  if (byExt[ext]) return byExt[ext]
  if (lower.startsWith('dockerfile')) return 'dockerfile'
  if (lower === 'makefile' || ext === 'mk') return 'makefile'
  // 无扩展名的常见日志文件：messages / syslog / dpkg.log / nginx.access.log 等
  if (/\/(?:messages|syslog|kern\.log|boot\.log|auth\.log|daemon\.log|access\.log|error\.log)\b/i.test(lower)) return 'log'
  if (lower.endsWith('.log')) return 'log'
  return 'plaintext'
}

// 并发数存储 key（本地持久化）
const CONCURRENCY_KEY = 'fileTransferConcurrency'

// 大文件阈值：超过 5MB 禁用语法高亮/校验，避免 Monaco 与大 JSON/YAML parse 卡顿
const LARGE_FILE_LIMIT = 5 * 1024 * 1024

type DirEntryType = 'dir' | 'link' | 'file'
interface DirEntry {
  name: string
  type: DirEntryType
  size: number
  mtime: number
  mode?: number
}

type TaskStatus = 'queued' | 'transferring' | 'success' | 'error'
interface TransferTask {
  id: string
  serverId: string
  serverLabel: string
  destinationDir: string
  type: 'upload' | 'download'
  name: string
  local: string
  remote: string
  isDir?: boolean
  status: TaskStatus
  progress: number
  message?: string
}

type FileLocation = { side: 'local'; dir: string } | { side: 'remote'; dir: string; serverId: string }
type FileOperation = 'mkdir' | 'touch' | 'rename' | 'delete'
type DirectoryListing = { path: string; entries: DirEntry[] }
type OperationDraft = {
  location: FileLocation
  kind: Exclude<FileOperation, 'delete'>
  originalName?: string
}

const windowsLocal = window.electronAPI.platform === 'win32'
const validLocalName = (name: string) => !windowsLocal || (
  !/[<>:"/\\|?*\u0000-\u001f]|[. ]$/.test(name) &&
  !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(name)
)

const statusMeta: Record<TaskStatus, { color: string; label: string }> = {
  queued: { color: '#8e8e93', label: '排队中' },
  transferring: { color: '#0A84FF', label: '传输中' },
  success: { color: '#30D158', label: '已完成' },
  error: { color: '#FF453A', label: '失败' }
}

const fmtSize = (n: number): string => {
  if (!n) return n === 0 ? '0 B' : '-'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n
  let i = -1
  do { v /= 1024; i++ } while (v >= 1024 && i < units.length - 1)
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`
}

const fmtTime = (ms: number): string => {
  if (!ms) return '-'
  const d = new Date(ms)
  const pad = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// 拼接路径（统一用 / ，Windows 下 node fs 也兼容）
const joinPath = (base: string, name: string) => (base.endsWith('/') ? base + name : `${base}/${name}`)
const parentPath = (path: string, windows = false) => {
  const root = windows ? (path.match(/^(?:[A-Za-z]:|\/\/[^/]+\/[^/]+)\//)?.[0] ?? '/') : '/'
  const withoutTrailingSlash = path.replace(/\/+$/, '')
  const parent = withoutTrailingSlash.slice(0, withoutTrailingSlash.lastIndexOf('/') + 1)
  return parent.length > root.length ? parent.slice(0, -1) : root
}

const dirName = (p: string) => {
  const t = p.replace(/\/+$/, '')
  const idx = t.lastIndexOf('/')
  return t.slice(idx + 1) || t
}

// 双窗格表格（memo 隔离：右键菜单/其他 setState 不触发大表格重建）
interface PaneTableProps {
  entries: DirEntry[]
  loading: boolean
  columns: ColumnsType<DirEntry>
  selectedKeys: string[]
  onSelect: (keys: string[]) => void
  onDouble: (e: DirEntry) => void
  onCtx: (e: React.MouseEvent, entry: DirEntry) => void
  empty?: React.ReactNode
}
const PaneTable = React.memo(function PaneTable({ entries, loading, columns, selectedKeys, onSelect, onDouble, onCtx, empty }: PaneTableProps) {
  const body = (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
      {loading ? <div style={{ textAlign: 'center', padding: 40 }}><Spin /></div> : (
        <Table<DirEntry>
          rowKey="name" size="small" columns={columns} dataSource={entries}
          pagination={false}
          rowSelection={{ selectedRowKeys: selectedKeys, onChange: (k) => onSelect(k as string[]) }}
          onRow={(row) => ({
            onDoubleClick: () => onDouble(row),
            onContextMenu: (e) => onCtx(e, row)
          })}
        />
      )}
    </div>
  )
  return empty && !loading ? <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>{empty}</div> : body
})

/**
 * 文件传输（XFTP 式双窗格）
 * 左侧本地、右侧远程；双击/中间箭头传输；底部多任务队列（可配置并发、进度、失败重试）
 */
const FileTransfer: React.FC = () => {
  const { servers, connectServer } = useServers()
  const [selectedServer, setSelectedServer] = useState<string | undefined>(undefined)
  const selectedServerRef = useRef<string>()
  const mounted = useRef(false)

  // 页面固定高度：高度链已通过 CSS flex 传递（.app-content min-height:0 → KeepAlive div height:100%），
  // 根节点直接 height:'100%' 即可，无需 JS 测量（测量会读到被内容撑大后的错误高度）

  // 本地窗格
  const [localDirectory, setLocalDirectory] = useState<DirectoryListing | null>(null)
  const [localInput, setLocalInput] = useState('')
  const [localSel, setLocalSel] = useState<string[]>([])
  const [localLoading, setLocalLoading] = useState(false)
  const localRequest = useRef(0)
  const localNavigating = useRef(false)
  // 本地可用盘符（Windows 多盘切换；非 Windows 为空数组不显示选择器）
  const [drives, setDrives] = useState<string[]>([])
  const localPath = localDirectory?.path ?? ''

  // 远程窗格
  const [remoteDirectory, setRemoteDirectory] = useState<(DirectoryListing & { serverId: string }) | null>(null)
  const [remoteInput, setRemoteInput] = useState('/')
  const [remoteSel, setRemoteSel] = useState<string[]>([])
  const [remoteLoading, setRemoteLoading] = useState(false)
  const remoteRequest = useRef(0)
  const remoteNavigating = useRef(false)
  const remotePath = remoteDirectory?.path ?? '/'
  const remoteServer = servers.find(server => server.id === selectedServer)

  // 任务队列
  const [tasks, setTasks] = useState<TransferTask[]>([])
  const activeTasks = useRef(new Set<string>())

  // 并发上限（可配置）
  const [maxConcurrent, setMaxConcurrent] = useState(() => {
    const saved = Number(localStorage.getItem(CONCURRENCY_KEY))
    return Number.isInteger(saved) && saved >= 1 && saved <= 10 ? saved : 5
  })
  const loadLocal = useCallback(async (dir: string, refresh = false) => {
    const input = dir.trim()
    if (!input) { message.warning('请输入本地路径'); return }
    const normalized = windowsLocal ? input.replace(/\\/g, '/') : input
    const target = /^[A-Za-z]:$/.test(normalized) ? normalized + '/' : normalized
    if (windowsLocal ? !/^(?:[A-Za-z]:\/|\/\/[^/]+\/[^/]+)/.test(target) : !target.startsWith('/')) {
      message.warning('请输入本地绝对路径')
      return
    }
    const request = ++localRequest.current
    if (!refresh) {
      localNavigating.current = true
      setLocalLoading(true)
    }
    try {
      const r = await window.electronAPI.fileTransfer.listLocal(target)
      if (request !== localRequest.current) return
      if (r.success && r.entries) {
        setLocalDirectory({ path: target, entries: r.entries })
        if (!refresh) {
          setLocalInput(target)
          setLocalSel([])
        }
      } else {
        message.error(r.message || '读取目录失败')
      }
    } catch (error) {
      if (request === localRequest.current) message.error(`读取目录失败: ${(error as Error).message}`)
    } finally {
      if (!refresh && request === localRequest.current) {
        localNavigating.current = false
        setLocalLoading(false)
      }
    }
  }, [])

  const goLocalHome = useCallback(async () => {
    const request = localRequest.current
    try {
      const r = await window.electronAPI.fileTransfer.homeLocal()
      if (request !== localRequest.current) return
      if (r.success && r.path) await loadLocal(r.path)
      else message.error(r.message || '无法读取本地主目录')
    } catch (error) {
      if (request === localRequest.current) message.error(`无法读取本地主目录: ${(error as Error).message}`)
    }
  }, [loadLocal])

  useEffect(() => {
    mounted.current = true
    void goLocalHome()
    let active = true
    window.electronAPI.fileTransfer.listDrives().then(result => {
      if (active && result.success && result.drives) setDrives(result.drives)
    }).catch(error => {
      if (active) message.error(`无法读取本地盘符: ${(error as Error).message}`)
    })
    return () => {
      mounted.current = false
      active = false
      localRequest.current += 1
      localNavigating.current = false
      remoteRequest.current += 1
      remoteNavigating.current = false
    }
  }, [goLocalHome])

  // 远程窗格：切换服务器后默认根目录
  const loadRemote = useCallback(async (serverId: string, dir: string, refresh = false) => {
    if (serverId !== selectedServerRef.current) return
    const target = dir.trim()
    if (!target.startsWith('/')) { message.warning('请输入以 / 开头的远程路径'); return }
    const request = ++remoteRequest.current
    if (!refresh) {
      remoteNavigating.current = true
      setRemoteLoading(true)
    }
    try {
      const r = await window.electronAPI.fileTransfer.listRemote(serverId, target)
      if (request !== remoteRequest.current) return
      if (r.success && r.entries) {
        const sorted = [...r.entries].sort((a, b) =>
          Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name))
        setRemoteDirectory({ path: target, entries: sorted, serverId })
        if (!refresh) {
          setRemoteInput(target)
          setRemoteSel([])
        }
      } else {
        message.error(r.message || '读取远端目录失败')
      }
    } catch (error) {
      if (request === remoteRequest.current) message.error(`读取远端目录失败: ${(error as Error).message}`)
    } finally {
      if (!refresh && request === remoteRequest.current) {
        remoteNavigating.current = false
        setRemoteLoading(false)
      }
    }
  }, [])

  const changeServer = useCallback((serverId: string | undefined) => {
    selectedServerRef.current = serverId
    remoteRequest.current += 1
    setSelectedServer(serverId)
    setRemoteDirectory(null)
    setRemoteSel([])
    setRemoteInput('/')
    const server = servers.find(item => item.id === serverId)
    if (server && (server.status === 'online' || server.status === 'connecting')) {
      void loadRemote(server.id, '/')
    } else {
      remoteNavigating.current = false
      setRemoteLoading(false)
    }
  }, [loadRemote, servers])

  useEffect(() => {
    if (selectedServer && !remoteServer) changeServer(undefined)
  }, [selectedServer, remoteServer, changeServer])

  const connectRemoteServer = async () => {
    if (!remoteServer) return
    const result = await connectServer(remoteServer)
    if (!mounted.current || remoteServer.id !== selectedServerRef.current) return
    if (result.success) void loadRemote(remoteServer.id, remotePath)
    else message.error(result.message || 'SSH 连接失败')
  }

  const currentPanes = useRef({ localDirectory, remoteDirectory })
  currentPanes.current = { localDirectory, remoteDirectory }
  const refreshPane = useCallback((location: FileLocation) => {
    if (!mounted.current) return
    const panes = currentPanes.current
    if (location.side === 'local') {
      if (!localNavigating.current && panes.localDirectory?.path === location.dir) void loadLocal(location.dir, true)
    } else if (!remoteNavigating.current && panes.remoteDirectory?.path === location.dir && panes.remoteDirectory.serverId === location.serverId) {
      void loadRemote(location.serverId, location.dir, true)
    }
  }, [loadLocal, loadRemote])

  // 任务进度
  useEffect(() => {
    const remove = window.electronAPI.fileTransfer.onProgress(({ taskId, transferred, total }) => {
      setTasks(prev => prev.map(x =>
        x.id === taskId && x.status === 'transferring' && total > 0
          ? { ...x, progress: Math.min(100, Math.round((transferred / total) * 100)) }
          : x
      ))
    })
    return remove
  }, [])

  // 文件夹传输按文件粒度回调：展示当前传输中的文件名
  useEffect(() => {
    const remove = window.electronAPI.fileTransfer.onFileProgress(({ taskId, local, status, message }) => {
      if (status === 'done') return
      const detail = status === 'start' ? `正在传输：${local.split(/[\\/]/).pop() || local}` : message
      setTasks(prev => prev.map(x => x.id === taskId && x.status === 'transferring' ? { ...x, message: detail } : x))
    })
    return remove
  }, [])

  const runTask = useCallback(async (task: TransferTask) => {
    const { id, serverId, local, remote } = task
    try {
      const ft = window.electronAPI.fileTransfer
      let r: { success: boolean; message?: string; fileCount?: number }
      if (task.type === 'upload') {
        r = task.isDir
          ? await ft.uploadPath(serverId, local, remote, id)
          : await ft.upload(serverId, local, remote, id)
      } else {
        r = task.isDir
          ? await ft.downloadPath(serverId, remote, local, id)
          : await ft.download(serverId, remote, local, id)
      }
      setTasks(prev => prev.map(x =>
        x.id === id
          ? {
              ...x,
              status: r.success ? 'success' as TaskStatus : 'error' as TaskStatus,
              progress: r.success ? 100 : x.progress,
              message: r.success
                ? (task.isDir ? `完成，共 ${r.fileCount || 0} 个文件` : undefined)
                : (r.message || '未知错误')
            }
          : x
      ))
      if (r.success) {
        refreshPane(task.type === 'upload'
          ? { side: 'remote', dir: task.destinationDir, serverId }
          : { side: 'local', dir: task.destinationDir })
      }
    } catch (error) {
      setTasks(prev => prev.map(x => x.id === id ? { ...x, status: 'error', message: (error as Error).message } : x))
    } finally {
      activeTasks.current.delete(id)
    }
  }, [refreshPane])

  useEffect(() => {
    for (const task of tasks) {
      if (activeTasks.current.size >= maxConcurrent) break
      if (task.status !== 'queued' || activeTasks.current.has(task.id)) continue
      activeTasks.current.add(task.id)
      setTasks(prev => prev.map(x => x.id === task.id ? { ...x, status: 'transferring' } : x))
      void runTask(task)
    }
  }, [tasks, maxConcurrent, runTask])

  const canTransfer = Boolean(localDirectory && !localLoading && remoteDirectory && !remoteLoading && remoteServer)
  const enqueue = useCallback((type: TransferTask['type'], entries: DirEntry[]) => {
    if (!canTransfer || !remoteServer) {
      message.warning('请先打开本地和远程目录')
      return
    }
    if (type === 'download') {
      const invalidEntry = entries.find(entry => !validLocalName(entry.name))
      if (invalidEntry) {
        message.warning(`本地文件系统不支持名称：${invalidEntry.name}`)
        return
      }
    }
    const newTasks: TransferTask[] = entries.map(entry => ({
      id: crypto.randomUUID(),
      type,
      name: entry.name,
      serverId: remoteServer.id,
      serverLabel: `${remoteServer.name} (${remoteServer.host})`,
      destinationDir: type === 'upload' ? remotePath : localPath,
      isDir: entry.type === 'dir',
      local: joinPath(localPath, entry.name),
      remote: joinPath(remotePath, entry.name),
      status: 'queued',
      progress: 0
    }))
    setTasks(prev => [...prev, ...newTasks])
  }, [canTransfer, localPath, remotePath, remoteServer])

  const uploadSelected = () => {
    enqueue('upload', localDirectory?.entries.filter(entry => localSel.includes(entry.name)) ?? [])
    setLocalSel([])
  }

  const downloadSelected = () => {
    enqueue('download', remoteDirectory?.entries.filter(entry => remoteSel.includes(entry.name)) ?? [])
    setRemoteSel([])
  }

  const handleLocalDouble = useCallback((entry: DirEntry) => {
    if (entry.type === 'dir') void loadLocal(joinPath(localPath, entry.name))
    else enqueue('upload', [entry])
  }, [localPath, loadLocal, enqueue])

  const handleRemoteDouble = useCallback((entry: DirEntry) => {
    if (entry.type === 'dir' && selectedServer) void loadRemote(selectedServer, joinPath(remotePath, entry.name))
    else enqueue('download', [entry])
  }, [remotePath, selectedServer, loadRemote, enqueue])

  const retryTask = (taskId: string) => {
    const retryId = crypto.randomUUID()
    setTasks(prev => prev.map(x => x.id === taskId && x.status === 'error'
      ? { ...x, id: retryId, status: 'queued', progress: 0, message: undefined }
      : x))
  }
  const removeTask = (taskId: string) => setTasks(prev => prev.filter(x => x.id !== taskId))
  const clearFinished = () => setTasks(prev => prev.filter(x => x.status === 'queued' || x.status === 'transferring'))
  const runningCount = tasks.filter(x => x.status === 'queued' || x.status === 'transferring').length

  // 当前本地盘符（如 'C:' 或 '/'）；切换盘符时跳到该盘根目录
  const currentDrive = (() => {
    const m = localPath.match(/^[A-Za-z]:/)
    return m ? m[0] : (drives.length === 1 && drives[0] === '/') ? '/' : ''
  })()
  const switchDrive = (drive: string) => {
    const root = drive === '/' ? '/' : `${drive}/`
    void loadLocal(root)
  }

  const localLocation = useMemo<FileLocation | null>(() =>
    localPath && !localLoading ? { side: 'local', dir: localPath } : null
  , [localPath, localLoading])
  const remoteLocation = useMemo<FileLocation | null>(() =>
    remoteDirectory?.serverId === selectedServer && selectedServer && !remoteLoading
      ? { side: 'remote', dir: remotePath, serverId: selectedServer }
      : null
  , [remoteDirectory?.serverId, remotePath, selectedServer, remoteLoading])

  const [opModal, setOpModal] = useState<OperationDraft | null>(null)
  const [opName, setOpName] = useState('')
  const [opPending, setOpPending] = useState(false)
  const opPendingRef = useRef(false)

  // 执行本地/远端文件操作并刷新对应窗格
  const runOp = useCallback(async (location: FileLocation, op: FileOperation, name: string, newName?: string) => {
    const target = joinPath(location.dir, name)
    const to = newName === undefined ? undefined : joinPath(location.dir, newName)
    try {
      const r = location.side === 'local'
        ? await window.electronAPI.fileTransfer.localOp(op, target, to)
        : await window.electronAPI.fileTransfer.remoteOp(location.serverId, op, target, to)
      if (r.success) {
        message.success(r.message || '操作成功')
        refreshPane(location)
        return true
      }
      message.error(r.message || '操作失败')
    } catch (error) {
      message.error(`操作失败: ${(error as Error).message}`)
    }
    return false
  }, [refreshPane])

  const openOp = useCallback((location: FileLocation | null, kind: OperationDraft['kind'], originalName?: string) => {
    if (!location) return
    setOpName(originalName ?? (kind === 'touch' ? '新建文件.txt' : '新建文件夹'))
    setOpModal({ location, kind, originalName })
  }, [])
  const submitOp = async () => {
    if (!opModal || opPendingRef.current) return
    const name = opName.trim()
    if (!name) { message.warning('名称不能为空'); return }
    if (name === '.' || name === '..' || name.includes('/') || (opModal.location.side === 'local' && !validLocalName(name))) {
      message.warning('请输入有效的文件名或目录名')
      return
    }
    if (opModal.originalName === name) {
      setOpModal(null)
      return
    }
    opPendingRef.current = true
    setOpPending(true)
    try {
      const success = opModal.originalName === undefined
        ? await runOp(opModal.location, opModal.kind, name)
        : await runOp(opModal.location, 'rename', opModal.originalName, name)
      if (success) setOpModal(null)
    } finally {
      opPendingRef.current = false
      setOpPending(false)
    }
  }

  // 右键菜单状态（行 onContextMenu 打开）
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; location: FileLocation; entry: DirEntry } | null>(null)
  // 文本编辑器（打开文件 → 编辑 → 保存）
  const [editor, setEditor] = useState<{ location: FileLocation; path: string; name: string } | null>(null)
  const [editorContent, setEditorContent] = useState<string | null>(null)
  const [editorSaving, setEditorSaving] = useState(false)
  const editorRequest = useRef(0)
  const editorSavingRef = useRef(false)

  // 点击空白处关闭右键菜单
  useEffect(() => {
    const close = () => setCtxMenu(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [])

  // 打开文件到编辑器
  const closeEditor = () => {
    if (editorSavingRef.current) return
    editorRequest.current += 1
    setEditor(null)
  }

  const openEditor = async (location: FileLocation, name: string) => {
    const path = joinPath(location.dir, name)
    const request = ++editorRequest.current
    setEditor({ location, path, name })
    setEditorContent(null)
    try {
      const r = location.side === 'local'
        ? await window.electronAPI.fileTransfer.readLocal(path)
        : await window.electronAPI.fileTransfer.readRemote(location.serverId, path)
      if (request !== editorRequest.current) return
      if (r.success && typeof r.content === 'string') {
        setEditorContent(r.content)
      } else {
        message.error(r.message || '读取失败')
        setEditor(null)
      }
    } catch (error) {
      if (request === editorRequest.current) {
        message.error(`读取失败: ${(error as Error).message}`)
        setEditor(null)
      }
    }
  }

  // 保存编辑器内容
  const saveEditor = async () => {
    if (!editor || editorContent === null || editorSavingRef.current) return
    // JSON / YAML 文件保存前本地语法检查（Monaco 标记 + parse 兜底；大文件跳过避免卡顿）
    const lang = langForFile(editor.name)
    const isLargeFile = editorContent.length > LARGE_FILE_LIMIT
    if (lang === 'json' && !editor.name.toLowerCase().endsWith('.jsonc') && !isLargeFile) {
      try {
        JSON.parse(editorContent)
      } catch (e) {
        message.error(`JSON 语法错误：${(e as Error).message}`)
        return
      }
    }
    if (lang === 'yaml' && !isLargeFile) {
      try {
        yaml.load(editorContent)
      } catch (e) {
        const err = e as { mark?: { line: number; column: number }; reason?: string; message?: string }
        message.error(`YAML 语法错误：${err?.reason || err?.message || '未知错误'}${err?.mark ? `（第 ${err.mark.line + 1} 行 第 ${err.mark.column + 1} 列）` : ''}`)
        return
      }
    }
    const { location } = editor
    editorSavingRef.current = true
    setEditorSaving(true)
    try {
      const r = location.side === 'local'
        ? await window.electronAPI.fileTransfer.writeLocal(editor.path, editorContent)
        : await window.electronAPI.fileTransfer.writeRemote(location.serverId, editor.path, editorContent)
      if (r.success) {
        message.success(r.message || '已保存')
        setEditor(null)
        refreshPane(location)
      } else {
        message.error(r.message || '保存失败')
      }
    } catch (error) {
      message.error(`保存失败: ${(error as Error).message}`)
    } finally {
      editorSavingRef.current = false
      setEditorSaving(false)
    }
  }

  // 右键菜单动作
  const onCtxAction = ({ key }: { key: string }) => {
    if (!ctxMenu) return
    const { location, entry } = ctxMenu
    setCtxMenu(null)
    if (location !== (location.side === 'local' ? localLocation : remoteLocation)) return
    switch (key) {
      case 'open':
        void openEditor(location, entry.name)
        break
      case 'enter':
        if (location.side === 'local') void loadLocal(joinPath(location.dir, entry.name))
        else void loadRemote(location.serverId, joinPath(location.dir, entry.name))
        break
      case 'upload':
      case 'download':
        enqueue(key, [entry])
        break
      case 'rename':
        openOp(location, 'rename', entry.name)
        break
      case 'delete':
        Modal.confirm({
          title: `删除 ${entry.name}？`,
          content: entry.type === 'dir' ? '仅可删除空目录' : joinPath(location.dir, entry.name),
          okText: '删除',
          cancelText: '取消',
          okButtonProps: { danger: true },
          onOk: async () => { await runOp(location, 'delete', entry.name) }
        })
        break
    }
  }

  const ctxItems = ctxMenu ? (() => {
    const { location: { side }, entry } = ctxMenu
    const isDir = entry.type === 'dir'
    const items: Array<{ key: string; label: string; danger?: boolean }> = []
    if (!isDir) {
      items.push({ key: 'open', label: side === 'local' ? '编辑打开' : '编辑打开（远程）' })
    } else {
      items.push({ key: 'enter', label: '进入文件夹' })
    }
    if (canTransfer) {
      items.push({ key: side === 'local' ? 'upload' : 'download', label: side === 'local' ? '上传到远程当前目录' : '下载到本地当前目录' })
    }
    items.push({ key: 'rename', label: '重命名' })
    items.push({ key: 'delete', label: '删除', danger: true })
    return items
  })() : []

  const makeColumns = useCallback((location: FileLocation | null): ColumnsType<DirEntry> => [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
      render: (name: string, row) => (
        <Space size={6}>
          {row.type === 'dir'
            ? <FolderOutlined style={{ color: '#FFB340' }} />
            : <FileOutlined style={{ color: '#aeaeb2' }} />}
          <span>{name}</span>
        </Space>
      )
    },
    {
      title: '大小',
      dataIndex: 'size',
      key: 'size',
      width: 90,
      align: 'right',
      render: (size: number, row) => row.type === 'dir' ? '-' : fmtSize(size)
    },
    {
      title: '修改时间',
      dataIndex: 'mtime',
      key: 'mtime',
      width: 130,
      render: (mtime: number) => fmtTime(mtime)
    },
    {
      title: '',
      key: 'ops',
      width: 64,
      align: 'center',
      render: (_: unknown, row) => location && (
          <Space size={0} onClick={e => e.stopPropagation()}>
            <Tooltip title="重命名">
              <Button size="small" type="text" icon={<EditOutlined style={{ fontSize: 12 }} />}
                onClick={() => openOp(location, 'rename', row.name)} />
            </Tooltip>
            <Popconfirm
              title="确认删除？"
              description={row.type === 'dir' ? '仅可删除空目录' : `删除文件 ${row.name}`}
              okText="删除" cancelText="取消" okButtonProps={{ danger: true }}
              onConfirm={async () => { await runOp(location, 'delete', row.name) }}
            >
              <Button size="small" type="text" icon={<DeleteOutlined style={{ fontSize: 12, color: '#FF453A' }} />} />
            </Popconfirm>
          </Space>
        )
    }
  ], [openOp, runOp])

  const handleLocalCtx = useCallback((e: React.MouseEvent, entry: DirEntry) => {
    e.preventDefault()
    if (localLocation) setCtxMenu({ x: e.clientX, y: e.clientY, location: localLocation, entry })
  }, [localLocation])
  const handleRemoteCtx = useCallback((e: React.MouseEvent, entry: DirEntry) => {
    e.preventDefault()
    if (remoteLocation) setCtxMenu({ x: e.clientX, y: e.clientY, location: remoteLocation, entry })
  }, [remoteLocation])
  const columnsLocal = useMemo(() => makeColumns(localLocation), [makeColumns, localLocation])
  const columnsRemote = useMemo(() => makeColumns(remoteLocation), [makeColumns, remoteLocation])

  return (
    <div style={{ padding: 24, height: '100%', display: 'flex', flexDirection: 'column', boxSizing: 'border-box', width: '100%', minHeight: 0, overflow: 'hidden' }}>
      <Title level={4} style={{ margin: '0 0 4px', flexShrink: 0 }}><SwapOutlined style={{ color: '#0A84FF', marginRight: 8 }} />文件传输</Title>
      <Text type="secondary" style={{ display: 'block', marginBottom: 12, flexShrink: 0, fontSize: 13 }}>
        双击文件或选中后点击箭头传输 · 双击文件夹进入 · 支持多选
      </Text>

      {/* 工具栏 */}
      <Card size="small" style={{ marginBottom: 12, borderRadius: 12, flexShrink: 0 }}>
        <Space wrap size="middle">
          <Text style={{ fontSize: 13 }}>目标服务器</Text>
          <Select
            style={{ width: 300 }}
            placeholder="请选择服务器"
            value={selectedServer}
            onChange={changeServer}
            allowClear
            options={servers.map(s => ({ value: s.id, label: `${s.name} (${s.host})` }))}
          />
          {remoteServer && remoteServer.status !== 'online' && (
            <Button
              size="small"
              icon={<LinkOutlined />}
              loading={remoteServer.status === 'connecting'}
              onClick={connectRemoteServer}
            >连接 SSH</Button>
          )}
          <Space size={6}>
            <Text style={{ fontSize: 12 }}>并发数</Text>
            <Select
              size="small" style={{ width: 70 }}
              value={maxConcurrent}
              onChange={v => { setMaxConcurrent(v); localStorage.setItem(CONCURRENCY_KEY, String(v)) }}
              options={Array.from({ length: 10 }, (_, i) => ({ value: i + 1, label: String(i + 1) }))}
            />
          </Space>
          {runningCount > 0 && <Tag color="blue" icon={<LoadingOutlined spin />} style={{ borderRadius: 999 }}>{runningCount} 个任务进行中</Tag>}
        </Space>
      </Card>

      {/* 主体：双窗格 + 右侧传输队列 */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', gap: 10 }}>
        {/* 左侧：双窗格 */}
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {/* 双窗格 */}
          <div style={{ flex: 1, minHeight: 0, display: 'flex', gap: 10 }}>
            {/* 本地窗格 */}
            <Card
              size="small" style={{ flex: 1, minWidth: 0, borderRadius: 12, display: 'flex', flexDirection: 'column' }}
              styles={{ body: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 12 } }}
              title={<Space size={6}><Text style={{ fontSize: 13 }}>本地</Text>{dirName(localPath) && <Tag style={{ borderRadius: 999 }}>{dirName(localPath)}</Tag>}</Space>}
          extra={<Space size={2}>
            <Tooltip title="新建文件"><Button size="small" type="text" icon={<FileAddOutlined />} onClick={() => openOp(localLocation, 'touch')} disabled={!localLocation} /></Tooltip>
            <Tooltip title="新建文件夹"><Button size="small" type="text" icon={<FolderAddOutlined />} onClick={() => openOp(localLocation, 'mkdir')} disabled={!localLocation} /></Tooltip>
            <Tooltip title="返回上级"><Button size="small" type="text" icon={<ArrowUpOutlined />} onClick={() => loadLocal(parentPath(localPath, windowsLocal))} disabled={!localLocation} /></Tooltip>
            <Tooltip title="主目录"><Button size="small" type="text" icon={<HomeOutlined />} onClick={goLocalHome} /></Tooltip>
            <Tooltip title="刷新"><Button size="small" type="text" icon={<ReloadOutlined />} onClick={() => loadLocal(localPath, true)} disabled={!localLocation} /></Tooltip>
          </Space>}
        >
          <div style={{ display: 'flex', gap: 4, marginBottom: 8, flexShrink: 0 }}>
            {/* 盘符切换（仅非 Windows 隐藏） */}
            {drives.length > 0 && !(drives.length === 1 && drives[0] === '/') && (
              <Select
                size="small" style={{ width: 88, flexShrink: 0 }}
                value={currentDrive}
                onChange={switchDrive}
                placeholder="选择盘符"
                options={drives.map(d => ({ value: d, label: `${d} 盘` }))}
              />
            )}
            <Input size="small" value={localInput} onChange={e => setLocalInput(e.target.value)}
              onPressEnter={() => loadLocal(localInput)} style={{ fontSize: 12 }} />
            <Button size="small" icon={<ArrowRightOutlined />} onClick={() => loadLocal(localInput)} />
          </div>
          {/* 内容区：内部滚动（容器内部永远需要滚动） */}
          <PaneTable
            entries={localDirectory?.entries ?? []} loading={localLoading}
            columns={columnsLocal}
            selectedKeys={localSel} onSelect={setLocalSel}
            onDouble={handleLocalDouble} onCtx={handleLocalCtx}
          />
        </Card>

        {/* 传输方向按钮 */}
        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 8, flexShrink: 0 }}>
          <Tooltip title="上传选中文件（本地 → 远程）">
            <Button icon={<CloudUploadOutlined />} size="large" style={{ borderColor: '#48484a', color: '#0A84FF' }} onClick={uploadSelected} disabled={!canTransfer || localSel.length === 0} />
          </Tooltip>
          <Tooltip title="下载选中文件（远程 → 本地）">
            <Button icon={<CloudDownloadOutlined />} size="large" style={{ borderColor: '#48484a', color: '#30D158' }} onClick={downloadSelected} disabled={!canTransfer || remoteSel.length === 0} />
          </Tooltip>
        </div>

        {/* 远程窗格 */}
        <Card
          size="small" style={{ flex: 1, minWidth: 0, borderRadius: 12, display: 'flex', flexDirection: 'column' }}
          styles={{ body: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 12 } }}
          title={<Space size={6}><Text style={{ fontSize: 13 }}>远程</Text>{dirName(remotePath) && <Tag style={{ borderRadius: 999 }}>{dirName(remotePath)}</Tag>}</Space>}
          extra={<Space size={2}>
            <Tooltip title="新建文件"><Button size="small" type="text" icon={<FileAddOutlined />} onClick={() => openOp(remoteLocation, 'touch')} disabled={!remoteLocation} /></Tooltip>
            <Tooltip title="新建文件夹"><Button size="small" type="text" icon={<FolderAddOutlined />} onClick={() => openOp(remoteLocation, 'mkdir')} disabled={!remoteLocation} /></Tooltip>
            <Tooltip title="返回上级"><Button size="small" type="text" icon={<ArrowUpOutlined />} onClick={() => selectedServer && loadRemote(selectedServer, parentPath(remotePath))} disabled={!remoteLocation} /></Tooltip>
            <Tooltip title="根目录"><Button size="small" type="text" icon={<HomeOutlined />} onClick={() => selectedServer && loadRemote(selectedServer, '/')} disabled={!selectedServer} /></Tooltip>
            <Tooltip title="刷新"><Button size="small" type="text" icon={<ReloadOutlined />} onClick={() => selectedServer && loadRemote(selectedServer, remotePath, !!remoteDirectory)} disabled={!selectedServer || remoteLoading} /></Tooltip>
          </Space>}
        >
          <div style={{ display: 'flex', gap: 4, marginBottom: 8, flexShrink: 0 }}>
            <Input size="small" value={remoteInput} onChange={e => setRemoteInput(e.target.value)}
              onPressEnter={() => selectedServer && loadRemote(selectedServer, remoteInput)} style={{ fontSize: 12 }} disabled={!selectedServer} />
            <Button size="small" icon={<ArrowLeftOutlined />} onClick={() => selectedServer && loadRemote(selectedServer, remoteInput)} disabled={!selectedServer} />
          </div>
          {/* 内容区：内部滚动（容器内部永远需要滚动） */}
          <PaneTable
            entries={remoteDirectory?.entries ?? []} loading={remoteLoading}
            columns={columnsRemote}
            selectedKeys={remoteSel} onSelect={setRemoteSel}
            onDouble={handleRemoteDouble} onCtx={handleRemoteCtx}
            empty={!remoteDirectory ? (
              <Empty
                description={remoteServer ? '连接 SSH 后打开远程目录' : '请先选择服务器'}
                style={{ padding: 40 }}
              />
            ) : undefined}
          />
        </Card>
          </div>
        </div>

        {/* 右侧：传输队列（竖排占满高度） */}
        <Card
          size="small"
          style={{ width: 300, flexShrink: 0, borderRadius: 12, display: 'flex', flexDirection: 'column' }}
          styles={{ body: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: '8px 10px' } }}
          title={<Space><span style={{ fontSize: 13 }}>传输队列</span><Tag style={{ borderRadius: 999 }}>{tasks.length}</Tag></Space>}
          extra={tasks.some(x => x.status === 'success' || x.status === 'error')
            ? <Button size="small" type="text" icon={<ClearOutlined />} onClick={clearFinished} style={{ fontSize: 12 }}>清除已完成</Button>
            : undefined}
        >
          {tasks.length === 0 ? (
            <Empty description="暂无传输任务" style={{ padding: '12px 0' }} image={Empty.PRESENTED_IMAGE_SIMPLE} />
          ) : (
            <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
              <List
                size="small"
                dataSource={tasks}
                renderItem={(task) => (
                  <List.Item
                    style={{ padding: '6px 4px' }}
                    actions={[
                      task.status === 'error'
                        ? <Button key="r" size="small" type="text" icon={<ReloadOutlined />} onClick={() => retryTask(task.id)}>重试</Button>
                        : task.status === 'success'
                          ? <Button key="d" size="small" type="text" icon={<CloseCircleOutlined />} onClick={() => removeTask(task.id)} />
                          : null
                    ]}
                  >
                    <List.Item.Meta
                      avatar={task.status === 'transferring'
                        ? <LoadingOutlined style={{ fontSize: 15, color: '#0A84FF' }} spin />
                        : task.status === 'success'
                          ? <CheckCircleOutlined style={{ fontSize: 15, color: '#30D158' }} />
                          : task.status === 'error'
                            ? <CloseCircleOutlined style={{ fontSize: 15, color: '#FF453A' }} />
                            : <ClockCircleOutlined style={{ fontSize: 15, color: '#8e8e93' }} />}
                      title={<Space size={6}>
                        <span style={{ fontSize: 12 }}>{task.type === 'upload' ? <CloudUploadOutlined /> : <CloudDownloadOutlined />} {task.name}</span>
                        <Tag color={statusMeta[task.status].color} style={{ borderRadius: 999, fontSize: 10, margin: 0 }}>{statusMeta[task.status].label}</Tag>
                      </Space>}
                      description={<div style={{ width: '100%' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 2 }}>
                          <span style={{ color: '#8e8e93', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginRight: 8 }}>
                            <Tooltip title={`${task.serverLabel} · ${task.remote}`}>{task.serverLabel} · {task.remote}</Tooltip>
                          </span>
                          <span style={{ color: '#8e8e93', flexShrink: 0 }}>{task.progress}%</span>
                        </div>
                        {(task.status === 'queued' || task.status === 'transferring') && (
                          <Progress percent={task.progress} size="small" showInfo={false} strokeColor={task.status === 'transferring' ? '#0A84FF' : '#8e8e93'} />
                        )}
                        {task.message && <Text type={task.status === 'error' ? 'danger' : 'secondary'} style={{ display: 'block', fontSize: 11 }}>{task.message}</Text>}
                      </div>}
                    />
                  </List.Item>
                )}
              />
            </div>
          )}
        </Card>
      </div>

      {/* 右键菜单浮层：纯静态无动画，悬停即时高亮 */}
      {ctxMenu && (
        <div
          style={{
            position: 'fixed', left: ctxMenu.x, top: ctxMenu.y, zIndex: 3000, minWidth: 170,
            background: 'var(--app-bg-color, #ffffff)', // 实心背景，避免透出下层表格文字
            borderRadius: 8,
            padding: 4,
            boxShadow: '0 6px 20px rgba(0,0,0,0.28)',
            border: '1px solid var(--app-border-color, #48484a)'
          }}
          onClick={e => e.stopPropagation()}
          onContextMenu={e => e.preventDefault()}
        >
          {ctxItems.map(it => (
            <div
              key={it.key}
              onClick={() => onCtxAction(it)}
              style={{
                padding: '6px 12px', fontSize: 12, cursor: 'pointer', borderRadius: 6,
                color: it.danger ? '#FF453A' : undefined,
                transition: 'none'
              }}
              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = 'var(--app-hover-bg, rgba(120,120,128,0.16))' }}
              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = 'transparent' }}
            >
              {it.label}
            </div>
          ))}
        </div>
      )}

      {/* 文本编辑器（打开/编辑/保存）：按扩展名识别语言 → 语法高亮 + 语法检查 */}
      <Modal
        title={editor ? <Space><FileTextOutlined style={{ color: '#0A84FF' }} /><span>{editor.name}</span><Tag style={{ borderRadius: 999 }}>{editor.location.side === 'local' ? '本地' : '远程'}</Tag><Tag color="blue" style={{ borderRadius: 999 }}>{langForFile(editor.name)}</Tag></Space> : ''}
        open={!!editor}
        onCancel={closeEditor}
        destroyOnClose
        width={820}
        footer={<Space>
          <Button onClick={closeEditor} disabled={editorSaving}>取消</Button>
          <Button type="primary" loading={editorSaving} onClick={saveEditor} disabled={editorContent === null}>保存</Button>
        </Space>}
      >
        {editorContent === null ? <div style={{ textAlign: 'center', padding: 40 }}><Spin /></div> : (
          <Editor
            height="420px"
            // 大文件关闭语法高亮（Monaco 对超大文本的 tokenize 会卡顿），仅保留纯文本编辑
            language={editor ? (editorContent.length > LARGE_FILE_LIMIT ? 'plaintext' : langForFile(editor.name)) : 'plaintext'}
            value={editorContent}
            onChange={(v) => setEditorContent(v || '')}
            onMount={(ed) => {
              // YAML 实时语法检查：编辑过程中即时标错（保存按钮侧另有兜底拦截；大文件跳过）
              const isLarge = ed.getValue().length > LARGE_FILE_LIMIT
              if (!isLarge) validateYamlModel(ed)
              ed.getModel()?.onDidChangeContent(() => {
                if (ed.getValue().length <= LARGE_FILE_LIMIT) validateYamlModel(ed)
              })
            }}
            theme={document.documentElement.getAttribute('data-theme') === 'dark' ? 'vs-dark' : 'light'}
            options={{
              fontSize: 12,
              minimap: { enabled: false },
              wordWrap: 'on',
              scrollBeyondLastLine: false,
              automaticLayout: true,
              readOnly: editorSaving,
              tabSize: 2,
              lineNumbersMinChars: 3,
              padding: { top: 8 }
            }}
          />
        )}
      </Modal>

      {/* 新建文件夹 / 新建文件 / 重命名 弹窗 */}
      <Modal
        title={opModal?.kind === 'rename' ? '重命名' : opModal?.kind === 'touch' ? '新建文件' : '新建文件夹'}
        open={!!opModal}
        onOk={submitOp}
        onCancel={() => { if (!opPendingRef.current) setOpModal(null) }}
        confirmLoading={opPending}
        okText="确定" cancelText="取消"
        width={360}
      >
        <Input
          value={opName}
          disabled={opPending}
          onChange={e => setOpName(e.target.value)}
          placeholder="请输入名称"
          onPressEnter={submitOp}
          autoFocus
        />
      </Modal>
    </div>
  )
}

export default FileTransfer
