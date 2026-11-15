/**
 * ComputerUseSettings — Computer Use 设置页
 *
 * 两件事：展示本机 Cua Driver 的安装状态；以及在需要安装/检查时开一个 Agent 会话，
 * 由 Agent 去装驱动、开系统权限、验证真实桌面操作。
 *
 * 提示词文本来自商业版 0.22.28，属于产品文案：改一个字都会改变 Agent 的实际行为，
 * 因此按平台与意图逐字保留，不做本地化改写。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  MinusCircle,
  Monitor,
  RefreshCw,
  Sparkles,
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  AgentSessionMeta,
  AgentSubmitOrEnqueueInput,
  AgentSubmitOrEnqueueResult,
  ComputerUseInstallationState,
} from '@proma/shared'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  agentChannelIdAtom,
  agentModelIdAtom,
  agentSessionDraftsAtom,
  agentSessionsAtom,
  currentAgentWorkspaceIdAtom,
} from '@/atoms/agent-atoms'
import { useOpenSession } from '@/hooks/useOpenSession'
import { SettingsCard, SettingsRow, SettingsSection } from './primitives'

const PLATFORM_LABELS = { macos: 'macOS', windows: 'Windows', linux: 'Linux' } as const

/** Linux 只有截图预览，且上游对 GNOME 50+ 的窗口 helper 有安全阻止，这里先把能力边界写清楚。 */
const LINUX_SUPPORT_NOTE =
  'Linux 为实验性支持，使用截图预览。能力取决于 X11/Wayland、AT-SPI 和桌面授权；上游 0.38.0 尚不支持 GNOME 50+ 的窗口 helper，安装成功不代表桌面操作可用。'

type SupportedPlatform = keyof typeof PLATFORM_LABELS
type SetupIntent = 'setup' | 'check'

// ===== 提示词原文（商业版 0.22.28，逐字保留） =====
//
// 这些段落用单换行分隔，对应产物里模板字符串的换行；三段式的 setup 提示词
// 才用空行（\n\n）分隔，见 buildSetupPrompt。

/** 三平台共用：配置并验证 Proma 原生窗口实时预览，区分 Driver 授权与 Proma 授权。 */
const NATIVE_PREVIEW_SECTION = `一并配置并验证 Proma 的原生窗口实时预览：它由当前运行的 Proma 采集，CuaDriver 的 permissions status 只用于检查 Driver，不能证明 Proma 已获得屏幕录制授权。分别核验 CuaDriver 的辅助功能/屏幕录制权限和 Proma 的屏幕录制权限；不要为实时预览额外要求麦克风、摄像头、系统音频或辅助功能权限。
用 list_windows 确认计算器的实际 PID 和窗口 ID，再调用 ComputerUsePreview（action: "show", target: "window"）触发当前 Proma 的窗口预览。若系统提示授权，指导用户在系统设置 → 隐私与安全性 → 屏幕录制（部分系统显示“屏幕与系统音频录制”）允许当前运行的 Proma；开发环境可能显示 Electron，以系统实际条目为准，不要求授权无关应用。条目尚未出现时，先通过该预览触发申请，不把 Driver 的 permissions grant 当成 Proma 的授权。系统开关由用户操作，已有授权则直接复用。需要重新打开 Proma 时，先记录当前进度和下一步，再请用户按系统提示操作并回来继续；不自动终止当前会话、不重置已有授权。
授权后重新打开同一计算器窗口的预览，结合计算器内容变化验证刷新。区分“工具调用成功”“截图回退可用”和“原生流已验证”：仅有 show 成功、Driver 截图或一张预览图不能证明实时流成功；没有可读取的流状态或实测证据时，请用户确认预览表现，并将原生流标为待验证，不能宣称全部完成。预览失败时保留可用的 Driver 操作，不为此反复安装。结束验证调用 ComputerUsePreview 的 action: "finish"，只结束测试 session。最终报告和 .proma/computer-use.md 分别记录 Driver 权限与操作验证、Proma 屏幕录制授权、实时预览验证结果及未完成项；旧记录不作为当前授权证明。`

/** Linux 桌面边界（会话类型、GNOME helper、portal 授权）说明；setup 与 check 共用。 */
const LINUX_DESKTOP_SECTION = `使用 Bash；Driver 必须运行在当前已登录且解锁的图形用户会话，不使用 sudo/root daemon 或系统级服务代替桌面用户。检查 XDG_SESSION_TYPE、XDG_CURRENT_DESKTOP，GNOME 下检查 gnome-shell --version；保留实际会话的 DBUS_SESSION_BUS_ADDRESS、XDG_RUNTIME_DIR、WAYLAND_DISPLAY，以及需要时的 DISPLAY/XAUTHORITY，不伪造其他用户会话环境。DISPLAY 存在不代表当前是 X11，可能只是 XWayland。
Linux 当前为实验性支持（已核验的上游 0.38.0 仍标为 Linux preview）。先查当前版本官方 Linux 支持矩阵，再分别核验 AT-SPI 语义树、窗口枚举、窗口截图与输入；不能将其中一项成功当作其余能力可用。原生 Wayland 在已核验版本需在实际 daemon/runtime 启动时显式设置 CUA_DRIVER_RS_ENABLE_WAYLAND=1，仅给 call 设置变量不能改变运行中的后端。
GNOME Wayland 的目标窗口几何、截图和激活依赖官方 WinRects helper。已核验版本只支持 GNOME 45–49；GNOME 50+ 因可能导致桌面会话崩溃而被上游安全阻止。遇到该组合，除非当前官方版本明确已修复并支持，否则停止 helper 安装/启用与完整桌面操作验证，报告上游阻塞；禁止降级 Driver、启用旧扩展或移除版本保护绕过。已有扩展也不自动禁用或修改，先说明影响并征求用户确认。受支持版本需要安装/启用扩展、portal 授权或注销重登时，解释影响并等待用户操作；不自动改变登录会话类型，不关闭 Wayland 安全策略，不自动写 udev 规则或给 /dev/uinput 放宽权限。portal 可访问不代表输入已获授权。
先核验当前 CLI 的 serve、status、doctor 与工具 schema。已有 daemon 可用则复用；缺少服务时先说明用途，再在可见终端以图形用户运行 serve，明确终端关闭后的限制。Linux 的 autostart 命令不能当作 systemd 自动配置成功；需要持续运行时先征得用户确认，再按官方当前版本配置用户级启动并验证，不在短命工具进程中偷偷后台启动。结束只释放本次测试 session，不停止共享 daemon。
用 list_windows 确认目标的真实 pid 和 window_id，ID 原样回传，不截断、不用 PID 或 XID 猜测；缺少 pid、几何为零或身份无法证明时，不能宣称窗口可操作。用 get_window_state 分别验证截图和 AT-SPI，预览使用 include_accessibility_tree:false、display_only:true 与 screenshot_out_file，并检查实际 PNG 文件；结构化 screenshot_error 或没有截图文件不是成功。Linux 的 ComputerUsePreview 使用截图预览，不要求 macOS 屏幕录制/TCC 或 Apple Vision，也不宣称原生实时流可用。窗口截图失败不得自动扩大到整个桌面。仅在当前版本与桌面环境允许时，再执行计算器 6 × 7 验收并展示截图；否则明确保留未验证项。`

/** 首次配置：总纲。 */
const SETUP_INTRO = `请作为 Proma 的 Computer Use 配置助手，实际帮助我完成配置，不要只列命令。遵循当前会话的工具与目录边界，复用已有环境，不修改业务项目代码。
先读取官方安装说明 https://cua.ai/docs/cua-driver/quickstart 和当前平台安装器参数。只在这次配置流程检查环境：已有可用 Driver 时不重装、不无故升级。官方安装器可能影响已有 daemon，执行前说明实际变化。
下载失败时区分网络、代理、架构和签名原因；仅在当前下载进程使用已核验的临时代理并恢复环境，不修改系统代理。不要跳过签名验证。
默认通过 Proma 现有命令工具调用 Driver，复用用户已有的 MCP 也可以；不为其他客户端安装 Skills，不自动修改 MCP 配置，不把依赖加进 Proma 或业务项目。
配置后读取 cua-driver-cli Skill，验证 status、doctor、list_apps，报告警告。然后用计算器完成 6 × 7，从最新窗口观察确认 42，并把结果截图保存到本会话工作目录，用 Markdown 图片展示给我。截图成功、输入成功、计算结果正确要分别核验；如果当前模型不能看图且没有可用视觉助手，明确报告，不能假装已完成视觉验收。
完成后在用户主目录的 .proma/computer-use.md 保存简短配置记录（已有内容先读后合并）：系统、Driver 绝对路径、版本、启动方式、已验证能力、验证时间、截图证据路径和未完成项。记录中必须保留一行 driver_path: <实际可执行文件绝对路径>，只写路径，不附带命令参数；已有该字段则原位更新，避免多个冲突路径。Proma 的预览会自动读取此字段。不要保存密钥、PID、窗口 ID 或可过期的元素 token。该记录供后续任务直接复用，旧记录不是实时健康证明。不要修改项目 AGENTS.md 或已有用户指令。`

/** 首次配置：macOS 平台步骤（不含预览验证段）。 */
const SETUP_MACOS_HEAD = `当前配置目标是 macOS；先核实运行系统确实是 macOS 14+，不匹配则停止并说明。使用 Bash。
检查 command -v cua-driver 和 ~/.local/bin/cua-driver；复用记录中的实际路径。缺少 Driver 时检查 cosign；已有 Homebrew 可用 brew install cosign，其他情况按 Sigstore 官方方式准备，不为此自动安装整套开发工具。
使用官方安装命令：curl -fsSL https://cua.ai/driver/install.sh | /bin/bash -s -- --require-signature --no-modify-path
保留真实可执行文件绝对路径，不修改 shell 配置或永久 PATH。安装后通过该路径运行 permissions grant，由用户在系统设置 → 隐私与安全性开启 CuaDriver 的辅助功能与屏幕录制，并按系统提示重新打开应用。用 permissions status 核验，不把安装完成当成已授权。
需要用户操作时清楚展示缺少哪一项，等待回复后复查，不循环轮询。复用签名 CuaDriver.app 的服务身份；不要换成临时编译的二进制绕过授权。核验 daemon 的启动与后续会话可用性，只结束本次测试 session，不停止共享服务。`

const SETUP_MACOS = `${SETUP_MACOS_HEAD}
${NATIVE_PREVIEW_SECTION}`

/** 首次配置：Windows 平台步骤。 */
const SETUP_WINDOWS = `当前配置目标是 Windows；先核实 Windows 10/11 或受支持的 Windows Server 及 x64/ARM64 架构，不匹配则停止并说明。使用原生 PowerShell，不能用 WSL 驱动宿主桌面。复杂参数用 ConvertTo-Json -Depth 10 -Compress 后经 UTF-8 stdin 传给 & $cua call <tool>，仅在版本不兼容时查询对应帮助；检查退出码和结构化错误，不只看命令是否执行完。
检查 Get-Command cua-driver.exe 和用户已有配置；默认候选路径是 Join-Path $env:LOCALAPPDATA 'Programs\\Cua\\cua-driver\\bin\\cua-driver.exe'，也兼容旧安装目录 Programs\\trycua\\cua-driver-rs\\bin\\cua-driver.exe；以实际发现的文件为准，不因默认目录没有文件就重装。含空格路径用 & $cua 调用。缺少 cosign 时先核验 winget show --exact --id Sigstore.Cosign，再按需安装；没有 winget 时走 Sigstore 官方发布方式。
下载 https://cua.ai/driver/install.ps1 到本次唯一的临时 .ps1 文件，先核验参数和行为，再执行 & $installer -RequireSignature -NoPathUpdate -NoAutoStart；检查执行结果，结束后清理该临时文件。保留 SHA-256、Authenticode 和 Sigstore 校验。不要套用 Bash 参数或永久放宽 ExecutionPolicy。
安装器即使传 NoAutoStart，也可能修复已有启动任务或重启已有 daemon，不能承诺它完全不触碰现有服务。先记录已有状态并说明影响。
为了后续会话开箱即用，向用户推荐官方登录自动启动，先核对当前版本会创建的计划任务及其权限，普通操作不默认要求管理员；确需提升权限或弹出 UAC 时说明原因，经用户选择后按当前官方 autostart enable / autostart kick 流程配置并验证。用户不选择时，在可见终端运行 serve 并明确终端关闭后的限制；不要在短命工具进程中启动后假定服务长期存活。已有 daemon 可用则直接复用。
核验 Driver、Proma 和目标应用处于已登录且解锁的交互式桌面；Session 0、断开的远程桌面、UAC 安全桌面和 UIPI 限制不是缺少安装。不要关闭 UAC、安全软件或企业策略，不要求 macOS 的辅助功能/屏幕录制开关。`

/** 首次配置：Linux 平台步骤，桌面边界说明由 LINUX_DESKTOP_SECTION 插入。 */
const SETUP_LINUX_HEAD = `当前配置目标是 Linux；先核实原生 Linux、CPU 架构与图形会话，不匹配或只有无头/SSH 会话则停止并说明，不能用 WSL 驱动 Windows 宿主桌面。`
const SETUP_LINUX_TAIL = `检查 command -v cua-driver、~/.local/bin/cua-driver 和已有 driver_path，默认包目录为 ~/.cua-driver/packages/current；已有可用安装不重装。缺少 Driver 时先读取官方发布的 Linux 资产与安装脚本，核实当前架构（已核验资产为 x86_64/arm64），不能用 macOS/Windows 归档。不要用 GitHub 全仓库 latest 或 prerelease=false 筛选 Driver 稳定版本；按官方 Driver 更新渠道核实版本，Linux preview 不等于完整桌面支持。
准备官方安装器所需的 curl 与 cosign，缺少时按当前发行版和 Sigstore 官方方式安装，需系统权限时交由用户确认，不自动安装整套开发工具。先下载并核验同一官方 Release 的 install.sh、_install-rust.sh 及各自 .sigstore.json，按发布工作流的精确 certificate identity 和 GitHub Actions OIDC issuer 验证两份脚本；将脚本放在同一临时目录，再用 Bash 执行 install.sh --require-signature --no-modify-path，保留安装器对归档的 SHA-256 与 Sigstore 检查。--require-signature 只验证下载归档，不能代替脚本自身的验证；缺少 cosign 或签名失败时停止，不静默降级为仅校验哈希。若锁定精确版本，用官方支持的 CUA_DRIVER_RS_VERSION，不与 --channel 同传；不要编造 --version/--autostart 等安装器参数。
保留真实绝对路径，不修改永久 PATH 或 shell 配置。安装 CLI 不代表 GNOME helper 已安装、服务已启动或桌面已授权；按上述已核实的桌面边界继续验证。`

const SETUP_LINUX = `${SETUP_LINUX_HEAD}
${LINUX_DESKTOP_SECTION}
${SETUP_LINUX_TAIL}`

const SETUP_CLOSING_MACOS = '本次只配置 Cua Driver 与 Proma 预览授权；无需安装 Jev、Python 或模型服务。'
const SETUP_CLOSING_DEFAULT = '本次只配置 Cua Driver；无需安装 Jev、Python 或模型服务。'

/** 检查/升级：定位实际可执行文件与健康状态。 */
const CHECK_DISCOVERY = `从用户主目录 .proma/computer-use.md 的 driver_path、当前平台默认安装位置或 PATH 查找实际可执行文件。读取 cua-driver-cli Skill，检查版本、status、doctor，并用 list_apps 验证连接，分别报告安装、服务和权限状态；检查失败不等于未安装。若文件已被移除，说明实际情况，提示回设置刷新安装状态。`
/** 检查/升级：查询更新渠道，区分「没查到」与「已是最新」。 */
const CHECK_UPDATE = `通过实际 Driver 路径执行 check-update --json --no-cache，检查当前更新渠道是否有新版本，不主动切换 stable/nightly。检查 error、cache_hit 和 update_available：网络失败或仅返回缓存时说明未能确认最新版本，不当作已是最新，也不据此升级。旧版本不支持该命令时，查阅官方说明 https://cua.ai/docs/cua-driver/quickstart 核实对应版本的检查和升级方式。`
/** 检查/升级：确认有更新后才实际升级，并保留签名校验与现有路径。 */
const CHECK_UPGRADE = `确认有更新后，说明当前版本、目标版本及服务重启影响，按官方当前平台升级流程实际完成升级；先核验安装器参数，保留校验和与签名验证（macOS 使用 --require-signature，Windows 使用 -RequireSignature），保留已有路径、更新渠道和启动配置，不修改永久 PATH。若有正在进行的桌面任务，先等待任务结束，避免中断共享服务。升级后重新检查版本、status、doctor、list_apps 和平台权限，报告升级前后版本及未完成项；读取并合并更新 .proma/computer-use.md 的版本、验证时间和唯一 driver_path 字段。升级失败时保留现有可用安装并说明原因，不反复重装。`
/** 检查/升级：macOS 权限复查。 */
const CHECK_MACOS_PERMISSIONS = `使用 Bash；检查 CuaDriver 的辅助功能和屏幕录制权限，使用 permissions status 核验。缺少授权时，引导用户在系统设置 → 隐私与安全性操作；等待用户回复后复查，不循环轮询。不要把安装完成当成已授权。`
/** 检查/升级：Windows 桌面会话边界。 */
const CHECK_WINDOWS_DESKTOP = `使用原生 PowerShell，通过 & 调用含空格的可执行文件路径。检查 Driver 与 Proma 是否处于已登录且解锁的同一交互式桌面；区分服务未启动、断开的远程桌面、Session 0、UAC 安全桌面与 UIPI 限制，不要求 macOS 的辅助功能或屏幕录制开关。`
/** 检查/升级：Linux 升级要重走官方安装流程，且不能被当成 GNOME 限制解除的证据。 */
const CHECK_LINUX_UPGRADE = `升级沿用 Linux 的官方安装流程：先核验同一发布版本的两份安装脚本及其 Sigstore 签名，再执行 --require-signature --no-modify-path；保留当前路径、通道和服务配置。不要将安装成功或版本更新当作 GNOME 50+ 已解除限制的证据。`
/** 检查/升级：收尾边界。 */
const CHECK_OUTRO = `遵循当前会话的工具与目录边界，需要更改配置时先说明实际变化。除升级所需的服务重启外，不停止共享服务；不要关闭系统保护或修改业务项目代码。`

function buildCheckOpening(platformLabel: string): string {
  return `请检查当前 ${platformLabel} 的 Computer Use 配置，并在有新版本时帮助我完成升级。设置页已发现 Cua Driver，请复用现有安装；没有更新时不重装。`
}

/** 检查/升级提示词：开头、定位、更新、升级四段三平台一致，之后按平台插入边界说明。 */
function buildCheckPrompt(platform: SupportedPlatform): string {
  const sections = [
    buildCheckOpening(PLATFORM_LABELS[platform]),
    CHECK_DISCOVERY,
    CHECK_UPDATE,
    CHECK_UPGRADE,
  ]

  if (platform === 'macos') {
    // macOS 的辅助功能与屏幕录制是两个独立授权，还得单独验证 Proma 自己的采集授权。
    sections.push(CHECK_MACOS_PERMISSIONS, NATIVE_PREVIEW_SECTION)
  } else if (platform === 'windows') {
    sections.push(CHECK_WINDOWS_DESKTOP)
  } else {
    // Linux 的桌面边界说明与 setup 共用，升级后再补一段升级专属要求。
    sections.push(LINUX_DESKTOP_SECTION, CHECK_LINUX_UPGRADE)
  }

  sections.push(CHECK_OUTRO)
  return sections.join('\n')
}

/** 首次配置提示词：总纲、平台步骤、收尾句三段之间留空行，便于 Agent 分段执行。 */
function buildSetupPrompt(platform: SupportedPlatform): string {
  const platformSection =
    platform === 'macos' ? SETUP_MACOS : platform === 'windows' ? SETUP_WINDOWS : SETUP_LINUX
  const closing = platform === 'macos' ? SETUP_CLOSING_MACOS : SETUP_CLOSING_DEFAULT
  return [SETUP_INTRO, platformSection, closing].join('\n\n')
}

export function buildComputerUseSetupPrompt(
  platform: SupportedPlatform,
  intent: SetupIntent,
): string {
  return intent === 'check' ? buildCheckPrompt(platform) : buildSetupPrompt(platform)
}

export interface ComputerUseSetupSessionInput {
  platform: SupportedPlatform
  channelId: string
  modelId: string
  workspaceId?: string
  intent: SetupIntent
}

/**
 * 启动配置会话所需的外部动作。
 * 抽成参数而不是直接调 window.electronAPI，是为了让会话创建、提交、草稿回写
 * 这三步可以单独验证失败路径。
 */
export interface ComputerUseSetupSessionDeps {
  create: (
    title: string,
    channelId: string,
    workspaceId: string | undefined,
    modelId: string,
  ) => Promise<AgentSessionMeta>
  submit: (input: AgentSubmitOrEnqueueInput) => Promise<AgentSubmitOrEnqueueResult>
  open: (session: AgentSessionMeta) => void
  restoreDraft: (sessionId: string, prompt: string) => void
}

/** 建会话 → 打开 → 提交提示词；提交失败时把提示词留在草稿里，用户还能手动重发。 */
export async function startComputerUseSetupSession(
  input: ComputerUseSetupSessionInput,
  deps: ComputerUseSetupSessionDeps,
): Promise<void> {
  const prompt = buildComputerUseSetupPrompt(input.platform, input.intent)
  const title = `${input.intent === 'check' ? '检查/升级' : '配置'} Computer Use · ${PLATFORM_LABELS[input.platform]}`

  const session = await deps.create(title, input.channelId, input.workspaceId, input.modelId)
  deps.open(session)

  try {
    await deps.submit({
      sessionId: session.id,
      channelId: session.channelId ?? input.channelId,
      modelId: session.modelId ?? input.modelId,
      workspaceId: session.workspaceId ?? input.workspaceId,
      userMessage: prompt,
      queueMessageId: crypto.randomUUID(),
      dispatch: 'after_current',
    })
  } catch (error) {
    // 会话已经建好并打开了，只是消息没发出去：保留提示词，用户不必回头重走设置页。
    deps.restoreDraft(session.id, prompt)
    throw error
  }
}

function describeStatus(
  installation: ComputerUseInstallationState | null,
  loading: boolean,
  failed: boolean,
): string {
  if (loading) return '正在检测…'
  if (failed) return '检测失败'
  if (installation?.status === 'installed') return '已安装'
  if (installation?.status === 'needs_attention') return '需要检查'
  if (installation?.status === 'not_installed') return '未安装'
  return '暂不支持'
}

function describeStatusDetail(
  installation: ComputerUseInstallationState | null,
  loading: boolean,
  failed: boolean,
): string {
  if (failed) return '暂时无法检测本机安装，请重新检测。'
  if (installation?.status === 'installed') return '已检测到 Cua Driver，无需重复安装。'
  if (installation?.status === 'needs_attention') {
    return '已找到 Cua Driver，但未能确认版本，请让 Agent 检查现有安装。'
  }
  if (installation?.status === 'not_installed') {
    return '未在配置记录、默认安装目录或 PATH 中找到 Cua Driver。'
  }
  if (loading) return '正在检查本机 Cua Driver 安装。'
  return '目前支持 macOS、Windows 和 Linux。'
}

export function ComputerUseSettings(): React.ReactElement {
  const channelId = useAtomValue(agentChannelIdAtom)
  const modelId = useAtomValue(agentModelIdAtom)
  const workspaceId = useAtomValue(currentAgentWorkspaceIdAtom)
  const setAgentSessions = useSetAtom(agentSessionsAtom)
  const setSessionDrafts = useSetAtom(agentSessionDraftsAtom)
  const openSession = useOpenSession()

  const [installation, setInstallation] = React.useState<ComputerUseInstallationState | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [failed, setFailed] = React.useState(false)
  const [opening, setOpening] = React.useState(false)

  /** 检测重入保护：focus 与 visibilitychange 可能连续触发，重入会让后发的请求覆盖先到结果。 */
  const detectingRef = React.useRef(false)
  /** 组件是否仍挂载：检测结果回来时用户可能已经切走设置页，卸载后不再写 state。 */
  const aliveRef = React.useRef(false)
  /** 建会话的同步重入保护：state 更新要等下一帧，连点会开出多个配置会话。 */
  const openingRef = React.useRef(false)

  const refresh = React.useCallback(async (): Promise<void> => {
    if (detectingRef.current) return
    detectingRef.current = true
    setLoading(true)
    setFailed(false)

    try {
      const status = await window.electronAPI.computerUse.getInstallationStatus()
      if (aliveRef.current) setInstallation(status)
    } catch {
      if (aliveRef.current) {
        setInstallation(null)
        setFailed(true)
      }
    } finally {
      detectingRef.current = false
      if (aliveRef.current) setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    aliveRef.current = true
    // 安装状态只会因为用户去装了驱动而变化，回到前台重查一次就够；
    // 不做轮询，是因为每次检测都要拉起子进程读版本，代价不低。
    const handleForeground = (): void => {
      if (document.visibilityState === 'visible') void refresh()
    }

    void refresh()
    window.addEventListener('focus', handleForeground)
    document.addEventListener('visibilitychange', handleForeground)

    return () => {
      aliveRef.current = false
      window.removeEventListener('focus', handleForeground)
      document.removeEventListener('visibilitychange', handleForeground)
    }
  }, [refresh])

  const platform = installation && installation.platform !== 'unsupported' ? installation.platform : null
  const platformLabel = platform ? PLATFORM_LABELS[platform] : ''
  const needsCheck = installation?.status === 'installed' || installation?.status === 'needs_attention'
  const installed = installation?.status === 'installed'
  const hasModel = Boolean(channelId && modelId)

  const statusText = describeStatus(installation, loading, failed)
  const statusDetail = describeStatusDetail(installation, loading, failed)

  const statusIcon = loading ? (
    <Loader2 className="size-3.5 animate-spin" />
  ) : installed ? (
    <CheckCircle2 className="size-3.5" />
  ) : failed || installation?.status === 'needs_attention' ? (
    <AlertTriangle className="size-3.5" />
  ) : (
    <MinusCircle className="size-3.5" />
  )

  const setupDescription = needsCheck
    ? platform === 'macos'
      ? '安装状态不代表已授权。使用前需开启 CuaDriver 的辅助功能和屏幕录制权限。'
      : '安装状态不代表服务已启动。使用时请保持桌面登录并解锁，确保 Driver 与 Proma 处于同一桌面会话。'
    : platform
      ? `为当前 ${platformLabel} 创建新会话，协助安装、完成配置并验证实际操作。`
      : '检测完成后，可用 Agent 协助配置。'

  const handleStartSession = React.useCallback(async (): Promise<void> => {
    if (openingRef.current || loading || !platform || !channelId || !modelId) return
    openingRef.current = true
    setOpening(true)

    try {
      await startComputerUseSetupSession(
        {
          platform,
          channelId,
          modelId,
          workspaceId: workspaceId ?? undefined,
          intent: needsCheck ? 'check' : 'setup',
        },
        {
          create: (title, channel, workspace, model) =>
            window.electronAPI.createAgentSession(title, channel, workspace, model),
          submit: (input) => window.electronAPI.submitOrEnqueueAgentMessage(input),
          // 先把新会话放进列表再打开：侧栏要立刻出现这一条，openSession 也按 id 找它。
          open: (session) => {
            setAgentSessions((prev) => [session, ...prev])
            openSession('agent', session.id, session.title)
          },
          restoreDraft: (sessionId, prompt) => {
            setSessionDrafts((prev) => new Map(prev).set(sessionId, prompt))
          },
        },
      )
    } catch (error) {
      toast.error('配置会话启动失败', {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      openingRef.current = false
      setOpening(false)
    }
  }, [channelId, loading, modelId, needsCheck, openSession, platform, setAgentSessions, setSessionDrafts, workspaceId])

  return (
    <div className="space-y-8">
      <SettingsSection
        title="Computer Use"
        description="让 Agent 操作电脑上的应用，完成查找信息、填写内容和跨应用协作。"
      >
        <SettingsCard>
          <SettingsRow
            label={`安装状态${platformLabel ? ` · ${platformLabel}` : ''}`}
            icon={<Monitor className="size-4 text-muted-foreground" />}
            className="flex-wrap gap-y-3"
            description={
              <div className="space-y-1">
                <p>{statusDetail}</p>
                {platform === 'linux' && <p className="text-xs">{LINUX_SUPPORT_NOTE}</p>}
                {installation?.version && <p className="text-xs">{installation.version}</p>}
                {installation?.driverPath && (
                  <p className="break-all text-xs" title={installation.driverPath}>
                    {installation.driverPath}
                  </p>
                )}
              </div>
            }
          >
            <div className="flex items-center gap-2">
              <span
                role="status"
                aria-live="polite"
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium',
                  installed && !loading
                    ? 'bg-green-500/10 text-green-700 dark:text-green-400'
                    : 'bg-muted text-muted-foreground',
                )}
              >
                {statusIcon}
                {statusText}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="重新检测安装状态"
                title="重新检测安装状态"
                disabled={loading}
                onClick={() => void refresh()}
              >
                <RefreshCw className="size-4" />
              </Button>
            </div>
          </SettingsRow>

          <SettingsRow
            label={needsCheck ? '检查配置与升级' : '用 Agent 帮我完成配置'}
            className="flex-wrap gap-y-3"
            description={setupDescription}
          >
            <Button
              type="button"
              variant={needsCheck ? 'outline' : 'default'}
              onClick={() => void handleStartSession()}
              disabled={loading || opening || !platform || !channelId || !modelId}
            >
              <Sparkles className="mr-2 size-4" />
              {opening
                ? '正在打开会话…'
                : needsCheck
                  ? '用 Agent 检查配置/升级'
                  : '用 Agent 帮我完成配置'}
            </Button>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      {/* 配置会话要显式带上模型，缺一个就发不出去，所以直接挡住入口而不是等提交失败。 */}
      {!hasModel && (
        <p className="text-sm text-muted-foreground">请先在模型配置中配置可用模型，并在 Agent 会话中选用。</p>
      )}

      <SettingsSection
        title="配置后可以这样用"
        description="直接在 Agent 会话中描述任务。需要操作微信等界面时，Agent 会结合截图识别和执行。"
      >
        <SettingsCard>
          <SettingsRow label="查看与整理" description="例如：帮我查看微信里的新消息，整理需要回复的事项。" />
          <SettingsRow label="操作前确认" description="例如：帮我填写这份表单，提交前截图给我确认。" />
          <SettingsRow label="查看操作结果" description="例如：完成后把目标窗口截图给我看。截图会在会话中展示。" />
        </SettingsCard>
      </SettingsSection>
    </div>
  )
}
