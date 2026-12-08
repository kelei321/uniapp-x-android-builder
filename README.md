# uniapp-x-android-builder

独立的 uni-app x Android 通用自动化离线打包工具。

## 项目目标

- 支持 HBuilderX 4.87。
- 支持 Android VDOM 离线打包。
- 支持 UTS 插件自动集成。
- 支持正式 Release APK 和自定义调试基座。
- 支持多项目构建隔离。
- 支持正式签名及 APK 校验。
- 支持 CLI、HBuilderX 扩展及 GitHub Actions。

## 开发原则

- 独立实现，不依赖第三方打包插件。
- 按阶段进行小范围开发。
- 所有功能改动通过 PR、Code Review 和 CI 后合并。
- 不提交签名证书、密码、私有业务源码或未经授权的 SDK 文件。

## 当前实现（P0）

当前仅提供 CLI 工程基线、帮助和版本查询，尚不支持 Android 打包。

要求 Node.js 22.x（至少 22.12）及 npm 10.x。

```bash
npm ci
npm run lint
npm run typecheck
npm run test
npm run build
node dist/cli/index.js --help
node dist/cli/index.js --version
```

CI 在 PR 中执行相同的检查。Android SDK、签名文件及业务项目不得提交到本仓库。

## P1 项目与环境检查

```bash
node dist/cli/index.js inspect --project /path/to/project
node dist/cli/index.js doctor --hbuilderx /path/to/HBuilderX
```

inspect 只读检查解压后的 HBuilderX 标准项目目录，输出 JSON。支持 JSONC，保留 app-android.distribute 和旧 app.distribute.android 声明，扫描已安装插件及其 Android UTS 原生文件、Maven 依赖、最低 SDK、加密声明和缺失插件依赖。扫描结果不是实际编译使用的依赖清单；不推断最终 APK 包名、渲染模式或有效权限。配置无效返回 1，缺失插件依赖作为报告字段。

doctor 只读检查 Node 版本、JDK 可执行文件、Android SDK 中的 android.jar、aapt2、apksigner，以及 HBuilderX CLI、主程序和 plugins 安装目录。支持 JAVA_HOME、ANDROID_HOME、ANDROID_SDK_ROOT、HBUILDERX_HOME，要求绝对路径；忽略相对 PATH，拒绝当前工作目录内的 Java 程序。未通过返回 1 并仍输出 JSON。不会执行探测到的程序或下载 SDK。检查通过仅表示基础文件布局符合要求，不证明程序真实性、Java/HBuilderX 版本或实际构建兼容性。
