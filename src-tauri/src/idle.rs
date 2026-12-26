//! @description 失活断开策略（SSH 终端会话 / 端口转发共用）：开关 + 时长的策略值、
//!              进程单调时钟活动时间戳与 watcher 等待时长计算。策略由前端经 IPC 同步
//!              （配置加载后一次 + 设置变更时实时），Rust 侧各会话/转发的 watcher
//!              每轮醒来读取最新值——活动（键盘输入 / 远端输出 / 转发流量）只有后端可见。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// 策略关闭时 watcher 的轮询间隔（设置页开启开关后最迟此时长内生效）
const POLL_INTERVAL: Duration = Duration::from_secs(15);

/// 失活断开策略：enabled=false 表示应用不主动断开（默认，保持既有行为）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct IdleTimeout {
    pub enabled: bool,
    /// 时长（秒）
    pub secs: u64,
}

impl IdleTimeout {
    /// 由前端下发的分钟数构造；开启时时长至少 1 分钟
    ///
    /// # Arguments
    ///
    /// * `enabled` - 是否开启
    /// * `minutes` - 失活时长（分钟）
    ///
    /// # Returns
    ///
    /// IdleTimeout；开启但时长为 0 时返回错误文本
    ///
    /// # Examples
    ///
    /// `IdleTimeout::from_minutes(true, 30) // Ok(IdleTimeout { enabled: true, secs: 1800 })`
    pub(crate) fn from_minutes(enabled: bool, minutes: u64) -> Result<Self, String> {
        if enabled && minutes == 0 {
            return Err("idle timeout must be at least 1 minute".to_string());
        }
        Ok(Self {
            enabled,
            secs: minutes.saturating_mul(60),
        })
    }

    /// watcher 下一轮等待时长：策略关闭时按固定间隔慢轮询（等待策略变更）；
    /// 开启时睡到失活截止时刻（至少 1s，避免截止点边界抖动导致空转）
    ///
    /// # Arguments
    ///
    /// * `idle_for` - 距最近活动的空闲时长
    ///
    /// # Returns
    ///
    /// Duration 下一次醒来的等待时长
    ///
    /// # Examples
    ///
    /// `IdleTimeout { enabled: true, secs: 1800 }.wait_duration(Duration::from_secs(600)) // 1200s`
    pub(crate) fn wait_duration(self, idle_for: Duration) -> Duration {
        if !self.enabled {
            return POLL_INTERVAL;
        }
        Duration::from_secs(self.secs)
            .saturating_sub(idle_for)
            .max(Duration::from_secs(1))
    }

    /// 按当前策略判定给定空闲时长是否已失活
    ///
    /// # Arguments
    ///
    /// * `idle_for` - 距最近活动的空闲时长
    ///
    /// # Returns
    ///
    /// bool 仅策略开启且空闲时长达到阈值时为 true
    ///
    /// # Examples
    ///
    /// `IdleTimeout { enabled: true, secs: 60 }.is_idle(Duration::from_secs(60)) // true`
    pub(crate) fn is_idle(self, idle_for: Duration) -> bool {
        self.enabled && idle_for >= Duration::from_secs(self.secs)
    }
}

/// 进程单调时钟毫秒数（不受系统时间调整影响）
///
/// # Returns
///
/// u64 自进程内首次调用起经过的毫秒数
pub(crate) fn monotonic_millis() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// 刷新活动时间戳（用户输入 / 远端输出 / 转发数据）
///
/// # Arguments
///
/// * `target` - 活动时间戳（单调时钟毫秒）
pub(crate) fn stamp_activity(target: &AtomicU64) {
    target.store(monotonic_millis(), Ordering::Relaxed);
}

/// 距最近活动的空闲时长
///
/// # Arguments
///
/// * `last_activity_ms` - 活动时间戳（单调时钟毫秒）
///
/// # Returns
///
/// Duration 空闲时长
pub(crate) fn idle_for(last_activity_ms: &AtomicU64) -> Duration {
    Duration::from_millis(
        monotonic_millis().saturating_sub(last_activity_ms.load(Ordering::Relaxed)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// from_minutes：开启时拒绝 0 分钟；关闭时任意时长均合法
    #[test]
    fn from_minutes_rejects_zero_when_enabled() {
        assert!(IdleTimeout::from_minutes(true, 0).is_err());
        assert_eq!(
            IdleTimeout::from_minutes(true, 30),
            Ok(IdleTimeout {
                enabled: true,
                secs: 1800
            })
        );
        assert_eq!(IdleTimeout::from_minutes(false, 0), Ok(IdleTimeout::default()));
    }

    /// wait_duration：关闭时固定轮询间隔；开启时为距截止的剩余时长且至少 1s
    #[test]
    fn wait_duration_sleeps_until_deadline() {
        assert_eq!(
            IdleTimeout::default().wait_duration(Duration::from_secs(9999)),
            POLL_INTERVAL
        );
        let policy = IdleTimeout {
            enabled: true,
            secs: 1800,
        };
        assert_eq!(policy.wait_duration(Duration::from_secs(600)), Duration::from_secs(1200));
        // 已过截止时刻：至少等 1s，避免边界抖动导致的空转
        assert_eq!(policy.wait_duration(Duration::from_secs(1800)), Duration::from_secs(1));
        assert_eq!(policy.wait_duration(Duration::ZERO), Duration::from_secs(1800));
    }

    /// is_idle：仅策略开启且空闲时长达到阈值时成立
    #[test]
    fn is_idle_requires_enabled_and_threshold() {
        let hour = Duration::from_secs(3600);
        assert!(!IdleTimeout::default().is_idle(hour));
        let policy = IdleTimeout {
            enabled: true,
            secs: 60,
        };
        assert!(!policy.is_idle(Duration::from_secs(59)));
        assert!(policy.is_idle(Duration::from_secs(60)));
    }

    /// stamp_activity / idle_for：打点后空闲时长归零并随时钟增长
    #[test]
    fn stamp_activity_resets_idle_duration() {
        let stamp = AtomicU64::new(0);
        stamp_activity(&stamp);
        assert_eq!(idle_for(&stamp), Duration::ZERO);
        std::thread::sleep(Duration::from_millis(5));
        assert!(idle_for(&stamp) >= Duration::from_millis(5));
    }
}
