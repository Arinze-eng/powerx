# powerx — AI 助手能力分析与本次改动

日期：2026-12-07 ｜ 提交：`d2e589d` ｜ 线上：https://www.minis.publicvm.com

---

## 1. 仓库是什么

`Arinze-eng/powerx` 是 **Velxio**（AGPL-3.0 Arduino/ESP32/RP2040 电路模拟器）的
快照 + 自定义分支。技术栈：

| 层 | 技术 |
|---|---|
| 前端 | React 19 + Vite + TypeScript + Monaco Editor + Zustand |
| 仿真 | avr8js / rp2040js / QEMU-WASM / ngspice-WASM（电学模式） |
| 后端 | FastAPI + Python 3.11，arduino-cli 编译 |
| 部署 | 单容器（nginx + uvicorn），Northflank `cdnai/powerx` |
| 元件库 | 158 个（wokwi-elements 生成 + 自定义），4 种开发板 |

## 2. 已实现的功能（关键）

- 多文件工作区（新建/重命名/删除/标签页/未保存标记）
- arduino-cli 编译 → Intel HEX → AVR8 真实仿真
- 可视化画布：拖放元件、旋转、属性对话框、**正交自动布线**、线段拖拽编辑
- 串口监视器（波特率检测、发送）、库管理器、示例画廊
- `.vlx` 单文件项目导入导出（无需服务端）
- 电学仿真（SPICE，feature flag）、自定义芯片 WASM、ESP32 WiFi

## 3. AI 助手原有能力（`c992eff` 提交引入）

架构是**后端代理 + 浏览器执行**：

```
浏览器 AssistantPanel
   ├─ 收集项目上下文（文件/元件/连线/串口/编译错误）
   ├─ POST /api/assistant/complete ──→ FastAPI ──→ OpenAI 兼容上游
   │                                      └─ KeyPool 轮询 + 冷却重试
   └─ 拿到 tool_calls → 在浏览器本地执行 → 结果回传 → 再问模型
```

- 管理页 `/admin`：密码登录（`ADMIN_PASSWORD`）、12h 签名 token、
  多 endpoint + 多 key（Fernet 加密存 SQLite）、单 key 测试
- 原有工具 11 个：`read_file`、`write_file`、`add_component`、`set_property`、
  `remove_component`、`add_wire`、`remove_wire`、`compile`、`start_simulation`、
  `stop_simulation`、`read_serial`

## 4. 你的两个问题，结论

### Q1：AI 能不能完成"整个画图工作"？

**改动前：不完整。** 三个缺口：

1. **不知道元件 id** — 模型只能看到已放置的元件，无法查询"led 的 id 是什么"。
   猜错就报"Unknown part type"。
2. **只能新增，不能整理** — 位置放错无法移动，只能删了重加。
3. **无法应答串口交互** — sketch 卡在 `Serial.read()` 时无能为力。

**改动后：可以了。** 新增 3 个工具：

| 工具 | 作用 |
|---|---|
| `list_parts` | 按名称/类别/标签搜索 158 个元件，返回 id + 引脚数 |
| `move_component` | 移动元件，连线自动重路由（走 `updateComponent`，可撤销） |
| `write_serial` | 向开发板串口输入，模拟用户敲键盘（走 `sim.serialWrite`） |

还新增 **`draw` 模式**：只给绘图工具，不给编译/仿真。适合"帮我画一个 XX 电路"，
省掉编译往返的延迟。

### Q2：能不能仿真/处理任务？

**`act` 模式可以**：编译 → 启动仿真 → 读串口 → 改代码 → 再编译，最多 12 轮闭环。
本次补上 `write_serial` 后，"跑起来 → 读提示 → 输入答案 → 再读结果"也能闭环了。

### 局限（诚实说明）

- 所有 canvas 操作依赖 `element.pinInfo`，**元件掉帧需要 ~1 帧才可连线**（已有重试）
- 上下文上限 120k 字符，大项目会被截断（提示模型改用 `read_file`）
- 模型不会"看"图：它靠坐标和元件元数据推理，布局可能不够美观
- 我**没有**真实 LLM key，所以端到端用了桩上游验证协议链路，未验证具体模型的质量

## 5. 本次改动清单（9 个文件）

```
backend/app/ai/tools.py                       +draw/act 工具分层，+3 工具
backend/app/ai/routes.py                      +draw 模式，+/api/admin/test
backend/tests/test_ai_assistant.py            +7 个测试（27 → 34）
frontend/src/components/assistant/assistantTools.ts   +list/move/writeSerial
frontend/src/components/assistant/AssistantPanel.tsx  +Draw 按钮
frontend/src/lib/aiApi.ts                     +draw 模式，+testModel
frontend/src/pages/AdminPage.tsx              +模型自动补全，+测试面板
frontend/src/pages/AdminPage.css              +测试面板样式
backend/tests/e2e_ai_flow.py                  新增：真 uvicorn + 桩上游 e2e
```

## 6. 管理页新功能

原来只能测"这个 key 通不通"。现在有 **Test model**：

- 走 `/api/assistant/complete` **同一条链路**，测的是"助手到底能不能用"
- 报告：PASS/FAIL、HTTP 状态、**延迟毫秒**、**模型真实回复文本**、逐 key 明细
- 可自定义 prompt（例如"Blink an LED on pin 13"）
- 能区分**模型 id 写错**（404）和**key 失效**（401）—— 这是原来做不到的

模型 id 输入框加了常见模型自动补全（gpt-4o-mini / gemini-2.5-flash / llama-3.3-70b…），
仍是自由文本，任何 OpenAI 兼容名字都能填。

## 7. 验证记录

| 项目 | 结果 |
|---|---|
| 后端单测 | **34/34 通过**（原 27 + 新 7） |
| 端到端（真 uvicorn + 桩上游） | **20 项检查全通过** |
| 前端构建 `npm run build:docker` | **通过**，预渲染 332 页 |
| TypeScript 新增错误 | **0**（363 个既有错误未变，已 stash 对比确认） |
| Northflank 构建 | **SUCCESS**，deployedSHA = `d2e589d` |
| 线上 API 验证 | `/api/admin/test` → 401（存在）、`draw` → 503 非 422（接受） |
| 线上前端产物 | JS 包内含 `Draw mode`、`Test the model`、`list_parts` 等标记 |

## 8. 上线后你需要做的两件事

1. **登录 `/admin` 配置模型** — 目前返回
   `"The assistant has no model configured yet."`，因为 `DATA_DIR/ai.db` 是空的。
   需要：加 endpoint（如 `https://api.openai.com/v1`）→ 加 key → 填 model id → 点 **Test model**。
2. **挂载持久化存储** — Northflank 当前用 ephemeral storage。挂载 volume
   到 `/app/data`，否则 AI 配置会在容器重启后丢失。标准 Arduino 核心现已在
   standalone 镜像构建时预装；核心已存在时，启动过程会跳过索引刷新和安装，
   避免每次部署后重复初始化。若之后在运行时添加工具链，可将持久卷挂载到
   `/root/.arduino15`，使改动跨部署保留。
