export function claudeHistory(turns: number, lines = 256, valueAtTurn?: (turn: number) => string) {
  const text = Array.from({ length: lines }, (_, n) => `${n + 1}\texport const value${n} = "café";\n`).join('');
  return {
    model: 'fixture', system: 'Review the code.',
    tools: [{ name: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }],
    messages: [
      { role: 'user', content: 'Find the value of value3.' },
      ...Array.from({ length: turns }, (_, i) => [
        { role: 'assistant', content: [{ type: 'tool_use', id: `read_${i}`, name: 'Read', input: { file_path: '/src/file.ts' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: `read_${i}`,
          content: valueAtTurn ? text.replace('value3 = "café"', `value3 = "${valueAtTurn(i)}"`) : text }, { type: 'text', text: 'Continue.' }] }
      ]).flat()
    ]
  };
}
