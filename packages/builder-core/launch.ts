import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { declaredIcon, iconSizes, validatePng } from './icons.js';
import { asObject } from './jsonc.js';
import { inspectProject } from './project.js';

export type Launch = { icon?: string; splash?: { background: string; logo?: string } };

export function parseLaunch(value: unknown, directory?: string): Launch {
  const raw = asObject(value, 'launch');
  if (Object.keys(raw).some(k => !['icon', 'splash'].includes(k))) throw new Error('未知的启动资源配置');
  function path(file: unknown) {
    if (typeof file !== 'string' || !/\.png$/i.test(file) || /[\x00-\x1f]/.test(file) ||
        (!directory && !isAbsolute(file))) throw new Error('请选择本地 PNG 文件');
    return directory ? resolve(directory, file) : file;
  }
  const launch: Launch = {};
  if (raw.icon !== undefined) launch.icon = path(raw.icon);
  if (raw.splash !== undefined) {
    const splash = asObject(raw.splash, 'launch.splash');
    if (Object.keys(splash).some(k => !['logo', 'background'].includes(k)) ||
        typeof splash.background !== 'string' || !/^#[\da-f]{6}$/i.test(splash.background)) {
      throw new Error('启动页需要 #RRGGBB 格式的背景色和可选的 PNG 标志');
    }
    launch.splash = { background: splash.background };
    if (splash.logo !== undefined) launch.splash.logo = path(splash.logo);
  }
  return launch;
}

function decode(bytes: Buffer) {
  validatePng(bytes);
  const size = bytes.readUInt32BE(16);
  if (size !== bytes.readUInt32BE(20) || size > 4096) throw new Error('请选择不超过 4096 × 4096 的正方形 PNG');
  return PNG.sync.read(bytes);
}

function loadImage(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('请选择不超过 8 MiB 的本地 PNG 文件');
  const image = decode(readFileSync(file));
  if (image.width < 192) throw new Error('母图尺寸至少为 192 × 192 像素');
  return image;
}

export function loadLaunch(launch: Launch) {
  const icon = launch.icon ? loadImage(launch.icon) : undefined;
  const logo = launch.splash?.logo ? loadImage(launch.splash.logo) : icon;
  return { icon, logo, background: launch.splash?.background };
}
export type LaunchImages = ReturnType<typeof loadLaunch>;

// Average in premultiplied alpha so transparent edges do not acquire dark fringes.
export function renderSquare(image: PNG, size: number, canvas = size) {
  const output = new PNG({ width: canvas, height: canvas, fill: true });
  const pad = (canvas - size) / 2;
  const scale = image.width / size;
  const edge = (i: number) => Math.min(image.width, Math.round(i * scale));
  for (let y = 0; y < size; y++) {
    const top = edge(y), bottom = Math.max(top + 1, edge(y + 1));
    for (let x = 0; x < size; x++) {
      const left = edge(x), right = Math.max(left + 1, edge(x + 1));
      let a = 0, r = 0, g = 0, b = 0;
      for (let j = top; j < bottom; j++) {
        for (let i = left; i < right; i++) {
          const pos = (Math.min(j, image.width - 1) * image.width + Math.min(i, image.width - 1)) * 4;
          const alpha = image.data[pos + 3]!;
          a += alpha;
          r += image.data[pos]! * alpha;
          g += image.data[pos + 1]! * alpha;
          b += image.data[pos + 2]! * alpha;
        }
      }
      if (!a) continue;
      const pos = ((y + pad) * canvas + x + pad) * 4;
      output.data[pos] = Math.round(r / a);
      output.data[pos + 1] = Math.round(g / a);
      output.data[pos + 2] = Math.round(b / a);
      output.data[pos + 3] = Math.round(a / ((right - left) * (bottom - top)));
    }
  }
  return PNG.sync.write(output);
}

export function previewLaunch(project: string, value: unknown) {
  const images = loadLaunch(parseLaunch(value));
  const sizes: string[] = [];
  let icon = images.icon;
  if (!icon) {
    const info = inspectProject(project);
    const declarations = asObject(info.android.distribute.icons, 'app-android.distribute.icons');
    for (const density of Object.keys(iconSizes)) {
      const bytes = declaredIcon(info.root, declarations, density);
      sizes.push(bytes.readUInt32BE(16) + '×' + bytes.readUInt32BE(20));
      if (density === 'xxxhdpi') icon = decode(bytes);
    }
  }
  const thumbnail = (image: PNG) => 'data:image/png;base64,' + renderSquare(image, 160).toString('base64');
  return { icon: thumbnail(icon!), logo: images.background ? thumbnail(images.logo ?? icon!) : undefined,
    background: images.background, sizes: images.icon ? Object.values(iconSizes).map(n => n + '×' + n) : sizes };
}

export function configureSplash(project: string, images: LaunchImages) {
  if (!images.background) return;
  const main = join(project, 'app/src/main');
  const file = join(main, 'AndroidManifest.xml');
  const xml = readFileSync(file, 'utf8');
  const activity = xml.match(/<activity\b[^>]*android:name="\.MainActivity"[^>]*>/g);
  const theme = 'android:theme="@style/Theme.Uniappxnativepackage"';
  if (activity?.length !== 1 || !activity[0]!.includes(theme)) throw new Error('无法识别 SDK 启动主题');
  const logo = images.logo ?? decode(readFileSync(join(main, 'res/mipmap-xxxhdpi/uxbuilder_launcher.png')));
  function resource(folder: string, name: string, data: string | Buffer) {
    const dir = join(main, 'res', folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), data, { flag: 'wx' });
  }
  resource('drawable-xxxhdpi', 'uxbuilder_logo.png', renderSquare(logo, 384));
  // Fit the full square inside the Android 12 circular mask (288 dp canvas).
  resource('drawable-xxxhdpi-v31', 'uxbuilder_system_logo.png', renderSquare(logo, 512, 1152));
  resource('drawable', 'uxbuilder_window.xml', '<layer-list xmlns:android="http://schemas.android.com/apk/res/android">\n' +
    '  <item android:drawable="@color/uxbuilder_background"/>\n' +
    '  <item><bitmap android:src="@drawable/uxbuilder_logo" android:gravity="center"/></item>\n</layer-list>');
  resource('values', 'uxbuilder_launch.xml', '<resources>\n  <color name="uxbuilder_background">' + images.background + '</color>\n' +
    '  <style name="UxLaunch" parent="Theme.Uniappxnativepackage">\n' +
    '    <item name="android:windowBackground">@drawable/uxbuilder_window</item>\n  </style>\n</resources>');
  resource('values-v31', 'uxbuilder_launch.xml', '<resources>\n  <style name="UxLaunch" parent="Theme.Uniappxnativepackage">\n' +
    '    <item name="android:windowSplashScreenBackground">@color/uxbuilder_background</item>\n' +
    '    <item name="android:windowSplashScreenAnimatedIcon">@drawable/uxbuilder_system_logo</item>\n  </style>\n</resources>');
  const entry = activity[0]!;
  writeFileSync(file, xml.replace(entry, () => entry.replace(theme, 'android:theme="@style/UxLaunch"')));
  return { background: images.background, theme: 'UxLaunch' };
}
