// Runs a command with a 12 GB Node heap. NODE_OPTIONS must be set before Node starts, so the command runs as a child.
import { spawn } from 'node:child_process';

export function runWithHeap(tag, command, args = []) {
    const HEAP_MB = process.env.NIGHTGATE_HEAP_MB || '12288';
    const existing = process.env.NODE_OPTIONS ? process.env.NODE_OPTIONS + ' ' : '';
    process.env.NODE_OPTIONS = `${existing}--max-old-space-size=${HEAP_MB}`;

    console.log(`[${tag}] NODE_OPTIONS = ${process.env.NODE_OPTIONS}`);
    console.log(`[${tag}] spawning: ${[command, ...args].join(' ')}`);

    const child = spawn(command, args, { stdio: 'inherit', shell: true, env: process.env });
    child.on('exit', code => process.exit(code ?? 0));
    process.on('SIGINT', () => child.kill('SIGINT'));
    process.on('SIGTERM', () => child.kill('SIGTERM'));
}
