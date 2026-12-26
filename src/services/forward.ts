/**
 * @description 端口转发 IPC 封装：forward_start/stop/list_all 命令。转发的连接生命周期由
 *              services/tunnels.ts 的隧道保活服务管理（独立后台连接 + 断线重连）；
 *              运行态快照经全局 `forwards-changed` 事件由 forwarding store 聚合。
 */
import { invoke } from '@tauri-apps/api/core'
import type { ForwardSpec, ForwardState } from '@/lib/portForwarding'

/**
 * @description 建立一条转发（本地/远程/动态；listenPort=0 由 OS/server 分配并在返回值回填）
 * @param spec 转发参数
 * @returns Promise<ForwardState> 初始运行态；参数非法/连接不存在/监听失败以错误文本 reject
 *
 * @example const state = await startForward({ sshId, kind: 'local', listenHost: '127.0.0.1', listenPort: 0, targetHost: 'db', targetPort: 5432, ruleId: null })
 *
 */
export function startForward (spec: ForwardSpec): Promise<ForwardState> {
    return invoke<ForwardState>('forward_start', { options: spec })
}

/**
 * @description 停止一条转发（remote 先取消 server 监听；全部连接随任务中止）
 * @param id 转发 id（ForwardState.id）
 * @returns Promise<void>
 *
 * @example await stopForward(state.id)
 */
export function stopForward (id: string): Promise<void> {
    return invoke<void>('forward_stop', { id })
}

/**
 * @description 列出全部连接的转发状态（隧道管理器全量拉取，跨会话总览）
 * @returns Promise<ForwardState[]>（按 id 排序）
 *
 * @example const states = await listAllForwards()
 */
export function listAllForwards (): Promise<ForwardState[]> {
    return invoke<ForwardState[]>('forward_list_all')
}
