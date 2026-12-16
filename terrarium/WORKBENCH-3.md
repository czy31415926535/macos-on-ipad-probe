# Terrarium Homework 3.1 · iPad 多语言工作台

**3.1 的变化**：侧栏和新建按钮固定在左侧。每个标签宽 184 pt，横滑浏览，点标题切换，点 × 关闭。空间不足时标签单独占一行。使用软件键盘时，编辑器按实际可见区域调整，避免重复扣除键盘高度。

**补全**：输入时自动提示，也可以点底栏「补全」或按 Ctrl+Space（系统若占用此键，请用按钮）。点选或按 Tab 接受，Esc 收起。试试 Python 的 `import math as m` 后另起一行输入 `m.sq`，或在 JS 的 `const names = ['one'];` 后输入 `names[0].toUp`。

Python 保留 ty 分析，并补充常用方法、片段和别名提示。JS/TS 按需在本机加载 TypeScript 语言服务，可读取同一编辑窗格、同目录的已打开脚本（最多 16 个关联文件，当前文件不超过 25 万字符，合计最多 50 万字符）。不执行代码，不上传文件，不查找外部依赖。SQL 识别常用建表语句和别名，C/C++、Java、Go 提供部分常见上下文提示，不是完整的语言服务器。

在顶栏按 **＋**（⌘N），选一个模板，或在空白模板中直接输入完整文件名。新建 `main.ts`，输入 `console.log(6 * 7)`，按 **⌘R**。结果显示在下方，点“关闭”回到编辑。选择 C++ 模板可在结果区点“调试 → 下一步”查看行号和变量。**⌘.** 可停止本地工具。

底栏从左到右是语言、可用工具、光标位置、**补全**和**命令**（⌘⇧P）。点击语言可搜索语法模式，点击位置跳转常见声明。命令面板支持方向键、回车、Esc 和触控。顶栏“…”也能打开命令。语言和模板均不要求下载远程插件。

| 文件 | 能做什么 | 边界 |
| --- | --- | --- |
| Python / Jupyter | 保留已有的设备端运行、Python 分析及笔记本流程 | Python 专属服务不会接管其他语言 |
| JS / TS | QuickJS、console.log、print、stdin、readline() | 单文件；TS 通过 Sucrase 去类型，没有类型检查、DOM、Node 或 npm 模块加载 |
| C / C++ | [JSCPP](https://github.com/felixhao28/JSCPP) 教学解释器，基础输入输出、单步和变量 | 不是 Clang，不支持完整标准库、系统命令或编译原生程序；限打包版 |
| SQL / SQLite | [sql.js](https://github.com/sql-js/sql.js) 内存数据库，支持多条语句 | 每次重新建库，不改用户的数据库；每个结果集最多 500 行 |
| Lua | Fengari，print 和 stdin，基础、数学、表、字符串、协程及 UTF-8 库 | 无操作系统、文件或模块加载 |
| HTML / CSS | HTML 与内联样式、CSS 样例页实时预览；宽屏并排，窄屏上下 | 静态页面，不执行脚本或加载外链 |
| Swift、Java、Go、Rust、Kotlin 等 | 语法着色、括号与查找、词补全、批注、历史；可选自备远程服务 | 无对应本机编译器；支持编辑不等于支持运行 |

**语言与自定义**：[CodeMirror language-data](https://github.com/codemirror/language-data/blob/main/src/language-data.ts) 包含 143 种语言和方言模式，数量不是独立编程语言数。按文件名自动识别，未知后缀回退纯文本。部分语法树提供错误提示。当前面板内同目录、同模式、已打开的文件提供常见声明补全（文本索引而非 LSP）。例如将 `.lab` 映射为 JavaScript，再在“自定义语言与片段”中设定缩进、关键词和片段。输入片段触发词，选补全项；`#{name}` 是跳转位。更换基础模式会同时更换其工具。配置按后缀保存在本机；若存储不可用会提示。可在语言选择中恢复自动识别。扩展机制是声明式配置与内建工具注册，不兼容 VS Code 扩展包。

**保护与批注**：Android/Windows 键盘 Ctrl+A 或妙控键盘 ⌘A 只在编辑器中全选代码；在笔记框中只选笔记。普通可编辑源码支持“…”里的清空和 **最近 30 分钟**（⌃⌘H）；历史按编辑和大范围替换保存，不是每次击键的永久备份，单文件历史上限 32 MiB。**⌘⇧M** 进入批注，点击语法块、选区或行；全文心得单独保存。分栏和行内注释是只读投影，不修改源文件。外部只读库、Markdown 阅读器、Jupyter 保留专用流程。

**运行边界**：新增本地运行器使用独立 Worker；单文件最多 30 万字符、总输出最多 64,000 字符，执行或单步限时 8 秒。切换文件或修改代码会停止当前工具。只运行可信代码；资源上限不等同于系统级隔离。

**可选远程**：由用户提供支持跨域请求的 [Judge0 CE](https://ce.judge0.com/) HTTPS 根地址和该服务的语言 ID。命令面板 → 远程运行 → 检查发送内容 → 仅发送本次。只传当前文件文本、语言 ID 和输入，不传路径、笔记或目录；没有默认服务器，拒绝自动重定向，不附带 Cookie。仅使用自己信任的服务，勿提交敏感内容。停止等待不会撤回远端任务，也不承诺服务端删除。此为单文件任务接口，不是 SSH、远程文件同步或多人协作。

## 开发与复测

在新构建目录中用 Node 24 和 npm，安装测试用 Playwright 与 Chromium，或设置 CHROME_BIN 指向现有浏览器。编辑器测试无需下载 Python 与 Rust 运行时。完整 iPad 构建则使用仓库现有 macOS 工作流，按定版文档 SHA-256 核验。

```sh
cd terrarium/app
mkdir -p vendor/ty_wasm
cd web
npm ci --ignore-scripts
export EDITOR_DIST="$(mktemp -d)"
./node_modules/.bin/tsc --noEmit -p tests/tsconfig.json
node tests/editor-build.mjs
node tests/study.cjs
node tests/workbench.cjs
```

测试用 Chromium 访问本地构建资源并模拟原生消息桥；历史用提取自 Swift 的 SQL 在内存库验证，远程请求由测试拦截。测试不依赖真实文档目录或远程执行服务。原生键盘、iPad 文件访问、实际网络及长时性能仍需在设备单独验收。
