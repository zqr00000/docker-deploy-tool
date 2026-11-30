import log from 'electron-log'
import * as yaml from 'js-yaml'
import { sshService } from '../ssh'
import { appQueries, deploymentHistoryQueries, serverQueries } from '../database'
import { randomUUID } from 'crypto'
import { posix } from 'path'
import { shQuote, validatePath, validateEnvName, assertSafe, validateDockerRef } from '../utils/shell'

export interface EnvVariable {
  name: string
  value: string
}

export interface DeployOptions {
  serverId: string
  appName: string
  dockerCompose: string
  projectPath: string
  templateId?: string
  envVariables?: EnvVariable[]
  /** 需要在线拉取镜像的服务名列表；为空数组则跳过拉取；不传则拉取全部服务（兼容旧调用） */
  pullServices?: string[]
}

export interface DeployResult {
  success: boolean
  appId?: string
  message: string
  containerIds?: string[]
}

/** 部署前镜像校验：compose 中单个服务的镜像检查结果 */
export interface ComposeImageCheckItem {
  /** compose 服务名 */
  service: string
  /** 环境变量替换后的镜像引用（用于远端存在性检查与展示） */
  image: string
  /** compose 中原始的 image 值 */
  originalImage: string
  /** 是否为可检查的有效镜像引用（解析成功且通过安全校验） */
  checked: boolean
  /** 远端服务器上是否存在该镜像 */
  exists: boolean
  /** 检查失败/跳过原因（checked=false 时） */
  reason?: string
}

export interface CheckComposeImagesResult {
  success: boolean
  services: ComposeImageCheckItem[]
  message?: string
}

export interface ContainerInfo {
  id: string
  name: string
  image: string
  status: string
  ports: string[]
  created: string
}

export interface ContainerStats {
  containerId: string
  containerName: string
  cpuPercent: number
  memoryUsage: string
  memoryLimit: string
  memoryPercent: number
  networkIO: string
  blockIO: string
  pids: number
}

export interface ComposeEnvInfo {
  /** v2 = docker compose 插件；v1 = docker-compose 独立版；unknown = 未检测到 */
  type: 'v1' | 'v2' | 'unknown'
  /** 实际使用的 compose 命令前缀 */
  command: string
  dockerVersion: string
  composeVersion: string
}

const COMPOSE_FILE = 'docker-compose.yml'
const COMPOSE_OPERATION_TIMEOUT = 10 * 60 * 1000

export function serializeComposeEnv(variables: EnvVariable[]): string {
  const values = new Map<string, string>()
  for (const { name, value } of variables) {
    const key = name.trim()
    if (!key) continue
    if (!validateEnvName(key)) throw new Error(`非法的环境变量名: ${key}`)
    if (/[\u0000-\u0007\u000b\u000e-\u001f]/.test(value)) {
      throw new Error(`环境变量 ${key} 含有无效控制字符`)
    }
    values.set(key, value)
  }
  return Array.from(values, ([key, value]) =>
    `${key}=${JSON.stringify(value).replace(/\$/g, () => '$$')}`
  ).join('\n')
}

function composeCommand(projectPath: string, command: string, args: string, file = COMPOSE_FILE): string {
  return `cd ${shQuote(projectPath)} && ${command} -f ${shQuote(file)} ${args}`
}

function containerArg(containerId: string): string {
  assertSafe(validateDockerRef(containerId, '容器 ID 或名称'))
  return shQuote(containerId)
}

function logTail(lines: number): number {
  return Number.isSafeInteger(lines) && lines >= 0 ? lines : 100
}

/**
 * 根据 Compose 版本规范化 compose 内容：
 * - Compose V1：需要 version 键（无则补上）
 * - Compose V2：version 键已废弃且部分版本直接报错，必须移除
 * - unknown：保持原样，不做任何修改
 */
export function normalizeComposeContent(content: string, type: ComposeEnvInfo['type']): string {
  if (!content) return content
  const versionLineRegex = /^version:\s*["']?\d+(?:\.\d+)*["']?\s*$/m
  const hasVersion = versionLineRegex.test(content)

  if (type === 'v2' && hasVersion) {
    return content.replace(versionLineRegex, '').replace(/^\n/, '')
  }
  if (type === 'v1' && !hasVersion) {
    return `version: "3.8"\n${content}`
  }
  return content
}

/**
 * 将字符串中的 ${VAR:-default} / ${VAR} 占位符替换为环境变量值。
 * 返回替换结果；存在未提供的变量时返回其名称列表（保留占位符原样）。
 * 仅作纯文本替换，不做类型强转，用于解析 compose 中的 image 引用。
 */
function resolveComposeEnv(
  value: string,
  envMap: Map<string, string>
): { value: string; containsUnresolved: boolean; unresolvedNames: string[] } {
  const unresolvedNames: string[] = []
  const result = value.replace(/\$\{([^}]+)\}/g, (match, expr: string) => {
    const parts = expr.split(':-')
    const name = parts[0].trim()
    const def = parts.length > 1 ? parts.slice(1).join(':-') : undefined
    const configured = envMap.get(name)
    if (configured !== undefined && (configured !== '' || def === undefined)) return configured
    if (def !== undefined) return def
    unresolvedNames.push(name)
    return match // 保留占位符，表示未解析
  })
  return { value: result, containsUnresolved: unresolvedNames.length > 0, unresolvedNames }
}

class AppDeployService {
  // Compose 环境检测缓存（每台服务器 10 分钟），避免每次操作重复探测
  private composeEnvCache = new Map<string, { info: ComposeEnvInfo; expiresAt: number }>()
  private readonly composeEnvCacheTtl = 10 * 60 * 1000
  private activeProjects = new Set<string>()

  private projectKey(serverId: string, projectPath: string): string {
    return JSON.stringify([serverId, posix.resolve('/', projectPath)])
  }

  private async withProjectOperation<T extends { success: boolean; message: string }>(
    serverId: string,
    projectPath: string,
    operation: () => Promise<T>
  ): Promise<T | { success: false; message: string }> {
    const key = this.projectKey(serverId, projectPath)
    if (this.activeProjects.has(key)) return { success: false, message: '该部署路径正在执行其他应用操作' }
    this.activeProjects.add(key)
    try {
      return await operation()
    } finally {
      this.activeProjects.delete(key)
    }
  }

  /**
   * 自动检测服务器上的 Docker 与 Compose 版本，决定使用 docker compose（V2）还是 docker-compose（V1）
   */
  async detectComposeEnvironment(serverId: string): Promise<ComposeEnvInfo> {
    const cached = this.composeEnvCache.get(serverId)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.info
    }

    // Docker 版本
    const dockerRes = await sshService.executeCommand(serverId, 'docker --version 2>/dev/null', 0, 500, 10000)
    const dockerVersion = dockerRes.success ? dockerRes.stdout.trim() : ''

    // 优先检测 Compose V2 插件：要求命令真实可用（退出码 0）且输出确为 Compose 版本
    const v2Res = await sshService.executeCommand(
      serverId,
      'docker compose version 2>/dev/null; echo "EXIT:$?"',
      0,
      500,
      10000
    )
    const v2Output = v2Res.stdout.trim()
    const v2ExitMatch = v2Output.match(/EXIT:(\d+)/)
    const v2Exit = v2ExitMatch ? Number(v2ExitMatch[1]) : -1
    // docker compose version 正常输出形如 "Docker Compose version v2.x.y"；若为 0 但内容不含 compose 字样，视为 Docker 自身误回，跳过
    const v2LooksValid = v2Exit === 0 && /compose/i.test(v2Output)
    if (v2Res.success && v2LooksValid) {
      const info: ComposeEnvInfo = {
        type: 'v2',
        command: 'docker compose',
        dockerVersion,
        composeVersion: this.parseComposeVersion(v2Output)
      }
      this.composeEnvCache.set(serverId, { info, expiresAt: Date.now() + this.composeEnvCacheTtl })
      log.info(`Server ${serverId}: Docker Compose V2 detected (${info.composeVersion || 'unknown version'})`)
      return info
    }

    // 再检测 Compose V1 独立版：同样要求退出码 0 且输出为 Compose 版本
    const v1Res = await sshService.executeCommand(
      serverId,
      'docker-compose version 2>/dev/null; echo "EXIT:$?"',
      0,
      500,
      10000
    )
    const v1Output = v1Res.stdout.trim()
    const v1ExitMatch = v1Output.match(/EXIT:(\d+)/)
    const v1Exit = v1ExitMatch ? Number(v1ExitMatch[1]) : -1
    const v1LooksValid = v1Exit === 0 && /compose/i.test(v1Output)
    if (v1Res.success && v1LooksValid) {
      const info: ComposeEnvInfo = {
        type: 'v1',
        command: 'docker-compose',
        dockerVersion,
        composeVersion: this.parseComposeVersion(v1Output)
      }
      this.composeEnvCache.set(serverId, { info, expiresAt: Date.now() + this.composeEnvCacheTtl })
      log.info(`Server ${serverId}: Docker Compose V1 detected (${info.composeVersion || 'unknown version'})`)
      return info
    }

    // 都未检测到：保守回退到 docker-compose，内容不做修改
    const fallback: ComposeEnvInfo = {
      type: 'unknown',
      command: 'docker-compose',
      dockerVersion,
      composeVersion: ''
    }
    log.warn(`Server ${serverId}: compose command not detected (v2Exit=${v2Exit}, v1Exit=${v1Exit}), falling back to docker-compose`)
    return fallback
  }

  private parseComposeVersion(output: string): string {
    // 优先匹配 Compose 版本（如 "Docker Compose version v2.27.1" / "docker-compose version 1.29.2"）
    const composeMatch = output.match(/(?:docker-?compose|compose)[^\d]*v?(\d+\.\d+\.\d+)/i)
    if (composeMatch) return composeMatch[1]
    const fallback = output.match(/(\d+\.\d+\.\d+)/)
    return fallback ? fallback[1] : output.trim()
  }

  private async getComposeCommand(serverId: string): Promise<string> {
    const env = await this.detectComposeEnvironment(serverId)
    if (env.type === 'unknown') throw new Error('服务器未检测到可用的 Docker Compose')
    return env.command
  }

  /**
   * 部署前镜像校验：解析 compose 中各服务的 image（替换 ${VAR} 占位符），
   * 批量调用 docker image inspect 校验远端是否存在，供用户逐服务决定「在线拉取」或「自行上传」。
   */
  async checkComposeImages(
    serverId: string,
    dockerCompose: string,
    envVariables?: EnvVariable[]
  ): Promise<CheckComposeImagesResult> {
    if (!sshService.isConnected(serverId)) {
      return { success: false, services: [], message: '服务器未连接，请先连接服务器' }
    }

    let doc: unknown
    try {
      // 剔除顶层 version 键后再解析（V1 模板兼容；js-yaml 对重复键会抛错，天然拦截非法 compose）
      const yamlText = dockerCompose.replace(/^version:\s*["']?\d+(?:\.\d+)*["']?\s*$/m, '')
      doc = yaml.load(yamlText)
    } catch (parseError) {
      log.error('Failed to parse docker-compose for image check:', parseError)
      return { success: false, services: [], message: `docker-compose 解析失败: ${(parseError as Error).message}` }
    }

    const root = (doc && typeof doc === 'object' ? doc as Record<string, unknown> : null)
    const services = root?.services
    if (!services || typeof services !== 'object' || Array.isArray(services)) {
      return { success: false, services: [], message: 'docker-compose 中未找到 services 配置' }
    }

    // 环境变量合并：用户显式值优先，其次由 compose 中的 ${VAR:-default} 兜底
    const envMap = new Map<string, string>()
    for (const v of envVariables || []) {
      if (v?.name.trim()) envMap.set(v.name.trim(), v.value)
    }

    const items: ComposeImageCheckItem[] = []
    const checkList: Array<{ item: ComposeImageCheckItem; image: string }> = []

    for (const [serviceName, svc] of Object.entries(services as Record<string, unknown>)) {
      if (!svc || typeof svc !== 'object') continue
      const rawImage = (svc as Record<string, unknown>).image
      if (typeof rawImage !== 'string' || !rawImage.trim()) continue // build 型 / 无镜像服务跳过
      const originalImage = rawImage.trim()

      const item: ComposeImageCheckItem = {
        service: serviceName,
        image: originalImage,
        originalImage,
        checked: false,
        exists: false
      }

      // 替换环境变量占位符后生成实际镜像引用
      const resolved = resolveComposeEnv(originalImage, envMap)
      if (resolved.containsUnresolved) {
        item.reason = `未提供环境变量 ${resolved.unresolvedNames.join(', ')} 的值，无法检查该镜像`
        items.push(item)
        continue
      }
      const imageRef = resolved.value.trim()
      if (!imageRef) {
        item.reason = '环境变量替换后镜像名为空，跳过检查'
        items.push(item)
        continue
      }

      const [imageName, digest, extraDigest] = imageRef.split('@')
      const invalid = validateDockerRef(imageName, `服务 ${serviceName} 的镜像`) ||
        (extraDigest !== undefined || (digest !== undefined && !/^sha256:[a-f0-9]{64}$/i.test(digest))
          ? `服务 ${serviceName} 的镜像摘要无效` : null)
      if (invalid) {
        item.reason = invalid
        items.push(item)
        continue
      }

      item.image = imageRef
      item.checked = true
      items.push(item)
      checkList.push({ item, image: imageRef })
    }

    // 批量检查镜像存在性（单次 SSH 往返，避免逐镜像串行）；引用均已通过 validateDockerRef 白名单校验
    if (checkList.length > 0) {
      const imageRefs = new Set(checkList.map(c => c.image))
      const checks = [...imageRefs].map(image =>
        `docker image inspect ${shQuote(image)} >/dev/null 2>&1 && echo "EXISTS|${image}" || echo "MISSING|${image}"`
      )
      const batchCmd = `docker info >/dev/null && { ${checks.join('; ')}; }`
      const result = await sshService.executeCommand(serverId, batchCmd, 0, 500, 60000)
      if (!result.success) {
        return { success: false, services: [], message: result.stderr.trim() || '无法查询服务器上的 Docker 镜像' }
      }
      const statusMap = new Map<string, boolean>()
      for (const line of result.stdout.trim().split('\n').filter(l => l.trim())) {
        const sep = line.indexOf('|')
        if (sep <= 0) continue
        const status = line.slice(0, sep)
        const ref = line.slice(sep + 1)
        if (status === 'EXISTS') statusMap.set(ref, true)
        else if (status === 'MISSING') statusMap.set(ref, false)
      }
      for (const c of checkList) {
        const exists = statusMap.get(c.image)
        if (exists === undefined) {
          return { success: false, services: [], message: '镜像检查结果不完整，请重试' }
        }
        c.item.exists = exists
      }
    }

    const existedCount = items.filter(i => i.checked && i.exists).length
    const missingCount = items.filter(i => i.checked && !i.exists).length
    const uncheckedCount = items.filter(i => !i.checked).length
    log.info(
      `Image check on server ${serverId}: ${items.length} services checked, exists=${existedCount}, missing=${missingCount}, unchecked=${uncheckedCount}`
    )
    return { success: true, services: items }
  }

  /** 校验项目路径（防命令注入/路径穿越），不合法直接抛错 */
  private assertProjectPath(path: string): void {
    assertSafe(validatePath(path, '项目路径'))
  }

  async deployApp(
    options: DeployOptions,
    onProgress?: (info: { percent: number; stage: string; message: string }) => void
  ): Promise<DeployResult> {
    const { serverId, appName, dockerCompose, templateId } = options
    const report = (percent: number, stage: string, message: string) => {
      try {
        onProgress?.({ percent, stage, message })
      } catch (error) {
        log.debug('Could not send deployment progress:', error)
      }
    }

    if (!sshService.isConnected(serverId)) {
      return { success: false, message: '服务器未连接，请先连接服务器' }
    }

    let projectPath: string
    let envFile: string
    const pullServices = options.pullServices === undefined ? undefined : [...new Set(options.pullServices)]
    try {
      this.assertProjectPath(options.projectPath)
      projectPath = posix.normalize(options.projectPath).replace(/\/$/, '')
      if (!projectPath) throw new Error('部署路径不能是服务器根目录')
      if (!dockerCompose.trim()) throw new Error('Compose 配置不能为空')
      envFile = serializeComposeEnv(options.envVariables ?? [])
      if (pullServices?.some(service => !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(service))) {
        throw new Error('待拉取的 Compose 服务名无效')
      }
    } catch (error) {
      return { success: false, message: (error as Error).message }
    }

    if (!serverQueries.getById(serverId)) {
      return { success: false, message: '服务器不存在' }
    }

    return this.withProjectOperation(serverId, projectPath, async () => {
      let appId: string | undefined
      try {
        const existing = appQueries.getByServerId(serverId).filter(app =>
          this.projectKey(serverId, app.projectPath) === this.projectKey(serverId, projectPath)
        )
        const [previous] = existing
        if (existing.length && !(existing.length === 1 && previous.status === 'error' &&
          previous.name === appName && previous.containerIds === '[]')) {
          throw new Error('该服务器上的部署路径已被应用使用，请在应用详情中更新配置')
        }

        report(10, 'prepare', '检查 Docker Compose 和远程目录')
        const composeEnv = await this.detectComposeEnvironment(serverId)
        if (composeEnv.type === 'unknown') throw new Error('服务器未检测到可用的 Docker Compose')
        await this.runProjectCommand(serverId, `mkdir -p -- ${shQuote(projectPath)}`, '无法创建部署目录')
        if (!previous) {
          const configPath = shQuote(`${projectPath}/${COMPOSE_FILE}`)
          await this.runProjectCommand(
            serverId,
            `[ ! -e ${configPath} ] && [ ! -L ${configPath} ]`,
            '部署路径已存在 docker-compose.yml，请选择其他目录'
          )
        }

        if (previous) {
          appQueries.update(previous.id, { templateId: templateId || null, status: 'deploying' })
          appId = previous.id
        } else {
          const newId = randomUUID()
          appQueries.insert({
            id: newId, name: appName, serverId, templateId: templateId || null,
            projectPath, status: 'deploying', containerIds: '[]'
          })
          appId = newId
        }

        const effectiveEnv = envFile || await this.readProjectEnv(serverId, projectPath)
        report(25, 'upload', '上传并校验 Compose 配置')
        await this.applyProjectConfiguration(
          serverId, projectPath, composeEnv, dockerCompose, envFile || undefined, pullServices, report
        )
        report(90, 'inspect', '获取容器列表')
        const containerIds = await this.getContainerIds(serverId, projectPath, composeEnv.command)
        appQueries.update(appId, { status: 'running', containerIds: JSON.stringify(containerIds) })
        const recorded = this.recordProjectRevision({ id: appId, name: appName, serverId }, dockerCompose, effectiveEnv)
        return { success: true, appId, message: recorded ? '应用部署成功' : '应用部署成功，部署历史保存失败', containerIds }
      } catch (error) {
        log.error(`Deployment error for ${appName}:`, error)
        if (appId) this.markAppError(appId)
        return { success: false, appId, message: (error as Error).message }
      }
    })
  }

  private async runProjectCommand(
    serverId: string,
    command: string,
    failure: string,
    timeout = 30000
  ): Promise<string> {
    const result = await sshService.executeCommand(serverId, command, 0, 1000, timeout)
    if (!result.success) {
      const detail = result.stderr.trim() || result.stdout.trim()
      throw new Error(detail ? `${failure}: ${detail}` : failure)
    }
    return result.stdout
  }

  private async uploadProjectFile(serverId: string, path: string, content: string): Promise<void> {
    const result = await sshService.uploadContent(serverId, content, path)
    if (!result.success) throw new Error(`无法上传 ${posix.basename(path)}: ${result.message}`)
  }

  private async applyProjectConfiguration(
    serverId: string,
    projectPath: string,
    env: ComposeEnvInfo,
    dockerCompose: string | undefined,
    envFile: string | undefined,
    pullServices?: string[],
    report?: (percent: number, stage: string, message: string) => void
  ): Promise<void> {
    const run = (args: string, failure: string, timeout?: number) => this.runProjectCommand(
      serverId, `cd ${shQuote(projectPath)} && ${args}`, failure, timeout
    )
    const suffix = randomUUID()
    const stagedCompose = dockerCompose === undefined ? COMPOSE_FILE : `.compose-${suffix}.yml`
    const stagedEnv = `.env-${suffix}`
    const backupEnv = `${stagedEnv}.bak`
    let envSwapped = false
    let configPublished = false
    let keepEnvBackup = false

    try {
      if (dockerCompose !== undefined) {
        await this.uploadProjectFile(serverId, `${projectPath}/${stagedCompose}`, normalizeComposeContent(dockerCompose, env.type))
      }
      if (envFile !== undefined) {
        await run(`umask 077 && touch -- ${stagedEnv}`, '无法创建临时环境文件')
        await this.uploadProjectFile(serverId, `${projectPath}/${stagedEnv}`, envFile)
        await run(
          `( [ ! -e .env ] && [ ! -L .env ] || cp -pP -- .env ${backupEnv} ) && mv -fT -- ${stagedEnv} .env`,
          '无法替换部署环境文件'
        )
        envSwapped = true
      }

      await run(`${env.command} -f ${stagedCompose} config --quiet`, 'Compose 配置校验失败')
      if (pullServices === undefined || pullServices.length) {
        report?.(55, 'pull', '拉取 Docker 镜像')
        // Build-only services have no registry image. Compose V2 can skip them directly.
        const pullFlags = env.type === 'v2' ? ' --ignore-buildable' : ''
        const services = pullServices?.map(shQuote).join(' ') ?? ''
        try {
          await run(
            `${env.command} -f ${stagedCompose} pull${pullFlags}${services ? ` -- ${services}` : ''}`,
            'Docker 镜像拉取失败',
            COMPOSE_OPERATION_TIMEOUT
          )
        } catch (error) {
          if (pullServices !== undefined) throw error
          log.warn(`Pull did not complete for ${projectPath}. Compose will use available images:`, error)
        }
      }

      if (dockerCompose !== undefined) {
        await run(`mv -fT -- ${stagedCompose} ${COMPOSE_FILE}`, '无法发布 Compose 配置')
      }
      configPublished = true
      report?.(75, 'up', '启动容器')
      const upArgs = env.type === 'v2' && pullServices !== undefined ? 'up -d --pull never' : 'up -d'
      await run(`${env.command} -f ${COMPOSE_FILE} ${upArgs}`, '无法启动 Compose 服务', COMPOSE_OPERATION_TIMEOUT)
    } finally {
      try {
        if (envSwapped && !configPublished) {
          keepEnvBackup = true
          await run(
            `if [ -e ${backupEnv} ] || [ -L ${backupEnv} ]; then mv -fT -- ${backupEnv} .env; else rm -f -- .env; fi`,
            '无法还原部署前的环境文件'
          )
          keepEnvBackup = false
        }
      } catch (error) {
        log.error(`Could not restore .env in ${projectPath} (backup: ${backupEnv}):`, error)
      }
      const tempFiles = [
        ...(dockerCompose === undefined ? [] : [stagedCompose]),
        ...(envFile === undefined ? [] : [stagedEnv, ...(keepEnvBackup ? [] : [backupEnv])])
      ]
      if (tempFiles.length) {
        try {
          await run(`rm -f -- ${tempFiles.join(' ')}`, '无法清理临时部署文件')
        } catch (error) {
          log.warn(`Could not clean temporary Compose files in ${projectPath}:`, error)
        }
      }
    }
  }

  private async getContainerIds(serverId: string, projectPath: string, command: string): Promise<string[]> {
    const output = await this.runProjectCommand(
      serverId, composeCommand(projectPath, command, 'ps -aq'), '无法获取 Compose 容器'
    )
    return output.split(/\s+/).filter(id => /^[a-f0-9]{12,64}$/i.test(id))
  }

  private markAppError(appId: string): void {
    try {
      appQueries.update(appId, { status: 'error' })
    } catch (error) {
      log.error('Failed to update app status:', error)
    }
  }

  private async changeAppState(
    appId: string,
    action: 'start' | 'stop' | 'restart'
  ): Promise<{ success: boolean; message: string }> {
    const app = appQueries.getById(appId)
    if (!app) return { success: false, message: '应用不存在' }
    if (!sshService.isConnected(app.serverId)) return { success: false, message: '服务器未连接' }

    return this.withProjectOperation(app.serverId, app.projectPath, async () => {
      try {
        this.assertProjectPath(app.projectPath)
        const composeCmd = await this.getComposeCommand(app.serverId)
        appQueries.update(appId, { status: 'deploying' })
        await this.runProjectCommand(
          app.serverId, composeCommand(app.projectPath, composeCmd, action), `Compose ${action} 执行失败`,
          COMPOSE_OPERATION_TIMEOUT
        )
        const containerIds = await this.getContainerIds(app.serverId, app.projectPath, composeCmd)
        appQueries.update(appId, {
          status: action === 'stop' ? 'stopped' : 'running',
          containerIds: JSON.stringify(containerIds)
        })
        return { success: true, message: `Compose ${action} 执行成功` }
      } catch (error) {
        this.markAppError(appId)
        return { success: false, message: (error as Error).message }
      }
    })
  }

  startApp(appId: string) {
    return this.changeAppState(appId, 'start')
  }

  stopApp(appId: string) {
    return this.changeAppState(appId, 'stop')
  }

  restartApp(appId: string) {
    return this.changeAppState(appId, 'restart')
  }

  deleteAppRecord(appId: string): void {
    const app = appQueries.getById(appId)
    if (!app) return
    if (this.activeProjects.has(this.projectKey(app.serverId, app.projectPath))) {
      throw new Error('该部署路径正在执行其他应用操作')
    }
    appQueries.delete(appId)
  }

  async updateApp(
    appId: string,
    dockerCompose?: string,
    rollback?: { version: number; envFile?: string }
  ): Promise<{ success: boolean; message: string }> {
    const app = appQueries.getById(appId)
    if (!app) return { success: false, message: '应用不存在' }
    if (!sshService.isConnected(app.serverId)) return { success: false, message: '服务器未连接' }

    return this.withProjectOperation(app.serverId, app.projectPath, async () => {
      try {
        this.assertProjectPath(app.projectPath)
        if (dockerCompose !== undefined && !dockerCompose.trim()) throw new Error('Compose 配置不能为空')
        const composeEnv = await this.detectComposeEnvironment(app.serverId)
        if (composeEnv.type === 'unknown') throw new Error('服务器未检测到可用的 Docker Compose')

        const previousEnv = dockerCompose === undefined ? undefined : await this.readProjectEnv(app.serverId, app.projectPath)
        if (rollback) {
          const currentCompose = await this.runProjectCommand(
            app.serverId, `cat -- ${shQuote(`${app.projectPath}/${COMPOSE_FILE}`)}`, '无法保存回滚前的 Compose 配置'
          )
          if (!currentCompose.trim() ||
            !this.recordProjectRevision(app, currentCompose, previousEnv ?? '', 'pre-rollback')) {
            throw new Error('无法保存回滚前的部署版本')
          }
        }

        appQueries.update(appId, { status: 'deploying' })
        await this.applyProjectConfiguration(
          app.serverId, app.projectPath, composeEnv, dockerCompose, rollback?.envFile
        )
        const containerIds = await this.getContainerIds(app.serverId, app.projectPath, composeEnv.command)
        appQueries.update(appId, { status: 'running', containerIds: JSON.stringify(containerIds) })

        let message = rollback ? `成功回滚到版本 ${rollback.version}` : '应用更新成功'
        if (dockerCompose !== undefined &&
          !this.recordProjectRevision(app, dockerCompose, rollback?.envFile ?? previousEnv ?? '')) {
          message += '，部署历史保存失败'
        }
        return { success: true, message }
      } catch (error) {
        log.error(`Could not update project ${app.projectPath}:`, error)
        if (appQueries.getById(appId)?.status === 'deploying') this.markAppError(appId)
        return { success: false, message: (error as Error).message }
      }
    })
  }

  async getLiveCompose(appId: string): Promise<string> {
    const app = appQueries.getById(appId)
    if (!app) throw new Error('应用不存在')
    if (!sshService.isConnected(app.serverId)) throw new Error('服务器未连接')
    this.assertProjectPath(app.projectPath)
    return this.runProjectCommand(
      app.serverId, `cat -- ${shQuote(`${app.projectPath}/${COMPOSE_FILE}`)}`, '无法读取当前 Compose 配置'
    )
  }

  private async readProjectEnv(serverId: string, projectPath: string): Promise<string> {
    const envPath = shQuote(`${projectPath}/.env`)
    return this.runProjectCommand(
      serverId,
      `if [ -e ${envPath} ] || [ -L ${envPath} ]; then cat -- ${envPath}; fi`,
      '无法读取部署环境文件'
    )
  }

  private recordProjectRevision(
    app: { id: string; name: string; serverId: string },
    dockerCompose: string,
    envFile: string,
    status = 'success'
  ): boolean {
    try {
      deploymentHistoryQueries.insert({
        appId: app.id,
        appName: app.name,
        serverId: app.serverId,
        version: deploymentHistoryQueries.getLatestVersion(app.id) + 1,
        dockerCompose,
        envVariables: JSON.stringify(envFile),
        deployedAt: new Date().toISOString(),
        status
      })
      return true
    } catch (error) {
      log.error(`Could not save revision for app ${app.id}:`, error)
      return false
    }
  }

  async getContainerInfo(serverId: string, projectPath: string): Promise<ContainerInfo[]> {
    if (!sshService.isConnected(serverId)) return []

    this.assertProjectPath(projectPath)
    const composeCmd = await this.getComposeCommand(serverId)
    const ids = await this.getContainerIds(serverId, projectPath, composeCmd)
    if (!ids.length) return []
    return this.listContainers(serverId, ids)
  }

  async getAppLogs(serverId: string, projectPath: string, lines: number = 100): Promise<string> {
    if (!sshService.isConnected(serverId)) {
      return 'Server not connected'
    }

    this.assertProjectPath(projectPath)

    const composeCmd = await this.getComposeCommand(serverId)
    const result = await sshService.executeCommand(
      serverId,
      composeCommand(projectPath, composeCmd, `logs --tail=${logTail(lines)}`)
    )

    if (result.success) {
      return result.stdout
    }

    return `Failed to get logs: ${result.stderr}`
  }

  async getContainerStats(serverId: string, containerId: string): Promise<ContainerStats | null> {
    if (!sshService.isConnected(serverId)) {
      return null
    }

    const result = await sshService.executeCommand(
      serverId,
      `docker stats --no-stream --format "{{.ID}},{{.Name}},{{.CPUPerc}},{{.MemUsage}},{{.MemPerc}},{{.NetIO}},{{.BlockIO}},{{.PIDs}}" ${containerArg(containerId)}`
    )

    if (!result.success || !result.stdout.trim()) {
      return null
    }

    try {
      const parts = result.stdout.trim().split(',')
      if (parts.length < 8) {
        return null
      }

      const [memUsage, memLimit] = parts[3].split('/').map(s => s.trim())
      const cpuPercent = parseFloat(parts[2].replace('%', '')) || 0
      const memoryPercent = parseFloat(parts[4].replace('%', '')) || 0

      return {
        containerId: parts[0],
        containerName: parts[1],
        cpuPercent,
        memoryUsage: memUsage || 'N/A',
        memoryLimit: memLimit || 'N/A',
        memoryPercent,
        networkIO: parts[5] || 'N/A',
        blockIO: parts[6] || 'N/A',
        pids: parseInt(parts[7]) || 0
      }
    } catch {
      return null
    }
  }

  async getContainerStatsByProject(serverId: string, projectPath: string): Promise<ContainerStats[]> {
    if (!sshService.isConnected(serverId)) {
      return []
    }

    const containers = await this.getContainerInfo(serverId, projectPath)
    if (containers.length === 0) {
      return []
    }

    // 单条 docker stats 批量采集全部容器（此前逐容器串行，N 容器 = N 次 SSH 往返）
    const ids = containers.map(c => containerArg(c.id)).join(' ')
    const result = await sshService.executeCommand(
      serverId,
      `docker stats --no-stream --format "{{.ID}},{{.Name}},{{.CPUPerc}},{{.MemUsage}},{{.MemPerc}},{{.NetIO}},{{.BlockIO}},{{.PIDs}}" ${ids}`
    )

    const stats: ContainerStats[] = []
    if (!result.success || !result.stdout.trim()) {
      return stats
    }

    for (const line of result.stdout.trim().split('\n').filter(l => l.trim())) {
      const parts = line.split(',')
      if (parts.length < 8) continue

      const [memUsage, memLimit] = parts[3].split('/').map(s => s.trim())
      stats.push({
        containerId: parts[0],
        containerName: parts[1],
        cpuPercent: parseFloat(parts[2].replace('%', '')) || 0,
        memoryUsage: memUsage || 'N/A',
        memoryLimit: memLimit || 'N/A',
        memoryPercent: parseFloat(parts[4].replace('%', '')) || 0,
        networkIO: parts[5] || 'N/A',
        blockIO: parts[6] || 'N/A',
        pids: parseInt(parts[7], 10) || 0
      })
    }

    return stats
  }

  async startContainer(serverId: string, containerId: string): Promise<{ success: boolean; message: string }> {
    if (!sshService.isConnected(serverId)) {
      return { success: false, message: 'Server not connected' }
    }

    const result = await sshService.executeCommand(serverId, `docker start ${containerArg(containerId)}`, 0)
    if (!result.success) {
      return { success: false, message: `Failed to start container: ${result.stderr}` }
    }
    return { success: true, message: 'Container started' }
  }

  async stopContainer(serverId: string, containerId: string): Promise<{ success: boolean; message: string }> {
    if (!sshService.isConnected(serverId)) {
      return { success: false, message: 'Server not connected' }
    }

    const result = await sshService.executeCommand(serverId, `docker stop ${containerArg(containerId)}`, 0)
    if (!result.success) {
      return { success: false, message: `Failed to stop container: ${result.stderr}` }
    }
    return { success: true, message: 'Container stopped' }
  }

  async restartContainer(serverId: string, containerId: string): Promise<{ success: boolean; message: string }> {
    if (!sshService.isConnected(serverId)) {
      return { success: false, message: 'Server not connected' }
    }

    const result = await sshService.executeCommand(serverId, `docker restart ${containerArg(containerId)}`, 0)
    if (!result.success) {
      return { success: false, message: `Failed to restart container: ${result.stderr}` }
    }
    return { success: true, message: 'Container restarted' }
  }

  /**
   * 获取服务器上的全部容器（docker ps -a），用于容器资源管理模块
   */
  async getAllContainers(serverId: string): Promise<ContainerInfo[]> {
    if (!sshService.isConnected(serverId)) {
      return []
    }
    return this.listContainers(serverId)
  }

  private async listContainers(serverId: string, ids: string[] = []): Promise<ContainerInfo[]> {
    const filters = ids.map(id => ` --filter ${shQuote(`id=${id}`)}`).join('')
    const psResult = await sshService.executeCommand(
      serverId,
      `docker ps -a --format '{{json .}}' --no-trunc${filters}`
    )

    if (!psResult.success || !psResult.stdout.trim()) {
      return []
    }

    const containers: ContainerInfo[] = []
    const lines = psResult.stdout.trim().split('\n')

    for (const line of lines) {
      try {
        const parsed = JSON.parse(line)
        if (typeof parsed?.ID !== 'string' || !/^[a-f0-9]{12,64}$/i.test(parsed.ID)) continue
        containers.push({
          id: parsed.ID,
          name: (parsed.Names || '').replace(/^\//, ''),
          image: parsed.Image || '',
          status: parsed.Status || '',
          ports: parsed.Ports ? parsed.Ports.split(',').filter(Boolean) : [],
          created: parsed.CreatedAt || ''
        })
      } catch {
        log.debug(`Unexpected docker ps output on server ${serverId}`)
      }
    }

    return containers
  }

  /**
   * 删除单个容器（docker rm），用于容器资源管理模块
   */
  async removeContainer(serverId: string, containerId: string): Promise<{ success: boolean; message: string }> {
    if (!sshService.isConnected(serverId)) {
      return { success: false, message: 'Server not connected' }
    }

    const result = await sshService.executeCommand(serverId, `docker rm -f ${containerArg(containerId)}`, 0)
    if (!result.success) {
      return { success: false, message: `Failed to remove container: ${result.stderr}` }
    }
    return { success: true, message: 'Container removed' }
  }

  async getContainerLogs(serverId: string, containerId: string, lines: number = 100): Promise<string> {
    if (!sshService.isConnected(serverId)) {
      return 'Server not connected'
    }

    const result = await sshService.executeCommand(
      serverId,
      `docker logs --tail=${logTail(lines)} ${containerArg(containerId)}`
    )

    if (result.success) {
      return result.stdout
    }
    return `Failed to get logs: ${result.stderr}`
  }
}

export const appDeployService = new AppDeployService()
