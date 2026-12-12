import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export const SIGNING_ENV = ['UXBUILDER_ANDROID_KEYSTORE', 'UXBUILDER_ANDROID_KEY_ALIAS',
  'UXBUILDER_ANDROID_STORE_PASSWORD', 'UXBUILDER_ANDROID_KEY_PASSWORD'] as const;

export function readSigningEnvironment(env: NodeJS.ProcessEnv = process.env, identity?: { keystore: string; keyAlias: string }) {
  if (identity) env = { ...env, UXBUILDER_ANDROID_KEYSTORE: identity.keystore, UXBUILDER_ANDROID_KEY_ALIAS: identity.keyAlias };
  const missing = SIGNING_ENV.filter(name => !env[name]);
  if (missing.length) throw new Error('Release signing requires environment variables: ' + missing.join(', '));
  const keystore = env.UXBUILDER_ANDROID_KEYSTORE!;
  const keyAlias = env.UXBUILDER_ANDROID_KEY_ALIAS!;
  return validateSigningIdentity(keystore, keyAlias);
}

export function validateSigningIdentity(keystore: string, keyAlias: string) {
  if (!isAbsolute(keystore)) throw new Error('Signing keystore path must be absolute');
  try {
    const stat = lstatSync(keystore);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) throw new Error('Unsafe file');
    accessSync(keystore, constants.R_OK);
  } catch { throw new Error('Signing keystore must be a readable, nonempty local file, not a symbolic link'); }
  if (!keyAlias.trim() || /[\x00-\x1f]/.test(keyAlias)) throw new Error('Invalid signing key alias');
  return { keystore: realpathSync(keystore), keyAlias };
}

export function withoutSigningEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  // Windows environment keys lose their case-insensitive lookup after spreading.
  for (const name of Object.keys(clean)) {
    if (SIGNING_ENV.some(key => key === name.toUpperCase())) delete clean[name];
  }
  return clean;
}

export function signingRedactor(env: NodeJS.ProcessEnv = process.env) {
  const secrets = [env.UXBUILDER_ANDROID_STORE_PASSWORD, env.UXBUILDER_ANDROID_KEY_PASSWORD]
    .filter((value): value is string => Boolean(value))
    .flatMap(value => [value, JSON.stringify(value).slice(1, -1)]).sort((a, b) => b.length - a.length);
  return (text: string) => {
    for (const secret of secrets) text = text.split(secret).join('[REDACTED]');
    return text;
  };
}
