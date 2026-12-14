import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const systemdQuote = (value: string, expandVariables = true) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', expandVariables ? '$$' : '$').replaceAll('\n', '\\n') + '"';
export const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
export const systemdEnvironment = (env: Record<string, string>) =>
  Object.entries(env).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`, false)}`).join('\n');

/** Parse systemd's effective environment without treating quoted values as keys. */
export function serviceEnvironmentTokens(value: string): string[] {
  const tokens: string[] = []; let token = '', quoted = false;
  for (let index = 0; index < value.length; index++) {
    const c = value[index]!;
    if (c === '\\') {
      const hex = value.slice(index + 1, index + 4);
      if (/^x[0-9a-fA-F]{2}$/.test(hex)) { token += String.fromCharCode(parseInt(hex.slice(1), 16)); index += 3; }
      else {
        const next = value[++index];
        if (next === undefined) throw new Error('The installed Grunt environment could not be parsed safely');
        token += ({ n: '\n', t: '\t', r: '\r' } as Record<string, string>)[next] ?? next;
      }
    } else if (c === '"') quoted = !quoted;
    else if (/\s/.test(c) && !quoted) { if (token) tokens.push(token); token = ''; }
    else token += c;
  }
  if (quoted) throw new Error('The installed Grunt environment could not be parsed safely');
  if (token) tokens.push(token);
  return tokens;
}

export function serviceEnvironment(value: string): NodeJS.ProcessEnv {
  return Object.fromEntries(serviceEnvironmentTokens(value).filter(item => item.includes('=')).map(item => [item.slice(0, item.indexOf('=')), item.slice(item.indexOf('=') + 1)]));
}

export function replaceServiceEntry(contents: string, linux: boolean, previous: string, entry: string) {
  if (linux) return contents.replace(/^ExecStart=.*$/m, line => line.replace(systemdQuote(previous), () => systemdQuote(entry)));
  return contents.replace(`<string>${xml(previous)}</string>`, () => `<string>${xml(entry)}</string>`);
}

export function launchAgent(name: string, node: string, entry: string, env: Record<string, string>) {
  return `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>ai.${name}.service</string><key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(entry)}</string></array><key>EnvironmentVariables</key><dict>${Object.entries(env).map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join('')}</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>Umask</key><integer>63</integer></dict></plist>`;
}

type Run = (binary: string, args: string[]) => Promise<unknown>;
export async function bootoutService(run: Run, domain: string, label: string) {
  try { await run('launchctl', ['bootout', `${domain}/${label}`]); }
  catch {
    const listing = await run('launchctl', ['print', domain]);
    if (typeof listing !== 'string' || !listing.startsWith(domain + ' = {')
      || !/^\s*services = \{/m.test(listing) || listing.includes(label)) {
      throw new Error('Could not confirm the Grunt macOS service is stopped');
    }
  }
}

export const SERVICE_NAME = 'grunt';

export function serviceFilePath(linux: boolean, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return linux
    ? join(env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user', `${SERVICE_NAME}.service`)
    : join(home, 'Library', 'LaunchAgents', `ai.${SERVICE_NAME}.service.plist`);
}

export function isSafeServiceFile(info: Stats): boolean {
  return info.isFile() && info.uid === process.getuid?.() && (info.mode & 0o022) === 0 && info.size <= 262144;
}

/**
 * Returns the service file contents pointed at `entry`, or undefined when the
 * file runs neither `entry` nor the legacy entry `previous`.
 */
export function serviceEntryReplacement(contents: string, linux: boolean, previous: string, entry: string): string | undefined {
  const replacement = replaceServiceEntry(contents, linux, previous, entry);
  if (replacement === contents && !contents.includes(linux ? systemdQuote(entry) : xml(entry))) return undefined;
  return replacement;
}

export function systemdServiceProperty(read: (binary: string, args: string[]) => Promise<string>, property: string): Promise<string> {
  return read('systemctl', ['--user', 'show', `${SERVICE_NAME}.service`, '-p', property, '--value']);
}

export const UNSUPPORTED_SYSTEMD_ENV_ERROR =
  'The installed Grunt port uses an unsupported environment override; its configuration was not changed. Inspect with: systemctl --user cat grunt.service';

export interface SystemdUnsetEntry {
  key: string;
  value?: string;
}

export function parseUnsetEnvironment(unset: string): SystemdUnsetEntry[] {
  return serviceEnvironmentTokens(unset).map(token => {
    const eq = token.indexOf('=');
    return eq === -1 ? { key: token } : { key: token.slice(0, eq), value: token.slice(eq + 1) };
  });
}

export function isUnsetBySystemd(entries: readonly SystemdUnsetEntry[], env: NodeJS.ProcessEnv, key: string): boolean {
  const current = env[key];
  return entries.some(entry => entry.key === key && (entry.value === undefined || entry.value === current));
}

export function applySystemdUnsetEnvironment(env: NodeJS.ProcessEnv, entries: readonly SystemdUnsetEntry[]): NodeJS.ProcessEnv {
  const effective = { ...env };
  for (const entry of entries) {
    if (entry.value === undefined || effective[entry.key] === entry.value) delete effective[entry.key];
  }
  return effective;
}

export interface SystemdServiceEnvironment {
  env: NodeJS.ProcessEnv;
  hasEnvironmentFiles: boolean;
  unsetEntries: SystemdUnsetEntry[];
  hasEndpointOverride: boolean;
  hasSelectionOverride: boolean;
}

export function parseSystemdServiceEnvironment(envValue: string, files: string, unset: string): SystemdServiceEnvironment {
  const rawEnv = serviceEnvironment(envValue);
  const unsetEntries = parseUnsetEnvironment(unset);
  const env = applySystemdUnsetEnvironment(rawEnv, unsetEntries);
  const hasEnvironmentFiles = Boolean(files.trim());
  const unsetKey = (key: string) => isUnsetBySystemd(unsetEntries, rawEnv, key);
  return {
    env,
    hasEnvironmentFiles,
    unsetEntries,
    hasEndpointOverride: hasEnvironmentFiles || unsetKey('GRUNT_PORT') || unsetKey('GRUNT_CONFIG_DIR'),
    hasSelectionOverride: hasEnvironmentFiles || unsetKey('GRUNT_CONFIG_DIR') || unsetKey('GRUNT_SOURCES') || unsetKey('GRUNT_DAEMON')
  };
}

export async function readSystemdServiceEnvironment(
  read: (binary: string, args: string[]) => Promise<string>
): Promise<SystemdServiceEnvironment> {
  const [envValue, files, unset] = await Promise.all([
    systemdServiceProperty(read, 'Environment'),
    systemdServiceProperty(read, 'EnvironmentFiles'),
    systemdServiceProperty(read, 'UnsetEnvironment')
  ]);
  return parseSystemdServiceEnvironment(envValue, files, unset);
}
