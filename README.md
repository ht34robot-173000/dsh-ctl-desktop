# dsh-ctl-desktop

> **[dsh-ctl](https://www.npmjs.com/package/dsh-ctl) 的桌面版转写。**
> 原版面向 `dsh web`（终端里跑的那种）；本仓库把同样的生命周期控制能力移植到
> **DSH 桌面版（Electron）**，并修正了自启会指向错误进程的问题。

给 [DeepSeek Harness](https://github.com/deepseek-ai) **桌面版**用的生命周期控制插件：开机自启、状态查询、优雅停止。

```
/dshctl                       看状态：URL / PID / 运行时长 / 自启
/dshctl autostart on          开机自启（登录时静默启动，窗口自己出现）
/dshctl autostart off         关闭自启
/dshctl stop now              优雅停止（先落盘会话再退出）
```

## 为什么要转写

`dsh-ctl` 是同类里做得不错的一个，但它面向的是 `dsh web`。放到桌面版上，自启会**指向错误的进程**。

DSH 桌面版的进程是分层的：

```
DeepSeek Harness.exe  (Electron 外壳，有窗口)
  └─ DeepSeek Harness.exe --expose-internals .../dsh-desktop-host/lib/index.js  (Host，无窗口)
       └─ 工具子进程（pwsh 等）
```

插件跑在 **Host** 里，所以 `process.execPath` + `process.argv` 描述的是**第二层**：

```
"<DSH 安装目录>\DeepSeek Harness.exe" --expose-internals ...\dsh-desktop-host\lib\index.js ...
```

按「复刻当前命令行」写进「启动」文件夹，登录后得到的是一个**没有窗口的 Host**：端口 19387 被占，界面永远不出现。用户再手动点图标，就会撞上：

> Another DSH instance (such as dsh web or the desktop app) is running.

本插件的修法只有一条，但很关键：**自启要指向外壳 exe 本身**。

```
"<DSH 安装目录>\DeepSeek Harness.exe"
```

外壳自己会 spawn Host、建窗口，一切照常。

### 还有两处

**其一：VBScript 启动不了位于中文路径的程序。**

第一版我把自启项写成 VBS 脚本（`FileExists` 检查后 `Run`）。在纯 ASCII 路径下工作正常，所以初测通过了。但如果 DSH 装在 `D:\新建文件夹\` 这类目录：

```
FileSystemObject.FileExists("D:\新建文件夹\DeepSeek Harness.exe")  ->  False    （文件其实存在）
WScript.Shell.Run(同一个路径)                                      ->  0x80070002 文件未找到
```

字符串本身没问题——`WScript.Echo` 能把中文路径原样打印出来。坏在把它交给系统的那一刻做了 ANSI 转换。后果是脚本第一行就 `Quit 0` 静默退出，**开机后什么都不发生，日志里一个字都没有**。

实测对照：

| 路径 | 结果 |
|---|---|
| 含中文 | `result: quit-early (自启失效)` |
| 纯 ASCII | `result: launch` |

**改用 `.lnk` 快捷方式**。Shell 全程 Unicode，实测 `TargetPath` 读回与原始路径逐字节一致、能正常启动。

**其二：单实例判断**

VBScript 没有创建命名互斥体的原生能力——`CreateObject("WScript.Shell")` 拿到的是 Shell 对象，不是互斥体句柄，`IsRunning()` 会永远返回 `False`，等于没有保护。

现在由 Electron 自己的单实例锁负责，插件侧的 `instance` 字段只是**观测**（按 exe 名查进程，排除命令行含 `--type=` 的子进程），不再参与启动决策。

详细的编码实测记录见 [操作指南-编码问题.md](./操作指南-编码问题.md)。

## 状态端点

默认只绑定回环，不需要鉴权：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/dshctl/status` | 状态 JSON |
| GET/POST | `/dshctl/autostart` | `{"action":"on"\|"off"\|"status"}` |
| POST | `/dshctl/stop` | 优雅停止 |

```sh
curl http://127.0.0.1:19387/dshctl/status
curl -X POST -d '{"action":"on"}' http://127.0.0.1:19387/dshctl/autostart
```

### 暴露到局域网时

状态端点的回环检查会拒绝外部请求。如果你把 dsh 绑到 `0.0.0.0`，在配置里设 `token`，调用时带上：

```sh
curl "http://192.0.2.10:19387/dshctl/status?token=你的令牌"
```

## 配置

profile 的 `cordis.patch.yml`：

```yaml
- id: dsh-ctl-desktop
  config:
    # 写入自启项时的额外启动参数（极少需要）
    extraArgs: []
    # 控制端点令牌；留空 = 仅本机、不校验
    token: ''
    # 是否允许 stop / autostart 这类写操作
    allowMutations: true
```

## 安装

```sh
dsh plugin --profile desktop add dsh-ctl-desktop
```

或者让 agent 用 `plugin_manager`：

```jsonc
{ "action": "install_bundle", "target": "dsh-ctl-desktop" }
```

装完**需要重启一次 DSH** 才会加载（新增 bundle 不会热激活）。

## 自启项在哪

```
%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\dsh-ctl-desktop-autostart.lnk
```

就是一个**快捷方式**，`TargetPath` 指向外壳 exe。**删掉它即可取消自启**，不碰注册表、不装服务、不需要管理员权限。

用 `.lnk` 而不是脚本，是因为 VBScript 在中文路径下启动不了程序（见上文「还有两处」和 [编码指南](./操作指南-编码问题.md)）。

> 旧版本写过 `dsh-ctl-desktop-autostart.vbs`。升级时插件会主动删掉它 —— 那个文件在中文路径下会静默失效，留着只会造成「看起来开了自启但没生效」。

## 安全

- **自启只可能在桌面版下创建**。`dsh web` 形态下没有外壳可指，插件会**明确拒绝**并说明原因 —— 写一个错的自启比不写糟得多。
- 写端点默认只信回环地址；外部访问必须配 `token`。
- `stop` 走宿主自己的 shutdown 服务，先落盘再退出，不是 `kill`。
- 不访问网络，不读凭据。

## 已验证

| 项 | 结果 |
|---|---|
| 自启指向 | 外壳 exe（`DeepSeek Harness.exe`），不是 Host 命令行 |
| `.lnk` 中文路径 | `TargetPath` 读回与原始路径逐字节一致，能启动 |
| 对照实验 | 同样逻辑用 VBS 时中文路径 `FileExists=False`、`Run` 报 `0x80070002` |
| 排除 Electron 子进程 | 命令行含 `--type=` 的进程不计入 |
| 模块加载 | `name` / `inject` / `apply` / `Config` 正常导出，link 安装也能解析 |

未验证：登录后的实际自启表现（需要重启系统才能观测）。

## 已知限制

- 只支持 Windows（自启部分）。命令与状态端点跨平台可用，但自启在非 Windows 下会明确报「不支持」。
- **路径含中文不再是问题**：自启项用 `.lnk` 快捷方式，Shell 全程 Unicode。
  （第一版用 VBS 时确实会坏——`FileExists` 返回 False、`Run` 报 `0x80070002`，
  详见[编码指南](./操作指南-编码问题.md)。已改正。）
- 不做重启：那是另一个插件（`dsh-reload`）的职责。

## 许可证

MIT
