import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { shellQuote } from './process-utils.js';

export interface DependencyEnv {
  platform?: NodeJS.Platform;
  arch?: string;
  hasCommand?: (binary: string) => boolean;
  env?: NodeJS.ProcessEnv;
}

/** The Trusty Squire package the printed connect and update commands run. */
export const SQUIRE_PACKAGE_SPEC = '@trusty-squire/mcp@1.4.1-rc.9';

interface LinuxPackageNames {
  debian: string;
  rpm: string;
  arch: string;
  alpine: string;
  suse: string;
  void?: string;
  nix?: string;
  generic: string;
}

const LINUX_PACKAGE_MANAGERS: readonly (readonly [string, (pkgs: LinuxPackageNames) => string | undefined])[] = [
  ['apt-get', pkgs => `sudo apt-get update && sudo apt-get install -y ${pkgs.debian}`],
  ['dnf', pkgs => `sudo dnf install -y ${pkgs.rpm}`],
  ['pacman', pkgs => `sudo pacman -S --needed ${pkgs.arch}`],
  ['apk', pkgs => `sudo apk add ${pkgs.alpine}`],
  ['zypper', pkgs => `sudo zypper install -y ${pkgs.suse}`],
  ['xbps-install', pkgs => `sudo xbps-install -Sy ${pkgs.void ?? pkgs.generic}`],
  ['nix-env', pkgs => pkgs.nix ? `nix-env -iA nixpkgs.${pkgs.nix}` : undefined]
];
const OS_RELEASE_MANAGERS: readonly (readonly [string, string])[] = [
  ['debian', 'apt-get'], ['ubuntu', 'apt-get'], ['fedora', 'dnf'], ['rhel', 'dnf'], ['centos', 'dnf'],
  ['arch', 'pacman'], ['alpine', 'apk'], ['suse', 'zypper']
];

/**
 * Inline script statements that return the install command for `pkg` on the
 * machine running the script, using the same package-manager commands as
 * `linuxPackageInstallCommand`. They expect an `hc(binary)` PATH check.
 */
function inlineLinuxInstallLookup(pkg: string): string {
  const pkgs: LinuxPackageNames = { debian: pkg, rpm: pkg, arch: pkg, alpine: pkg, suse: pkg, generic: pkg };
  const command = (manager: string) => LINUX_PACKAGE_MANAGERS.find(([name]) => name === manager)?.[1](pkgs);
  const byCommand = LINUX_PACKAGE_MANAGERS.flatMap(([manager, install]) => {
    const line = install(pkgs);
    return line ? [`if (hc(${JSON.stringify(manager)})) return ${JSON.stringify(line)};`] : [];
  });
  const byRelease = OS_RELEASE_MANAGERS.map(([distro, manager]) => `if (osr.includes(${JSON.stringify(distro)})) return ${JSON.stringify(command(manager))};`);
  return [...byCommand, 'let osr = ""; try { osr = readFileSync("/etc/os-release", "utf8").toLowerCase(); } catch {}', ...byRelease,
    `return "install ${pkg} with your system package manager";`].join(' ');
}

// Shared start of the inline connect and update scripts: pin the Grunt Squire
// profile, find the installed package and stop it from touching coding tools.
const SQUIRE_INLINE_PREAMBLE = [
  'const p = (process.env.TRUSTY_SQUIRE_PROFILE ?? "").trim() || "grunt";',
  'if (p !== "default") { delete process.env.TRUSTY_SQUIRE_ACCOUNT_ID; delete process.env.TRUSTY_SQUIRE_PROFILE_DIR; }',
  'process.env.TRUSTY_SQUIRE_PROFILE = p;',
  'process.env["TRUSTY_SQUIRE_" + "SKIP_VERSION_CHECK"] = "1";',
  'const d = (process.env.PATH ?? "").split(delimiter).find(x => existsSync(join(x, "..", "@trusty-squire", "mcp", "dist", "install", "cli.js")));',
  'if (!d) throw new Error("Missing @trusty-squire/mcp");',
  'const u = (...s) => pathToFileURL(join(d, "..", "@trusty-squire", "mcp", "dist", ...s)).href;',
  'const { AGENTS } = await import(u("install", "agents.js"));',
  'for (const a of Object.values(AGENTS)) { a.detect = async () => false; a.writeConfig = async () => {}; }',
];

export const SQUIRE_CONNECT_COMMAND = [
  `npx --yes --package=${SQUIRE_PACKAGE_SPEC} node --input-type=module -e '`,
  'import { existsSync } from "node:fs";',
  'import { delimiter, join } from "node:path";',
  'import { pathToFileURL } from "node:url";',
  ...SQUIRE_INLINE_PREAMBLE,
  'const { runCli } = await import(u("install", "cli.js"));',
  'const f = p === "grunt" ? ["--profile-name=grunt"] : p === "default" ? [] : ["--profile-name=" + p];',
  'await runCli(["connect", ...f, ...process.argv.slice(1)]);',
  'process.exit(0);',
  '\'',
].join(' ');

export const SQUIRE_UPDATE_COMMAND = [
  `npx --yes --package=${SQUIRE_PACKAGE_SPEC} node --input-type=module -e '`,
  'import { execFileSync } from "node:child_process";',
  'import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";',
  'import { createConnection } from "node:net";',
  'import { homedir } from "node:os";',
  'import { delimiter, dirname, join } from "node:path";',
  'import { pathToFileURL } from "node:url";',
  ...SQUIRE_INLINE_PREAMBLE,
  'const { CHROME_PROFILE_DIR, processBirthIdentity, processBirthIdentityState, profileOperationLockPath, profilePathIdentity, resolveNamedProfileDir } = await import(u("bot", "profile.js"));',
  'const { brokerConnectionTarget, brokerSocketPath, defaultBrokerSocket, liveUnixSocket, probeBrokerServingVersion } = await import(u("bot", "broker", "discovery.js"));',
  'const { readBrokerUnitMarkerSync } = await import(u("bot", "broker", "managed-marker.js"));',
  'const { liveBrokerPidHoldingProfile, userServiceManagerAvailable } = await import(u("bot", "broker", "on-demand.js"));',
  'const { sharedMcpSocketPath } = await import(u("bot", "broker", "mcp-socket-path.js"));',
  'const { VERSION } = await import(u("version.js"));',
  'const { parseVersion } = await import(u("install", "version-check.js"));',
  'const { compareBrokerVersions, findLegacyBrokerProcesses, parseSquireBrokerArgv, readLinuxProcessEnv, readProcessArgv, versionFromBrokerEntry } = await import(u("bot", "broker", "singleton.js"));',
  'const nl = String.fromCharCode(10); const tb = String.fromCharCode(9);',
  'try {',
  'const noMgr = readBrokerUnitMarkerSync(CHROME_PROFILE_DIR).kind === "absent" && !userServiceManagerAvailable();',
  'let rem = [];',
  'if (noMgr) {',
  'const ws = brokerSocketPath(CHROME_PROFILE_DIR);',
  'const dw = defaultBrokerSocket(CHROME_PROFILE_DIR);',
  'const dm = sharedMcpSocketPath(homedir(), CHROME_PROFILE_DIR);',
  'const ms0 = (process.env.TRUSTY_SQUIRE_MCP_SOCKET ?? "").trim() || dm;',
  'const csk = [...new Set([ws, ms0])];',
  'const rp = x => { try { return realpathSync(x); } catch { return x; } };',
  'const si = x => { try { const st = statSync(x); return st.dev + ":" + st.ino; } catch { return null; } };',
  'const r0 = new Map(csk.map(sk => [sk, rp(sk)]));',
  'const s0 = new Map(csk.map(sk => [sk, si(sk)]));',
  'const sks = [...new Set([ws, dw, ms0, dm])];',
  'const lsk = []; for (const sk of sks) { if (await liveUnixSocket(sk)) lsk.push(sk); }',
  'const sv = (await liveUnixSocket(ms0)) ? await probeBrokerServingVersion(ms0) : ((ms0 !== dm && (await liveUnixSocket(dm))) ? await probeBrokerServingVersion(dm) : null);',
  'if (lsk.length > 0 && ((sv !== null && compareBrokerVersions(VERSION, sv) > 0) || sv === null)) {',
  'const cp = profilePathIdentity(CHROME_PROFILE_DIR);',
  'const uid = process.getuid?.();',
  'let noLsof = false;',
  'const hc = b => (process.env.PATH ?? "").split(delimiter).some(x => { if (!x) return false; try { accessSync(join(x, b), constants.X_OK); return true; } catch { return false; } });',
  `const li = () => { if (process.platform === "darwin") return hc("brew") ? "brew install lsof" : "xcode-select --install"; ${inlineLinuxInstallLookup('lsof')} };`,
  'const pu = sk => { if (process.platform !== "linux") return null; let sym = false; try { sym = lstatSync(sk).isSymbolicLink(); } catch { return null; } let txt = ""; try { txt = readFileSync("/proc/net/unix", "utf8"); } catch { return null; } const tgs = sym ? new Set([rp(sk)]) : new Set([sk, rp(sk)]); const inos = new Set(); for (const ln of txt.split(nl).slice(1)) { const s = ln.trim(); if (!s) continue; let idx = 0; let col = 0; const cols = []; while (idx < s.length && col < 7) { while (idx < s.length && (s[idx] === " " || s[idx] === tb)) idx++; const st = idx; while (idx < s.length && s[idx] !== " " && s[idx] !== tb) idx++; if (idx > st) { cols.push(s.slice(st, idx)); col++; } } while (idx < s.length && (s[idx] === " " || s[idx] === tb)) idx++; const pth = s.slice(idx); if (cols.length === 7 && pth && tgs.has(pth) && cols[6] && cols[6] !== "0") inos.add("socket:[" + cols[6] + "]"); } if (inos.size === 0) return null; const ows = new Set(); let pds = []; try { pds = readdirSync("/proc"); } catch { return null; } for (const d0 of pds) { const n = Number(d0); if (!Number.isSafeInteger(n) || n <= 0 || n === process.pid) continue; let fds = []; try { fds = readdirSync("/proc/" + n + "/fd"); } catch { continue; } for (const fd of fds) { try { if (inos.has(readlinkSync("/proc/" + n + "/fd/" + fd))) { ows.add(n); break; } } catch {} } } return ows.size === 1 ? [...ows][0] : null; };',
  'const so = sk => { const fd = new Set(); for (const tg of new Set([sk, rp(sk)])) { try { const la = uid !== undefined ? ["-w", "-a", "-t", "-u", String(uid), "-U", "--", tg] : ["-w", "-a", "-t", "-U", "--", tg]; const out = execFileSync("lsof", la, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }); for (const tk of out.split(nl)) { const n = Number(tk.trim()); if (Number.isSafeInteger(n) && n > 0 && n !== process.pid) fd.add(n); } } catch (e) { if (e?.code === "ENOENT" || e?.code === "EACCES" || e?.status === 127) noLsof = true; } } return fd.size === 1 ? [...fd][0] : null; };',
  'const lh = () => { if (uid === undefined) return null; try { const out = execFileSync("lsof", ["-w", "-a", "-Fpl", "-u", String(uid), "--", profileOperationLockPath(CHROME_PROFILE_DIR)], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }); let cur = 0; const hs = new Set(); for (const ln of out.split(nl)) { if (ln.startsWith("p")) cur = Number(ln.slice(1)); if (ln.startsWith("l") && (ln.includes("w") || ln.includes("W")) && Number.isSafeInteger(cur) && cur > 0) hs.add(cur); } return hs.size === 1 ? [...hs][0] : null; } catch (e) { if (e?.code === "ENOENT" || e?.code === "EACCES" || e?.status === 127) noLsof = true; return null; } };',
  'const bs = (pe, cg) => pe.TRUSTY_SQUIRE_BROKER_UNIT === "1" || Boolean((pe.INVOCATION_ID ?? "").trim() && cg.split(nl).some(l => { const t = l.trim(); const k = t.lastIndexOf("/trusty-squire-broker"); return k >= 0 && !t.slice(k + 1).includes("/") && t.endsWith(".service"); }));',
  'const lnxOwn = (q, rest, ent) => { let exe = ""; try { exe = realpathSync("/proc/" + q + "/exe"); } catch { return false; } const p2 = parseSquireBrokerArgv([exe, ...rest]); if (!p2 || p2.kind !== "mcp" || rp(p2.entry) !== ent) return false; const pe = readLinuxProcessEnv(q); if (!pe) return false; let cg = ""; try { cg = readFileSync("/proc/" + q + "/cgroup", "utf8"); } catch { return false; } if (bs(pe, cg)) return false; const ep = pe.TRUSTY_SQUIRE_PROFILE_DIR?.trim() || (pe.HOME ? join(pe.HOME, ".trusty-squire", "chrome-profile") : ""); return Boolean(ep) && existsSync(ep) && profilePathIdentity(ep) === cp; };',
  'const macOwn = (q, all) => { if (process.platform !== "darwin") return false; if (lh() !== q || (all ? (!lsk.includes(dw) || !lsk.includes(dm) || so(dw) !== q || so(dm) !== q) : ((so(dw) !== null && so(dw) !== q) || (so(dm) !== null && so(dm) !== q)))) return false; let lc = ""; try { lc = execFileSync("launchctl", ["list"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }); } catch { return false; } for (const ln of lc.split(nl)) { const cols = ln.trim().split(tb).flatMap(s => s.split(" ")).filter(Boolean); if (ln.includes("trusty-squire-broker") || Number(cols[0] ?? "") === q) return false; } let pso = ""; try { pso = execFileSync("ps", ["eww", "-p", String(q)], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }); } catch { return false; } const toks = pso.split(nl).slice(1).join(" ").trim().split(" ").filter(Boolean); if (toks.includes("TRUSTY_SQUIRE_BROKER_UNIT=1") || toks.some(t => t.startsWith("XPC_SERVICE_NAME=") && t.toLowerCase().includes("squire"))) return false; const pds = toks.filter(t => t.startsWith("TRUSTY_SQUIRE_PROFILE_DIR=")).map(t => t.slice(26)); const hms = toks.filter(t => t.startsWith("HOME=")).map(t => t.slice(5)); const mep = pds.length === 1 ? pds[0] : (pds.length === 0 && hms.length === 1 ? join(hms[0], ".trusty-squire", "chrome-profile") : ""); return Boolean(mep) && existsSync(mep) && profilePathIdentity(mep) === cp; };',
  'const bi = (q, all = true) => { if (!Number.isSafeInteger(q) || q <= 0 || q === process.pid) return null; const raw = readProcessArgv(q); if (!Array.isArray(raw) || raw.length < 2) return null; const rest = raw.slice(1).map(a => a.startsWith("/") ? rp(a) : a); const p1 = parseSquireBrokerArgv([raw[0], ...rest]); if (!p1 || p1.kind !== "mcp" || !p1.entry) return null; const ent = rp(p1.entry); if (!existsSync(ent)) return null; let pkg = null; try { pkg = JSON.parse(readFileSync(join(dirname(dirname(ent)), "package.json"), "utf8")); } catch { return null; } const bv = typeof pkg?.version === "string" ? pkg.version.trim() : ""; if (pkg?.name !== "@trusty-squire/mcp" || !bv || parseVersion(bv) === null || versionFromBrokerEntry(ent) !== bv) return null; if (compareBrokerVersions(VERSION, bv) <= 0 || (sv !== null && bv !== sv)) return null; const own = process.platform === "linux" ? lnxOwn(q, rest, ent) : macOwn(q, all); return { pid: q, bv, rest, ent, own, id: processBirthIdentity(q) }; };',
  'const vc = (q, all) => { const info = bi(q, all); if (!info || !info.own || !info.id) return null; if (all ? !lsk.every(sk => so(sk) === q) : !lsk.every(sk => { const o = so(sk); return o === null || o === q; })) return null; return info.id; };',
  'const cands = new Set();',
  'for (const sk of lsk) { const sp = so(sk); if (sp !== null) cands.add(sp); }',
  'const lp = noLsof ? null : liveBrokerPidHoldingProfile(CHROME_PROFILE_DIR);',
  'if (lp !== null) cands.add(lp);',
  'for (const b of findLegacyBrokerProcesses()) cands.add(b.pid);',
  'if (noLsof) { for (const sk of csk) { const pp = pu(sk); if (pp !== null) cands.add(pp); } }',
  'const unv = []; const lnxMatches = [];',
  'for (const op of cands) {',
  'const info = bi(op);',
  'if (info && info.own && info.id && processBirthIdentityState(info.id) === "matching" && (!noLsof || csk.every(sk => lsk.includes(sk) && pu(sk) === op))) lnxMatches.push(info);',
  'if (info && !info.own && !noLsof && lsk.some(sk => so(sk) === op)) unv.push(info);',
  'if (noLsof) continue;',
  'const id = vc(op, true);',
  'if (!id || processBirthIdentityState(id) !== "matching" || !lsk.every(sk => so(sk) === op)) continue;',
  'try { process.kill(op, "SIGTERM"); } catch { continue; }',
  'for (let i = 0; i < 40; i++) {',
  'if (processBirthIdentityState(id) !== "matching") break;',
  'await new Promise(r => setTimeout(r, 100));',
  'if (i === 25 && processBirthIdentityState(id) === "matching") {',
  'const re = vc(op, false);',
  'if (re && re.start_time === id.start_time) { try { process.kill(op, "SIGKILL"); } catch {} }',
  '}',
  '}',
  '}',
  'for (let i = 0; i < 30; i++) {',
  'let sl = false; for (const sk of sks) { if (await liveUnixSocket(sk)) { sl = true; break; } }',
  'if (!sl) break;',
  'await new Promise(r => setTimeout(r, 100));',
  '}',
  'rem = []; for (const sk of lsk) { if (await liveUnixSocket(sk)) rem.push(sk); }',
  'if (rem.length > 0 && noLsof) {',
  'const lnxVer0 = lnxMatches.length === 1 ? lnxMatches[0] : null;',
  'const lnxVer = lnxVer0 && processBirthIdentityState(lnxVer0.id) === "matching" && (() => { const re = bi(lnxVer0.pid); return Boolean(re && re.own && re.bv === lnxVer0.bv && re.id && re.id.start_time === lnxVer0.id.start_time && processBirthIdentityState(re.id) === "matching" && csk.every(sk => existsSync(sk) && rp(sk) === r0.get(sk) && si(sk) !== null && si(sk) === s0.get(sk) && pu(sk) === lnxVer0.pid)); })() ? lnxVer0 : null;',
  'const msg = lnxVer ? "Cannot verify legacy Trusty Squire broker socket ownership with lsof because lsof is unavailable. Install lsof (" + li() + ") and rerun this command, or stop the verified Trusty Squire v" + lnxVer.bv + " broker owning " + csk.join(", ") + " for " + cp + " manually (kill -TERM " + lnxVer.pid + ") and rerun this command." : "Cannot verify legacy Trusty Squire broker socket ownership because lsof is unavailable. Install lsof (" + li() + ") and rerun this command.";',
  'throw new Error(msg);',
  '}',
  'if (rem.length > 0 && unv.length > 0) {',
  'const u0 = unv[0];',
  'throw new Error("Refusing to signal Trusty Squire v" + u0.bv + " broker (pid " + u0.pid + ") on " + rem.join(", ") + " automatically because positive ownership of profile " + cp + " and unmanaged service state could not be verified. Inspect pid " + u0.pid + " (ps eww -p " + u0.pid + "; unset TRUSTY_SQUIRE_BROKER_SOCKET and TRUSTY_SQUIRE_MCP_SOCKET if they point to another profile), or stop pid " + u0.pid + " manually with kill -TERM " + u0.pid + " only if it is an unmanaged broker for " + cp + ", then rerun this command.");',
  '}',
  '}',
  '}',
  'const { installBrokerService } = await import(u("install", "broker-service.js"));',
  'try { await installBrokerService(CHROME_PROFILE_DIR); } catch (ie) {',
  'const im = String(ie?.message ?? ie);',
  'if (noMgr && rem.length > 0 && (im.includes("drop-ins") || im.includes("manager logs"))) {',
  'throw new Error("Cannot replace legacy listener on " + rem.join(", ") + " without a user service manager because verified Trusty Squire broker ownership could not be established. Stop the unmanaged @trusty-squire/mcp broker owning " + CHROME_PROFILE_DIR + " manually and rerun this command.");',
  '}',
  'throw ie;',
  '}',
  'const { runCli } = await import(u("install", "cli.js"));',
  'const f = p === "grunt" ? ["--profile-name=grunt"] : p === "default" ? [] : ["--profile-name=" + p];',
  'await runCli(["connect", ...f, ...process.argv.slice(1)]);',
  'const { readBrokerAccountBinding } = await import(u("bot", "broker", "account-binding.js"));',
  'const { BrokerClient } = await import(u("bot", "broker", "transport.js"));',
  'const { supportsBrokerClientSdkV1, supportsBrokerMultiSessionV1, supportsBrokerRpcV1 } = await import(u("bot", "broker", "protocol.js"));',
  'const pa = p !== "default" ? await readBrokerAccountBinding(resolveNamedProfileDir(p)) : null;',
  'const er = (process.env.TRUSTY_SQUIRE_BROKER_SOCKET ?? "").trim();',
  'const rb = er || brokerSocketPath(CHROME_PROFILE_DIR);',
  'const { socket: rt } = await brokerConnectionTarget(CHROME_PROFILE_DIR, rb, p !== "default" ? { profile: p, ...(pa ? { accountId: pa } : {}) } : {});',
  'for (const rs of (er && er !== rt ? [er, rt] : [rt])) {',
  'const bc = await BrokerClient.connect(rs, { handshakeTimeoutMs: 5000 });',
  'try {',
  'if (!supportsBrokerRpcV1(bc.welcome) || (p !== "default" && (!supportsBrokerMultiSessionV1(bc.welcome) || !supportsBrokerClientSdkV1(bc.welcome)))) {',
  'throw new Error("RPC broker at " + rs + " does not support named profiles");',
  '}',
  '} finally { await bc.close().catch(() => {}); }',
  '}',
  'if (p !== "default") {',
  'const { encodeRelayIdentity, isRelayProfileAck } = await import(u("bot", "broker", "mcp-relay-identity.js"));',
  'const ms = (process.env.TRUSTY_SQUIRE_MCP_SOCKET ?? "").trim() || sharedMcpSocketPath(homedir(), CHROME_PROFILE_DIR);',
  'await new Promise((res, rej) => {',
  'const s = createConnection(ms); let c = false; let b = "";',
  'const t = setTimeout(() => { s.destroy(); rej(new Error("Broker timed out on profile handshake")); }, 5000);',
  'const end = e => { clearTimeout(t); s.destroy(); if (e) rej(e); else res(); };',
  's.once("connect", () => { c = true; s.write(encodeRelayIdentity({ agentId: "grunt setup", profile: p }) + nl); });',
  's.on("data", k => { b += k.toString("utf8"); const i = b.indexOf(nl); if (i < 0) return; try { end(isRelayProfileAck(JSON.parse(b.slice(0, i)), p) ? undefined : new Error("Broker rejected profile " + p)); } catch { end(new Error("Broker lacks profile handshake")); } });',
  's.once("error", e => end(!c && (e.code === "ENOENT" || e.code === "ECONNREFUSED") ? new Error("Broker not listening at " + ms) : (c ? new Error("Broker lacks profile handshake") : e)));',
  '});',
  '}',
  'process.exit(0);',
  '} catch (fe) { process.stderr.write(String(fe?.message ?? fe) + nl); process.exit(1); }',
  '\'',
].join(' ');

const HARNESS_INSTALL_COMMANDS: Record<string, string> = {
  pi: 'npm install --global @earendil-works/pi-coding-agent',
  opencode: 'npm install --global opencode-ai',
  codex: 'npm install --global @openai/codex',
  claude: 'npm install --global @anthropic-ai/claude-code'
};


/** The PATH value from `env`, matching the key case-insensitively on Windows. */
export function envPathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env.PATH;
  return Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1];
}

/** True when `binary` resolves on PATH (or, for `nvm`, through NVM_DIR) for the given environment and platform. */
export function defaultHasCommand(binary: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32' && binary === 'nvm') {
    const nvmDir = env.NVM_DIR || join(homedir(), '.nvm');
    if (existsSync(join(nvmDir, 'nvm.sh'))) return true;
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  const rawPath = envPathValue(env, platform) ?? (platform === 'win32' ? '' : '/usr/local/bin:/usr/bin:/bin');
  const extensions = platform === 'win32'
    ? ['', '.exe', '.cmd', '.bat', '.com']
    : [''];
  for (const rawEntry of rawPath.split(delimiter)) {
    const dir = platform === 'win32' ? rawEntry.trim().replace(/^"(.*)"$/, '$1') : rawEntry.trim();
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = join(dir, `${binary}${ext}`);
      try {
        accessSync(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK);
        return true;
      } catch { /* next candidate */ }
    }
  }
  return false;
}

function resolveEnv(depEnv?: DependencyEnv): {
  platform: NodeJS.Platform;
  arch: string;
  hasCommand: (binary: string) => boolean;
} {
  const platform = depEnv?.platform ?? process.platform;
  const arch = depEnv?.arch ?? process.arch;
  const env = depEnv?.env ?? process.env;
  const hasCommand = depEnv?.hasCommand ?? ((binary: string) => defaultHasCommand(binary, env, platform));
  return { platform, arch, hasCommand };
}

function safeCliPath(path: string, platform: NodeJS.Platform): string {
  const clean = path.replace(/[\r\n\0]/g, '');
  if (platform === 'win32') {
    const escaped = clean.replaceAll('"', '');
    return /^[A-Za-z0-9_.:\\/-]+$/.test(escaped) ? escaped : `"${escaped}"`;
  }
  if (/^[\w@%+=:,./-]+$/.test(clean)) return clean;
  return shellQuote(clean);
}

/**
 * Concrete POSIX command (built-ins only, works even with empty PATH) that
 * identifies the Linux distro from /etc/os-release and prints the exact install
 * command for the missing package without assuming apt-get exists.
 */
function linuxDistroLookupCommand(pkgs: LinuxPackageNames): string {
  const voidPkg = pkgs.void ?? pkgs.generic;
  return [
    '. /etc/os-release 2>/dev/null;',
    'echo "OS: ${PRETTY_NAME:-unknown} (${ID:-unknown})";',
    'case "${ID:-} ${ID_LIKE:-}" in',
    `*debian*|*ubuntu*) echo "Run: sudo apt-get update && sudo apt-get install -y ${pkgs.debian}" ;;`,
    `*fedora*|*rhel*|*centos*) echo "Run: sudo dnf install -y ${pkgs.rpm}" ;;`,
    `*arch*) echo "Run: sudo pacman -S --needed ${pkgs.arch}" ;;`,
    `*alpine*) echo "Run: sudo apk add ${pkgs.alpine}" ;;`,
    `*suse*) echo "Run: sudo zypper install -y ${pkgs.suse}" ;;`,
    `*void*) echo "Run: sudo xbps-install -Sy ${voidPkg}" ;;`,
    `*) echo "Install package: ${pkgs.generic} (see \${HOME_URL:-your distro package index})" ;;`,
    'esac'
  ].join(' ');
}

function linuxPackageInstallCommand(
  pkgs: LinuxPackageNames,
  hasCommand: (binary: string) => boolean,
  options: { brewPackage?: string } = {}
): string {
  for (const [manager, install] of LINUX_PACKAGE_MANAGERS) {
    const command = install(pkgs);
    if (command && hasCommand(manager)) return command;
  }
  if (options.brewPackage && hasCommand('brew')) return `brew install ${options.brewPackage}`;
  return linuxDistroLookupCommand(pkgs);
}

/** Format a scannable CLI guidance message with an exact copy-pasteable command. */
export function withRunHint(message: string, command: string, followUp?: string): string {
  const lines = [message, `Run: ${command}`];
  if (followUp) lines.push(`Then run: ${followUp}`);
  return lines.join('\n');
}

/**
 * Direct PowerShell command (no outer double-quoted `powershell -Command "..."`
 * wrapper, so variables `$v`, `$f`, and `$_` are never prematurely expanded when
 * pasted directly into PowerShell).
 */
function windowsNodeOfficialInstallerCommand(arch: string): string {
  const msiArch = arch === 'arm64' ? 'arm64' : 'x64';
  return `$v=(Invoke-RestMethod https://nodejs.org/dist/index.json | Where-Object { $_.version -like 'v22.*' } | Select-Object -First 1).version; $f="node-$v-${msiArch}.msi"; Invoke-WebRequest "https://nodejs.org/dist/$v/$f" -OutFile "$env:TEMP\\$f"; Start-Process msiexec.exe -Wait -ArgumentList "/i \`"$env:TEMP\\$f\`""`;
}

export function nodeInstallCommand(depEnv?: DependencyEnv): string {
  const { platform, arch, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') {
    if (hasCommand('fnm')) return 'fnm install 22 && fnm use 22';
    if (hasCommand('winget')) return 'winget install --id OpenJS.NodeJS.LTS -e';
    if (hasCommand('choco')) return 'choco install nodejs-lts -y';
    if (hasCommand('scoop')) return 'scoop install nodejs-lts';
    return windowsNodeOfficialInstallerCommand(arch);
  }
  if (hasCommand('fnm')) return 'fnm install 22 && fnm use 22';
  if (hasCommand('nvm')) return 'nvm install 22 && nvm use 22';
  if (platform === 'darwin') {
    if (hasCommand('brew')) return 'brew install node@22 && brew link --overwrite --force node@22';
    return 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash && . "$HOME/.nvm/nvm.sh" && nvm install 22';
  }
  if (hasCommand('apt-get')) return 'curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs';
  if (hasCommand('dnf')) return 'curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash - && sudo dnf install -y nodejs';
  if (hasCommand('pacman')) return 'sudo pacman -S --needed nodejs-lts-jod npm';
  return 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash && . "$HOME/.nvm/nvm.sh" && nvm install 22';
}

export function nodeVersionError(nodeVersion = process.versions.node, depEnv?: DependencyEnv): string {
  return withRunHint(
    `Node.js v${nodeVersion} is not supported. Install an up-to-date Node.js 22 or 24 LTS, then run npx usegrunt setup.`,
    nodeInstallCommand(depEnv),
    'npx usegrunt setup'
  );
}

export function npmInstallCommand(depEnv?: DependencyEnv): string {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') return nodeInstallCommand(depEnv);
  if (hasCommand('fnm')) return 'fnm install 22 && fnm use 22';
  if (hasCommand('nvm')) return 'nvm install 22 && nvm use 22';
  if (platform === 'darwin') {
    if (hasCommand('brew')) return 'brew install node@22 && brew link --overwrite --force node@22';
    return nodeInstallCommand(depEnv);
  }
  if (hasCommand('apt-get')) return 'sudo apt-get update && sudo apt-get install -y npm';
  if (hasCommand('dnf')) return 'sudo dnf install -y npm';
  if (hasCommand('pacman')) return 'sudo pacman -S --needed npm';
  if (hasCommand('apk')) return 'sudo apk add npm';
  if (hasCommand('zypper')) return 'sudo zypper install -y npm';
  return nodeInstallCommand(depEnv);
}

export function bwrapInstallCommand(depEnv?: DependencyEnv): string {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'darwin') return 'xcode-select --install';
  if (platform === 'win32') return 'wsl --install';
  return linuxPackageInstallCommand(
    { debian: 'bubblewrap', rpm: 'bubblewrap', arch: 'bubblewrap', alpine: 'bubblewrap', suse: 'bubblewrap', nix: 'bubblewrap', generic: 'bubblewrap' },
    hasCommand
  );
}

export function uvInstallCommand(depEnv?: DependencyEnv): string {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') {
    if (hasCommand('winget')) return 'winget install --id astral-sh.uv -e';
    if (hasCommand('scoop')) return 'scoop install main/uv';
    return 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"';
  }
  if (platform === 'darwin' && hasCommand('brew')) return 'brew install uv';
  return 'curl -LsSf https://astral.sh/uv/install.sh | sh';
}

/**
 * Returns a version-pinned Python 3.12+ native package install command only on
 * platforms/package managers that guarantee `python3` resolves to Python 3.12+.
 * On macOS with Homebrew, includes prepending `python@3.12/libexec/bin` to PATH
 * and verifying `python3 --version` so an older system python3 does not shadow it.
 */
export function python312InstallCommand(depEnv?: DependencyEnv): string | undefined {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32' && hasCommand('winget')) return 'winget install --id Python.Python.3.12 -e';
  if (platform === 'darwin' && hasCommand('brew')) {
    return 'brew install python@3.12 && export PATH="$(brew --prefix python@3.12)/libexec/bin:$PATH" && python3 --version';
  }
  return undefined;
}

/** Returns a command that installs a guaranteed Python 3.12+ runtime. */
export function pythonInstallCommand(depEnv?: DependencyEnv): string {
  const direct = python312InstallCommand(depEnv);
  if (direct) return direct;
  const { platform } = resolveEnv(depEnv);
  const uvCmd = uvInstallCommand(depEnv);
  return platform === 'win32'
    ? `${uvCmd}; uv python install 3.12`
    : `${uvCmd} && uv python install 3.12`;
}

/** Formats Mistral Vibe runtime recovery guidance (uv everywhere, plus verified Python 3.12 where supported). */
export function mistralVibeRuntimeMessage(depEnv?: DependencyEnv): string {
  const lines = [
    'Mistral Vibe needs uv or Python 3.12+. Install either, then rerun usegrunt setup.',
    `Run: ${uvInstallCommand(depEnv)}`
  ];
  const py312 = python312InstallCommand(depEnv);
  if (py312) lines.push(`Or install Python 3.12+: ${py312}`);
  lines.push('Then run: npx usegrunt setup');
  return lines.join('\n');
}

export function gitInstallCommand(depEnv?: DependencyEnv): string {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') {
    if (hasCommand('winget')) return 'winget install --id Git.Git -e';
    if (hasCommand('choco')) return 'choco install git -y';
    if (hasCommand('scoop')) return 'scoop install git';
    return "Start-Process 'https://git-scm.com/downloads/win'";
  }
  if (platform === 'darwin') {
    if (hasCommand('brew')) return 'brew install git';
    return 'xcode-select --install';
  }
  return linuxPackageInstallCommand(
    { debian: 'git', rpm: 'git', arch: 'git', alpine: 'git', suse: 'git', nix: 'git', generic: 'git' },
    hasCommand,
    { brewPackage: 'git' }
  );
}

export function tarInstallCommand(depEnv?: DependencyEnv): string {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') {
    if (hasCommand('winget')) return 'winget install --id GnuWin32.Tar -e';
    return 'where.exe tar';
  }
  if (platform === 'darwin') return 'xcode-select --install';
  return linuxPackageInstallCommand(
    { debian: 'tar', rpm: 'tar', arch: 'tar', alpine: 'tar', suse: 'tar', nix: 'gnutar', generic: 'tar' },
    hasCommand
  );
}

export function tmuxInstallCommand(depEnv?: DependencyEnv): string {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') return 'wsl --install';
  if (platform === 'darwin') {
    if (hasCommand('brew')) return 'brew install tmux';
    return '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" && eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null || /usr/local/bin/brew shellenv)" && brew install tmux';
  }
  return linuxPackageInstallCommand(
    { debian: 'tmux', rpm: 'tmux', arch: 'tmux', alpine: 'tmux', suse: 'tmux', nix: 'tmux', generic: 'tmux' },
    hasCommand,
    { brewPackage: 'tmux' }
  );
}

export function scriptUtilInstallCommand(depEnv?: DependencyEnv): string {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') return 'wsl --install';
  if (platform === 'darwin') return 'xcode-select --install';
  return linuxPackageInstallCommand(
    { debian: 'bsdutils', rpm: 'util-linux', arch: 'util-linux', alpine: 'util-linux', suse: 'util-linux', void: 'util-linux', nix: 'util-linux', generic: 'util-linux' },
    hasCommand
  );
}

export function uvAndGitInstallGuidance(
  message: string,
  missing: readonly ('git' | 'uv')[] = ['uv', 'git'],
  depEnv?: DependencyEnv,
  followUp = 'npx usegrunt setup'
): string {
  const { platform } = resolveEnv(depEnv);
  const commands: string[] = [];
  if (missing.includes('git')) commands.push(gitInstallCommand(depEnv));
  if (missing.includes('uv')) commands.push(uvInstallCommand(depEnv));
  if (!commands.length) commands.push(uvInstallCommand(depEnv));
  const lines = [message];
  if (commands.length === 2 && commands[0]!.includes('case ')) {
    lines.push(`Run (Git): ${commands[0]}`);
    lines.push(`Run (uv): ${commands[1]}`);
  } else {
    lines.push(`Run: ${commands.join(platform === 'win32' ? '; ' : ' && ')}`);
  }
  if (followUp) lines.push(`Then run: ${followUp}`);
  return lines.join('\n');
}

export function harnessInstallCommand(harnessId: string): string | undefined {
  return HARNESS_INSTALL_COMMANDS[harnessId.toLowerCase()];
}

export function serviceStatusCommand(depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  if (platform === 'darwin') return 'launchctl print "gui/$(id -u)/ai.grunt.service"';
  if (platform === 'win32') return 'schtasks.exe /query /fo LIST /v | findstr /I Grunt-';
  return 'systemctl --user status grunt.service';
}

export function serviceStartCommand(depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  if (platform === 'darwin') return 'launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/ai.grunt.service.plist';
  if (platform === 'win32') return 'npx usegrunt setup';
  return 'systemctl --user start grunt.service';
}

export function serviceManagerCheckCommand(depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  if (platform === 'darwin') return 'launchctl print "gui/$(id -u)"';
  if (platform === 'win32') return 'schtasks.exe /query';
  return 'loginctl enable-linger "$USER" && systemctl --user status';
}

export function windowsTaskEnableCommand(taskName?: string): string {
  const safeName = taskName && /^[A-Za-z0-9._-]+$/.test(taskName) ? taskName : '<Grunt-task-name>';
  return `schtasks.exe /change /tn ${safeName} /enable`;
}

export function privateDirFixCommand(dirPath: string, depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  if (platform === 'win32') return `icacls ${safeCliPath(dirPath, platform)} /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"`;
  return `chmod 700 ${safeCliPath(dirPath, platform)}`;
}

export function privateFileFixCommand(filePath: string, depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  if (platform === 'win32') return `icacls ${safeCliPath(filePath, platform)} /inheritance:r /grant:r "%USERNAME%:F"`;
  return `chmod 600 ${safeCliPath(filePath, platform)}`;
}

export function tailscaleConnectCommand(depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  return platform === 'linux' ? 'sudo tailscale up' : 'tailscale up';
}

export function binaryInstallCommand(binary: string, depEnv?: DependencyEnv): string | undefined {
  const normalized = basename(binary).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
  const harness = harnessInstallCommand(normalized);
  if (harness) return harness;
  switch (normalized) {
    case 'node':
    case 'nodejs':
      return nodeInstallCommand(depEnv);
    case 'npm':
    case 'npx':
      return npmInstallCommand(depEnv);
    case 'bwrap':
    case 'bubblewrap':
      return bwrapInstallCommand(depEnv);
    case 'sandbox-exec':
      return 'xcode-select --install';
    case 'uv':
      return uvInstallCommand(depEnv);
    case 'python':
    case 'python3':
      return pythonInstallCommand(depEnv);
    case 'git':
      return gitInstallCommand(depEnv);
    case 'tar':
      return tarInstallCommand(depEnv);
    case 'tmux':
      return tmuxInstallCommand(depEnv);
    case 'script':
      return scriptUtilInstallCommand(depEnv);
    case 'systemctl':
    case 'loginctl':
      return serviceManagerCheckCommand({ ...depEnv, platform: 'linux' });
    case 'launchctl':
    case 'plutil':
      return serviceManagerCheckCommand({ ...depEnv, platform: 'darwin' });
    case 'schtasks':
    case 'powershell':
    case 'whoami':
      return serviceManagerCheckCommand({ ...depEnv, platform: 'win32' });
    case 'perch':
      return 'usegrunt add perch';
    case 'vibe':
      return 'usegrunt add mistral-vibe';
    case 'lk':
      return 'usegrunt add livekit';
    case 'hermes':
      return 'usegrunt add nous';
    default:
      return undefined;
  }
}

export function missingBinaryMessage(binary: string, baseMessage: string, depEnv?: DependencyEnv): string {
  const command = binaryInstallCommand(binary, depEnv);
  if (command) return `${baseMessage}. Run: ${command}`;
  return `${baseMessage}. Install ${basename(binary)} on PATH, then run: npx usegrunt setup`;
}
