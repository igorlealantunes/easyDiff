import { expect, test } from 'bun:test';
import { startVoice, useVoice } from '../src/lib/voice';

test('voice input is unavailable outside the desktop app', async () => {
  const textarea = {} as HTMLTextAreaElement;
  await startVoice(textarea);
  expect(useVoice.getState().active).toBeNull();
  expect(useVoice.getState().error).toContain('EasyDiff desktop app');
});
