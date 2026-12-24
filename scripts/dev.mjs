// Runs the game server and the Vite dev server together, without extra dependencies.
import { spawn } from 'node:child_process';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
// A PORT set for the page must not reach the game server: Vite expects that one on 8080.
const env = { ...process.env, PORT: '8080' };
const kids = ['dev:server', 'dev:client'].map((s) => spawn(npm, ['run', s], { stdio: 'inherit', shell: process.platform === 'win32', env }));
const stop = () => kids.forEach((k) => k.kill());
for (const k of kids) k.on('exit', stop);
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
