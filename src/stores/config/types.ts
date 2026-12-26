/**
 * @description 配置域类型契约：档案（local/ssh）、分组（本地/SSH/标签/快捷命令）、
 *              各设置分片与全量快照。与 Rust 侧 ConfigSnapshot/各 Record 的
 *              serde camelCase 形状一一对应。
 */
import type { TerminalColorScheme } from '@/lib/colorSchemes'
import type { PortForwarding } from '@/lib/portForwarding'

/** SSH 认证策略：auto = agent → 私钥（显式或 ~/.ssh/id_*）→ 密码（若配置） */
export type SshAuthMethod = 'auto' | 'agent' | 'publicKey' | 'password'

/** 本地 shell 档案 */
export interface LocalProfile {
    id: string
    type: 'local'
    name: string
    command: string
    args: string[]
    env: Record<string, string>
    cwd: string | null
    /** 档案专属配色名；null 跟随全局 */
    colorScheme: string | null
    loginShell: boolean
    isDefault: boolean
    /** 系统预置档案（随默认分组生成）：不可删除、cwd 只读（见 LocalGroup） */
    builtin: boolean
    /** 所属分组 id（见 LocalGroup）；缺省 = 未分组 */
    groupId?: string
}

/** SSH 远程档案 */
export interface SshProfile {
    id: string
    type: 'ssh'
    name: string
    host: string
    port: number
    user: string
    auth: SshAuthMethod
    /** 密钥链条目 id（加密存 SQLite，见 services/secrets.ts）；null = 不用密钥链 */
    keyId: string | null
    /** 档案专属配色名；null 跟随全局 */
    colorScheme: string | null
    isDefault: boolean
    /** 所属分组 id（见 SshGroup）；缺省 = 默认分组 */
    groupId?: string
    /** 端口转发规则（对标 Tabby：连接后可自动启动；运行态临时转发不落此字段） */
    forwardings?: PortForwarding[]
    /** 跳板机档案 id（ProxyJump：经该档案建立到本目标的隧道；缺省 = 直连）。
     *  跳板链由引用递归形成，连接前在前端做环检测与展开 */
    jumpProfileId?: string
}

/** Mosh 远程档案：认证由 mosh 内部 ssh 完成（agent / ~/.ssh / PTY 密码提示），无应用侧凭据字段 */
export interface MoshProfile {
    id: string
    type: 'mosh'
    name: string
    host: string
    /** SSH 端口（mosh bootstrap 阶段使用） */
    port: number
    user: string
    /** mosh-server UDP 端口；null = 60000-61000 默认范围 */
    moshPort: number | null
    /** 档案专属配色名；null 跟随全局 */
    colorScheme: string | null
    isDefault: boolean
    /** 所属分组 id（见 SshGroup；Mosh 与 SSH 档案共列同一分组体系） */
    groupId?: string
}

/** 终端配置档案：type 为判别字段（local 本地 shell / ssh 远程连接 / mosh roaming 连接） */
export type TerminalProfile = LocalProfile | SshProfile | MoshProfile

/** 远程档案（SSH / Mosh 共用分组体系与连接中心展示） */
export type RemoteProfile = SshProfile | MoshProfile

/** 本地档案分组（管理用实体，本地档案以 groupId 单选引用；无引用 = 未分组） */
export interface LocalGroup {
    id: string
    name: string
    /** 系统默认分组（/etc/shells 生成）：不可删除、不可重命名 */
    builtin: boolean
    /** 手动排序号（SQLite sort_order；加载按该值升序） */
    sortOrder: number
}

/** SSH 档案分组（管理用实体，SSH 档案以 groupId 单选引用；无引用 = 默认分组） */
export interface SshGroup {
    id: string
    name: string
    /** 手动排序号（SQLite sort_order；加载按该值升序） */
    sortOrder: number
}

/** 标签分组（管理用实体，标签页以 groupId 引用；persistTabs 控制会话恢复是否还原组内标签） */
export interface TabGroup {
    id: string
    name: string
    /** 组色（7 色预设色板色值，与 Rust TabGroupRecord.color 对应）；缺省 = 无色 */
    color?: string
    persistTabs: boolean
    /** UI 折叠态 */
    collapsed?: boolean
}

/** 快捷命令分组（管理用实体，命令以 groupId 单选引用） */
export interface QuickCommandGroup {
    id: string
    name: string
    /** 手动排序号（SQLite sort_order；加载按该值升序） */
    sortOrder: number
    /** 描述（可选备注） */
    description?: string
}

/** 工作流分组（管理用实体，工作流以 groupId 单选引用；内置虚拟分组不入库） */
export interface WorkflowGroup {
    id: string
    name: string
    /** 手动排序号（SQLite sort_order；加载按该值升序） */
    sortOrder: number
}

/** 快捷命令：command 支持 {{参数}} 占位符（Warp Workflow 式），autoRun 控制写入后是否补换行执行 */
export interface QuickCommand {
    id: string
    name: string
    command: string
    /** 所属分组 id；缺省 = 未分组 */
    groupId?: string
    autoRun: boolean
    /** 描述（可选备注） */
    description?: string
}

/** 步骤等待策略：fixed = 固定延时；expect = 匹配输出（缺省 pattern = 学习到的提示符） */
export type StepWait =
    | { kind: 'fixed'; ms: number }
    | { kind: 'expect'; pattern?: string; timeoutMs: number; onTimeout: 'abort' | 'continue' }

/** 步骤输出捕获：把本步输出提取为变量，供后续步骤 {{占位符}} 引用 */
export interface StepCapture {
    /** 存入运行时上下文的变量名 */
    var: string
    /** 提取正则（首个捕获组；缺省 = 整段输出 trim） */
    pattern?: string
}

/** 工作流步骤：quickCommand = 引用快捷命令；raw = 内联命令（支持 {{参数}} 占位符） */
export interface WorkflowStep {
    id: string
    kind: 'quickCommand' | 'raw'
    /** kind=quickCommand 时必填（引用快捷命令 id；删除快捷命令受引用保护拦截） */
    quickCommandId?: string
    /** kind=raw 时必填（内联命令文本） */
    command?: string
    /** 步骤级参数预设（运行时填参表单的默认值） */
    paramValues?: Record<string, string>
    /** 本步发送后的等待策略；缺省 = 沿用工作流级 stepIntervalMs（一期行为） */
    wait?: StepWait
    /** 本步输出捕获定义；缺省 = 不捕获 */
    capture?: StepCapture
}

/** 工作流：有序步骤列表；执行时渲染后发送到活动终端窗格 */
export interface Workflow {
    id: string
    name: string
    /** 描述（可选备注） */
    description?: string
    /** 所属分组 id（见 WorkflowGroup）；缺省 = 未分组。内置项可引用虚拟内置分组（builtin-wfg- 前缀） */
    groupId?: string
    /** joined = 渲染后以 && 合并为一条发送；sequential = 逐步发送、步间延时 */
    execution: 'joined' | 'sequential'
    /** sequential 模式步间延时 ms（默认 500） */
    stepIntervalMs: number
    steps: WorkflowStep[]
    /** 任一步骤等待超时/窗格丢失时中止整个运行（默认 true） */
    stopOnError: boolean
}

export interface TerminalConfig {
    font: string
    fontSize: number
    linePadding: number
    lineHeightAdjustment: number
    cursor: 'block' | 'bar' | 'underline'
    cursorBlink: boolean
    altIsMeta: boolean
    scrollbackLines: number
    wordSeparator: string
    drawBoldTextInBrightColors: boolean
    fontWeight: 'normal' | 'bold' | '100' | '200' | '300' | '400' | '500' | '600' | '700' | '800' | '900'
    fontWeightBold: 'normal' | 'bold' | '100' | '200' | '300' | '400' | '500' | '600' | '700' | '800' | '900'
    minimumContrastRatio: number
    copyOnSelect: boolean
    /** 复制选区文本时去除首尾空格/制表符/换行 */
    copyTrimWhitespace: boolean
    /** 粘贴包含换行的多行文本时先弹确认对话框（每行都会被立即执行） */
    pasteConfirmMultiline: boolean
    paletteGenerate: boolean
    paletteHarmonious: boolean
    backspace: 'ctrl-h' | 'ctrl-?' | 'delete' | 'backspace'
    inputNewlines: null | 'cr' | 'lf' | 'crlf' | 'implicit_cr' | 'implicit_lf'
    outputNewlines: null | 'cr' | 'lf' | 'crlf' | 'implicit_cr' | 'implicit_lf'
    /** 以登录 shell 启动（-l，加载 ~/.zprofile 等登录配置），对齐 Tabby/Terminal.app */
    loginShell: boolean
    /** 输入建议（自动补全） */
    suggestions: {
        enabled: boolean
        trigger: 'auto' | 'manual'
        delay: number
        sources: { history: boolean, quickCommands: boolean, paths: boolean, workflows: boolean }
    }
}

export interface AppearanceConfig {
    /** 'auto' 跟随系统；'dark'/'light' 为旧值（映射默认深/浅配色）；其余为内置配色名 */
    colorScheme: string
    tabBarPosition: 'top' | 'bottom'
    /** 非默认本地终端标签的默认命名来源：'profile' = 档案名称（基本信息名称），'shell' = shell 上报的动态标题 */
    tabTitleSource: 'profile' | 'shell'
    theme: 'default-dark' | 'default-light' | 'auto'
    language: 'auto' | 'zh-CN' | 'en'
    /** 终端背景图片（app-data/backgrounds/ 内文件名）；null = 未设置 */
    backgroundImage: string | null
    /** 终端背景色不透明度（0.05–1，越低背景图越显） */
    backgroundOpacity: number
    /** 背景图片填充方式 */
    backgroundFit: 'cover' | 'contain' | 'tile'
    /** 后台标签响铃时发送系统通知 */
    bellNotifications: boolean
    /** 自定义 CSS：注入应用全局界面的样式文本（空 = 禁用） */
    customCss: string
}

/** 高级配置：调试诊断、应用更新等非视觉开关 */
export interface AdvancedConfig {
    /** 调试日志：开启后前后端诊断行写入 app-data/logs/scx-terminal.log，启动自动打开 DevTools */
    debugEnabled: boolean
    /** 更新：应用启动数秒后自动检查新版本，发现时发系统通知 */
    updateAutoCheck: boolean
    /** 更新：检查到新版本时跳过确认弹窗，下载后自动安装并重启 */
    updateAutoInstall: boolean
    /** 更新：安装后清除应用扩展属性（quarantine），避免 macOS「已损坏」提示 */
    updateClearXattr: boolean
}

/** 最近 SSH 连接记录（profileId → 最后一次连接的 epoch 毫秒；仅 SSH 档案记录） */
export type RecentsConfig = Record<string, number>

/** SSH 终端页监控侧栏（全局一份：展开态与栏宽；档案级差异不支持） */
export interface MonitorConfig {
    /** 侧栏是否展开（收起时右侧仅留展开把手） */
    open: boolean
    /** 展开时的栏宽 px（260–480） */
    width: number
}

/** SSH 终端页文件侧栏（全局一份：展开态与栏宽；档案级差异不支持） */
export interface FilesConfig {
    /** 侧栏是否展开（收起时右侧仅留展开把手） */
    open: boolean
    /** 展开时的栏宽 px（260–480） */
    width: number
}

/** hotkey id -> list of sequences, each sequence a list of keystrokes */
export type HotkeysConfig = Record<string, string[][]>

/** 内置工作流控制状态：隐藏（删除）清单 + 用户导入的内置扩展包（随 config 持久化） */
export interface WorkflowCtlConfig {
    /** 被用户隐藏的内置工作流 id（重置 = 清空） */
    removed: string[]
    /** 用户导入的内置扩展包工作流（scope: builtin，upsert by id；重置不清除） */
    packs: Workflow[]
}

/** 失活断开策略：enabled=false 表示应用不主动断开（默认）；minutes 为判定空闲的时长 */
export interface IdleTimeoutConfig {
    enabled: boolean
    minutes: number
}

/** 失活断开策略（全局一份）：SSH 终端会话与端口转发各自独立，二者生命周期互不影响 */
export interface IdleConfig {
    /** SSH 终端会话：无键盘输入且无远端输出达指定分钟数后断开（headless 连接不参与） */
    ssh: IdleTimeoutConfig
    /** 端口转发：无数据流量达指定分钟数后停止该条转发（关闭 = 隧道一直保活） */
    forward: IdleTimeoutConfig
}

export interface ConfigStore {
    terminal: TerminalConfig
    appearance: AppearanceConfig
    advanced: AdvancedConfig
    recents: RecentsConfig
    monitor: MonitorConfig
    /** SSH 终端页文件侧栏 */
    files: FilesConfig
    /** 内置工作流控制状态 */
    workflowCtl: WorkflowCtlConfig
    /** SSH 会话 / 端口转发失活断开策略 */
    idle: IdleConfig
    hotkeys: HotkeysConfig
    profiles: TerminalProfile[]
    /** 本地档案分组（本地档案以 groupId 引用） */
    localGroups: LocalGroup[]
    /** SSH 档案分组（SSH 档案以 groupId 引用） */
    sshGroups: SshGroup[]
    /** 标签分组（标签页以 groupId 引用） */
    tabGroups: TabGroup[]
    /** 用户自定义配色方案（名称与内置重复时优先于内置生效） */
    colorSchemes: TerminalColorScheme[]
    quickCommands: QuickCommand[]
    quickCommandGroups: QuickCommandGroup[]
    workflows: Workflow[]
    /** 工作流分组（用户自建；内置虚拟分组不入库，展示时合并） */
    workflowGroups: WorkflowGroup[]
}

/** config_load 返回的库内快照（仅含已持久化的键，缺省由默认值兜底） */
export interface ConfigSnapshot {
    terminal?: Partial<TerminalConfig>
    appearance?: Partial<AppearanceConfig>
    advanced?: Partial<AdvancedConfig>
    recents?: RecentsConfig
    monitor?: Partial<MonitorConfig>
    files?: Partial<FilesConfig>
    workflowCtl?: Partial<WorkflowCtlConfig>
    idle?: Partial<IdleConfig>
    hotkeys?: HotkeysConfig
    profiles?: TerminalProfile[]
    localGroups?: LocalGroup[]
    sshGroups?: SshGroup[]
    tabGroups?: TabGroup[]
    colorSchemes?: TerminalColorScheme[]
    quickCommands?: QuickCommand[]
    quickCommandGroups?: QuickCommandGroup[]
    workflows?: Workflow[]
    workflowGroups?: WorkflowGroup[]
}
