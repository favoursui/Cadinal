import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const directory = fileURLToPath(new URL('../monitoring/', import.meta.url));
const image = 'prom/prometheus:v3.15.1@sha256:fa3302279710be2f21a8301ec17a8b4f2301fd829bd113839b3b6b02b6f191a2';
for (const args of [['check', 'rules', '/work/alerts.yml'], ['test', 'rules', '/work/alerts.test.yml']]) {
  execFileSync('docker', ['run', '--rm', '--network=none', '--read-only', '--tmpfs=/tmp:rw,noexec,nosuid,size=128m', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--entrypoint=/bin/promtool', '--workdir=/work',
    '--mount', `type=bind,source=${directory},target=/work,readonly`, image, ...args], { stdio: 'inherit', timeout: 120000 });
}
