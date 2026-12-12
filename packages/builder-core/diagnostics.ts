import { closeSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { SIGNING_ENV } from './signing.js';

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

// Derive paths from the session, never from error messages or report fields.
export function logFolder(workspace: string, stage: 'compile' | 'gradle') {
  const dir = join(workspace, stage);
  try {
    if (!stat(dir)?.isDirectory()) return;
    const pattern = stage === 'compile' ? /^p3-[\w-]{6}$/ : /^p5-[\w-]{6}$/;
    const names = readdirSync(dir).filter(item => pattern.test(item));
    if (names.length !== 1 || !stat(join(dir, names[0]!))?.isDirectory()) return;
    const path = join(dir, names[0]!, 'reports');
    if (stat(path)?.isDirectory()) return path;
  } catch {
    // Unreadable logs must not obscure the original failure or hide its history entry.
    return;
  }
}

function tail(path: string) {
  try {
    const file = stat(path);
    if (!file?.isFile()) return '';
    const buffer = Buffer.alloc(Math.min(256 * 1024, file.size));
    const fd = openSync(path, 'r');
    try {
      const count = readSync(fd, buffer, 0, buffer.length, file.size - buffer.length);
      return buffer.toString('utf8', 0, count);
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

function issue(code: string, title: string, advice: string) {
  return { code, title, advice };
}

function classify(text: string) {
  if (/ENOSPC|No space left on device|磁盘空间不足/i.test(text)) {
    return issue('DISK_FULL', '磁盘空间不足', '检查工作区和缓存所在磁盘。可在构建历史中预览并清理旧会话的 Gradle 临时副本。');
  }
  if (/\b(?:EPERM|EACCES|EBUSY|UTS_FILE_OPERATION_FAILED)\b/.test(text)) {
    return issue('FILE_ACCESS', '文件操作被拒绝', '检查报错路径的权限和文件占用，确认同一 HBuilderX 实例没有其他编译任务后再试。');
  }
  if (/GRADLE_OFFLINE_DEPENDENCY_MISSING|No cached (?:version|resource)|not available for offline mode/i.test(text)) {
    return issue('OFFLINE_DEPENDENCY', '离线依赖未命中', '在 Gradle 日志中搜索 No cached 或 offline mode，核对依赖坐标和版本，在 gradleUserHome 指向的缓存中补齐依赖。');
  }
  if (/Duplicate class |is defined multiple times/.test(text)) {
    return issue('DUPLICATE_CLASS', '存在重复的 Android 类', '在 Gradle 日志中查找重复类对应的两个库，核对 UTS 插件与 SDK 引入的 AAR、JAR 和 Maven 依赖。');
  }
  if (/Manifest merger failed/i.test(text)) {
    return issue('MANIFEST_MERGE', 'Android 清单合并失败', '在 Gradle 日志中查找 Manifest merger failed，核对冲突的节点、属性及其来源清单。');
  }
  if (/java\.lang\.OutOfMemoryError|Java heap space/.test(text)) {
    return issue('JVM_MEMORY', 'Java 内存不足', '查看日志中的内存错误类型，检查可用内存和 Gradle 用户目录中 gradle.properties 的 org.gradle.jvmargs。');
  }
}

function fromReport(failure: string) {
  if (/^Release signing requires environment variables/.test(failure)) {
    const missing = SIGNING_ENV.filter(name => failure.includes(name));
    const fields = missing.length ? '缺少：' + missing.join('、') + '。' : '';
    return issue('SIGNING_ENV', '正式签名参数不完整', fields + '在当前终端设置缺少的变量；使用面板时，先配置密钥库和别名，密码在正式打包时输入。');
  }
  if (/^(Signing (keystore|key alias)|apk-sign:)/.test(failure)) {
    return issue('SIGNING', '正式签名失败', '核对密钥库文件和别名，分别确认密钥库密码和密钥密码。执行签名后可查看 apk-sign.stderr.log。');
  }
  if (/^GRADLE_DISTRIBUTION_NOT_CACHED|^Cached Gradle executable version/.test(failure)) {
    return issue('GRADLE_DISTRIBUTION', 'Gradle 发行版不可用', '核对 gradleUserHome 下的 wrapper/dists，确保已完整解压 Gradle 8.14.3。离线构建不会下载发行版。');
  }
  if (/^(Missing or invalid |Unsafe )Gradle (user home|offline dependency cache)/.test(failure)) {
    return issue('GRADLE_CACHE', 'Gradle 缓存目录不可用', '将 gradleUserHome 指向已有缓存的用户目录，检查其下的 caches/modules-2/files-2.1。');
  }
  if (/^(JDK 17|Unable to determine JDK|(?:Missing or invalid |Unsafe )(JDK|Java executable))/.test(failure)) {
    return issue('JDK', 'JDK 不可用', '将 javaHome 指向 JDK 17 或更高版本的安装根目录，确认 bin 下同时有 java 和 javac。');
  }
  if (/^(Android SDK build-tools|(?:Release|Custom base) requires .*aapt2|(?:Missing or invalid |Unsafe )Android (SDK|platform))/.test(failure)) {
    return issue('ANDROID_SDK', 'Android SDK 工具或平台不可用', '核对 androidSdk、platforms/android-34/android.jar 和 Build Tools 中的 aapt2、zipalign、apksigner。');
  }
  if (/^(Unsupported Android VDOM|Invalid SDK registration|SDK (file inventory|layout metadata))/.test(failure)) {
    return issue('VDOM_SDK', '离线 SDK 校验失败', '运行 sdk verify --version 4.87，核对登记的 Android VDOM SDK 是否为 4.87 build 14196。');
  }
  if (/^(Invalid HBuilderX installation|Unsupported HBuilderX version|Missing expected Android compiler|NO_COMPILATION_STARTED|Missing project import)/.test(failure) ||
      /^ENOENT:.*[\\/](cli|HBuilderX)\.exe'/i.test(failure)) {
    return issue('HBUILDERX', 'HBuilderX 环境或启动异常', '核对 hbuilderx 安装目录、4.87 版本和编译插件，确认项目可以在编辑器中导入并导出 Android 资源。');
  }
  if (/^(Release|Custom base) APK validation failed/.test(failure)) {
    return issue('APK_VALIDATION', 'APK 校验未通过', '在 Gradle 日志目录打开 apk-validation-report.json，逐项检查 failures 和 pendingValidations。');
  }
}

export function diagnoseFailure(workspace: string, stage: string, failure: string) {
  const direct = fromReport(failure) ?? classify(failure);
  if (direct) return { ...direct, source: 'build-report.json' };
  if (stage === 'compile' || stage === 'gradle') {
    const folder = logFolder(workspace, stage);
    const command = stage === 'compile' ? 'compile' : 'gradle-build';
    if (folder) {
      for (const source of [command + '.stderr.log', command + '.stdout.log']) {
        const match = classify(tail(join(folder, source)));
        if (match) return { ...match, source };
      }
    }
  }
  const advice = stage === 'compile' ? '查看编译日志中 Android 导出失败前的第一条错误，核对源码和 UTS 插件。'
    : stage === 'gradle' ? '查看 Gradle 日志中的 What went wrong 和 Caused by；若尚未执行 Gradle，请核对装配错误。'
    : '打开构建报告，按 failedStage 和 failure 核对失败步骤及对应路径。';
  return { ...issue('UNKNOWN', '尚未确定具体原因', advice), source: 'build-report.json' };
}
