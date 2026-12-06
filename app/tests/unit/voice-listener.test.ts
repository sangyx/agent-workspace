import { afterEach, expect, it, vi } from 'vitest';
import { ContinuousListener } from '../../src/renderer/voice/listener';
import { parseWav } from '../../src/main/stt/local';

afterEach(() => vi.unstubAllGlobals());

it('keeps quiet speech and short tails in manual dictation, including after a chunk reaches its limit', async () => {
  const disconnect = vi.fn();
  const stop = vi.fn();
  const node = {
    connect: vi.fn(),
    disconnect,
    onaudioprocess: null as ((event: unknown) => void) | null,
  };
  class FakeAudioContext {
    sampleRate = 16_000;
    state = 'running';
    destination = {};
    createScriptProcessor() { return node; }
    createMediaStreamSource() { return { connect: vi.fn(), disconnect }; }
    async close() {}
  }
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) },
  });
  const frame = (amplitude: number) =>
    node.onaudioprocess?.({
      inputBuffer: { getChannelData: () => new Float32Array(1024).fill(amplitude) },
      outputBuffer: { getChannelData: () => new Float32Array(1024) },
    });
  const onUtterance = vi.fn();
  const listener = new ContinuousListener({ onUtterance });
  await listener.start(true);
  frame(0.005); // Below the hands-free speech threshold.
  for (let i = 1; i < 469; i++) frame(0);
  expect(onUtterance).toHaveBeenCalledTimes(1);
  frame(0.005); // A single frame after the split is still included when the mic closes.
  listener.stop(true);
  expect(onUtterance).toHaveBeenCalledTimes(2);
  const [first, last] = onUtterance.mock.calls.map(([clip]) => parseWav(clip));
  expect(first.samples.length).toBe(469 * 1024);
  expect(last.samples.length).toBe(1024);
  expect(first.samples[0]).toBeCloseTo(0.005, 4);
  expect(last.samples[0]).toBeCloseTo(0.005, 4);
  expect(stop).toHaveBeenCalledTimes(1);
});
