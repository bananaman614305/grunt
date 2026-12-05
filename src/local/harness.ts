import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { messageText } from './source-contract.js';
import type { ModelRequest } from './source-contract.js';

const codexProject = /^# AGENTS\.md instructions for [^\r\n]+\r?\n(?:\r?\n)*<INSTRUCTIONS>\r?\n([\s\S]*?)\r?\n<\/INSTRUCTIONS>(?:\r?\n|$)/gm;
const piProject = /^<project_context>\r?\nProject-specific instructions and guidelines:\r?\n([\s\S]*?)^<\/project_context>$/m;
const piProjectFile = /^<project_instructions path="([^"\r\n]+)">\r?\n([\s\S]*?)\r?\n<\/project_instructions>$/gm;

// Remove known harness context envelopes only; never rewrite the person's text.
export function userText(value: string): string {
  return value
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>\r?\n?/g, '')
    .replace(/<environment_context>[\s\S]*?<\/environment_context>\r?\n?/g, '')
    .replace(/<user_instructions>[\s\S]*?<\/user_instructions>\r?\n?/g, '')
    .replace(codexProject, '')
    .replace(/^# Environment\r?\n(?:[ \t]*- [^\n]*(?:\r?\n|$))+/g, '');
}

export function projectInstructions(request: ModelRequest): string {
  const files: string[] = [];
  for (const { role, content } of request.messages) {
    if (role === 'user') {
      for (const envelope of messageText(content).matchAll(codexProject)) files.push(envelope[1]!);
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

export async function stageProjectInstructions(request: ModelRequest, workspace: string): Promise<boolean> {
  const instructions = projectInstructions(request);
  if (!instructions) return false;
  await writeFile(join(workspace, 'AGENTS.md'), instructions, { mode: 0o600, flag: 'wx' });
  return true;
}

export function userTurns(request: ModelRequest): string[] {
  if (request.userMessages) return request.userMessages;
  return request.messages.filter(m => m.role === 'user').map(m => userText(messageText(m.content))).filter(s => s.length > 0);
}
export function cliPrompt(request: ModelRequest): string | undefined {
  return request.handoffPrompt ?? userTurns(request).at(-1);
}
// Harnesses report finished subagents as new user-role messages: Codex wraps
// them in <subagent_notification>, Claude Code in <task-notification>. They
// are tool-result-like events for the same task, not a person starting a new one.
const notifications = /<(subagent_notification|task-notification)>[\s\S]*?<\/\1>\r?\n?/g;
// The person's text with harness notifications removed; empty when nothing else is left.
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
export function housekeeping(request: ModelRequest): string | undefined {
  const instructions = request.messages.filter(m => m.role === 'system' || m.role === 'developer').map(m => messageText(m.content)).join('\n').replace(/^x-anthropic-billing-header:[^\n]*\n?/gm, '').replace(/^You are Claude Code, Anthropic's official CLI for Claude\.\n?/gm, '').trimStart();
  const side = /^(?:generate|create|write|provide|return)[\s\S]{0,100}(?:session title|conversation title|chat title|short title|concise title|topic|summary)|^(?:quota|warm[- ]?up) (?:probe|check)|^title for (?:this|the) (?:session|conversation)/i;
  const claudeTitle = /^You are naming a coding session so the user can pick it out of a long list of sessions\./.test(instructions);
  if (!claudeTitle && !side.test(instructions)) return;
  const first = userTurns(request)[0];
  const text = claudeTitle ? first?.match(/<session>\n([\s\S]*?)\n<\/session>/)?.[1] : first;
  const reply = text?.replace(/\s+/g, ' ').slice(0, 80) || 'Ready';
  return claudeTitle ? JSON.stringify({ title: reply }) : reply;
}
