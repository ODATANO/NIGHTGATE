// `profileCurrentThread` drives the in-thread V8 profiler and reports heap +
// GC figures for the window; the admin action and the worker RPC both rely
// on its shape. A short busy window on the test thread proves the plumbing.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { profileCurrentThread, profileSeconds, heapFigures, resolveProfileDir, PROFILE_ROOT } from '../../srv/midnight/cpu-profile';

describe('profileCurrentThread', () => {
    it('samples the current thread, attributes busy time, reports heap and gc, writes the raw profile', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-prof-'));
        const busy = setInterval(() => { const end = Date.now() + 40; let x = 0; while (Date.now() < end) x += Math.sqrt(x + 1); void [new Array(20000).fill(x)]; }, 50);
        try {
            const p = await profileCurrentThread(1, { dir, filePrefix: 'test', top: 5 });
            expect(p.seconds).toBe(1);
            expect(p.sampledMs).toBeGreaterThan(800);
            expect(p.idlePercent).toBeLessThan(90);                 // the busy loop shows
            expect(p.topFunctions.length).toBeGreaterThan(0);
            expect(p.topFunctions.length).toBeLessThanOrEqual(5);
            expect(p.heapBefore.limitMb).toBeGreaterThan(0);
            expect(p.heapAfter.usedMb).toBeGreaterThan(0);
            expect(p.heapAfter.rssMb).toBeGreaterThan(0);
            expect(p.gc.count).toBeGreaterThanOrEqual(0);
            expect(typeof p.gc.totalMs).toBe('number');
            expect(p.file && fs.existsSync(p.file)).toBe(true);
            const raw = JSON.parse(fs.readFileSync(p.file!, 'utf8'));
            expect(Array.isArray(raw.nodes) && Array.isArray(raw.samples)).toBe(true);
        } finally {
            clearInterval(busy);
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 20_000);

    it('clamps the window to 1..120 s, 20 when unset', () => {
        expect([0.2, -5, 1, 60, 120, 121, 5000].map(profileSeconds)).toEqual([1, 1, 1, 60, 120, 120, 120]);
        expect([undefined, null, 0, 'soon'].map(profileSeconds)).toEqual([20, 20, 20, 20]);
    });

    it('creates a missing directory for the profile', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-prof-'));
        try {
            const p = await profileCurrentThread(0.2, { dir: path.join(dir, 'x', 'y'), top: 3 });
            expect(p.seconds).toBe(1);
            expect(p.topFunctions.length).toBeLessThanOrEqual(3);
            expect(p.file && fs.existsSync(p.file)).toBe(true);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 20_000);

    it('answers without a file when the directory cannot be written', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-prof-'));
        const notADirectory = path.join(dir, 'file');
        fs.writeFileSync(notADirectory, '');
        try {
            const p = await profileCurrentThread(0.2, { dir: notADirectory });
            expect(p.file).toBeNull();
            expect(p.seconds).toBe(1);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 20_000);

    it('heapFigures are whole megabytes', () => {
        const h = heapFigures();
        for (const v of Object.values(h)) expect(Number.isInteger(v)).toBe(true);
        expect(h.limitMb).toBeGreaterThan(h.usedMb);
    });
});

describe('resolveProfileDir', () => {
    it('keeps profiles inside the profile root', () => {
        expect(resolveProfileDir(undefined)).toBe(PROFILE_ROOT);
        expect(resolveProfileDir('  ')).toBe(PROFILE_ROOT);
        expect(resolveProfileDir('run-1')).toBe(path.join(PROFILE_ROOT, 'run-1'));
        expect(resolveProfileDir('a/b')).toBe(path.join(PROFILE_ROOT, 'a', 'b'));
    });

    it('refuses a folder outside it', () => {
        expect(resolveProfileDir('../escape')).toBeNull();
        expect(resolveProfileDir(os.homedir())).toBeNull();
        expect(resolveProfileDir(path.join(PROFILE_ROOT, '..', 'nightgate-profiles-evil'))).toBeNull();
    });
});
