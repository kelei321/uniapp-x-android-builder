import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { BuildConfig } from './build.js';
import { withoutSigningEnvironment } from './signing.js';

export function adb(executable: string, args: string[]) {
  return execFileSync(executable, args, {
    encoding: 'utf8', windowsHide: true, timeout: args[0] === 'devices' ? 10000 : 120000,
    env: withoutSigningEnvironment(process.env),
  });
}

function adbPath(config: BuildConfig) {
  const file = join(config.androidSdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('未找到 Android SDK 的 platform-tools/adb');
  return file;
}

export function listDevices(config: BuildConfig, run = adb) {
  const output = run(adbPath(config), ['devices', '-l']);
  const devices = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\S+)\s+(device|offline|unauthorized|authorizing|recovery|bootloader|sideload)\b/.exec(line);
    if (!match) continue;
    const serial = match[1]!;
    const model = /\bmodel:(\S+)/.exec(line)?.[1]?.replaceAll('_', ' ');
    const wireless = /:\d+$|_adb-tls-connect\._tcp\.?$/i.test(serial);
    devices.push({ serial, state: match[2]!, model, wireless });
  }
  return devices;
}

export class DeviceSelectionError extends Error {}

export function installOnDevice(config: BuildConfig, apkPath: string, serial?: string, run = adb) {
  const ready = listDevices(config, run).filter(item => item.state === 'device');
  const device = serial ?? (ready.length === 1 ? ready[0]!.serial : undefined);
  if (!device || ready.filter(item => item.serial === device).length !== 1) {
    throw new DeviceSelectionError('Select one connected, authorized ADB device with --device <serial>');
  }
  const output = run(adbPath(config), ['-s', device, 'install', '-r', apkPath]);
  if (!/^Success\s*$/m.test(output)) throw new Error('ADB install failed: ' + output.trim());
  return { installed: true, device, apkPath, applicationId: config.applicationId };
}

export type AppArtifact = { project: string; applicationId: string; apk: string; apkSha256: string };

export function installApp(config: BuildConfig, app: AppArtifact, serial: string, run = adb) {
  const session = basename(dirname(dirname(app.apk)));
  const expected = join(realpathSync(config.workspace), session, 'artifacts', 'app-' + config.buildType + '.apk');
  if (app.project !== config.project || app.applicationId !== config.applicationId ||
      !/^p9-[\w-]{6}$/.test(session) || app.apk !== expected ||
      !lstatSync(expected, { throwIfNoEntry: false })?.isFile() || realpathSync(expected) !== expected ||
      createHash('sha256').update(readFileSync(expected)).digest('hex') !== app.apkSha256) {
    throw new Error('应用 APK 已变化或与当前配置不符，请重新打包。');
  }
  return installOnDevice(config, expected, serial, run);
}
