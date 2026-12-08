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
