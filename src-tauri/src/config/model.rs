//! @description 配置记录类型与全量快照：与前端共享形状的 serde 结构体
//! （分组/快捷命令等字段稳定用真实列，档案与配色经 data JSON 重建，见 state.rs 注释）。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 快捷命令记录（真实列存储；groupId 为 NULL 时序列化省略键，保持 optional 语义）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandRecord {
    pub id: String,
    pub name: String,
    pub command: String,
    /// 所属分组 id；None = 未分组
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(default)]
    pub auto_run: bool,
    /// 描述（可选备注，空串 = 未填写）
    #[serde(default)]
    pub description: String,
}

/// 快捷命令分组记录
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandGroupRecord {
    pub id: String,
    pub name: String,
    /// 手动排序号（对应 SQLite sort_order）
    #[serde(default)]
    pub sort_order: i64,
    /// 描述（可选备注，空串 = 未填写）
    #[serde(default)]
    pub description: String,
}

/// 工作流分组记录（真实列存储；内置虚拟分组不入库）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowGroupRecord {
    pub id: String,
    pub name: String,
    /// 手动排序号（对应 SQLite sort_order）
    #[serde(default)]
    pub sort_order: i64,
}

/// 工作流记录（真实列存储；步骤列表整体存 steps JSON 列，形状随前端演进，对齐 profiles data 先例）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRecord {
    pub id: String,
    pub name: String,
    /// 描述（可选备注，空串 = 未填写）
    #[serde(default)]
    pub description: String,
    /// 所属分组 id（workflow_groups 表引用）；None = 未分组
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    /// 执行模式：joined 合并为一条发送 / sequential 逐步发送
    #[serde(default = "default_execution")]
    pub execution: String,
    /// sequential 模式步间延时 ms
    #[serde(default = "default_step_interval_ms")]
    pub step_interval_ms: i64,
    /// 步骤列表（WorkflowStep 的 JSON 数组，形状由前端拥有）
    #[serde(default)]
    pub steps: Vec<Value>,
    /// 任一步骤等待超时/窗格丢失时中止整个运行（默认 true）
    #[serde(default = "default_stop_on_error")]
    pub stop_on_error: bool,
}

fn default_execution() -> String {
    "joined".to_string()
}

fn default_step_interval_ms() -> i64 {
    500
}

fn default_stop_on_error() -> bool {
    true
}

/// SSH 档案分组记录
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshGroupRecord {
    pub id: String,
    pub name: String,
    /// 手动排序号（对应 SQLite sort_order）
    #[serde(default)]
    pub sort_order: i64,
}

/// 本地档案分组记录（is_default 标系统默认分组：不可删除、不可重命名，锁定为前端 UI 约束）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalGroupRecord {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub is_default: bool,
    /// 手动排序号（对应 SQLite sort_order）
    #[serde(default)]
    pub sort_order: i64,
}

/// 标签分组记录（collapsed 为 TabStrip 折叠态，随定义持久化）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabGroupRecord {
    pub id: String,
    pub name: String,
    /// 组色（7 色预设色板色值）；None = 无色
    pub color: Option<String>,
    #[serde(default)]
    pub persist_tabs: bool,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub sort_order: i64,
}

/// 启动聚合读取的全量快照（档案/配色从 data JSON 重建，快捷命令/分组从列重建）
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSnapshot {
    pub terminal: Option<Value>,
    pub appearance: Option<Value>,
    pub advanced: Option<Value>,
    pub recents: Option<Value>,
    pub monitor: Option<Value>,
    /// SSH 终端页文件侧栏（展开态与栏宽；形状由前端拥有）
    pub files: Option<Value>,
    /// 内置工作流控制状态（隐藏清单 + 导入的内置扩展包；形状由前端拥有）
    pub workflow_ctl: Option<Value>,
    /// SSH 终端会话 / 端口转发失活断开策略（形状由前端拥有）
    pub idle: Option<Value>,
    pub hotkeys: BTreeMap<String, Value>,
    pub profiles: Vec<Value>,
    pub color_schemes: Vec<Value>,
    pub quick_commands: Vec<QuickCommandRecord>,
    pub quick_command_groups: Vec<QuickCommandGroupRecord>,
    pub workflows: Vec<WorkflowRecord>,
    pub workflow_groups: Vec<WorkflowGroupRecord>,
    pub local_groups: Vec<LocalGroupRecord>,
    pub ssh_groups: Vec<SshGroupRecord>,
    pub tab_groups: Vec<TabGroupRecord>,
}
