import { randomInt } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { clientTextBlocks, messageText } from './source-contract.js';
import type { Message, ModelRequest } from './source-contract.js';

export const codexProjectPrefix = '# AGENTS.md instructions for ';
const codexHeader = String.raw`# AGENTS\.md instructions for [^\r\n]+\r?\n(?:\r?\n)*<INSTRUCTIONS>\r?\n`;
const codexProject = new RegExp(String.raw`^${codexHeader}([\s\S]*?)\r?\n</INSTRUCTIONS>(?=(?:\r?\n)+${codexHeader}|\s*(?![\s\S]))`, 'gm');
const codexEnvironment = /\r?\n<environment_context>\r?\n(?:(?!<\/?environment_context>)[\s\S])*\r?\n<\/environment_context>\s*$/;
// Pi appends skills and cwd after the project section. An example in a file can
// contain all of those tags, so take the last matching project boundary.
const piProject = /^<project_context>\r?\nProject-specific instructions and guidelines:\r?\n\r?\n([\s\S]*\r?\n<\/project_instructions>)\r?\n<\/project_context>(?=\r?\n\r?\n<(?:skills|cwd)>|\s*(?![\s\S]))/m;
const piFileHeader = String.raw`<project_instructions path="[^"\r\n]+">\r?\n`;
const piProjectFile = new RegExp(String.raw`^<project_instructions path="([^"\r\n]+)">\r?\n([\s\S]*?)\r?\n</project_instructions>(?=\r?\n\r?\n${piFileHeader}|(?![\s\S]))`, 'gm');
const leadingUserContext = /^(?:<(system-reminder|environment_context|user_instructions)>[\s\S]*?<\/\1>\r?\n?|# Environment\r?\n(?:[ \t]*- [^\n]*(?:\r?\n|$))+)+/;

function codexProjectFiles(value: string): string[] {
  if (!value.startsWith(codexProjectPrefix)) return [];
  // Codex sends a context block, optionally followed by its environment block.
  // A closing tag in the file is just text unless it ends an envelope at one of these boundaries.
  const envelopes = [...value.replace(codexEnvironment, '').matchAll(codexProject)];
  return envelopes[0]?.index === 0 ? envelopes.map(envelope => envelope[1]!) : [];
}

function messageUserTextBlocks(message: Message): string[] {
  const { content } = message;
  return message[clientTextBlocks] ?? (typeof content === 'string' ? [content]
    : content.flatMap(part => part.type === 'text' ? [part.text] : []));
}

export function userText(value: string | string[]): string {
  const parts = typeof value === 'string' ? [value] : value;
  return parts.filter(part => !codexProjectFiles(part).length)
    .map(part => part.replace(leadingUserContext, '')).filter(Boolean).join('\n');
}

export function projectInstructions(request: ModelRequest): string {
  const files: string[] = [];
  for (const message of request.messages) {
    const { role, content } = message;
    if (role === 'user') {
      files.push(...messageUserTextBlocks(message).flatMap(codexProjectFiles));
    } else if (role === 'system') {
      const section = piProject.exec(messageText(content))?.[1];
      if (!section) continue;
      for (const [, path, text] of section.matchAll(piProjectFile)) {
        if (/(?:^|[/\\])AGENTS\.md$/.test(path!)) files.push(text!);
      }
    }
  }
  return files.join('');
}

export async function stageProjectInstructions(request: ModelRequest, workspace: string, { includeRequestCwd = false } = {}): Promise<boolean> {
  const instructions = projectInstructions(request);
  // These CLIs report their staging directory in the native environment context.
  const environment = includeRequestCwd
    ? `Request working directory: ${JSON.stringify(request.cwd)}\nRelative paths in client tool calls resolve from the request working directory.`
    : '';
  const staged = [environment, instructions].filter(Boolean).join('\n\n');
  if (!staged) return false;
  await writeFile(join(workspace, 'AGENTS.md'), staged, { mode: 0o600, flag: 'wx' });
  return true;
}

export const cliUserMessage = (message: Message) => userText(messageUserTextBlocks(message));

export function userTurns(request: ModelRequest): string[] {
  if (request.userMessages) return request.userMessages;
  return request.messages.filter(m => m.role === 'user').map(cliUserMessage).filter(s => s.length > 0);
}
export function cliPrompt(request: ModelRequest): string | undefined {
  return request.handoffPrompt ?? userTurns(request).at(-1);
}
// Harnesses report finished subagents as new user-role messages: Codex wraps
// them in <subagent_notification>, Claude Code in <task-notification>. They
// are tool-result-like events for the same task, not a person starting a new one.
const notifications = /<(subagent_notification|task-notification)>[\s\S]*?<\/\1>\r?\n?/g;
export function taskText(value: string): string {
  const text = userText(value).replace(notifications, '');
  return text.trim().length ? text : '';
}
// User turns that define a task's identity. Notification-only turns do not count,
// so an orchestrator keeps its task and source after a subagent finishes. The
// notification stays in request.messages for the model.
export function taskTurns(request: ModelRequest): string[] {
  return userTurns(request).map(taskText).filter(s => s.length > 0);
}
export const HARNESS_NAMES = ['Pi', 'Codex', 'OpenCode', 'Claude Code'] as const;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const formatHarnessReadinessPrompt = (tool: string, check: string) =>
  `Reply only: grunt is ready for ${tool} (check ${check}). Do not use tools or change files.`;
// Free services refuse a message repeated word for word as automated use, so each check differs.
export const harnessReadinessPrompt = (tool: (typeof HARNESS_NAMES)[number]) =>
  formatHarnessReadinessPrompt(tool, String(randomInt(1000, 10000)));
const HARNESS_READINESS_PATTERN = escapeRegExp(formatHarnessReadinessPrompt('\0TOOL\0', '\0CHECK\0'))
  .replace('\0TOOL\0', `(?:${HARNESS_NAMES.map(escapeRegExp).join('|')})`)
  .replace('\0CHECK\0', '\\d+');
const HOUSEKEEPING_SIDE_RE = new RegExp(`^(?:generate a concise title for this conversation\\.?|quota (?:probe|check)\\.?|warm[- ]?up (?:probe|check)\\.?|${HARNESS_READINESS_PATTERN})$`, 'i');

export function housekeeping(request: ModelRequest): string | undefined {
  const instructions = request.messages.filter(m => m.role === 'system' || m.role === 'developer').map(m => messageText(m.content)).join('\n').replace(/^x-anthropic-billing-header:[^\n]*\n?/gm, '').replace(/^You are Claude Code, Anthropic's official CLI for Claude\.\n?/gm, '').trimStart();
  const sideLines = instructions.split('\n').map(line => line.trim()).filter(Boolean);
  const claudeTitle = /^You are naming a coding session so the user can pick it out of a long list of sessions\./.test(instructions);
  if (!claudeTitle && (!sideLines.length || !sideLines.every(line => HOUSEKEEPING_SIDE_RE.test(line)))) return;
  const first = userTurns(request)[0];
  const text = claudeTitle ? first?.match(/<session>\n([\s\S]*?)\n<\/session>/)?.[1] : first;
  const reply = text?.replace(/\s+/g, ' ').slice(0, 80) || 'Ready';
  return claudeTitle ? JSON.stringify({ title: reply }) : reply;
}
