import { Client, ClientChannel, ConnectConfig, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'
import log from 'electron-log'
import { randomUUID } from 'crypto'
import { promises as fsp } from 'fs'
import path from 'path'
import { TextDecoder } from 'util'
import { shQuote, validateDockerRef } from './utils/shell'

export interface RemoteDirEntry {
  name: string
  type: 'dir' | 'file' | 'link' | 'other'
  size: number
  mtime: number
  mode: number
}

export interface SSHServerConfig {
  id: string
  host: string
  port: number
  username: string
  authType: 'password' | 'key'
  password?: string
  privateKey?: string
}

interface OperationResult {
  success: boolean
  message: string
}

interface ConnectResult extends OperationResult {
  alreadyConnected?: boolean
  duplicate?: boolean
}

interface CommandResult {
  success: boolean
  stdout: string
  stderr: string
  exitCode: number
}

interface SSHSession {
  config: SSHServerConfig
  client?: Client
  pending?: { promise: Promise<ConnectResult>; cancel: () => void }
  recovering: boolean
  reconnectAttempts: number
  reconnectTimer?: NodeJS.Timeout
  activeCommands: number
  commandQueue: Array<(acquired: boolean) => void>
}

type ConnectionStatus = 'online' | 'offline' | 'connecting'

type TransferProgress = (transferred: number, total: number) => void
type FileProgress = (info: {
  local: string
  remote: string
  status: 'start' | 'done' | 'error'
  message?: string
}) => void

interface SftpOperation {
  sftp: SFTPWrapper
  signal: AbortSignal
  progress: () => void
}

interface TreeTransfer {
  file: (local: string, remote: string) => Promise<void>
  fail: (local: string, remote: string, error: unknown) => void
}

function sftpValue<T>(run: (callback: (error: Error | undefined, value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    run((error, value) => error ? reject(error) : resolve(value))
  })
}

function sftpDone(run: (callback: (error?: Error | null) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    run(error => error ? reject(error) : resolve())
  })
}

class SSHService {
  private readonly sessions = new Map<string, SSHSession>()
  private readonly connectionTimeout = 30000
  private readonly onDemandTimeout = 10000
  private readonly sftpIdleTimeout = 60000
  private readonly maxConcurrentCommands = 5
  private readonly maxReconnectAttempts = 10
  private readonly maxCommandOutput = 32 * 1024 * 1024

  private friendlyConnectError(message: string): string {
    if (message.includes('All configured authentication methods failed')) {
      return 'SSH 认证失败：用户名、密码或私钥不正确，或服务器未启用该认证方式'
    }
    if (message.includes('ETIMEDOUT') || /timed?\s?out/i.test(message)) {
      return '连接超时：请检查网络连通性、服务器防火墙与安全组规则'
    }
    if (message.includes('ECONNREFUSED')) {
      return '连接被拒绝：请检查端口是否正确，或服务器 SSH 服务是否运行'
    }
    if (message.includes('EHOSTUNREACH') || message.includes('ENETUNREACH')) {
      return '网络不可达：请检查服务器地址与本地网络'
    }
    if (/handshake/i.test(message)) {
      return 'SSH 协议握手失败：请检查服务器的 SSH 服务及协议配置'
    }
    return message
  }

  async connect(config: SSHServerConfig, readyTimeout = this.connectionTimeout): Promise<ConnectResult> {
    let session = this.sessions.get(config.id)
    if (session) {
      const current = session.config
      const sameConfig = current.host === config.host && current.port === config.port &&
        current.username === config.username && current.authType === config.authType &&
        current.password === config.password && current.privateKey === config.privateKey
      if (!sameConfig) {
        this.disconnect(config.id)
        session = undefined
      }
    }
    if (!session) {
      session = {
        config: { ...config },
        recovering: false,
        reconnectAttempts: 0,
        activeCommands: 0,
        commandQueue: []
      }
      this.sessions.set(config.id, session)
    }
    if (session.client) {
      return { success: true, message: 'Already connected', alreadyConnected: true }
    }
    if (session.pending) {
      return { ...await session.pending.promise, duplicate: true }
    }
    return this.startConnect(session, readyTimeout)
  }

  private startConnect(session: SSHSession, readyTimeout: number): Promise<ConnectResult> {
    clearTimeout(session.reconnectTimer)
    session.reconnectTimer = undefined
    const { id, host, port, username, authType, password, privateKey } = session.config
    const config: ConnectConfig = {
      host,
      port,
      username,
      readyTimeout,
      keepaliveInterval: 30000,
      keepaliveCountMax: 3
    }
    if (authType === 'password' && password) config.password = password
    if (authType === 'key' && privateKey) config.privateKey = privateKey

    const client = new Client()
    let complete!: (result: ConnectResult) => void
    const promise = new Promise<ConnectResult>(resolve => { complete = resolve })
    const finish = (error?: string, cancelled = false) => {
      if (session.pending?.promise !== promise) return
      clearTimeout(timer)
      session.pending = undefined
      if (error !== undefined) {
        client.destroy()
        if (!cancelled) {
          log.warn(`SSH connection failed for ${id}: ${error}`)
          this.scheduleReconnect(session)
        }
        complete({ success: false, message: this.friendlyConnectError(error), ...(cancelled && { duplicate: true }) })
        return
      }
      session.client = client
      session.reconnectAttempts = 0
      session.recovering = false
      log.info(`SSH connected to ${host}:${port}`)
      complete({ success: true, message: 'Connection established' })
    }
    const lost = (message: string) => {
      if (session.client !== client) {
        finish(message)
        return
      }
      session.client = undefined
      session.recovering = true
      client.destroy()
      log.warn(`SSH connection lost for ${id}: ${message}`)
      this.scheduleReconnect(session)
    }

    const timer = setTimeout(() => finish('Connection timeout'), readyTimeout)
    session.pending = { promise, cancel: () => finish('SSH connection cancelled', true) }
    client.once('ready', () => finish())
    client.on('error', error => lost(error.message))
    client.once('end', () => lost('SSH connection ended'))
    client.once('close', () => lost('SSH connection closed'))
    try {
      client.connect(config)
    } catch (error) {
      finish((error as Error).message)
    }
    return promise
  }

  private scheduleReconnect(session: SSHSession): void {
    if (!session.recovering || session.reconnectAttempts >= this.maxReconnectAttempts) return
    const delay = Math.min(2000 * 2 ** session.reconnectAttempts, 60000)
    session.reconnectAttempts++
    session.reconnectTimer = setTimeout(() => {
      void this.startConnect(session, this.onDemandTimeout)
    }, delay)
  }

  disconnect(serverId: string): void {
    const session = this.sessions.get(serverId)
    if (!session) return

    this.sessions.delete(serverId)
    clearTimeout(session.reconnectTimer)
    session.pending?.cancel()
    const client = session.client
    session.client = undefined
    client?.destroy()
    for (const resume of session.commandQueue.splice(0)) resume(false)
  }

  disconnectAll(): void {
    for (const serverId of this.sessions.keys()) this.disconnect(serverId)
  }

  isConnected(serverId: string): boolean {
    return this.sessions.get(serverId)?.client !== undefined
  }

  getConnectionStatus(serverId: string): ConnectionStatus {
    const session = this.sessions.get(serverId)
    if (session?.client) return 'online'
    if (session?.pending || session?.reconnectTimer) return 'connecting'
    return 'offline'
  }

  getAllConnectionStatuses(): Map<string, ConnectionStatus> {
    return new Map(Array.from(this.sessions.keys(), id => [id, this.getConnectionStatus(id)]))
  }

  private async ensureClient(session?: SSHSession): Promise<Client | undefined> {
    if (!session || this.sessions.get(session.config.id) !== session) return undefined
    if (!session.client) {
      await (session.pending?.promise ?? this.startConnect(session, this.onDemandTimeout))
    }
    return session.client
  }

  private acquireCommandSlot(session: SSHSession): Promise<boolean> {
    if (session.activeCommands < this.maxConcurrentCommands) {
      session.activeCommands++
      return Promise.resolve(true)
    }
    return new Promise(resolve => session.commandQueue.push(resolve))
  }

  private releaseCommandSlot(session: SSHSession): void {
    const next = session.commandQueue.shift()
    if (next) next(true)
    else session.activeCommands--
  }

  private executeOnce(client: Client, command: string, timeout: number): Promise<CommandResult & { retryable?: boolean }> {
    return new Promise(resolve => {
      let channel: ClientChannel | undefined
      let finished = false
      let stdout = ''
      let stderr = ''
      let outputSize = 0
      const finish = (exitCode: number, error?: string, retryable = false) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        resolve({ success: exitCode === 0, stdout, stderr: error ?? stderr, exitCode, retryable })
      }
      const collect = (data: string, destination: 'stdout' | 'stderr') => {
        if (finished) return
        outputSize += Buffer.byteLength(data)
        if (outputSize > this.maxCommandOutput) {
          stdout = ''
          stderr = ''
          finish(-1, 'SSH 命令输出超过 32MB，远端执行结果未知')
          channel?.close()
          return
        }
        if (destination === 'stdout') stdout += data
        else stderr += data
      }
      const timer = setTimeout(() => {
        finish(-1, 'SSH 命令超时，远端执行结果未知')
        channel?.close()
      }, timeout)

      try {
        client.exec(command, (error, stream) => {
          if (finished) {
            if (!error) stream.close()
            return
          }
          if (error) {
            // 只有通道打开失败时，可以确定命令尚未发送。
            finish(-1, error.message, error.message.startsWith('(SSH) Channel open failure:'))
            return
          }

          channel = stream
          stream.setEncoding('utf8')
          stream.stderr.setEncoding('utf8')
          stream.on('data', (data: string) => collect(data, 'stdout'))
          stream.stderr.on('data', (data: string) => collect(data, 'stderr'))
          stream.once('close', (code?: number) => {
            finish(typeof code === 'number' ? code : -1, code == null ? 'SSH 通道已关闭，远端执行结果未知' : undefined)
          })
          stream.on('error', (err: Error) => {
            finish(-1, err.message)
            stream.close()
          })
          stream.stderr.on('error', (err: Error) => {
            finish(-1, err.message)
            stream.close()
          })
        })
      } catch (error) {
        finish(-1, (error as Error).message)
      }
    })
  }

  async executeCommand(
    serverId: string,
    command: string,
    maxRetries = 2,
    retryDelay = 1000,
    timeout = 30000
  ): Promise<CommandResult> {
    const disconnected: CommandResult = { success: false, stdout: '', stderr: 'Not connected to server', exitCode: -1 }
    const session = this.sessions.get(serverId)
    if (!session || !await this.acquireCommandSlot(session)) return disconnected
    try {
      for (let attempt = 0; ; attempt++) {
        const client = await this.ensureClient(session)
        if (!client) return disconnected

        const { retryable, ...result } = await this.executeOnce(client, command, timeout)
        if (!retryable || attempt >= maxRetries) return result
        await new Promise(resolve => setTimeout(resolve, retryDelay * (attempt + 1)))
      }
    } finally {
      this.releaseCommandSlot(session)
    }
  }

  async executeCommandStream(
    serverId: string,
    command: string,
    onData: (data: string) => void,
    onError: (data: string) => void,
    onClose: (code: number) => void,
    signal?: AbortSignal
  ): Promise<OperationResult> {
    if (signal?.aborted) return { success: false, message: 'SSH stream cancelled' }
    const client = await this.ensureClient(this.sessions.get(serverId))
    if (signal?.aborted) return { success: false, message: 'SSH stream cancelled' }
    if (!client) return { success: false, message: 'Not connected to server' }

    return new Promise(resolve => {
      let stream: ClientChannel | undefined
      let finished = false
      const finish = (message?: string) => {
        finished = true
        clearTimeout(timer)
        if (message) {
          signal?.removeEventListener('abort', cancel)
          resolve({ success: false, message })
        } else {
          resolve({ success: true, message: 'Stream started' })
        }
      }
      const cancel = () => {
        finish('SSH stream cancelled')
        stream?.close()
      }
      const timer = setTimeout(() => finish('SSH stream open timeout'), this.onDemandTimeout)
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        client.exec(command, (error, channel) => {
          if (finished) {
            if (!error) channel.close()
            return
          }
          if (error) {
            finish(error.message)
            return
          }

          stream = channel
          channel.setEncoding('utf8')
          channel.stderr.setEncoding('utf8')
          channel.on('data', (data: string) => onData(data))
          channel.stderr.on('data', (data: string) => onError(data))
          channel.on('error', (err: Error) => onError(err.message))
          channel.stderr.on('error', (err: Error) => onError(err.message))
          channel.once('close', (code?: number) => {
            signal?.removeEventListener('abort', cancel)
            onClose(typeof code === 'number' ? code : -1)
          })
          finish()
        })
      } catch (error) {
        finish((error as Error).message)
      }
    })
  }

  async getContainerLogs(
    serverId: string,
    containerId: string,
    options: { tail?: number; follow?: boolean; since?: string } = {},
    onData: (data: string) => void,
    onError: (data: string) => void,
    onClose: (code: number) => void,
    signal?: AbortSignal
  ): Promise<OperationResult> {
    const { tail = 100, follow = true, since } = options
    const invalidId = validateDockerRef(containerId, '容器名称或 ID')
    if (invalidId) return { success: false, message: invalidId }
    if (!Number.isSafeInteger(tail) || tail < 0) return { success: false, message: '日志行数必须是非负整数' }

    const command = [
      'docker logs --timestamps',
      `--tail ${tail}`,
      follow ? '--follow' : '',
      since ? `--since ${shQuote(since)}` : '',
      shQuote(containerId)
    ].filter(Boolean).join(' ')
    return this.executeCommandStream(serverId, command, onData, onError, onClose, signal)
  }

  private async withSftp<T>(serverId: string, run: (operation: SftpOperation) => Promise<T>): Promise<T> {
    const client = await this.ensureClient(this.sessions.get(serverId))
    if (!client) throw new Error('Not connected to server')

    return new Promise((resolve, reject) => {
      const controller = new AbortController()
      let channel: SFTPWrapper | undefined
      let timer: NodeJS.Timeout | undefined
      let settled = false
      const close = () => {
        if (settled) return false
        settled = true
        clearTimeout(timer)
        channel?.end()
        return true
      }
      const fail = (error: unknown) => {
        if (close()) {
          controller.abort(error)
          reject(error)
        }
      }
      const progress = () => { if (!settled) timer?.refresh() }

      timer = setTimeout(() => fail(new Error('SFTP 通道连接超时')), this.onDemandTimeout)
      try {
        client.sftp((error, sftp) => {
          if (settled) {
            if (!error) sftp.end()
            return
          }
          if (error) {
            fail(error)
            return
          }

          channel = sftp
          sftp.on('error', fail)
          sftp.once('close', () => fail(new Error('SFTP 通道已关闭')))
          clearTimeout(timer)
          timer = setTimeout(() => fail(new Error('SFTP 操作长时间无进度，已中止')), this.sftpIdleTimeout)
          void run({ sftp, signal: controller.signal, progress }).then(result => {
            if (close()) resolve(result)
          }, fail)
        })
      } catch (error) {
        fail(error)
      }
    })
  }

  async uploadFile(serverId: string, localPath: string, remotePath: string): Promise<OperationResult> {
    return this.uploadFileStream(serverId, localPath, remotePath)
  }

  async uploadContent(serverId: string, content: string | Buffer, remotePath: string): Promise<OperationResult> {
    try {
      await this.withSftp(serverId, ({ sftp }) => sftpDone(done => sftp.writeFile(remotePath, content, done)))
      return { success: true, message: 'Content uploaded successfully' }
    } catch (error) {
      return { success: false, message: (error as Error).message }
    }
  }

  private transferStep(operation: SftpOperation, onProgress?: TransferProgress): TransferProgress {
    let lastReport = 0
    return (transferred, total) => {
      if (operation.signal.aborted) return
      operation.progress()
      if (!onProgress || total <= 0) return
      const now = Date.now()
      if (transferred < total && now - lastReport < 100) return
      lastReport = now
      try {
        onProgress(Math.min(transferred, total), total)
      } catch (error) {
        log.warn('SFTP progress callback failed:', (error as Error).message)
      }
    }
  }

  private async putFile(operation: SftpOperation, localPath: string, remotePath: string, onProgress?: TransferProgress): Promise<void> {
    operation.signal.throwIfAborted()
    operation.progress()
    const report = this.transferStep(operation, onProgress)
    await sftpDone(done => operation.sftp.fastPut(localPath, remotePath, {
      step: (total, _chunk, fileSize) => report(total, fileSize)
    }, done))
    operation.signal.throwIfAborted()
  }

  private async getFile(operation: SftpOperation, remotePath: string, localPath: string, onProgress?: TransferProgress): Promise<void> {
    operation.signal.throwIfAborted()
    operation.progress()
    const report = this.transferStep(operation, onProgress)
    const temporary = path.join(path.dirname(localPath), `.yunduo-${randomUUID()}.part`)
    try {
      await sftpDone(done => operation.sftp.fastGet(remotePath, temporary, {
        step: (total, _chunk, fileSize) => report(total, fileSize)
      }, done))
      operation.signal.throwIfAborted()
      await fsp.rename(temporary, localPath)
    } catch (error) {
      await fsp.rm(temporary, { force: true }).catch(cleanup => {
        log.warn('SFTP temporary download cleanup failed:', cleanup.message)
      })
      throw error
    }
  }

  async uploadFileStream(
    serverId: string,
    localPath: string,
    remotePath: string,
    onProgress?: TransferProgress
  ): Promise<OperationResult> {
    try {
      const stat = await fsp.stat(localPath)
      if (!stat.isFile()) throw new Error('上传路径必须是普通文件')
      await this.withSftp(serverId, operation => this.putFile(operation, localPath, remotePath, onProgress))
      return { success: true, message: 'File uploaded successfully' }
    } catch (error) {
      return { success: false, message: (error as Error).message }
    }
  }

  async downloadFile(
    serverId: string,
    remotePath: string,
    localPath: string,
    onProgress?: TransferProgress
  ): Promise<OperationResult> {
    try {
      await this.withSftp(serverId, async operation => {
        const stat = await sftpValue<Stats>(done => operation.sftp.stat(remotePath, done))
        if (!stat.isFile()) throw new Error('下载路径必须是普通文件')
        await this.getFile(operation, remotePath, localPath, onProgress)
      })
      return { success: true, message: 'File downloaded successfully' }
    } catch (error) {
      return { success: false, message: (error as Error).message }
    }
  }

  async readRemoteFile(serverId: string, remotePath: string): Promise<{ success: boolean; content?: string; message?: string }> {
    try {
      const content = await this.withSftp(serverId, async ({ sftp, progress }) => {
        const limit = 50 * 1024 * 1024
        const stat = await sftpValue<Stats>(done => sftp.stat(remotePath, done))
        if (!stat.isFile()) throw new Error('只支持查看和编辑普通文本文件')
        if (stat.size > limit) throw new Error('文件超过 50MB，请使用终端处理')

        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of sftp.createReadStream(remotePath, { end: limit })) {
          chunks.push(chunk)
          size += chunk.length
          if (size > limit) throw new Error('文件超过 50MB，请使用终端处理')
          progress()
        }

        const data = Buffer.concat(chunks, size)
        try {
          if (data.includes(0)) throw new Error('Binary file')
          return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
        } catch {
          throw new Error('文件不是有效的 UTF-8 文本')
        }
      })
      return { success: true, content }
    } catch (error) {
      return { success: false, message: (error as Error).message }
    }
  }

  async listRemoteDir(serverId: string, remotePath: string): Promise<{ success: boolean; entries?: RemoteDirEntry[]; message?: string }> {
    try {
      const entries = await this.withSftp(serverId, async ({ sftp }) => {
        const list = await sftpValue<FileEntryWithStats[]>(done => sftp.readdir(remotePath, done))
        return list.filter(item => item.filename && item.filename !== '.' && item.filename !== '..')
          .map(({ filename, attrs }): RemoteDirEntry => ({
            name: filename,
            type: attrs.isDirectory() ? 'dir' : attrs.isSymbolicLink() ? 'link' : attrs.isFile() ? 'file' : 'other',
            size: attrs.size || 0,
            mtime: (attrs.mtime || 0) * 1000,
            mode: attrs.mode || 0
          }))
      })
      return { success: true, entries }
    } catch (error) {
      return { success: false, message: (error as Error).message }
    }
  }

  async remoteFileOp(
    serverId: string,
    op: 'mkdir' | 'touch' | 'rename' | 'delete',
    target: string,
    to?: string
  ): Promise<OperationResult> {
    try {
      const message = await this.withSftp(serverId, async ({ sftp }) => {
        switch (op) {
          case 'mkdir':
            await sftpDone(done => sftp.mkdir(target, done))
            return '目录已创建'
          case 'touch':
            await sftpDone(done => sftp.writeFile(target, '', { flag: 'wx' }, done))
            return '文件已创建'
          case 'rename':
            if (!to) throw new Error('请输入新的路径')
            await sftpDone(done => sftp.rename(target, to, done))
            return '重命名成功'
          case 'delete': {
            const stat = await sftpValue<Stats>(done => sftp.lstat(target, done))
            await sftpDone(done => stat.isDirectory() ? sftp.rmdir(target, done) : sftp.unlink(target, done))
            return '已删除'
          }
          default:
            throw new Error('Unknown op')
        }
      })
      return { success: true, message }
    } catch (error) {
      return { success: false, message: (error as Error).message }
    }
  }

  private async ensureRemoteDir(operation: SftpOperation, remoteDir: string): Promise<void> {
    operation.signal.throwIfAborted()
    const dir = path.posix.normalize(remoteDir)
    const { sftp } = operation
    try {
      const stat = await sftpValue<Stats>(done => sftp.stat(dir, done))
      if (!stat.isDirectory()) throw new Error(`远端路径不是目录：${dir}`)
      operation.progress()
      return
    } catch (error) {
      // SFTP 只用状态码 2 表示路径不存在，权限错误等应直接返回。
      if ((error as { code?: number }).code !== 2) throw error
    }

    const parent = path.posix.dirname(dir)
    if (parent === dir) throw new Error(`远端目录不可用：${dir}`)
    await this.ensureRemoteDir(operation, parent)
    operation.signal.throwIfAborted()
    try {
      await sftpDone(done => sftp.mkdir(dir, done))
    } catch (mkdirError) {
      // 并行任务可能刚刚创建了同一目录。
      const stat = await sftpValue<Stats>(done => sftp.stat(dir, done)).catch(() => undefined)
      if (!stat?.isDirectory()) throw mkdirError
    }
    operation.progress()
  }

  private async transferTree(
    serverId: string,
    run: (operation: SftpOperation, transfer: TreeTransfer) => Promise<void>,
    direction: 'upload' | 'download',
    onFile?: FileProgress
  ): Promise<OperationResult & { fileCount: number }> {
    let fileCount = 0
    let firstError: string | undefined
    let failures = 0
    const notify: FileProgress = info => {
      try {
        onFile?.(info)
      } catch (error) {
        log.warn('SFTP file callback failed:', (error as Error).message)
      }
    }

    try {
      await this.withSftp(serverId, async operation => {
        const fail: TreeTransfer['fail'] = (local, remote, error) => {
          operation.signal.throwIfAborted()
          const message = (error as Error).message
          failures++
          firstError ??= message
          notify({ local, remote, status: 'error', message })
        }
        await run(operation, {
          fail,
          file: async (local, remote) => {
            operation.signal.throwIfAborted()
            notify({ local, remote, status: 'start' })
            try {
              if (direction === 'upload') await this.putFile(operation, local, remote)
              else await this.getFile(operation, remote, local)
              fileCount++
              notify({ local, remote, status: 'done' })
            } catch (error) {
              fail(local, remote, error)
            }
          }
        })
      })
    } catch (error) {
      return { success: false, message: (error as Error).message, fileCount }
    }

    if (failures) return { success: false, message: `已传输 ${fileCount} 个文件，${failures} 项失败：${firstError}`, fileCount }
    const action = direction === 'upload' ? '上传' : '下载'
    return { success: true, message: `${action}完成，共 ${fileCount} 个文件`, fileCount }
  }

  async uploadPathRecursive(
    serverId: string,
    localPath: string,
    remotePath: string,
    onFile?: FileProgress
  ): Promise<OperationResult & { fileCount: number }> {
    return this.transferTree(serverId, async (operation, transfer) => {
      const walk = async (local: string, remote: string) => {
        operation.signal.throwIfAborted()
        await this.ensureRemoteDir(operation, remote)
        const items = await fsp.readdir(local, { withFileTypes: true })
        operation.progress()
        for (const item of items) {
          const childLocal = path.join(local, item.name)
          const childRemote = path.posix.join(remote, item.name)
          try {
            if (item.isDirectory()) await walk(childLocal, childRemote)
            else if (item.isFile()) await transfer.file(childLocal, childRemote)
            else throw new Error(`无法上传非常规文件：${childLocal}`)
          } catch (error) {
            transfer.fail(childLocal, childRemote, error)
          }
        }
      }

      const stat = await fsp.stat(localPath)
      if (stat.isDirectory()) {
        await walk(localPath, remotePath)
      } else if (stat.isFile()) {
        await this.ensureRemoteDir(operation, path.posix.dirname(remotePath))
        await transfer.file(localPath, remotePath)
      } else {
        throw new Error('上传路径必须是普通文件或目录')
      }
    }, 'upload', onFile)
  }

  private assertLocalFileName(name: string): void {
    const invalidName = !name || name === '.' || name === '..' || /[/\\\0]/.test(name)
    const invalidWindowsName = process.platform === 'win32' && (
      /[<>:"|?*\x00-\x1f]|[. ]$/.test(name) ||
      /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
    )
    if (invalidName || invalidWindowsName) throw new Error(`本地文件名无效：${JSON.stringify(name)}`)
  }

  async downloadPathRecursive(
    serverId: string,
    remotePath: string,
    localPath: string,
    onFile?: FileProgress
  ): Promise<OperationResult & { fileCount: number }> {
    return this.transferTree(serverId, async (operation, transfer) => {
      const walk = async (remote: string, local: string) => {
        operation.signal.throwIfAborted()
        await fsp.mkdir(local, { recursive: true })
        const localStat = await fsp.lstat(local)
        if (!localStat.isDirectory()) throw new Error(`本地路径不是普通目录：${local}`)

        const items = await sftpValue<FileEntryWithStats[]>(done => operation.sftp.readdir(remote, done))
        operation.progress()
        for (const item of items) {
          if (item.filename === '.' || item.filename === '..') continue
          const childRemote = path.posix.join(remote, item.filename)
          const childLocal = path.join(local, item.filename)
          try {
            this.assertLocalFileName(item.filename)
            if (item.attrs.isDirectory()) await walk(childRemote, childLocal)
            else if (item.attrs.isFile()) await transfer.file(childLocal, childRemote)
            else throw new Error(`无法下载非常规文件：${childRemote}`)
          } catch (error) {
            transfer.fail(childLocal, childRemote, error)
          }
        }
      }

      const stat = await sftpValue<Stats>(done => operation.sftp.stat(remotePath, done))
      if (stat.isDirectory()) {
        await walk(remotePath, localPath)
      } else if (stat.isFile()) {
        await fsp.mkdir(path.dirname(localPath), { recursive: true })
        await transfer.file(localPath, remotePath)
      } else {
        throw new Error('下载路径必须是普通文件或目录')
      }
    }, 'download', onFile)
  }
}

export const sshService = new SSHService()

export function generateId(): string {
  return randomUUID()
}
