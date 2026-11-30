import log from 'electron-log'
import { deploymentHistoryQueries, appQueries } from '../database'
import { appDeployService, serializeComposeEnv } from './app-deploy'

export interface DeployHistoryRecord {
  id: string
  appId: string
  appName: string
  serverId: string
  version: number
  dockerCompose: string
  envVariables: string | null
  deployedAt: string
  status: string
}

export interface RollbackResult {
  success: boolean
  message: string
  appId?: string
}

class DeployHistoryService {
  /**
   * 获取指定应用的所有部署历史
   */
  getHistoryByAppId(appId: string): DeployHistoryRecord[] {
    return deploymentHistoryQueries.getByAppId(appId)
  }

  /**
   * 获取所有部署历史
   */
  getAllHistory(): DeployHistoryRecord[] {
    return deploymentHistoryQueries.getAll()
  }

  /**
   * 根据ID获取部署历史记录
   */
  getHistoryById(id: string): DeployHistoryRecord | undefined {
    return deploymentHistoryQueries.getById(id)
  }

  /**
   * 回滚到指定版本
   */
  async rollbackToVersion(historyId: string): Promise<RollbackResult> {
    try {
      const history = deploymentHistoryQueries.getById(historyId, true)
      if (!history) return { success: false, message: '部署历史记录不存在' }
      const { appId, serverId, dockerCompose, envVariables, version } = history
      const app = appQueries.getById(appId)
      if (!app || app.serverId !== serverId) {
        return { success: false, message: '该部署版本的应用或服务器已变更' }
      }

      const storedEnv: unknown = envVariables === null ? undefined : JSON.parse(envVariables)
      let envFile: string | undefined
      if (typeof storedEnv === 'string') {
        envFile = storedEnv
      } else if (Array.isArray(storedEnv) && storedEnv.every(item =>
        item && typeof item.name === 'string' && typeof item.value === 'string'
      )) {
        envFile = serializeComposeEnv(storedEnv) || undefined
      } else if (storedEnv !== undefined) {
        return { success: false, message: '部署版本的环境变量格式无效' }
      }

      const result = await appDeployService.updateApp(appId, dockerCompose, { version, envFile })
      return { ...result, appId }
    } catch (error) {
      log.error('Rollback failed:', error)
      return { success: false, message: (error as Error).message }
    }
  }

  /**
   * 对比两个版本的 docker-compose.yml
   */
  compareVersions(historyId1: string, historyId2: string): {
    version1: number
    version2: number
    compose1: string
    compose2: string
  } | null {
    const record1 = deploymentHistoryQueries.getById(historyId1)
    const record2 = deploymentHistoryQueries.getById(historyId2)

    if (!record1 || !record2 || record1.appId !== record2.appId) {
      return null
    }

    return {
      version1: record1.version,
      version2: record2.version,
      compose1: record1.dockerCompose,
      compose2: record2.dockerCompose
    }
  }
}

export const deployHistoryService = new DeployHistoryService()
