import { describe, expect, it, vi } from 'vitest';
import { Genie } from '../../genie/src/agent.js';
import { newState } from '../../genie/src/state.js';

describe('Genie without a model provider key', () => {
  it('explains that chat needs a provider and does not connect to MCP', async () => {
    const connect = vi.fn(() => {
      throw new Error('MCP must not be called without a model');
    });
    const genie = new Genie({
      model: undefined,
      connect,
      maxToolCalls: 8,
      maxHistory: 40,
    });
    const events = [];
    for await (const event of genie.turn(newState('user-1', 'session-token'), 'Find vegetarian food')) {
      events.push(event);
    }

    expect(events[0]).toMatchObject({
      type: 'error',
      message: expect.stringContaining('AI chat requires a configured provider API key'),
    });
    expect(events.at(-1)).toEqual({ type: 'done' });
    expect(connect).not.toHaveBeenCalled();
  });
});
