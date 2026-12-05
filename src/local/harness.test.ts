import { expect, it } from 'vitest';
import { decode } from './api.js';
import { cliPrompt, projectInstructions } from './harness.js';
import fixture from './fixtures/project-instructions.json' with { type: 'json' };

it('extracts the Codex AGENTS.md payload exactly and keeps it out of the prompt', () => {
  const request = decode({ input: [
    { role: 'user', content: [{ type: 'input_text', text: fixture.codex }] },
    { role: 'user', content: [{ type: 'input_text', text: 'Greet me in one short sentence.' }] }
  ] }, 'responses');
  expect(projectInstructions(request)).toBe('  Root rule.  \n\n\n\n\n  Keep café spacing.  \r\n');
  expect(cliPrompt(request)).toBe('Greet me in one short sentence.');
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

it('extracts only AGENTS.md files from the Pi project section in wire order', () => {
  const request = decode({ messages: [
    { role: 'system', content: fixture.pi + '\n\n<cwd>\n/tmp/grunt-project-proof/project/src\n</cwd>' },
    { role: 'user', content: 'Greet me in one short sentence.' }
  ] }, 'chat');
  expect(projectInstructions(request)).toBe('  Root rule.  \n\n\n  Keep café spacing.  \r\n');
  expect(cliPrompt(request)).toBe('Greet me in one short sentence.');
  expect(projectInstructions(decode({ messages: [{ role: 'user', content: fixture.pi }] }, 'chat'))).toBe('');
});
