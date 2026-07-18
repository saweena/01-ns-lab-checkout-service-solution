import { withLock } from '../lib/locks';

describe('withLock', () => {
  it('runs same-key calls strictly one after another', async () => {
    const order: string[] = [];
    const slow = withLock('k', async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push('a');
    });
    const fast = withLock('k', async () => {
      order.push('b');
    });
    await Promise.all([slow, fast]);
    expect(order).toEqual(['a', 'b']); // 'b' waited for 'a' despite being faster
  });

  it('lets different keys run independently (no serialization across keys)', async () => {
    const order: string[] = [];
    const a = withLock('ka', async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push('a');
    });
    const b = withLock('kb', async () => {
      order.push('b');
    });
    await Promise.all([a, b]);
    expect(order).toEqual(['b', 'a']); // 'b' did not wait for the slow 'a'
  });

  it('one failure does not poison the queue for the same key', async () => {
    await expect(
      withLock('kf', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    // The next same-key call must still run despite the prior rejection.
    const result = await withLock('kf', async () => 'ok');
    expect(result).toBe('ok');
  });
});
