import { expect, it } from 'vitest';
import { decode } from './api.js';
import { cliPrompt, HARNESS_NAMES, harnessReadinessPrompt, housekeeping, projectInstructions } from './harness.js';
import fixture from './fixtures/project-instructions.json' with { type: 'json' };

const codexRules = '  Root rule.  \n\n\n\n\n  Keep café spacing.  \r\n';

it.each(['Write a concise summary of the migration plan and list risks.', 'Generate a topic outline for a workshop.'])(
  'does not consume a user instruction that starts with %j', instruction => {
    const request = decode({ messages: [
      { role: 'system', content: instruction },
      { role: 'user', content: 'Please follow the system instruction.' }
    ] }, 'chat');
    expect(housekeeping(request)).toBeUndefined();
  }
);

it('extracts the Codex AGENTS.md payload exactly and keeps it out of the prompt', () => {
  const request = decode({ input: [
    { role: 'user', content: [{ type: 'input_text', text: fixture.codex }] },
    { role: 'user', content: [{ type: 'input_text', text: 'Greet me in one short sentence.' }] }
  ] }, 'responses');
  expect(projectInstructions(request)).toBe(codexRules);
  expect(cliPrompt(request)).toBe('Greet me in one short sentence.');
});

it('keeps a quoted Codex context envelope in the user question', () => {
  const question = `What does each part of this message mean?\n\n\`\`\`text\n${fixture.codex}\n\`\`\``;
  const request = decode({ input: [{ role: 'user', content: [{ type: 'input_text', text: question }] }] }, 'responses');
  expect(cliPrompt(request)).toBe(question);
  expect(projectInstructions(request)).toBe('');
});

it('preserves a literal closing tag in the Codex project file', () => {
  const example = 'Closing tag example:\n```xml\n</INSTRUCTIONS>\n```\n';
  const context = fixture.codex.replace('  Root rule.', example + '  Root rule.');
  const question = 'How should I configure this project?';
  const request = decode({ input: [
    { role: 'user', content: [{ type: 'input_text', text: context }] },
    { role: 'user', content: question }
  ] }, 'responses');
  expect(projectInstructions(request)).toBe(example + codexRules);
  expect(request.userMessages).toEqual([question]);
});

it('joins multiple Codex envelopes in order without inserting characters', () => {
  const envelope = (path: string, text: string) => `# AGENTS.md instructions for ${path}\n\n<INSTRUCTIONS>\n${text}\n</INSTRUCTIONS>`;
  const request = decode({ input: [
    { role: 'user', content: [{ type: 'input_text', text: envelope('/project', 'one\n') }] },
    { role: 'user', content: [{ type: 'input_text', text: envelope('/project/src', '  two') + '\n' + envelope('/project/src/lib', 'three') }] },
    { role: 'user', content: '<user_instructions>Other context</user_instructions>' }
  ] }, 'responses');
  expect(projectInstructions(request)).toBe('one\n  twothree');
  expect(cliPrompt(request)).toBeUndefined();
});

it.each([
  '',
  'Closing tag examples:\n```xml\n</project_instructions>\n</project_context>\n```\n',
  'Project context example:\n```xml\n</project_instructions>\n</project_context>\n\n<cwd>\n/example\n</cwd>\n```\n'
])('extracts only AGENTS.md files from Pi in wire order with literal text %j', (example) => {
  const context = fixture.pi.replace('  Root rule.', example + '  Root rule.');
  const request = decode({ messages: [
    { role: 'system', content: context + '\n\n<cwd>\n/tmp/grunt-project-proof/project/src\n</cwd>' },
    { role: 'user', content: 'Greet me in one short sentence.' }
  ] }, 'chat');
  expect(projectInstructions(request)).toBe(example + '  Root rule.  \n\n\n  Keep café spacing.  \r\n');
  expect(cliPrompt(request)).toBe('Greet me in one short sentence.');
  expect(projectInstructions(decode({ messages: [{ role: 'user', content: fixture.pi }] }, 'chat'))).toBe('');
});

it.each(HARNESS_NAMES)('recognizes generated readiness prompt for %s as housekeeping', tool => {
  const prompt = harnessReadinessPrompt(tool);
  const request = decode({ messages: [{ role: 'system', content: prompt }, { role: 'user', content: '' }] }, 'chat');
  expect(housekeeping(request)).toBe('Ready');
});
