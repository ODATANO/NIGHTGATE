import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readNodeHead, startNodeHeadWatch, stopNodeHeadWatch } from '../../srv/crawler/node-head-watch';

const header = (height: number) => ({ parentHash: '0x00', number: `0x${height.toString(16)}`, stateRoot: '0x00', extrinsicsRoot: '0x00', digest: { logs: [] } });

function fakeNode() {
    return {
        isConnected: vi.fn(() => true),
        getFinalizedHead: vi.fn(async () => '0xaa'),
        getHeader: vi.fn(async () => header(100))
    };
}

describe('node head watch', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    });

    afterEach(() => {
        stopNodeHeadWatch();
        vi.useRealTimers();
    });

    it('has no reading while no watch runs', () => {
        expect(readNodeHead()).toBeNull();
    });

    it('asks at once and records height and time of the first answer', async () => {
        const node = fakeNode();
        const startedAt = Date.now();
        startNodeHeadWatch(node);
        expect(readNodeHead()).toEqual({ startedAt, askedAt: null, height: null, movedAt: null });
        await vi.advanceTimersByTimeAsync(0);
        expect(readNodeHead()).toEqual({ startedAt, askedAt: startedAt, height: 100, movedAt: startedAt });
    });

    it('keeps the time of the last change while the head stays, and asks for no header again', async () => {
        const node = fakeNode();
        const startedAt = Date.now();
        startNodeHeadWatch(node);
        await vi.advanceTimersByTimeAsync(45_000);
        expect(node.getFinalizedHead).toHaveBeenCalledTimes(4);
        expect(node.getHeader).toHaveBeenCalledTimes(1);
        expect(readNodeHead()).toEqual({ startedAt, askedAt: startedAt + 45_000, height: 100, movedAt: startedAt });
    });

    it('records a new head with its height and the time it was seen', async () => {
        const node = fakeNode();
        const startedAt = Date.now();
        startNodeHeadWatch(node);
        await vi.advanceTimersByTimeAsync(0);
        node.getFinalizedHead.mockResolvedValue('0xbb');
        node.getHeader.mockResolvedValue(header(103));
        await vi.advanceTimersByTimeAsync(15_000);
        expect(readNodeHead()).toEqual({ startedAt, askedAt: startedAt + 15_000, height: 103, movedAt: startedAt + 15_000 });
    });

    it('leaves the reading as it was when the node is not connected or does not answer', async () => {
        const node = fakeNode();
        const startedAt = Date.now();
        startNodeHeadWatch(node);
        await vi.advanceTimersByTimeAsync(0);
        const answered = readNodeHead();

        node.isConnected.mockReturnValue(false);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(node.getFinalizedHead).toHaveBeenCalledTimes(1);
        expect(readNodeHead()).toEqual(answered);

        node.isConnected.mockReturnValue(true);
        node.getFinalizedHead.mockRejectedValue(new Error('RPC timeout: chain_getFinalizedHead (30000ms)'));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(readNodeHead()).toEqual({ startedAt, askedAt: startedAt, height: 100, movedAt: startedAt });
    });

    it('gives up on a call after ten seconds and asks again on the next round', async () => {
        const node = fakeNode();
        node.getFinalizedHead.mockReturnValueOnce(new Promise<string>(() => undefined));
        const startedAt = Date.now();
        startNodeHeadWatch(node);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(readNodeHead()?.askedAt).toBe(startedAt + 15_000);
        expect(node.getFinalizedHead).toHaveBeenCalledTimes(2);
    });

    it('retries the header of a new head that could not be read', async () => {
        const node = fakeNode();
        node.getHeader.mockRejectedValueOnce(new Error('Connection closed'));
        startNodeHeadWatch(node);
        await vi.advanceTimersByTimeAsync(0);
        expect(readNodeHead()?.height).toBeNull();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(readNodeHead()?.height).toBe(100);
    });

    it('stops asking after a stop and starts over on the next start', async () => {
        const node = fakeNode();
        startNodeHeadWatch(node);
        await vi.advanceTimersByTimeAsync(0);
        stopNodeHeadWatch();
        expect(readNodeHead()).toBeNull();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(node.getFinalizedHead).toHaveBeenCalledTimes(1);

        const restartedAt = Date.now();
        startNodeHeadWatch(node);
        expect(readNodeHead()).toEqual({ startedAt: restartedAt, askedAt: null, height: null, movedAt: null });
    });
});
