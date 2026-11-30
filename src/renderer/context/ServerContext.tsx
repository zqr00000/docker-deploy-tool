import React, { createContext, useContext, useState, useCallback, useEffect, useRef, ReactNode } from 'react'
import log from 'electron-log'
import type { Server, ServerFormData, ServerStatus } from '../types/server'

interface ServerContextType {
  servers: Server[]
  loading: boolean
  error: string | null
  refreshServers: () => Promise<Server[]>
  addServer: (server: ServerFormData) => Promise<Server>
  updateServer: (id: string, server: Partial<ServerFormData>) => Promise<void>
  deleteServer: (id: string) => Promise<void>
  connectServer: (server: Server) => Promise<{ success: boolean; message: string }>
  disconnectServer: (serverId: string) => Promise<void>
  executeCommand: (serverId: string, command: string) => Promise<{
    success: boolean
    stdout: string
    stderr: string
    exitCode: number
  }>
  getServerById: (id: string) => Server | undefined
}

const ServerContext = createContext<ServerContextType | undefined>(undefined)
const MAX_STARTUP_RETRIES = 3
const STARTUP_CONCURRENCY = 4
type StartupRequest = { timer?: number }
type ConnectionStatuses = Awaited<ReturnType<typeof window.electronAPI.server.getAllConnectionStatuses>>

function displayStatus(server: Server, statuses: ConnectionStatuses): ServerStatus {
  const current = statuses[server.id]
  if (current === 'online' || current === 'connecting') return current
  return server.status === 'error' ? 'error' : 'offline'
}

export function ServerProvider({ children }: { children: ReactNode }) {
  const [servers, setServers] = useState<Server[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const startupRequests = useRef(new Map<string, StartupRequest>())
  const suppressedStartupRequests = useRef(new Set<string>())
  const manualRequests = useRef(new Map<string, symbol>())
  const refreshRequest = useRef(0)
  const statusVersion = useRef(0)

  const setStatus = useCallback((id: string, status: ServerStatus) => {
    statusVersion.current += 1
    setServers(prev => prev.map(server => server.id === id && server.status !== status ? { ...server, status } : server))
  }, [])

  const cancelStartupRequest = useCallback((id: string) => {
    suppressedStartupRequests.current.add(id)
    const request = startupRequests.current.get(id)
    if (request?.timer !== undefined) window.clearTimeout(request.timer)
    startupRequests.current.delete(id)
  }, [])

  const refreshServers = useCallback(async () => {
    const request = ++refreshRequest.current
    try {
      setLoading(true)
      setError(null)
      const [data, statuses] = await Promise.all([
        window.electronAPI.server.getAll(),
        window.electronAPI.server.getAllConnectionStatuses()
      ])
      if (request === refreshRequest.current) {
        setServers(prev => data.map(server => {
          const pending = startupRequests.current.has(server.id) || manualRequests.current.has(server.id)
          const prior = pending ? prev.find(item => item.id === server.id) : undefined
          return { ...server, status: prior?.status ?? displayStatus(server, statuses) }
        }))
      }
      return data
    } catch (err) {
      if (request === refreshRequest.current) setError((err as Error).message)
      return []
    } finally {
      if (request === refreshRequest.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    let stopped = false
    const requests = startupRequests.current
    const tryConnect = async (server: Server, request: StartupRequest, attempt: number) => {
      if (stopped || requests.get(server.id) !== request) return
      setStatus(server.id, 'connecting')
      const result = await window.electronAPI.server.connect(server).catch(error => ({
        success: false,
        message: (error as Error).message
      }))
      if (stopped || requests.get(server.id) !== request) return
      if (result.success || attempt >= MAX_STARTUP_RETRIES) {
        requests.delete(server.id)
        setStatus(server.id, result.success ? 'online' : 'error')
        return
      }
      const delay = 5000 * (attempt + 1)
      log.warn(`启动时连接 ${server.name} 失败，${delay / 1000} 秒后重试：${result.message}`)
      request.timer = window.setTimeout(() => {
        void tryConnect(server, request, attempt + 1)
      }, delay)
    }

    void refreshServers().then(records => {
      if (stopped) return
      const remaining = records.filter(server => server.status === 'online')
      const connectNext = async () => {
        while (!stopped) {
          const server = remaining.shift()
          if (!server) return
          if (suppressedStartupRequests.current.has(server.id)) continue
          const request: StartupRequest = {}
          requests.set(server.id, request)
          await tryConnect(server, request, 0)
        }
      }
      const workers = Math.min(STARTUP_CONCURRENCY, remaining.length)
      for (let worker = 0; worker < workers; worker += 1) void connectNext()
    })

    return () => {
      stopped = true
      for (const request of requests.values()) {
        if (request.timer !== undefined) window.clearTimeout(request.timer)
      }
      requests.clear()
    }
  }, [refreshServers, setStatus])

  useEffect(() => {
    let stopped = false
    let timer: number
    const poll = async () => {
      const version = statusVersion.current
      try {
        const statuses = await window.electronAPI.server.getAllConnectionStatuses()
        if (stopped) return
        setServers(prev => {
          if (version !== statusVersion.current) return prev
          let changed = false
          const next = prev.map(server => {
            if (startupRequests.current.has(server.id) || manualRequests.current.has(server.id)) return server
            const status = displayStatus(server, statuses)
            if (status === server.status) return server
            changed = true
            return { ...server, status }
          })
          return changed ? next : prev
        })
      } catch (err) {
        if (!stopped) log.warn('无法刷新 SSH 连接状态', err)
      } finally {
        if (!stopped) timer = window.setTimeout(poll, 3000)
      }
    }
    timer = window.setTimeout(poll, 3000)
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [])

  const addServer = useCallback(async (serverData: ServerFormData): Promise<Server> => {
    const server = await window.electronAPI.server.create(serverData)
    setServers(prev => [server, ...prev])
    return server
  }, [])

  const updateServer = useCallback(async (id: string, serverData: Partial<ServerFormData>): Promise<void> => {
    cancelStartupRequest(id)
    await window.electronAPI.server.update(id, serverData)
    setServers(prev => prev.map(s => s.id === id ? { ...s, ...serverData } : s))
  }, [cancelStartupRequest])

  const deleteServer = useCallback(async (id: string): Promise<void> => {
    cancelStartupRequest(id)
    manualRequests.current.delete(id)
    await window.electronAPI.server.delete(id)
    setServers(prev => prev.filter(s => s.id !== id))
  }, [cancelStartupRequest])

  const connectServer = useCallback(async (server: Server): Promise<{ success: boolean; message: string }> => {
    cancelStartupRequest(server.id)
    const request = Symbol()
    manualRequests.current.set(server.id, request)
    setStatus(server.id, 'connecting')

    try {
      const result = await window.electronAPI.server.connect(server)
      if (manualRequests.current.get(server.id) === request) setStatus(server.id, result.success ? 'online' : 'error')
      return result
    } catch (err) {
      const error = err as Error
      if (manualRequests.current.get(server.id) === request) setStatus(server.id, 'error')
      return { success: false, message: error.message }
    } finally {
      if (manualRequests.current.get(server.id) === request) manualRequests.current.delete(server.id)
    }
  }, [cancelStartupRequest, setStatus])

  const disconnectServer = useCallback(async (serverId: string): Promise<void> => {
    cancelStartupRequest(serverId)
    const request = Symbol()
    manualRequests.current.set(serverId, request)
    try {
      await window.electronAPI.server.disconnect(serverId)
      if (manualRequests.current.get(serverId) === request) setStatus(serverId, 'offline')
    } finally {
      if (manualRequests.current.get(serverId) === request) manualRequests.current.delete(serverId)
    }
  }, [cancelStartupRequest, setStatus])

  const executeCommand = useCallback(async (serverId: string, command: string) => {
    return window.electronAPI.server.executeCommand(serverId, command)
  }, [])

  const getServerById = useCallback((id: string): Server | undefined => {
    return servers.find(s => s.id === id)
  }, [servers])

  const value: ServerContextType = {
    servers,
    loading,
    error,
    refreshServers,
    addServer,
    updateServer,
    deleteServer,
    connectServer,
    disconnectServer,
    executeCommand,
    getServerById
  }

  return (
    <ServerContext.Provider value={value}>
      {children}
    </ServerContext.Provider>
  )
}

export function useServers(): ServerContextType {
  const context = useContext(ServerContext)
  if (context === undefined) {
    throw new Error('useServers must be used within a ServerProvider')
  }
  return context
}
