/**
 * @description 失活断开策略同步：把配置里的 SSH 终端会话 / 端口转发失活策略（开关 + 分钟数）
 *              推送给 Rust 侧执行。策略在 Rust 侧生效——会话的输入/输出与转发流量只有后端
 *              可见，且后端定时器不受 webview 节流影响。配置加载后同步一次（main.ts），
 *              设置页改动实时同步（App.vue watch）。
 */
import { invoke } from '@tauri-apps/api/core'
import type { IdleConfig, IdleTimeoutConfig } from '@/stores/config'

/** 承载失活策略的后端命令（分别对应 SSH 终端会话与端口转发） */
type IdleTimeoutCommand = 'ssh_set_idle_timeout' | 'forward_set_idle_timeout'

/**
 * @description 推送一条失活策略（分钟数归一为整数；非法值按 0 下发，由后端拒绝并告警）
 * @param command 目标命令名
 * @param policy 策略（开关 + 分钟数）
 * @returns Promise<void> 后端拒绝（如开启但分钟数为 0）时 reject
 *
 * @example await pushIdleTimeout('ssh_set_idle_timeout', { enabled: true, minutes: 30 })
 */
function pushIdleTimeout (command: IdleTimeoutCommand, policy: IdleTimeoutConfig): Promise<void> {
    const minutes = Number.isFinite(policy.minutes) ? Math.trunc(policy.minutes) : 0
    return invoke(command, { enabled: policy.enabled === true, minutes })
}

/**
 * @description 同步 SSH 终端会话与端口转发两条失活策略（失败仅告警：策略留在上一次生效值）
 * @param idle 配置的 idle 分片
 * @returns void
 *
 * @example syncIdlePolicy(config.store.idle)
 */
export function syncIdlePolicy (idle: IdleConfig): void {
    const targets: [IdleTimeoutCommand, IdleTimeoutConfig][] = [
        ['ssh_set_idle_timeout', idle.ssh],
        ['forward_set_idle_timeout', idle.forward],
    ]
    for (const [command, policy] of targets) {
        void pushIdleTimeout(command, policy).catch(error => {
            console.warn(`[idle] could not sync ${command}`, error)
        })
    }
}
