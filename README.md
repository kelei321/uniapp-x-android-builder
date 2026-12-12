# uniapp-x-android-builder

在 Windows 上用 HBuilderX 4.87 和 Android VDOM 离线 SDK，从 uni-app x 源码生成 Debug APK、正式签名的 Release APK 或自定义调试基座。CLI 和 HBuilderX 面板共用项目配置，可以查找历史产物、对比版本和定位失败日志。

## 快速开始：生成第一个 Debug APK

准备 Node.js 22.12+（22.x）、npm 10.x、HBuilderX 4.87、JDK 17+ 和 Android SDK（含 android-34 和 Build Tools）。还需要 **DCloud Android VDOM 4.87 build 14196 离线 SDK ZIP**，它与 Android SDK 是两套不同的文件。Gradle 8.14.3 和项目所需的 Maven 依赖须已缓存在本机，离线构建不会下载缺项。

**1. 构建工具并登记离线 SDK。** 在仓库根目录运行 PowerShell，按实际安装位置替换示例路径。已经登记过 4.87 时跳过 `sdk import`。

```powershell
npm ci
npm run build
node dist/cli/index.js sdk import --file 'D:\SDK\android-vdom-4.87.zip'
node dist/cli/index.js sdk verify --version 4.87
```

**2. 新建本地配置** `D:\local-config\shop.jsonc`。把 `applicationId` 改为应用的 Android 包名。工作区父目录须已存在，工作区与源码、SDK 和工具目录要分开。

```json
{
  "project": "D:/Project/shop",
  "hbuilderx": "D:/HBuilderX",
  "sdkVersion": "4.87",
  "androidSdk": "D:/Android/Sdk",
  "javaHome": "D:/Java/jdk-17",
  "workspace": "D:/builder-workspaces/shop",
  "applicationId": "example.shop",
  "buildType": "debug"
}
```

**3. 登记配置、打包、查看产物。** 每个配置只需登记一次。打包时不要在同一个 HBuilderX 实例中启动其他编译。

```powershell
node dist/cli/index.js profile add shop --config 'D:\local-config\shop.jsonc'
node dist/cli/index.js build --profile shop
node dist/cli/index.js history list --profile shop
```

构建成功后，打开输出 JSON 中的 `apkPath`。如果失败，先按[构建诊断](#p21-构建诊断)提示排查；尚未创建会话时直接查看终端错误。

| 接下来要做什么 | 使用说明 |
| --- | --- |
| 配置证书、生成正式包 | [Release 签名](#在本地终端提供签名材料) · [完整配置示例](#p9-从项目源码一键构建) |
| 调整 CPU 架构、R8 和依赖 | [体积优化](#p6-体积优化与依赖收敛实验性) |
| 在手机上调试 UTS 插件 | [自定义调试基座](#p10-自定义调试基座android-vdom-487) |
| 切换项目、使用图形界面 | [多项目配置](#p11-多项目配置管理) · [安装打包面板](#p12-hbuilderx-487-打包面板windows) |
| 查找旧包、重新安装、释放空间 | [构建历史与产物管理](#p17-构建历史与产物管理) |
| 自动导出 APK、补发旧包 | [产物输出管理](#p20-产物输出管理) |
| 查明权限来自哪里、核对正式包 | [Android 权限审计](#p18-android-权限审计) |
| 更换图标、预览启动页 | [启动页与应用图标管理](#p19-启动页与应用图标管理) |

## 安装完整插件（Windows）

运行 `npm run build` 后，将下面两个目录一起复制到 HBuilderX 4.87 的 `plugins` 目录，重启编辑器后从「视图 → 插件扩展视图」打开。更新时先备份旧版插件，使用同一批构建的两个目录。项目配置通过本机登记目录共享。

- `dist/uxbuilder-profiles` → **Android 配置管理**：编辑项目、证书、ABI、R8、图标和启动页，保存后在打包面板刷新配置。
- `dist/uxbuilder-android` → **Android 本地打包**：自动匹配原生模块，增量构建应用或基座，选择设备安装，查看历史和清理临时文件。

## 开发原则

- 独立实现，不依赖第三方打包插件。
- 按阶段进行小范围开发。
- 所有功能改动通过 PR、Code Review 和 CI 后合并。
- 不提交签名证书、密码、私有业务源码或未经授权的 SDK 文件。

## P0 工程基线

以下命令用于开发和提交前检查。GitHub Actions 在 Ubuntu 上运行这些检查；实际 Android 打包使用本机的 Windows 工具链。

```bash
npm ci
npm run lint
npm run typecheck
npm run test
npm run build
node dist/cli/index.js --help
node dist/cli/index.js --version
```

## P1 项目与环境检查

```bash
node dist/cli/index.js inspect --project /path/to/project
node dist/cli/index.js doctor --hbuilderx /path/to/HBuilderX
```

inspect 只读检查解压后的 HBuilderX 标准项目目录，输出 JSON。支持 JSONC，保留 app-android.distribute 和旧 app.distribute.android 声明，扫描已安装插件及其 Android UTS 原生文件、Maven 依赖、最低 SDK、加密声明和缺失插件依赖。扫描结果不是实际编译使用的依赖清单；不推断最终 APK 包名、渲染模式或有效权限。配置无效返回 1，缺失插件依赖作为报告字段。

doctor 只读检查 Node 版本、JDK 可执行文件、Android SDK 中的 android.jar、aapt2、apksigner，以及 HBuilderX CLI、主程序和 plugins 安装目录。支持 JAVA_HOME、ANDROID_HOME、ANDROID_SDK_ROOT、HBUILDERX_HOME，要求绝对路径；忽略相对 PATH，拒绝当前工作目录内的 Java 程序。未通过返回 1 并仍输出 JSON。不会执行探测到的程序或下载 SDK。检查通过仅表示基础文件布局符合要求，不证明程序真实性、Java/HBuilderX 版本或实际构建兼容性。

## P2 本地 Android SDK 管理

```bash
node dist/cli/index.js sdk import --file /path/to/sdk.zip
node dist/cli/index.js sdk list
node dist/cli/index.js sdk inspect --version 4.87
node dist/cli/index.js sdk verify --version 4.87
```

默认注册目录为用户主目录下的 .uxbuilder/sdks，可通过 UXBUILDER_SDK_HOME 指定专用本地目录。仅支持已适配的 Android VDOM 4.87 build 14196；其他版本需要独立适配规则，不猜测版本或渲染模式。可在导入时使用 --sha256 <hex> 对照可信来源的归档哈希。未提供预期哈希时，记录本地计算值，不证明官方来源。原始 ZIP 不保留副本，verify 校验已安装文件清单、SHA256 及内部版本/工具链元数据；注册记录不是签名，不能抵御同时修改文件与清单的攻击。

导入使用 ZIP32 存储/Deflate、严格 UTF-8 文件名（包括未设置标志的 4.87 文件名）、路径安全检查、CRC、数量及大小限制；拒绝加密、ZIP64、符号链接、重复/冲突路径和非 UTF-8 名称。过滤 __MACOSX、.DS_Store、AppleDouble 元数据。归档上限 512 MiB、单条目 128 MiB、展开总量 1 GiB、10000 条目、含隐式目录的 20000 路径、8 MiB 注册清单。对关键 AAR/JAR 检查内部归档结构、AAR manifest、classes.jar 和类文件魔数，不证明二进制真实性。文件权限不从归档继承，不执行 SDK 中的任何程序。注册采用独占锁和同文件系统暂存目录，已注册版本不覆盖；异常终止遗留锁应确认没有导入进程后手工清理。注册目录必须由当前用户独占管理。

仅识别示例工程的 Gradle/AGP/Kotlin 和 Android SDK 声明，不运行 Gradle、不下载依赖、不保证实际构建兼容性。SDK 二进制及原始示例源码不得提交到仓库。

## P3 HBuilderX 编译适配

Windows HBuilderX 4.87.2025121004（VDOM）初始适配：

```powershell
node dist/cli/index.js compile --project "D:\Project\your-app" --hbuilderx "D:\HBuilderX" --workspace "D:\Project\builder-workspaces"
```

使用绝对路径，工作区父目录必须已存在；仅执行用户指定的可信 HBuilderX 安装。创建唯一命名的独立副本，排除 .git、unpackage 和常见签名文件；在成功和失败时比较原项目文件哈希（含原 unpackage，排除 .git 元数据）。工作区根目录不得为符号链接或位于项目/安装目录内。导入副本后调用 AppResource publish，保留原始字节及 UTF-8 解码日志、JSON 报告和 SHA256 清单。严格检查 CLI 退出码、Android 成功/失败标志、应用身份、Android 阶段编译器版本、非空 Kotlin/UTS 原生产物及已导出插件声明的本地库/Manifest；未导出的已安装插件不推断为实际依赖；该命令可能同时导出 iOS，Android 验收不代表 iOS 成功。超时终止 CLI 不保证 GUI 后台任务同步取消；失败工作区保留用于诊断。不要并行操作同一个 HBuilderX 实例。工作区含私有源码和日志，需由当前用户独占管理，不得提交。仅验证产物，不执行 Gradle 或集成 UTS。目前仅支持 Windows。


## P4 Android Gradle 离线构建适配

P4 提供 HBuilderX 4.87 Android VDOM SDK 原生模板的隔离离线构建执行器，用于验证已注册 SDK 的 Gradle 工具链、JDK/Android SDK 环境、Gradle distribution 和本机 Maven 缓存，并构建 SDK 自带的原生示例工程：

```powershell
node dist/cli/index.js gradle build --sdk-version 4.87 --android-sdk "C:\Android\Sdk" --java-home "C:\Program Files\Java\jdk-17" --workspace "D:\Project\_uxbuilder-gradle" --gradle-user-home "$env:USERPROFILE\.gradle"
```

- 仅接受 P2 已注册且 verify 通过的 4.87 build 14196 SDK；工具链固定为 Gradle 8.14.3、AGP 8.12.0、Kotlin 2.2.0。
- 构建前检查 JDK 17+、SDK 平台 android-34、build-tools 的 aapt2/apksigner，以及 Gradle 8.14.3 wrapper distribution 和 Maven dependency cache。
- 不执行 Gradle Wrapper 下载；从本机 Gradle wrapper distribution cache 直接运行 Gradle，并始终传入 `--offline`。未缓存的 Maven 依赖会失败并保留日志，不会自动联网下载。
- 将已验证 SDK 复制到唯一隔离工作区，写入工作区专属 `local.properties`，不修改 P2 注册 SDK。示例命令默认执行 `:app:assembleDebug`，并检查 BUILD SUCCESSFUL 与 APK 文件，报告 APK SHA256。
- 工作区和报告可能包含 SDK 文件及构建日志，需由当前用户独占管理，不得提交到仓库。SDK、JDK、Android SDK、Gradle 缓存和工作区必须分离。报告记录本地 SDK 注册归档 SHA256；注册校验只证明与本地登记清单一致，不证明官方来源或签名。Gradle 会执行 SDK 工程的构建脚本及本地插件代码，只构建可信来源的 SDK。
- 上面的命令只构建 SDK 示例工程。要打包自己的项目，使用 P9 的 `build`；已有 Android 导出目录时，可按 P5 传入三个业务参数。


## P5 业务 APK 离线构建（实验性）

```powershell
node dist/cli/index.js gradle build --sdk-version 4.87 --android-sdk "C:\Android\Sdk" --java-home "C:\Java\jdk-17" --workspace "D:\Project\_uxbuilder-p5" --gradle-user-home "$env:USERPROFILE\.gradle" --business-output "D:\Project\compiled\app-android" --application-id "example.business" --icon-root "D:\Project\your-app"
```

- 三个业务参数必须同时提供：P3 导出的 app-android 目录、经过确认的 Android applicationId、导出 Manifest 图标相对路径所对应的原业务工程根目录。当前图标适配要求 hdpi、xhdpi、xxhdpi、xxxhdpi PNG；不强制 Android 推荐像素尺寸，接受 PNG 有效宽高（1 至 2147483647），保留 PNG 签名、数据块 CRC、单文件 8 MiB 上限及路径安全检查。按原始字节复制，不自动缩放或重新编码；缺失或校验失败则终止，不回退为示例图标。
- 复用 P4 工具链、缓存、日志、离线参数和 debug APK 检查。在同一构建工作区完成 UTS 集成和业务装配后，仅构建该 SDK 副本。装配失败时不执行 Gradle，也不回退到示例工程；不提供业务参数时仍运行 P4 示例构建。
- 业务装配报告保留插件依赖版本差异、注册信息及待验证事项。仅在业务 UTS 模块与 SDK 内置 uni-installApk AAR 身份和 namespace 确认重复时，从隔离副本排除该 AAR，记录 SHA256；不裁剪其他非广告 SDK AAR，也不强制降级 Maven 依赖。应用名称通过 application 节点合并 tools:replace 属性规则；实际依赖解析、Manifest 合并及业务运行时仍需验收。Gradle 成功不代表应用已完成实机验收；业务构建报告明确记录 buildKind=business、businessVerified=false。
- 清理 SDK 的 14 项示例推送/认证 metadata（值为 111）；业务未声明对应模块时，使用 application 级别、按名称匹配的 tools:node="remove" 阻止 uni-push AAR 的 PUSH_APPID 与 uni-verify AAR 的 GETUI_APPID、GY_APP_ID 重新参与 Manifest 合并。已配置的非示例值和其他 SDK 配置保留，不填虚假或空占位符。启用 uni-push / uni-verify 时必须已有明确有效的对应 android:value，缺少则拒绝装配；本阶段不新增推送凭据映射或服务商配置支持。
- P5 对本地 SDK AAR 和业务 UTS Manifest 中可解析的 Provider authority 做装配前检查。仅在确认核心与广告 Provider 冲突且未声明广告模块时，添加精确的广告 Provider remove 规则，保留核心 Provider。其他冲突拒绝构建。dependencySelection 记录保留库、排除库及其 SHA256、Maven 决策和移除的 Provider；推送 AAR、个验共享库及未确认 Maven 依赖继续保留，最终合并 Manifest 仍需验收。
- P5 当前保留广告 AAR 及对应 Maven 声明，不主动裁剪。SDK 清单匹配、插件同名和源码关键词检查不足以证明不存在原生或反射依赖；报告记录保留项、清单指纹及裁剪暂缓原因。恢复裁剪前，需要验证实际业务和插件输入的依赖闭包，并完成裁剪后的真实构建与运行验收。uni-cloud-client、uni-push 和个验共享库继续保留。
- Windows 4.87 项目实测已覆盖 Logo 弹窗、登录和扫码，尚未验证应用内更新。
- 仅用于可信的本地业务产物和 SDK。不要提交私有源码、图标、日志、签名或 APK。

## P6 体积优化与依赖收敛（实验性）

在 P5 业务构建命令末尾添加 `--optimization-config "D:\Project\optimization.json"`，对隔离副本启用优化。原有构建命令继续保留全部 SDK 依赖和原打包方式。

先只收敛 CPU 架构、压缩原生库，可使用：

```json
{
  "abiFilters": ["arm64-v8a"],
  "minify": false
}
```

- `abiFilters` 优先使用优化配置，其次读取导出 Manifest 的 `app-android.distribute.abiFilters`，均未配置时使用 arm64-v8a。选择的 ABI 必须受到业务插件及其原生库支持。
- 默认压缩 `.so`；导出 Manifest 中 `disableLegacyPackaging=true` 时保留未压缩原生库。该字段与 Gradle `jniLibs.useLegacyPackaging` 含义相反。[DCloud 配置说明](https://doc.dcloud.net.cn/uni-app-x/collocation/manifest-android.html#应用支持cpu类型-abifilters)
- `minify` 默认 true：启用 R8 代码缩减和资源缩减。P6 默认构建 debug 签名验证包，AGP 不对 debuggable 构建执行代码优化和混淆；P7 的 `--build-type release` 将这些规则应用到 Release。

需要继续裁剪依赖时，针对实际业务和插件审核完整配置：

- `sdkLibraries`：SDK/libs 中参与运行时打包的完整 AAR/JAR 文件名白名单。不配置则全部保留；空列表、缺失文件及遗漏保留的运行时注册类会拒绝装配。仅改变运行时 classpath，不删除 SDK 副本中的 compileOnly 输入。
- `excludeMaven`：从 SDK 的 app/uniappx Gradle 中移除的精确 Maven 坐标。插件自身声明、项目依赖、本地插件库和其他版本保持原样；不强制版本降级。支持模板单行声明及单行 group exclusion，遇到其他形式拒绝变更。
- `keepClasses`：额外反射/JNI/JSON 模型类名或包通配符，例如 `cn.example.scanner.**`。内置保留应用 BuildConfig、DCloud、UTS 和业务生成类，插件自带 consumer rules 继续参与 R8。
- SDK GIF 1.2.29 的平铺 AAR 缺少 POM，优化模式补充其上游运行依赖 `com.getkeepsafe.relinker:relinker:1.4.5`。Fastjson 1.2.83 的可选 AWT、Guava、Joda、Moneta、JAX-RS、Springfox 适配器按引用方设置精确告警规则，不全局忽略缺类。[GIF 上游依赖](https://github.com/koral--/android-gif-drawable/blob/v1.2.29/build.gradle)、[Fastjson 可选适配器](https://github.com/alibaba/fastjson/blob/1.2.83/src/main/java/com/alibaba/fastjson/serializer/SerializeConfig.java)

依赖选择必须同时启用 R8。直接使用 P6 构建已导出的资源时，白名单仍是严格限制；从源码构建应用或基座时，P14 会在此基础上补齐模块所需依赖。R8 静态检查不能证明动态反射、JNI 或服务端下发路径完整，也不能替代安装后的登录、Logo 弹窗、扫码等业务复验。不要仅凭插件 ID 或源码关键词自动裁剪。

业务装配报告记录运行时保留/排除的 SDK 库及排除项 SHA256、移除的模板 Maven 声明和补充坐标；Gradle 报告记录 ABI、压缩方式、缩减开关、APK 字节数及日志。依赖未缓存仍离线失败，不自动联网。优化配置可能暴露私有插件信息，保留在本地，勿提交业务产物、SDK 或 APK。

## P7 正式 Release 与 APK 深度验证

在现有 `gradle build` 命令中增加 `--build-type release`。不指定时仍构建 Debug；业务参数组合、P6 优化配置和离线缓存要求保持原用法。SDK 示例和业务 APK 均支持 Release。

### 在本地终端提供签名材料

如果使用 P9 的 JSONC 配置，请将下方 `try` 中从 `node` 开始的整条多行命令替换为 `node dist/cli/index.js build --config 'D:\local-config\warehouse.jsonc'`。配置已包含 `signing` 时，可省略前两行密钥库路径和别名设置。

使用已有的正式 keystore，放在 SDK、业务输入和构建工作区之外。工具只读取它，不复制或生成签名材料。不要把密码发到聊天、写进 CLI 参数、Gradle 文件或仓库。

以下 PowerShell 示例通过交互输入设置当前进程的环境变量，构建结束后清除密码：

```powershell
$env:UXBUILDER_ANDROID_KEYSTORE = 'D:\keys\release.jks'
$env:UXBUILDER_ANDROID_KEY_ALIAS = 'release'
$store = Read-Host 'Store password' -AsSecureString
$key = Read-Host 'Key password' -AsSecureString
try {
  $env:UXBUILDER_ANDROID_STORE_PASSWORD = [System.Net.NetworkCredential]::new('', $store).Password
  $env:UXBUILDER_ANDROID_KEY_PASSWORD = [System.Net.NetworkCredential]::new('', $key).Password
  node dist/cli/index.js gradle build --sdk-version 4.87 --build-type release `
    --android-sdk 'D:\Android\Sdk' --java-home 'C:\Java\jdk-17' `
    --workspace 'D:\Project\builder-workspaces' --gradle-user-home "$env:USERPROFILE\.gradle" `
    --business-output 'D:\Project\compiled\app-android' --application-id 'example.business' `
    --icon-root 'D:\Project\your-app' --optimization-config 'D:\Project\optimization.json'
  if ($LASTEXITCODE -ne 0) { throw 'Release build failed; inspect the reported workspace logs' }
} finally {
  Remove-Item Env:UXBUILDER_ANDROID_STORE_PASSWORD, Env:UXBUILDER_ANDROID_KEY_PASSWORD -ErrorAction SilentlyContinue
  $store.Dispose()
  $key.Dispose()
}
```

构建 SDK 示例时省略三个业务参数及 `--optimization-config`。缺少任何签名变量、keystore 不是可读的非空普通文件或路径不安全时，预检拒绝执行。密码仅传给 apksigner 的 `env:` 参数对应环境；Gradle、Java 版本探测和 APK 验证子进程不接收这些签名变量。日志和失败消息对密码脱敏。

### 最终 APK 必须通过验证

Release 在隔离 SDK 副本运行 `:app:assembleRelease --offline`，默认开启应用级 R8 和资源缩减，不修改库模块的 consumer rules。P6 配置中的显式 `minify=false` 可关闭两者；依赖裁剪仍要求 R8。保留官方优化规则、DCloud/UTS/业务模型、BuildConfig、JNI 入口及 `keepClasses`；配置仅作用于选中的 buildType。R8 开启时还检查任务日志及 Release mapping 文件。

构建先产生 unsigned APK，再使用已安装的 zipalign 做 16 KiB 原生库页对齐，通过本地 keystore 的指定 alias 签名，最后验证 `artifacts/app-release.apk`。签名之后不再改变 APK；签名失败不会采用 Debug key 或返回 unsigned 包。[Android 签名和对齐顺序](https://developer.android.com/tools/apksigner)、[zipalign 参数](https://developer.android.com/tools/zipalign)

- 复用 ZIP 结构、路径和数量/大小限制，并读取每个条目验证解压长度与 CRC。
- 使用 `zipalign -c -P 16 -v 4` 和 `apksigner verify --verbose --print-certs` 检查最终文件，提取证书 SHA256，拒绝多个签名者和 Android Debug 证书作为 Release 验收结果。
- 使用 aapt2 读取最终二进制 Manifest，核对 applicationId、versionCode、versionName，并拒绝 debuggable Release。
- 核对实际 ABI 与显式 ABI 配置；检查 `.so` 路径、ELF 类别和机器类型，检查连续 DEX 文件、DEX 魔数和声明长度。
- APK 验证模块 `packages/builder-core/apk-validation.ts` 可独立调用，传入 APK 路径、Android SDK、JDK 和期望身份/构建类型/ABI。它不执行 APK 中的代码，也不依赖 unzip 或外网。缺少工具记入 `pendingValidations`，失败记入 `failures`；不伪造通过状态。

`gradle-build-report.json` 区分 `buildType`、`buildKind`、构建成功及 `validationPassed`，记录版本、最终 `apkPath`（同时保留原 `apk` 字段）、字节数、SHA256、证书指纹、各项验证、ABI/SO/DEX、R8 配置及执行证据。Release 另保存 `apk-validation-report.json` 和工具诊断日志。Debug 默认维持既有构建检查，深度验证项保留为未验证，不能当作正式交付。

## P8 真机验收

APK 校验通过后，在测试设备上检查冷启动、登录、扫码及项目实际使用的 UTS 功能。验证覆盖升级时，先安装旧版，再用相同包名、相同签名的新版覆盖安装，检查本地数据是否保留。应用内更新需要单独测试。

## P9 从项目源码一键构建

Windows HBuilderX 4.87 日常打包使用本地 JSONC 配置，不再手动填写上次 AppResource 输出目录。不要并行操作同一个 HBuilderX 实例：

```powershell
node dist/cli/index.js build --config 'D:\local-config\warehouse.jsonc'
```

配置中的路径支持绝对路径，也支持相对于配置文件的路径；不展开环境变量。工作区父目录须已存在，并与业务项目、HBuilderX、SDK、JDK 和 Gradle 缓存分离。

```json
{
  "project": "D:/Project/warehouse",
  "hbuilderx": "D:/HBuilderX",
  "sdkVersion": "4.87",
  "androidSdk": "D:/Android/Sdk",
  "javaHome": "D:/Java/jdk-17",
  "gradleUserHome": "D:/GradleHome",
  "workspace": "D:/builder-workspaces",
  "applicationId": "example.warehouse",
  "buildType": "release",
  "optimizationConfig": "./warehouse-optimization.json",
  "signing": {
    "keystore": "D:/keys/release.keystore",
    "keyAlias": "release"
  }
}
```

`buildType` 省略时为 `debug`；`gradleUserHome` 省略时沿用 `GRADLE_USER_HOME` 或用户主目录的 `.gradle`。`optimizationConfig` 可省略。仅允许列出的字段；不接受旧编译目录、密码或自定义命令。项目配置可能包含私有路径和插件信息，应保留在本地。

Release 密码仍通过 P7 的本地安全输入方式设置 `UXBUILDER_ANDROID_STORE_PASSWORD`、`UXBUILDER_ANDROID_KEY_PASSWORD`，结束后清除。配置中的 `signing` 仅提供 keystore 和 alias；省略它时沿用四个 P7 签名环境变量。配置不会改写进程的签名变量；HBuilderX 和 Gradle 子进程均不接收这些签名环境变量，只有 apksigner 接收签名所需密码。

每次构建创建独立 `p9-*` 会话：

1. 检查项目、HBuilderX 文件布局、优化/签名配置，校验已注册 SDK，并检查 Android/JDK 文件、Gradle distribution 和 Maven 缓存目录。
2. 从当前源码创建隔离副本。P16 命中时恢复并校验 Android 导出，否则调用 P3 编译。默认读取同一副本的图标；设置 P19 覆盖项后，使用本次预检读取的图片生成原生资源。
3. 在另一个隔离子工作区装配业务和 UTS，运行离线 Gradle、Release R8、签名及最终 APK 深度验证。
4. 将最终 APK、编译/Gradle/业务报告、Release APK 校验报告及启用 R8 时的 Release `mapping.txt` 收集到本次会话的 `artifacts`。

`reports/build-report.json` 记录阶段结果、失败阶段、诊断报告位置和交付产物路径。配置格式或工作区安全检查失败时，CLI 直接报错；会话创建后的失败保留本次报告和底层日志，不复用旧 APK、不回退到 Debug。预检只证明缓存目录和工具文件存在；实际插件所需的完整 Maven 依赖仍由编译后的 `--offline` Gradle 检查，缺项见 Gradle 日志，不自动下载。JDK/Gradle/HBuilderX 版本仍由原执行器的实际命令验证。

APK 收集只是原字节复制，不重新签名。`mapping.txt` 需与对应 APK 一起保管，用于混淆后崩溃定位；日志、报告、mapping 和 APK 均保留在本地，不上传仓库或 CI。普通 Debug 包默认不做深度校验。每个新版本都需按 P8 重新验收。

## P10 自定义调试基座（Android VDOM 4.87）

使用 P9 配置生成基座。即使配置用于 Release，`base build` 也只用 Android Debug 签名。建议使用独立的调试包名，避免与手机上的正式版签名冲突。

```powershell
node dist/cli/index.js base build --config 'D:\local-config\warehouse.jsonc'
```

构建从当前源码导出 Android 资源，复用业务装配和 UTS 集成。不指定 `optimizationConfig` 时保留完整 SDK 依赖，不启用 R8。要缩小基座，可复用 P6 优化配置，按项目实际依赖设置 `sdkLibraries`、`excludeMaven`、`abiFilters` 和 `keepClasses`。裁剪依赖必须开启 `minify`。基座会补回 `debug-server-release.aar` 并保留 OkHttp、Zip4j、LeakCanary，不改写原配置。启用 R8 时，基座额外保留 Kotlin 和 kotlinx 运行库，避免 HBuilderX 后续下发的 DEX 在启动时找不到类。构建会检查 R8 映射中的 `kotlin.LazyKt`、调试服务和调试 Activity。SDK 库清单和 Maven 移除项见 `artifacts/business-report.json`。

按 [DCloud 原生联调说明](https://doc.dcloud.net.cn/uni-app-x/native/debug/android.html)，仅在基座副本中将 targetSdk 从 34 调整为 33，以兼容 Android 14 资源同步。基座含对外调试服务，只用于受信任的开发设备，不能用于发布。

生成的 `apkPath` 位于 `<workspace>/p10-*/artifacts/android_debug.apk`。交付前检查签名、对齐、ZIP、DEX、ABI、应用身份、调试标记、网络权限和 DCloud 调试组件。选择一种方式运行：

- **HBuilderX 管理安装**：先备份项目已有基座，再将 APK 复制到项目的 `unpackage/debug/android_debug.apk`。在「运行到 Android App 基座」中勾选「使用自定义基座运行」。
- **ADB 安装**：使用下方命令，然后在同一菜单选「使用自定义基座运行 → 已安装的基座」，填写配置中的 `applicationId`。只有一台已授权在线设备时可以省略 `--device`。命令使用 `adb install -r`，不会自动卸载签名冲突的应用。

```powershell
node dist/cli/index.js base install --config 'D:\local-config\warehouse.jsonc' --device emulator-5554
```

安装读取同工作区、同包名最近成功登记的基座，复核 APK 和来源项目。变更 manifest.json、Android 原生资源、UTS 插件文件、原生库或实际生效的优化配置后需重新构建。新增对已存在插件的引用也可能改变导出依赖，需主动重建。切换 SDK 后同样应重建。

真机验收：确认 HBuilderX 控制台出现应用日志，修改页面并保存后手机内容更新，断点能命中，再调用项目实际使用的 UTS 插件。构建和安装成功不代表这些联调检查已通过。

## P11 多项目配置管理

给已有的 P9 JSONC 文件起名，就能在任意工作目录切换项目。同一项目的调试基座和正式包也可以分别登记。

```powershell
node dist/cli/index.js profile add warehouse --config 'D:\local-config\warehouse.jsonc'
node dist/cli/index.js profile add shop --config 'D:\local-config\shop.jsonc'
node dist/cli/index.js profile use warehouse
node dist/cli/index.js profile list
node dist/cli/index.js base build --current
node dist/cli/index.js base install --current --device emulator-5554
node dist/cli/index.js build --profile shop
```

`build`、`base build`、`base install` 和 `history` 子命令每次都要明确选择一种配置来源：

- `--current` 使用最近一次 `profile use` 选中的配置。当前选择在使用同一登记目录的终端间共享。
- `--profile shop` 仅本次使用 shop，不改变当前选择。脚本建议固定名称或文件路径。
- `--config <path>` 直接读取文件，不需要登记。文件内的相对路径始终以该 JSONC 所在目录为准。

名称区分大小写，最多 64 个字符，以字母、汉字或数字开头，也可包含点、短横线和下划线。重名不会覆盖。`profile remove shop` 只移除登记；删除当前项后需重新选择。配置文件移动后，先移除旧登记再添加新路径。

默认在用户主目录的 `.uxbuilder/profiles.json` 保存名称、绝对路径和当前选择。可用 `UXBUILDER_PROFILE_HOME` 指定独立登记目录。每次使用都重新读取配置。`profile list` 中的 `available` 仅表示配置可读取且格式有效；构建时才检查项目和工具链。不同项目若共用包名，请分配不同的 `workspace`，避免同包名基座登记相互覆盖。

## P12 HBuilderX 4.87 打包面板（Windows）

1. 用 Node 22.12+（22.x）运行 `npm run build`。将生成的整个 `dist/uxbuilder-android` 目录复制到 HBuilderX 4.87 的 `plugins` 下。插件记录本机 Node 可执行文件路径；更换电脑或 Node 路径后需重新构建安装。
2. 用 P11 的 `profile add` 登记可信的 JSONC 配置。重启 HBuilderX，在「视图 → 插件扩展视图」中打开「Android 本地打包」。之后增删配置只需点击「刷新配置」。
3. 选择配置并核对包名，点击「环境检测」检查本机工具、已注册的 SDK 和 Gradle 缓存目录。检测不执行编译，不验证签名或完整 Maven 依赖。
4. 选择「自定义调试基座」或配置对应的 Debug / Release 应用，再点击构建。切换面板配置不改变 CLI 当前选择。构建期间不要同时对同一 HBuilderX 执行其他编译。面板显示实际构建阶段、用时和产物大小；可打开日志目录或定位报告和 APK。

点击「正式打包」时，插件优先使用 HBuilderX 已继承的 P7 签名密码。缺少哪一项，HBuilderX 就用密码框询问哪一项：先是密钥库密码（Store Password），再是密钥密码（Key Password）。两者相同时，在两个框里输入相同的密码。取消或留空会停止本次打包。输入的密码只传给本次正式构建进程，不发给面板，也不写入配置。命令行打包仍需按 P7 设置环境变量。基座安装和真机调试沿用 P10 流程。

## P13 面板真机安装

先用 USB 授权调试，或通过无线调试完成 ADB 配对和连接。面板在读取配置和构建成功后自动查询当前 Android SDK 的设备，也可以点「刷新设备」。只有一台在线且已授权的设备时自动选中；多台时按型号和序列号选择。离线或未授权的设备不能安装。

- **安装调试基座**：选择「自定义调试基座」，安装该项目最近登记的基座。安装前会重新检查原生依赖、项目配置和 APK；发生变化时请重新生成基座。
- **安装应用**：在当前面板生成 Debug 或 Release 应用后，点击相应的安装按钮。切换或刷新项目配置后，可通过「构建历史」重新安装旧包。安装前会核对本次构建的 APK 完整性。

安装会再次核对选中的设备，并使用 `adb -s <序列号> install -r` 更新同包名应用。基座和正式包的签名可能不同；如出现 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`，请先确认设备、签名和数据备份。面板不会自动卸载应用或清除数据。

## P14 根据 manifest.json 匹配 Android 原生依赖

在 HBuilderX 4.87 的「安卓 App 配置」中选择模块，然后照常打包应用或生成基座。CLI 和面板都读取本次源码副本与编译导出清单的 `app-android.distribute.modules`，合并显式配置和编译器识别的模块。比如只启用支付宝和系统定位，可在项目现有的 `modules` 中配置：

```json
{
  "uni-payment": { "alipay": {} },
  "uni-location": { "system": {} }
}
```

构建器为这两个服务注册支付宝和系统定位，不会仅因存在支付或定位模块而同时注册微信支付、腾讯定位。内置扫码还会引入条码识别、相机、媒体等依赖。第三方 UTS 插件继续使用其导出的原生配置，不按插件名称猜测功能。

从源码构建时，已有的 `sdkLibraries` 作为起点，构建器补入模块依赖的 AAR/JAR，并保留原本会被 `excludeMaven` 移除的必要 Maven 声明。调整仅作用于本次隔离工程。未配置 SDK 白名单时仍保留全部 SDK 库。直接用 `gradle build` 处理已导出的资源时，若 P6 配置与所需依赖冲突，会指出缺少的依赖，不会扩大白名单。

在 `artifacts/business-report.json` 中查看 `runtimeConfiguration.nativeModules`：`source` 和 `exported` 为两份清单的模块名，`resolved` 包含间接依赖，`addedLibraries` 和 `restoredMaven` 为本次自动补齐项。实际注册类见同级 `retainedRegistrations`。

匹配范围为 4.87 VDOM SDK 及其 Gradle 模板。缺少本地库、模板依赖或不支持的服务提供商会中止装配。离线构建仍需预先缓存 Maven 依赖；支付、地图、推送等服务的密钥、签名绑定及平台开通需单独配置。详见 [DCloud 安卓 App 配置](https://doc.dcloud.net.cn/uni-app-x/collocation/manifest-android.html)。

## P15 Android 配置管理（Windows）

运行 `npm run build`，将整个 `dist/uxbuilder-profiles` 复制到 HBuilderX 4.87 的 `plugins` 目录。它和 `uxbuilder-android` 是两个独立插件。重启 HBuilderX，在「视图 → 插件扩展视图」中打开「Android 配置管理」。

1. 点击「新建」，或选中已有配置后点击「编辑配置」。填写包名、项目目录、应用类型和独立的构建目录。新建时沿用当前所选配置的工具链路径，在「工具链」核对 HBuilderX、Android SDK、JDK 17 和 Gradle 缓存目录。
2. 在「签名与架构」选择密钥库并填写别名，也可以复用其他配置的路径和别名，或改用 P7 环境变量。保存时检查文件可读性和别名格式；实际签名时才校验密码与密钥。管理面板不接收密码。Debug 应用与基座仍使用调试签名。
3. 默认跟随项目架构。取消勾选后可多选 arm64-v8a、armeabi-v7a、x86_64、x86。请核对原生插件对目标架构的支持。已有依赖裁剪规则时必须启用 R8；修改架构会保留 SDK、Maven 和类保留规则。
4. 保存后在「Android 本地打包」点击「刷新配置」并重新选择项目。「设为默认」会改变 CLI 的 `--current` 选择；仅浏览或新建不会切换默认配置。

管理面板与 CLI 共用 P11 登记目录。每次保存都会在该目录下生成 `profile-*/build.json` 并更新登记，不覆盖原始 JSONC。若改变架构或 R8，所需的优化配置也会独立保存，其他项目仍使用原文件。直接使用 `--config` 的命令仍读取指定文件；要使用面板保存的版本，请用 `--profile <名称>`。移除仅取消登记，保留项目、配置文件和证书。

## P16 增量构建与本地缓存

使用同一个工作区再次执行 `build` 或 `base build`，或在打包面板中再次构建，即可使用缓存。无需复制上次 APK，也不用手动管理 Gradle 任务。

- **HBuilderX 导出**：同一工作区按 AppID 记录最近一次成功构建。比对项目路径、实际复制的源码文件清单与内容、HBuilderX 路径和版本、编译插件版本文件。命中时将上次 Android 导出复制到本次隔离目录，校验身份及所有导出文件的完整性。修改源码、资源、manifest 或 UTS 插件后重新导出。仅改变外部签名或优化配置时，仍会按新配置重新装配。
- **Gradle 任务**：业务构建使用本机 Gradle 用户目录的任务缓存，保留离线模式。Gradle 根据任务输入判断能否复用。每次构建使用新的原生工程，Release 仍重新对齐、签名并校验，基座仍重新验证和登记。
- **完整构建**：若手动替换了编译插件内部文件、改变依赖环境变量等清单之外的输入，请在面板勾选「本次完整构建」。本次跳过导出复用和 Gradle 任务缓存，仍需本机已有的 Maven 依赖。成功后更新导出索引。

在 `reports/build-report.json` 查看 `exportCache.status`（`miss` 首次构建、`changed` 输入变化、`hit` 已复用、`invalid` 缓存不可用、`bypass` 主动跳过）和 `gradleCacheHits`。Gradle 报告的 `taskCache.restored` 列出实际标记为 `FROM-CACHE` 的任务；R8 从缓存恢复时 `r8Executed` 为 false。阶段耗时包含复制与校验。

工作区的 `.uxbuilder-export-<AppID>.json` 只保存索引。删除索引或清理其指向的旧会话，下次将重新导出；失败构建不会替换上一次成功的索引。工作区和 Gradle 缓存包含业务产物，请仅保存在本机可信目录。

## P17 构建历史与产物管理

在「Android 本地打包」选择配置，点击「构建历史」。按报告修改时间从新到旧列出当前工作区同包名的应用和基座，包括失败记录。选择对比基准可查看版本、大小和阶段总耗时。点击「定位 APK」「构建报告」或对应阶段的日志按钮，在资源管理器中定位文件。没有最终报告的会话不显示。

命令行沿用 P11 的配置来源。先列出历史，再把示例编号替换为返回的 `id`：

```powershell
node dist/cli/index.js history list --profile shop
node dist/cli/index.js history compare p9-ABC123 p9-DEF456 --profile shop
node dist/cli/index.js history preview p9-ABC123 --profile shop
```

- `compare` 的差值为后一条减去前一条，单位是字节和毫秒。列表中的 `report`、`compileLogs`、`gradleLogs` 和 `apkPath` 指向已有文件或目录。
- 确认预览范围后执行 `history clean <id> <bytes> --profile shop`，将 `bytes` 替换为预览返回的整数。只删除该会话内的 Gradle 临时 SDK 副本，保留编译导出、交付 APK、mapping、报告和日志。大小变化时需重新预览。
- `history install <id> --profile shop --device <serial>` 校验 APK 身份、签名和报告摘要后，向已授权设备执行覆盖安装。只有一台在线设备时可省略 `--device`。基座仅允许安装当前登记且原生输入仍匹配的版本。Android 可能拒绝降级或签名不匹配的包，不会自动卸载应用。

## P18 Android 权限审计

要确认正式包是否申请了相机权限，在「Android 本地打包 → 构建历史」选择对应的 Release 记录，点击「核对 APK 权限」，展开 `CAMERA` 查看来源。工具校验 APK 与构建报告的摘要及包名，用 Android SDK 的 `aapt2` 读取实际声明。这里显示的是安装包声明，不代表用户已授权。

「扫描当前项目」无需先构建。命令行提供同样的只读检查，第二条命令的编号来自 `history list`：

```powershell
node dist/cli/index.js permissions --profile shop
node dist/cli/index.js permissions p9-ABC123 --profile shop
```

- **项目声明**来自 `manifest.json` 的 `app-android.distribute.permissions`。旧版 `app.distribute.android.permissions` 单独列出。即使核对历史包，源码和项目声明也取自当前目录。
- **候选来源**包括 UTS 插件的 Android 清单和本地 AAR。仅扫描源码时会列出 SDK 中的 AAR；核对 APK 时按匹配的构建报告筛选保留的 SDK 库。候选来源不能证明权限最终入包。
- **可能缺失 / 需复核**基于 `.uvue`、`.vue`、`.uts`、`.js`、`.ts` 中部分直接调用（如 `uni.scanCode()`、`uni.request()`）。动态调用、原生代码、条件编译和传递依赖都可能影响结果。未找到调用时，先核实业务用途再决定是否移除。

需要修改时，先保存编辑器中的清单，逐项勾选建议，点击「预览修改」核对增删列表，再点击「确认写入 manifest.json」。仅编辑当前项目的上述新版权限数组。写入前在 `<workspace>/permissions-*/` 备份完整清单，请妥善保管。当前面板切换配置或刷新前可点「还原上次修改」；若清单已有后续编辑，工具会拒绝覆盖，请对照备份手动恢复。修改后重新打包并核对新 APK。

## P19 启动页与应用图标管理

在「Android 配置管理 → 编辑配置 → 图标与启动页」选择一张正方形 PNG。面板会预览图标并显示四档像素尺寸。勾选「自定义启动页」后，选择背景色和启动标志。标志留空时使用应用图标。手动输入图片路径后点「刷新预览」。

保存配置，在「Android 本地打包」刷新后重新构建。Debug、Release 和调试基座都使用所选配置。图片按路径引用，请保留原文件。要撤销覆盖，点「恢复默认」并保存，后续构建重新使用项目图标和 SDK 默认主题。

命令行可在 P9 构建配置中添加以下字段，路径相对于配置文件：

```json
{
  "launch": {
    "icon": "art/icon.png",
    "splash": { "background": "#E0F2EF", "logo": "art/logo.png" }
  }
}
```

- 自选 PNG 边长 192～4096 像素，单张不超过 8 MiB，建议使用 1024 × 1024 母图。图标按 hdpi、xhdpi、xxhdpi、xxxhdpi 分别生成 72、96、144、192 像素的正方形资源。省略 `icon` 时沿用项目原图，不重新编码。
- `splash` 可单独使用。Android 12 及以上使用系统启动主题，为圆形遮罩预留透明边距；较早版本使用背景色和居中标志。预览展示配色与标志，实际显示时长和遮罩由系统控制。
- 资源仅写入隔离的 Android 工程，不改写项目清单。更新源码后先运行 `npm ci` 和 `npm run build`，同时更新两个插件目录（包含各自的 `runtime`）。

## P20 产物输出管理

在「Android 配置管理 → 编辑配置」选择 **APK 输出目录**，保存后在「Android 本地打包」刷新配置。构建成功后点「定位交付副本」。留空时只保留原始 APK。CLI 可在 P9 配置中加入 `"outputDir": "./交付"`，相对路径以配置文件所在目录为准。输出目录须与构建目录、项目和工具链分开，父目录须已存在。

每次只导出一个 APK，例如 `example.shop-1.2.3-123-release-p9-ABC123.apk`。文件名依次包含包名、版本名、版本号、类型（`debug`、`release` 或 `base`）和会话编号。基座仅供调试。导出前按构建报告核对 SHA256，已有同名文件不会被覆盖。

构建结果和报告中的 `apkPath` 仍指向原始 APK，历史定位和安装都使用它。自动导出成功时查看 `delivery.path`；若构建成功但导出失败，`passed` 仍为 true，CLI 构建退出码仍为 0，原因见 `delivery.error`。自动交付脚本应检查 `delivery.path`。

要补发旧包或重试，先换用可写的输出目录或移走重名副本，再在「构建历史」选择记录，点击「导出 APK」。也可以用 `history list` 返回的编号执行：

```powershell
node dist/cli/index.js history export p9-ABC123 --profile shop
```

重新导出使用当前配置，返回副本的 `path`，无需重新编译。原始 APK 缺失或内容已变化时会拒绝导出。

## P21 构建诊断

应用或基座构建失败后，打包面板和 CLI 会在原始错误前显示排查建议。比如看到「Gradle 发行版不可用」，先检查 `gradleUserHome` 下的 `wrapper/dists`；看到「离线依赖未命中」，则从 Gradle 日志找到缺失的 Maven 坐标和版本。

要排查旧记录，在「Android 本地打包 → 构建历史」选中失败会话，点「诊断失败原因」。也可以使用 `history list` 中的会话编号：

```powershell
node dist/cli/index.js history diagnose p9-ABC123 --profile shop
```

新会话的 `reports/build-report.json` 保留 `failedStage` 和 `failure`，并在 `diagnosis` 中记录分类（`code`）、摘要（`title`）、建议（`advice`）和依据文件（`source`）。历史诊断按当前规则重新分析，不写回报告，也不触发构建。

诊断优先使用报告。编译或 Gradle 阶段的错误若无法直接归类，再检查该阶段主命令的标准错误和标准输出日志，每个文件最多读取末尾 256 KiB。建议基于已识别的错误特征；结果为 `UNKNOWN` 时，请打开对应日志或构建报告查找首条错误。

## P22 打包与配置界面

在「Android 本地打包」选择项目后，用顶部导航切换：

- **打包**：展开「项目与输出目录」核对路径，直接选择基座或应用。运行记录显示在构建按钮下方，安装设备在记录之后。
- **构建历史**：首次进入自动加载。切回打包或权限审计后再返回，保留已选记录和对比基准。外部构建完成后点「刷新历史」。
- **权限审计**：扫描当前项目，或从构建历史点击「核对 APK 权限」自动切到此页。

在「Android 配置管理」展开「构建与输出目录」可核对保存的位置。编辑时用上方分组切换字段，最后点「保存配置」。如需取消登记，在「项目」分组末尾选择「移除配置」。
