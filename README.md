# PLC 工程台 · AgentPLC workspace

左侧栏里的 PLC 工程工作区，把对话、工程工具和项目知识放在同一个面板里。当前版本聚焦三条 PLC 线：**欧姆龙 Sysmac Studio**、**西门子 TIA Portal**、**施耐德 Machine Expert - Basic（M221）**，并通过 Remote Client 接入 **EPLAN Electric P8** 做电气图纸与 PDF 导出，同时提供威纶通 EasyBuilder Pro 的点表桥接。仓库：<https://github.com/cycle410/PLC-DSH>

## 面板能做什么

- **离线读 `.smc2`**：不需要装 Sysmac Studio。控制器型号/固件、任务、POU 列表、每个 POU 的 ST 源码或梯形图梯级、全局与局部变量表都能读出来，变量表可一键导出 CSV；面板还能直接「原厂编译（UAC）」，拿回真实错误/警告数。
- **统一 IO 清单**：把欧姆龙和西门子的地址收敛成同一张表——每条变量/标签标成**输入 / 输出 / IO 区 / 存储 / 内部**，带地址、数据类型、注释和所属变量表（局部表会标出所属 POU）。`.smc2` 离线解析；博途工程走 Openness。面板可筛选、导出 CSV，Agent 用 `plc_io` 读同一份数据。只读，不会替你分配地址。
  识别范围：欧姆龙 `ECAT://node#[1,2]/Input Bit ...`、`IOBus://unit#2/...`、`BuiltInIO://cpu/#0/Input_Bit_00`、`%I/%Q`、`%D`（DM，归存储）、`D/W/H/A/E`、`CIO`（方向不明，归 IO 区）、`MC://_MC_AX[0]`（运动轴，归 IO 区）；西门子 `%I*` 输入、`%Q*` 输出、`%M*` 存储，无地址的标签归内部。
- **识别博途工程**：不要求文件夹名以 `.ap16/.ap18` 结尾——只要文件夹里有 `工程名.ap16` / `工程名.ap18` 文件（旁边有 `System/`、`IM/` 等项目结构）就会被识别，并标出版本。点「读取设备与块」会通过 Openness 列出设备和全部程序块（首次会启动后台 TIA，约 20–40 秒）。
- **静态校验**：选中 `.smc2` 点「运行校验」，离线检查未声明标识符、重复变量、重复 AT 地址、IF/CASE/FOR/WHILE 块不配平，直接列出 POU 和行号；生成工程时自动跑一次。
- **设计审查**：对工程里所有 ST POU 跑一组来自 `plc-skill` 审查清单的规则——定时器 `Q` 电平计数、联锁只在启动瞬间判断、无关闭到位开关时关超时被排除、边沿实例只更新不读取、连续重复赋值、自引用锁存；结果按 P1/P2/P3 给出 POU、行号、代码片段和建议。面板「设计审查」按钮和 `plc_sysmac action=review` 都能用；实测 `干冰清洗_ST版本新框架` 命中 3 个 P1、4 个 P2、1 个 P3，与人工审查报告一致。
- **ST → Sysmac XML**：把 `.st` 源文件（`TYPE` / `FUNCTION_BLOCK` / `PROGRAM`）转换成 Sysmac Studio 可导入的 **IEC 61131-10 XML**。转换器沿用工作区里已用官方 XSD 校验过的那套实现。
- **博途 Openness**：用官方 `Siemens.Engineering` 接口列设备/块、导入 SCL 外部源并编译、编译 PLC、导出块 XML、读标签表、读块接口（`readBlocks`：输入/输出/InOut/Static/Temp/Constant 成员，带类型、起始值和注释），以及**删块**（`deleteBlocks`，用于清掉生成失败的块）。`plan` 只生成命令文件不动博途，`run` 才真正连博途。
- **EPLAN Electric P8**：`plc_eplan` 通过 EPLAN 的 Remote Client API 连接正在运行的 EPLAN（2.9.4 实测）：查看安装/进程/端口、打开 `.elk` 工程、导出当前工程 PDF/DXF、执行任意 EPLAN action，以及通过 `script` 跑 C# 脚本。**自动建页/放符号尚未实现**：2.9 的 ExecuteScript 只给 Base/Scripting 引用，DataModel 建页脚本编译不过或静默不执行；导出与查询类操作不受影响。
- **施耐德 M221**：扫描 `.smbp`，详情页按 POU 显示 rung、IL 和符号，并给出 Agent 交接提示；离线读取/写入，编译仍需在 Machine Expert - Basic 里完成。
- **工程列表**：左侧按 SMC2 / TIA / M221 / ST 过滤，搜索名称或路径；状态条显示工具链和各类工程数量。
- **施耐德 M221 离线编辑**：`plc_schneider` 直接读写 Machine Expert - Basic 的 `.smbp`（纯 XML）：校验 M221 地址（`%I0.n` / `%Q0.n` / `%Mn` / `%TMn.Q` / `%Cn.D`），把 rung JSON 写成 IL 并回读比对，支持 NO/NC/上升沿/下降沿、OUT/SET/RST、TON/TOF/TP、CTU 和并联分支；不需要装 Machine Expert 也能生成和检查，编译仍需在 Machine Expert 里做。
- **工具链体检**：TIA Portal / Openness 程序集 / `Siemens TIA Openness` 用户组、Sysmac Studio、EasyBuilder Pro、STEP 7-Micro/WIN SMART、GX Works2/3、EPLAN、TIA Workbench、.NET Framework、PowerShell、Python 3，一次看清。
- **写入协议**：写操作返回 `stages`（write / readback / compile / save）和 `outcome`；TIA 写操作必须经过 `plan` 拿到 `planId`，目标或参数变化返回 `PLAN_STALE` / `PLAN_MISMATCH`；不明确的结果标 `OUTCOME_UNKNOWN` 且不自动重试；每次写入记录哈希链审计日志。`plc_audit` 可查看和校验。
- **SCL 静态预检**：`plc_st action=lint` 检查行尾 `//`（TIA 可能静默跳块）、`VAR_TEMP` 中的定时器/边沿实例、块配对、CASE 无 ELSE/标签重复、顶层重复写者；TIA `plan` 也会把这些作为警告给出。
- **威纶通 HMI 点表**：`plc_hmi points` 为 `.smc2` 生成 Sysmac 八列 TXT、为 TIA 生成 S7 绝对地址 CSV（设备/名称/地址/类型/注释/来源），供 EBPro AI Studio 等工具导入；数组/不支持类型会跳过并报告。
- **威纶通本地服务**：`plc_hmi service` 以 headless 方式检测/启动 EBPro AI Studio（MIT）本地 REST/MCP 服务；`windows` 列 EBPro 窗口，`canvas` 读当前画布，`tools` 列 35 个工具，`call` 转发 AI Studio 工具。编译 native bridge 后 `canvas` 可在 EBPro 不在前台时读取；未编译时退回剪贴板路径，需要 EBPro 在前台。本地服务与依赖不随插件打包，配置方法见下文。写操作进入审计日志。

## 直接生成工程文件

这是给 Agent 用的主路径：你描述要求，Agent 写 ST/SCL，插件把结果落成工程文件。

### 欧姆龙 `.smc2`（已验证可被 Sysmac 打开）

`plc_sysmac` 的 `create` 动作以**一个现有工程为模板**，把内容写进模板再打包：

```jsonc
{
  "action": "create",
  "template": "D:\\Desktop\\模板.smc2",        // 模板：决定控制器、POU 集合、任务、IO 配置
  "output": "D:\\项目\\输送线.smc2",
  "projectName": "输送线",
  "controller": "NX502-1600 Ver. 1.66",         // 可选，改的就是 manifest 里的 SetUnit 字符串
  "variables": [                                 // 全局变量表；variablesMode 默认 replace
    { "name": "启动按钮", "dataType": "BOOL", "comment": "HMI 启动" },
    { "name": "伸出输出", "dataType": "BOOL", "address": "ECAT://node#[2,0]/..." }
  ],
  "pous": [                                      // 按名字写模板里已有的 POU 的 ST 正文
    { "name": "PRG_Init", "stText": "IF P_First_Run THEN ... END_IF;" }
  ],
  "variablesMode": "replace"                     // replace | merge | keep
}
```

生成后先用 `plc_sysmac overview` 复查，或在 Sysmac Studio 里直接打开编译。已实测：改名、换变量表、写 ST 正文、改控制器字符串这四类改动单独和组合都通过；用真实工程生成的中文示例也能在 Sysmac Studio 正常打开。

> 当前 `create` 是预览/执行两步：先以 `preview: true` 调用拿到 `planId`，再用同一组参数加 `planId` 执行；模板、目标或 ST 输入变化会返回 `PLAN_STALE` / `PLAN_MISMATCH`。

生成后默认自动跑一次**静态校验**（`verify: false` 可关闭），结果写在工具返回里；也可以用 `plc_sysmac` 的 `verify` 动作单独复查。校验不是原厂编译器：它抓的是生成最容易犯的错（未声明变量、重复定义、地址冲突、块不配平）。

写完还会做一次**回读比对**：重新解析生成的 `.smc2`，把实际存储的 ST 正文与请求的每个 POU 逐字比较（忽略空白差异），返回 `Read-back: N/N POU body/bodies matched`；不一致会列出 POU，避免「文件生成了但内容没写对」。

要**生成后立刻拿原厂编译结果**，给 `create` 加 `compile: true`：写完工程就复制副本、提权打开 Sysmac、跑 F7 + 重编译，并把真实错误带回来。实测一个「漏声明变量」的闭环：

```
第 1 次 create（compile=true）→ Vendor compile: 2 error(s) — 未定义的标识符'启动按钮' (PRG_Init line 2, column 5) …
第 2 次 create（variablesMode=merge，补上 启动按钮/报警灯）→ Static check: 0；Vendor compile: 0 error(s), 0 warning(s)
```

- **新增 POU**：`create` 的 `newPous: [{name, stText, variables}]` 会克隆模板里的 ST 程序实体（新 GUID、正文、局部变量表），重名直接报错，失败时删除半成品。**任务分配默认留给你**：新程序不会挂到任何任务，结果里会写明 `task: null`；要挂到某个任务就传 `taskName`（或 `associateTask: true` 挂到第一个任务）。实测新增 `PRG_NewDemo2`（局部变量 `计数2`）后原厂编译 `0 error(s), 0 warning(s)`。

错误用来改，警告一般可以忽略（`warningCount` 仍会返回，但不挡流程）。也可以单独用 `plc_sysmac action=compile path=...` 复查，它会复制一份工程、先按 F7「检查所有程序」、再「重编译控制器」，重编译确认框自动点「是(Y)」，然后读回错误/警告数量和每条消息（含 POU、行、列）。实测坏工程返回：

```
2 error(s), 0 warning(s)
未定义的标识符'未声明变量A' (PRG_Init line 3, column 5)
未定义的标识符'未声明变量B' (PRG_Init line 4, column 5)
```

这个动作每次会弹一次 UAC（Sysmac 本身要求管理员权限），工程原件不会被改动（操作的是临时副本），跑完自动关闭探针实例。编译窗口是自绘界面，主通道是 UIA 文本，另保留截图 + OCR 作兜底（`keepScreenshot: true` 可留图）。

模板策略的边界：

- **POU 集合由模板决定**。`pous` 里给模板没有的名字会被跳过并提示；要新增/删除 POU，先用 Sysmac Studio 建一个带这些 POU 的模板工程。
- **只改 ST 正文**。梯形图 POU、局部变量表、任务配置、IO 映射保持模板原样。
- 模板里的其它 POU 若引用被替换掉的全局变量，编译会报未声明；要干净通过就用 `variablesMode: merge` 保留模板变量，或把所有 POU 都替换掉。

### 西门子 `.ap16` / `.ap18`（Openness，已实测可生成）

本机 V16 用得比 V18 多，所以**默认走 V16**：`tiaDefaultVersion: V16`。`projectPath` 可以只写到工程名，带上 `version` 就会补成对应后缀；路径里已带 `.ap16/.ap18` 时以后缀为准。

```jsonc
{
  "action": "run",                 // 先 action: "plan" 审查命令，再把返回的 planId 原样带上
  "planId": "<plan 返回的 UUID>",
  "operation": "create",
  "projectPath": "D:\\项目\\Line1",  // 不写后缀 → 按 version 补成 Line1.ap16
  "version": "V16",               // 省略时用 agentplc.tiaDefaultVersion
  "projectName": "Line1",
  "deviceOrderNumber": "OrderNumber:6ES7 214-1AG40-0XB0/V4.4",
  "sourceFiles": ["D:\\项目\\FB_Main.scl"]  // 可选：建完设备后导入 SCL 并编译
}
```

已在本机验证：

> 当前版本对 TIA 写操作强制 `planId`。下面的历史结果来自引入强制预览之前的等价调用；现在需先 `action: "plan"`，再把 `planId` 传给 `run`。

- `plc_tia run create` 生成 `AgentPlcV16.ap16`（V16 API，PLC_1 设备，导入 `FB_Conveyor.scl`，编译 `Success`）。
- 同一工程上 `list` 读回 `Main, FB_Conveyor`，`importScl` 返回 `state: Success`，`compile` 返回 `Success`。
- 不写后缀、也不传 `version` 时按 `tiaDefaultVersion` 建 `.ap16`：`V16Final` 工程（PLC_1 + `FB_Conveyor`，编译 `Success`，`list` 读回 `Main, FB_Conveyor`）。
- 传文件夹路径（如 `...\LineV16`）也能自动找到里面的 `.ap16` 工程文件。
- V18 同样可用：`AgentPlcDemo.ap18`（V18 API，PLC_1，导入 `FB_Conveyor.scl`，编译 `Success`，`list` 读回 `Main, FB_Conveyor`）。
- 偶发 `Connection to TiaPortal failed.` 是 TIA 后台实例没连上，工具会自动重试一次；仍失败时再调一次即可。
- 前提是当前 Windows 用户已加入 `Siemens TIA Openness` 组并**重新登录**（本机已完成）。Openness 首次调用 TIA 时可能弹出「Openness 访问」授权框，选「全部确定」后不再询问。

驱动实现上有两个不显然的点：PLC 软件要通过 `SoftwareContainer` 服务取（`PlcSoftware` 不满足泛型 `GetService<T>` 的约束），外部源导入用 `ExternalSources.CreateFromFile(name, path)` 再 `GenerateBlocksFromSource`，编译用 `ICompilable.Compile()`；PowerShell 绑不了泛型 `GetService<T>()`，驱动里用反射调用闭合泛型方法。

## 入口

会话列表上方的全局面板图标里多一个 **PLC 工程台**（排在 Plugins、Schedules 之后）；点开后是主面板。侧栏标签、面板文案都走 DSH 的语言服务，中英文都提供。

主面板的用法：

- 左栏列出扫描目录里的 `.smc2` / 博途工程目录 / `.st` 源文件，可搜索。
- 选 `.smc2`：概览（控制器、任务、变量表、解析提示）、**IO 清单**、变量（搜索 + 下载 CSV）、程序（POU 列表 → ST 源码或梯形图逐级；MultipartLadder 的每一段分开显示，内嵌 ST 可展开）。
- 选 `.st`：预览源码，一键生成并下载 Sysmac 可导入的 XML；失败时面板内显示原因，不会跳转。
- 选博途工程：说明为什么必须走 Openness，给出可复制的 Agent 指令；**IO 清单**同样能读（后台启动博途，约 40 秒）；**块接口**面板——从下拉框选一个块，或一次读前 20 个块，按 Input / Output / InOut / Static / Temp / Constant 列出成员（名称、类型、注释），有编译错误的块会明确提示 TIA 拒绝导出。面板还能直接**编译 PLC**、在块列表里点 `×` **删除块**（二次确认后自动重编译）。
- 顶部三张卡片是环境体检；「刷新」会重新扫描目录并重读当前工程。

## Agent 工具

| 工具 | 用途 |
|---|---|
| `plc_env` | 探测本机 PLC/HMI 工具链：TIA、Sysmac、EasyBuilder Pro、Micro/WIN SMART、GX Works2/3、EPLAN、TIA Workbench（只读） |
| `plc_sysmac` | `scan` / `overview` / `variables` / `pou` / `export-variables` / `design` / `create` / `verify` / `review` / `compile`：读写 `.smc2`、静态校验、plc-skill 设计审查、原厂编译；`create` 先用 `preview:true` 拿 `planId` |
| `plc_st` | `scan` / `lint` / `convert`：SCL 静态预检（行尾注释、TEMP 定时器/边沿、块配对、CASE、重复写者）与 `.st` → Sysmac XML |
| `plc_tia` | `plan` / `run`：通过 TIA Openness 建工程、列块、导入 SCL、删块、编译、导出块、读标签表、读块接口；写操作必须带 `planId`，预览后目标变化返回 `PLAN_STALE` |
| `plc_schneider` | `status` / `instructions` / `listTemplates` / `new` / `write` / `read` / `validate`：离线编辑施耐德 M221 `.smbp`（rung JSON → IL，写后回读）；`write` 先用 `preview:true` 拿 `planId` |
| `plc_eplan` | `status` / `open` / `exportPdf` / `action` / `script`：通过 EPLAN Remote Client 驱动正在运行的 EPLAN Electric P8；自动建页尚未实现 |
| `plc_io` | 统一 IO 清单：输入 / 输出 / IO 区 / 存储 / 内部，带地址与所属变量表（只读） |
| `plc_audit` | 读取/校验写操作哈希链审计日志（`list` / `verify`） |
| `plc_hmi` | `status` / `points` / `service` / `windows` / `canvas` / `tools` / `call` / `plan` / `apply`：点表导出 + 本地 EBPro AI Studio 服务；写操作先预览计划、再按 planId 执行并回读/审计；不下载 HMI、不连 PLC |

面板和工具用的是同一套 Host 实现，面板上的按钮只是把这些操作做成了可视化入口。

### 写入协议与审计

- `plc_tia` 的写操作必须先用 `action: "plan"` 预览；`plan` 返回 `planId`，`run` 必须带上它。`plc_sysmac create` 与 `plc_schneider write` 同样先传 `preview:true`，再用返回的 `planId` 执行。预览后工程、源文件或参数发生变化会返回 `PLAN_STALE` / `PLAN_MISMATCH`，不会执行写入。
- 人工审批仍由 DSH/对话流程保证，本插件强制的是：先有只读计划、计划内容与目标指纹一致、写入后给出分阶段证据和审计记录；它不能替代用户对写入内容的判断。
- 写入结果带 `stages`（write / readback / compile / save）和 `outcome`；结果不明确的写入报告 `OUTCOME_UNKNOWN`，不会自动重试。
- `plc_hmi` 的 HMI 写工具同样先预览：`plan` 只读画布并做布局预检，返回 `planId` 和画布基线；人工批准后用 `apply` 带 `planId` 执行。画布/工程/页面在计划后变化返回 `PLAN_STALE`，计划内容不一致返回 `PLAN_MISMATCH`，已执行返回 `PLAN_USED`。执行后读回画布并生成 `stages`，写入审计；结果不能确认时标记 `OUTCOME_UNKNOWN`，不自动重试。`call` 只允许只读工具，写工具会被拒绝并要求走 `plan`/`apply`。
- Sysmac / Schneider / ST / HMI 点表写出同样返回 `stages`，并记录到哈希链审计日志：`%APPDATA%\dsh-agentplc\audit.jsonl`（`plc_audit` 查看与校验）。
- TIA 写操作的计划有效期 2 小时；计划与环境/审计日志都在用户级 `%APPDATA%\dsh-agentplc` 下，不写进扫描目录。

### 威纶通 HMI 本地服务

`plc_hmi` 的 `service` / `windows` / `canvas` / `tools` / `call` 接入 **EBPro AI Studio**（MIT）的本地 REST/MCP 服务：

- 配置文件：`%APPDATA%\dsh-agentplc\hmi.json`，包含 `root`（AI Studio 源码/安装目录）、`python`（运行它的 Python）、可选 `url`（默认 `http://127.0.0.1:18888`）；也可用 `AGENTPLC_HMI_ROOT` / `AGENTPLC_HMI_PYTHON` / `AGENTPLC_HMI_URL` / `AGENTPLC_HMI_KEY` 环境变量。
- 启动：`plc_hmi action=service start:true`；默认用插件内的 `python/weintek_service.py` 在后台启动同一个 REST/MCP 服务（不弹 AI Studio 窗口）；设 `AGENTPLC_HMI_HEADLESS=0` 才回退到 AI Studio 的桌面入口。`status` 同时显示 EBPro 是否安装、服务是否在跑。
- 读：`windows` 列出 EBPro 工程窗口；`canvas` 读取当前画布；`tools` 列出 35 个 AI Studio 工具；`call` 按名字转发（如 `get_ebpro_environment`、`read_active_canvas`）。
- 写：先 `plan`（`tool` + `arguments`），只读预检并返回 `planId`；由用户批准后 `apply`（`planId`）执行。写操作会带上 `stages` 并写入审计日志；AI Studio 自己的确认令牌（如 `confirm`/`confirmation_id`）仍要按它的规则传。`call` 只转发只读工具，写工具被拒绝。
- 边界：EBPro 必须打开工程；编译 native bridge 后画布读取走原生通道，EBPro 可以在后台；没有 native bridge 时剪贴板回退路径需要 EBPro 窗口在前台。AI Studio 与依赖需要单独安装（本机已验证 `EasyBuilder Pro V6.10.02.421s`）；插件不下载 HMI、不连接 PLC。

- Native bridge：AI Studio 的 `native/ebpro_bridge_v3.dll` 和 `ebpro_attach.exe`。本机已用 VS Build Tools 2022 的 C++ x86 工具链编译；`/api/status` 返回 `native_bridge_available: true`、`fast_path_available: true`。重新编译时在 AI Studio 根目录运行 `powershell -File native\build_ebpro_x86.ps1`（需要 `.venv` 可用的 Python）。
- 当前机器的已验证配置：`root` 为 `D:\Downloads\WeChatMsg\tools\ebpro-ai-studio`，`python` 为 `D:\Downloads\WeChatMsg\tools\maii-venv\Scripts\python.exe`。源码和虚拟环境不打包进 tgz。

## 给 Agent / 调用方的规则（生成能编译的程序）

生成 `.smc2` 时按下面的模型写，别把 Sysmac 的规则搞反：

1. **全局变量表只放普通数据类型**（`BOOL` / `INT` / `REAL` / `TIME` / 数组 / 结构体等）。`TON`、`TOF`、`CTU` 这类功能块实例**只能放程序内部变量**（`scope: "VAR"`）。
2. **程序里用到的每个全局变量，都必须在该程序里再声明一次 `VAR_EXTERNAL`**（同名同类型，`scope: "VAR_EXTERNAL"`）。漏了就会报「未定义的标识符」。`create` 加 `autoFix: true` 会在写文件前自动补上这些镜像声明（只补声明、不动代码，且只认工程里已存在的全局变量；新 POU 克隆自带的局部变量会去重）。
3. **只支持 ST 语言**；不自动做 IO 分配（`AT %IX/%QX`）和任务设置，这两项需要在 Sysmac 里手动做。
4. 生成后带 `compile: true` 跑原厂编译，按返回的错误改；警告一般可忽略。
5. 需要一个真实 `.smc2` 作模板；仓库里的 `examples/AgentPLC_Demo.smc2` 是脱敏最小模板，可直接用来试（它在插件目录里，`plc_sysmac create` 支持把它当模板；不传 `output` 时会写到「文档」目录）。

最小调用示例（双线圈气缸）：

```json
{
  "action": "create",
  "template": "D:\\Desktop\\AgentPLC_Demo.smc2",
  "output": "D:\\Desktop\\Cylinder.smc2",
  "projectName": "Cylinder",
  "variablesMode": "merge",
  "variables": [
    { "name": "伸出按钮", "dataType": "BOOL" },
    { "name": "缩回按钮", "dataType": "BOOL" },
    { "name": "伸出线圈", "dataType": "BOOL" }
  ],
  "newPous": [{
    "name": "PRG_Cylinder",
    "stText": "伸出线圈 := 伸出按钮 AND NOT 缩回按钮;",
    "variables": [
      { "name": "伸出按钮", "dataType": "BOOL", "scope": "VAR_EXTERNAL" },
      { "name": "缩回按钮", "dataType": "BOOL", "scope": "VAR_EXTERNAL" },
      { "name": "伸出线圈", "dataType": "BOOL", "scope": "VAR_EXTERNAL" }
    ]
  }],
  "compile": true
}
```

带定时器的程序把 `TON` 放到 `newPous[].variables` 的 `scope: "VAR"`，不要放进 `variables`（全局表）。

## 安装

详细步骤见文末「部署到你的 DSH agent」。已经装过的话，升级只需覆盖目录后重启 DSH 或在 Plugins 页面重新启用本插件。

## 配置

`cordis.patch.yml` 里的 `agentplc` 行：

```yaml
- insert:
    - id: agentplc
      name: '@local/dsh-agentplc'
      config:
        projectRoots: []          # 扫描目录；留空则不扫描任何目录，在面板里「添加文件夹 / 浏览…」即可
        scanDepth: 8              # 扫描深度（1–12）
        scanLimit: 2000           # 最多列出多少个工程（1–5000）
        tiaDefaultVersion: V16    # 建工程时没写 .ap<版本> 后缀用的版本（本机默认 V16）
```

面板里添加的目录会存到 `%APPDATA%\dsh-agentplc\roots.json`，和上面的 `projectRoots` 合并生效；删除某个目录后，它下面的工程会立刻从列表消失。插件**不预设** Documents / Desktop。

面板只展示**扫描目录内**的工程；`plc_sysmac` 读写工程也要求路径在扫描目录内（唯一例外是随插件附带的 `examples/AgentPLC_Demo.smc2` 模板）。`plc_st convert` 的输入是任意 `.st` 源码路径，`plc_tia` 的工程路径由 Openness 直接打开，这两者不受扫描目录限制。

## 安全边界

- **只做离线工程编辑和编译**：不下载、不上线、不写真实 PLC，也不改硬件组态；IO 地址、任务周期、现场接线仍由你确认。
- **生成的是草稿**：先在仿真或离线环境验证，再下载到设备；急停、安全门、双手操作、过载保护必须由独立的安全回路/硬件实现，程序联锁不能替代。
- 破坏性操作只有显式的 `deleteBlocks`（TIA，需二次确认）和 `create` 覆盖输出（会先备份）；IO 和任务分配默认不动。
- 每次写入后做回读比对，编译只对副本执行；原工程不会被修改。

## 前提与已知限制

**当前能力范围（重要）**：

- ✅ 支持：ST（结构化文本）程序的读取与生成、全局变量表、程序内 `VAR_EXTERNAL` 同步声明、新增 POU（Program / FunctionBlock）、静态校验、Sysmac 原厂编译（F7 + 重编译）；
- ❌ 不支持：**IO 分配**（不会自动写入 `AT %IX/%QX` 地址，需在 Sysmac 里手动分配）、**任务设置**（不能新增/修改任务、周期、优先级）、梯形图/SCL 之外的图形化编辑；
- ❌ 不支持（Sysmac）：删除 POU、修改梯形图程序、HMI/轴/IO 硬件配置生成。TIA 侧可以用 `deleteBlocks` 删除块（用于清理生成失败的块）。

- **`.smc2` 格式是逆向出来的**，不是官方格式。当前实现覆盖：`.oem` 实体树、`.manifest`、ST 主体（`StructuredTextModel`）、SLWD 变量表、梯形图 JSON 梯级。生成用的是「模板 + 替换」而不是从零构造，POU 集合和局部变量表沿用模板。
- **TIA Openness 已可用**：V16/V18 与 Openness 程序集齐全，用户已加入 `Siemens TIA Openness` 组并重新登录；首次调用 TIA 时若弹出 Openness 访问授权框，选「全部确定」。`.ap16`/`.ap18` 的生成不依赖 TIA 图形界面，但会启动后台 TIA 实例，单次创建约 20–40 秒。
- **ST 转换需要 Python 3**（插件会自动探测本机可用的 Python 3）。转换器是 `python/` 下的三个脚本，转换失败会返回完整错误。
- **博途工程目录无法离线解析**：`.ap16/.ap18` 是博途自己的工程库，必须走 Openness。
- 读取全程只读；`export-variables`、`plc_sysmac create`、`plc_st convert`、`plc_tia run` 会写文件或驱动工程。

## 本机验证情况

已验证（用本机真实工程）：

- 侧栏入口与主面板都注册成功（`sidebar.panellist` 的 `agentplc` 占位、`main` 的 `agentplc` 键都是 active）。
- 扫描目录由用户在面板里添加并持久化（`%APPDATA%\dsh-agentplc\roots.json`），插件不预设任何目录。一次实测：一个根目录列出 62 个工程（47 个 `.smc2`、15 个 TIA），另一个根目录列出 6 个 `.st`。
- 博途工程读取：一次实测读到 1 个设备（S7-1200 station_1）和 34 个块，耗时约 21 秒；另一个工程读到 7 个块（`Main`、1 个 FB、1 个 GlobalDB、4 个实例 DB）。
- 解析真实工程：ST 工程 738 行；梯形图工程 9 段 82 级，变量 353 条 / 4 张表。
- 面板路由：`/state`、`/project`、`/pou`、`/variables.csv`、`/st-source`、`/st-xml` 全部 200，CSV 带 BOM 且中文正常。
- `plc_st convert` 用 6 个 `.st` 生成 45680 字节 XML（6 个数据类型、5 个功能块、2 个程序），XML 可被标准解析器解析。
- **`.smc2` 生成链路逐项验证**：以真实模板工程为起点，先只重打包（原始内容）→ Sysmac 打开成功；再分别只改名、只换全局变量表、只换 ST 正文、改名+变量+正文组合、改控制器字符串——六个变体全部在 Sysmac Studio 中打开成功。最后用 `plc_sysmac create` 生成的中文示例如 `AgentPLC_输送线示例.smc2`，Sysmac 可直接打开。
- **静态校验**：故意写坏的工程报 `2 error(s)`（未声明变量A/B，带行号），正常工程报 `0 error(s)`；`plc_sysmac create` 生成时自动校验，坏样例直接返回 `1 error(s) — 未声明标识符 未声明输出（第 2 行）`；面板路由 `/agentplc/api/sysmac/verify` 返回 200 和问题列表。
- **原厂编译校验**：`plc_sysmac compile` 在提权副本上执行 F7「检查所有程序」+「重编译控制器」（自动确认「所有程序将重新编译，你要继续吗？」→ 是(Y)），从编译窗口读回 `2 error(s), 0 warning(s)` 和两条带 `PRG_Init line 3/4` 的消息；探针实例跑完自动关闭，原工程未改动。
- `plc_tia plan`（create/list/importScl 等）能按工程后缀选中 V16 或 V18 API 并生成命令文件。
- **统一 IO 清单**：一个真实 `.smc2` 工程 608 个变量 → 6 输入 / 1 输出 / 601 内部（7 个有地址，EtherCAT 输入输出按对象路径分对）；一个现场 V18 工程 140 个标签 → 84 输入 / 42 输出 / 14 存储，地址全部识别，标签注释从 Openness 的 `MultilingualText` 正确取文本。面板路由 `/agentplc/api/io` 与 `/agentplc/api/io.csv`（UTF-8 BOM + CRLF）实测 200，CSV 51 KB。另在 20 个真实 `.smc2` 工程上抽检 3873 条有地址变量：`%D` 全部归存储，带 `Input`/`Output` 字样的 ECAT / IOBus / BuiltInIO 地址全部归输入/输出，`MC://_MC_AX` 归 IO 区。
- **TIA SCL 导入的真实坑（已修正结论）**：不是中文标识符，而是**文件编码 + 行尾 `//` 注释**：
  - 无 BOM 的 UTF-8 `.scl` 会被 TIA 当 ANSI 读，中文标签名变成乱码（`Tag "鑷姩杩愯鏍囧織" not defined`）；现在每次导入都用 **UTF-8 BOM 临时副本**（原文件不动），实测中文标签引用正常。
  - 行尾 `//` 注释会让 TIA 报 Success 却整块跳过（`FB_Skip_B`），去掉后正常生成并编译；行首注释、`(* *)` 块注释、中文标识符本身都没问题。
  - `plc_tia ... autoFix:true` 在临时副本里额外删除行尾注释，并报告删除条数与被跳过的块。
- **TIA V18 真实工程 0 错误闭环（现场工程副本）**：`listTags` 读 `140` 个标签；`readBlocks` 读 10/34 个块，含一个 FB（Input 12/Output 12/InOut 1/Static 6）、一个 GlobalDB（32 个成员）和一个实例 DB（31 个成员）。用真实标签 `Clock_10Hz %M0.0` 写两个 FB（`FB_AgentClkEdge` 上升沿计数、`FB_AgentCounter` 累加），导入后两个块均 `Block was successfully compiled`，整机编译 **`0 error(s), 1 warning(s)`**（warning 是工程原有的"使用了硬件组态里不存在的 I/O"），回读接口正确。
- **TIA 删块闭环**：坏工程副本编译 `29 error(s)`（`OB_SD` 引用不存在的 DB 成员，错误带块名和行号）；`plc_tia ... operation=deleteBlocks blockPaths=["FB_Broken","OB_SD"]` 删掉两个坏块后，同一次调用内重编译 `Success`，随后单独 compile 也是 `0 error(s), 0 warning(s)`。
- **TIA 真实工程闭环（V16 中文工程副本）**：`listTags` 读到 75 个中文标签（`启动 %I0.0`、`自动运行标志 %M100.0`…）；`readBlocks` 读到 7 个块，含一个 FB 的 `Input 6/Output 3/InOut 1/Static 4` 和一个 GlobalDB 的 6 个成员。写入 SCL 后导入生成 `FB_AgentPlcWatch`（直接引用 `启动/停止/自动运行标志` 三个真实标签）和 `FB_AgentPlcEdge`，两个块均编译 Success，回读接口正确。整个 PLC 编译仍是 Error，但错误被精确归到**工程原有的空 UDT**（`A structure without components is not allowed. [Interface]`），不是新导入的块——这也验证了错误归属能力。
- **面板块接口**：`tiaBlocks`（面板 `/agentplc/api/tia/blocks` 与 `plc_tia readBlocks` 共用）实测 `Main`（OB）读出 `Input 2`（`Initial_Call`、`Remanence` 带注释）；不一致的块明确提示「先修编译错误再读」。
- **`.ap18` / `.ap16` 真实生成**：`plc_tia run create` 在本机创建 `AgentPlcDemo.ap18`（V18 API，PLC_1 + 导入 `FB_Conveyor.scl`，编译 `Success`，`list` 读回 `Main, FB_Conveyor`）和 `AgentPlcV16.ap16`（V16 API，PLC_1，编译 `Success`）。
- `plc_tia run importScl` 对已有工程导入 SCL 并编译，返回 `state: Success` 与编译器消息。
- **autoFix + 真实闭环**：以真实 `.smc2` 工程为模板，新程序 `PRG_CommWatch` 使用全局 `CommOk` 但没声明；`create` 加 `autoFix:true` 自动补 `CommOk:BOOL` 的 `VAR_EXTERNAL`，静态校验 `0 error(s)`，原厂编译 `0 error(s), 0 warning(s)`（`PRG_CommWatch` 未挂任务，任务仍归用户）。顺带修了两处：静态校验曾把 `T#1s` 里的 `s` 误报成未声明标识符；`create` 的输出在扫描目录外（如 `%TEMP%`、文档）时编译会被扫描目录规则挡住。
- **TIA 编译错误可读**：Openness 的块级消息 `Description` 是空的，但递归子消息带真实错误文本和行号；驱动现在把所属块一路传下去，实测一个坏工程返回 `29 error(s)`，摘要形如 `Error: Tag "DB_SD".Main not defined. [OB_SD (OB123) line 3]`，所以 TIA 也能按真实错误改。
- **TIA 块接口可读**：Openness 对象模型不暴露块接口，所以 `readBlocks` 先把块导出成 Simatic ML，再由 Host 解析 `<Interface><Sections>`；实测一个 OB 样例读出 `Input 2: Initial_Call, Remanence`（含注释），解析器在真实导出上覆盖 FB/FC/OB 的 Input/Output/InOut/Static/Temp/Constant。**不一致（有编译错误）的块 TIA 拒绝导出**，这时会明确返回「先修错误再读」，不会给空接口。
- **内置示例模板**：`plc_sysmac create` 可直接以 `examples/AgentPLC_Demo.smc2` 为模板（不需要把它加进扫描目录），生成的 `PRG_Demo` **默认不挂任务**（任务由你在 Sysmac 里分配），静态校验 `0 error(s)`；面板「新建工程」的模板下拉里也能选到「内置示例」，不填输出路径时写到「文档」目录。
- **ST 转换（本机真实文件）**：一个真实 `.st` 源文件转出 6 个数据类型；面板路由 `/st-source`、`/st-xml`（IEC 61131-10）与 `/st-xml&format=plcopen` 均返回 200，中文路径正常。

未验证（环境或权限不具备）：

- 面板的**自动化视觉验证**：没有浏览器控制/截图脚本，只做代码级复核与用户实际使用（扫描目录、浏览、工程详情均已人工确认）。**块接口区**、暗色主题、窄窗口布局仍建议肉眼过一遍。
- **原厂编译每次要一次 UAC**：Sysmac Studio 以管理员权限运行，助手必须提权才能读它的窗口；`plc_sysmac compile` 每次会弹一次 UAC，确认后跑 F7 + 重编译，约 1–2 分钟。
- **编译窗口是自绘界面**：错误行靠 UIA 文本读取（实测能拿到消息、POU、行列），截图 + OCR 仅作兜底；如果某天 OMRON 改版导致 UIA 文本变化，OCR 结果可能不完整。
- **Sysmac Studio 编译生成工程**：生成的 `.smc2` 已确认能在 Sysmac 里打开；也可以直接用 `plc_sysmac compile` 跑原厂编译取证（生成工程里未替换的 POU 可能引用旧变量，编译会如实报出来）。
- **博途下载到真实 PLC / 仿真**：Openness 只做到创建、导入、编译、导出；下载与在线监视不在本插件范围。
- **施耐德原厂编译**：本机没有装 Machine Expert - Basic，`plc_schneider` 只验证了离线 `.smbp` 新建/写入/回读/校验；编译需要在装了该软件的机器上打开工程完成（插件不驱动它的 GUI）。

## 来源

- `.smc2` 解析思路与 ST 转换器来自本机工作区 `<文档>\deepseek-harness\default-workspace\_脚本\`（`ladder.py`、`st2plcopen.py`、`st2iec61131.py`），转换器已按插件需要包成 `python/convert_st.py`。
- 施耐德 M221 的 `.smbp` 编解码、TM221M16R 模板和地址校验来自 `agentthink/plc-mcp-hub` 的 Apache-2.0 backend（`python/schneider/`，原 LICENSE 与 NOTICE 一并保留），插件只加了一个 JSON CLI 桥。
- 面板与工具的实现约定见 DSH 插件文档：`sidebar.panellist` 全局面板入口、`main` 面板插槽、Host 侧 `webServer` 只读数据路由。

## 部署到你的 DSH agent

本插件是一个 DSH bundle：装进 DSH 后会在左侧栏出现「PLC 工程台」入口，并注册 9 个工具（`plc_env`、`plc_sysmac`、`plc_st`、`plc_tia`、`plc_io`、`plc_schneider`、`plc_eplan`、`plc_audit`、`plc_hmi`）。

### 前提

- Windows 10/11；
- 已安装 DSH（桌面版或 Web 版均可）；
- 可选工具链（缺了不挡启动，只是对应功能不可用）：
  - OMRON Sysmac Studio（读/编译 `.smc2`，编译需要管理员权限）；
  - Siemens TIA Portal V16/V18 + Openness 选项，且当前 Windows 用户属于 `Siemens TIA Openness` 组（加入后需重新登录）；
  - Python 3（仅 ST → XML 转换用）。

### 方式一：从 GitHub 安装（推荐）

1. 在 GitHub 仓库页点 **Code → Download ZIP**，解压到任意目录，例如 `D:\tools\agentplc-plugin`；
2. 打开 DSH → **Plugins** 页面 → **添加插件 / install_bundle**，选择解压后的目录（该目录里要有 `package.json` 和 `cordis.patch.yml`）；
3. 启用插件，刷新页面；
4. 左侧栏出现「PLC 工程台」即安装成功。

### 方式二：git clone + 本地联动（开发用）

```powershell
git clone https://github.com/cycle410/PLC-DSH.git D:\tools\agentplc-plugin

# 在 DSH profile 的 package.json 里加依赖并重新安装：
#   "dependencies": { "@local/dsh-agentplc": "link:D:/tools/agentplc-plugin" }
# 然后在 profile 的 cordis.patch.yml 里加 agentplc 行（见下方配置）。
```

### 方式三：打包成 tarball 分发

```powershell
cd D:\tools\agentplc-plugin
npm pack
# 得到 local-dsh-agentplc-<version>.tgz（当前 0.8.0），交给别人
# 对方在 DSH 里 install_bundle，target 指向这个 tgz
```

### 配置

装好后编辑 profile 的 `cordis.patch.yml`，找到 `agentplc` 行：

```yaml
- id: agentplc
  name: "@local/dsh-agentplc"
  config:
    projectRoots: ["D:/Projects", "D:/Documents"]   # 扫描目录，留空 = 不扫描，在面板里添加
    scanDepth: 8                                     # 目录深度（1–12）
    scanLimit: 2000                                  # 最多收录多少项（1–5000）
    tiaDefaultVersion: V16                           # 博途默认版本 V16/V18
  disabled: false
```

改完保存，重启 DSH 或在 Plugins 页面重新启用本插件。

### 验证安装

- 左侧栏有「PLC 工程台」；
- 打开后状态条显示环境检测结果（TIA 版本、Sysmac、Openness 组）；
- 左栏能看到你 `projectRoots` 下的 `.smc2` / 博途工程 / `.st`；
- 点「新建工程」能弹出表单。

### 权限说明

- **Sysmac 原厂编译**（`plc_sysmac compile` 或表单勾选编译）会弹一次 UAC：助手需要管理员权限才能读 Sysmac 的编译窗口；
- **TIA 建工程/编译**首次可能弹 Openness 访问授权，选「全部确定」；
- 插件本身不需要常驻管理员权限。

### 更新与卸载

- 更新：用新版本覆盖插件目录，然后在 Plugins 页面重新启用；
- 卸载：Plugins 页面停用并移除，或从 profile 的 `package.json` / `cordis.patch.yml` 中删掉对应条目。

### 常见问题

- **侧栏没有入口**：确认插件已启用、DSH 已重启；客户端半区需要页面刷新。
- **列表是 0 个工程**：插件默认不扫描任何目录，在面板点「添加文件夹」或「浏览…」选你的工程目录即可；也可以写进 `projectRoots`。
- **编译一直等**：UAC 弹窗需要确认；不确认会在 2 分钟后超时。
- **TIA 报 Openness 安全错误**：把当前用户加入 `Siemens TIA Openness` 组并重新登录。

## 开发与发布检查

```powershell
npm run check                 # 工具 schema 校验
node scripts/check-client.mjs # 面板语法与字典 key 检查
node scripts/smoke-test.mjs   # 不需要模板：schema + 面板 + ST 转换 + README 检查
node scripts/smoke-test.mjs <模板.smc2>  # 额外跑 create → 静态校验 → 新增 POU 全链路
```

`examples/demo.st` 是冒烟测试用的示例 ST 源文件（TYPE + FUNCTION_BLOCK + PROGRAM）。
`<模板.smc2>` 必须是真实可读的 Sysmac 工程（冒烟测试不会上传或修改它，只在临时目录生成副本）。

`examples/AgentPLC_Demo.smc2` 是脱敏的最小示例模板（1 个程序、0 变量）；`smoke-test` 不带参数时会自动用它跑完整链路。
