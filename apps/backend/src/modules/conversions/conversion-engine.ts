import { Injectable } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, dirname, join } from 'node:path';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import type { SourceFormat, TargetFormat } from './conversion-policy.js';
import { DEMO_MODE, supportsDemoDirection } from './conversion-policy.js';
import { isDocumentSource } from './document-input.js';
import { PRIVATE_DEMO, TRUSTED_SAMPLES } from './private-demo.js';
import { verifyTrustedSample } from './trusted-samples.js';
import { logBootstrapStage } from '../../infrastructure/bootstrap-stage.js';

export class EngineFailure extends Error {}
export class AnimatedImageFailure extends EngineFailure {}
export const ENGINE_TIMEOUT_MS = 60_000;
export const MAX_RESULT_BYTES = 40_000_000;
const privateLimits = [
  '--as=2147483648',
  '--cpu=50',
  '--fsize=40000000',
  '--nofile=128',
  '--core=0',
];

export function sandboxArguments(input: string, source: SourceFormat, target: TargetFormat) {
  return [
    '--as=2147483648',
    '--cpu=50',
    '--fsize=40000000',
    '--nofile=128',
    '--core=0',
    '/usr/bin/bwrap',
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
    '--clearenv',
    '--setenv',
    'FLUX_DEMO_MODE',
    String(DEMO_MODE),
    '--setenv',
    'PATH',
    '/usr/bin:/bin',
    '--setenv',
    'HOME',
    '/work',
    '--setenv',
    'TMPDIR',
    '/work/tmp',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--ro-bind',
    '/lib',
    '/lib',
    '--ro-bind-try',
    '/lib64',
    '/lib64',
    '--ro-bind-try',
    '/etc/fonts',
    '/etc/fonts',
    '--ro-bind',
    '/etc/ld.so.cache',
    '/etc/ld.so.cache',
    '--ro-bind-try',
    '/etc/libreoffice',
    '/etc/libreoffice',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--size',
    '134217728',
    '--tmpfs',
    '/work',
    '--symlink',
    '/work/tmp',
    '/tmp',
    '--ro-bind',
    resolve('../../node_modules'),
    '/app/node_modules',
    '--ro-bind',
    fileURLToPath(new URL('./engine-process.js', import.meta.url)),
    '/app/engine-process.js',
    '--ro-bind',
    fileURLToPath(new URL('./conversion-policy.js', import.meta.url)),
    '/app/conversion-policy.js',
    ...['image-input.js', 'svg-validation.js', 'document-input.js', 'docx-validation.js'].flatMap(
      (name) => ['--ro-bind', fileURLToPath(new URL(`./${name}`, import.meta.url)), `/app/${name}`],
    ),
    '--ro-bind',
    input,
    isDocumentSource(source) ? `/input.${source}` : '/input',
    '--remount-ro',
    '/dev',
    '--remount-ro',
    '/proc',
    '--remount-ro',
    '/',
    '--chdir',
    '/work',
    '/usr/local/bin/node',
    '--jitless',
    '--max-old-space-size=128',
    '/app/engine-process.js',
    source,
    target,
  ];
}

@Injectable()
export class ConversionEngine {
  private readonly active = new Set<() => void>();
  private stopping = false;
  beforeApplicationShutdown() {
    this.stopping = true;
    for (const kill of this.active) kill();
  }
  async convert(input: string, source: SourceFormat, target: TargetFormat): Promise<Buffer> {
    if (DEMO_MODE && !supportsDemoDirection(source, target))
      throw new EngineFailure('Unsupported demo direction.');
    if (TRUSTED_SAMPLES) verifyTrustedSample(await readFile(input), source, target);
    if (PRIVATE_DEMO || TRUSTED_SAMPLES) {
      const directory = await mkdtemp(join(dirname(input), 'private-demo-'));
      try {
        return await this.run(
          [
            ...privateLimits,
            process.execPath,
            '--jitless',
            '--max-old-space-size=128',
            fileURLToPath(new URL('./engine-process.js', import.meta.url)),
            source,
            target,
          ],
          {
            FLUX_DEMO_MODE: 'true',
            FLUX_PRIVATE_DEMO_INPUT: resolve(input),
            FLUX_PRIVATE_DEMO_WORKDIR: directory,
          },
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    return this.run(sandboxArguments(input, source, target));
  }
  async validateImage(input: string, source: SourceFormat): Promise<void> {
    const args = sandboxArguments(input, source, 'png');
    args.push('--validate-only');
    const result = (await this.run(args)).toString();
    if (result === 'animated') throw new AnimatedImageFailure('Animated image.');
    if (result !== 'valid') throw new EngineFailure('Invalid image.');
  }
  async check() {
    if (PRIVATE_DEMO || TRUSTED_SAMPLES) {
      if (
        (
          await this.run(
            [
              ...privateLimits,
              process.execPath,
              '--jitless',
              '--max-old-space-size=128',
              '-e',
              TRUSTED_SAMPLES
                ? "require('node:fs').writeSync(2,'FLUX_ENGINE_NODE_READY\\n');import('sharp').then(()=>{require('node:fs').writeSync(2,'FLUX_ENGINE_SHARP_READY\\n');process.stdout.write('ready')}).catch(()=>process.exit(1))"
                : "import('sharp').then(()=>process.stdout.write('ready')).catch(()=>process.exit(1))",
            ],
            { FLUX_DEMO_MODE: 'true' },
            TRUSTED_SAMPLES,
          )
        ).toString() !== 'ready'
      ) {
        if (TRUSTED_SAMPLES) logBootstrapStage('conversion.engine.ready-output', false);
        throw new Error('Private demo engine unavailable.');
      }
      if (TRUSTED_SAMPLES) logBootstrapStage('conversion.engine.ready-output', true);
      return;
    }
    const args = sandboxArguments('/dev/null', 'jpg', 'png');
    args.splice(
      -3,
      3,
      '-e',
      "const fs=require('node:fs');fs.accessSync('/usr/lib/libreoffice/program/soffice.bin',1);for(const name of ['writer','calc','impress'])fs.accessSync('/etc/libreoffice/registry/'+name+'.xcd');require('node:module').createRequire('/app/engine-process.js')('sharp');process.stdout.write('ready')",
    );
    if ((await this.run(args)).toString() !== 'ready') throw new Error('Sandbox unavailable.');
  }
  private async run(
    args: string[],
    env: NodeJS.ProcessEnv = {},
    diagnoseStartup = false,
  ): Promise<Buffer> {
    if (this.stopping) throw new Error('Worker stopping.');
    if (diagnoseStartup)
      logBootstrapStage('conversion.engine.platform', process.platform === 'linux');
    if (process.platform !== 'linux') throw new Error('Linux conversion sandbox required.');
    // RLIMIT_NPROC counts a host UID across containers and breaks independent replicas.
    // Explicit non-sandbox modes accept an unlimited PID budget for trusted fixtures only.
    // CPU/memory limits and deadlines do not prevent process/thread exhaustion.
    const limits = Promise.all(
      ['pids.max', 'memory.max', 'cpu.max'].map((name) =>
        readFile(`/sys/fs/cgroup/${name}`, 'utf8'),
      ),
    );
    let values: string[];
    try {
      values = await limits;
    } catch (error) {
      if (diagnoseStartup) logBootstrapStage('conversion.engine.cgroup-read', false);
      throw error;
    }
    if (diagnoseStartup) logBootstrapStage('conversion.engine.cgroup-read', true);
    const [processLimit, memoryLimit, cpuLimit] = values;
    const [quota, period] = cpuLimit!.trim().split(/\s+/).map(Number);
    const invalidPids =
      !((PRIVATE_DEMO || TRUSTED_SAMPLES) && processLimit!.trim() === 'max') &&
      (!Number.isFinite(Number(processLimit)) || Number(processLimit) > 128);
    const invalidMemory =
      !Number.isFinite(Number(memoryLimit)) || Number(memoryLimit) > 1_073_741_824;
    const invalidCpu = !quota || !period || quota / period > 1;
    if (diagnoseStartup) {
      logBootstrapStage('conversion.engine.pid-budget', !invalidPids);
      logBootstrapStage('conversion.engine.memory-budget', !invalidMemory);
      logBootstrapStage('conversion.engine.cpu-budget', !invalidCpu);
    }
    if (invalidPids || invalidMemory || invalidCpu)
      throw new Error('Bounded worker cgroup required.');
    return new Promise((resolveResult, reject) => {
      const child = (() => {
        try {
          return spawn('/usr/bin/prlimit', args, {
            env,
            detached: true,
            stdio: ['ignore', 'pipe', diagnoseStartup ? 'pipe' : 'ignore'],
          });
        } catch (error) {
          if (diagnoseStartup) logBootstrapStage('conversion.engine.spawn', false);
          throw error;
        }
      })();
      // Capture a bounded startup-only prefix in memory; never emit raw stderr.
      let diagnostics = Buffer.alloc(0);
      if (diagnoseStartup) {
        child.once('spawn', () => logBootstrapStage('conversion.engine.spawn', true));
        child.stderr?.on('data', (chunk: Buffer) => {
          if (diagnostics.length < 4096)
            diagnostics = Buffer.concat([
              diagnostics,
              chunk.subarray(0, 4096 - diagnostics.length),
            ]);
        });
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let exceeded = false;
      const kill = () => {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            /* Already exited. */
          }
        }
      };
      const timer = setTimeout(() => {
        if (diagnoseStartup) logBootstrapStage('conversion.engine.timeout', false);
        exceeded = true;
        kill();
      }, ENGINE_TIMEOUT_MS);
      this.active.add(kill);
      child.stdout!.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESULT_BYTES) {
          if (diagnoseStartup && !exceeded)
            logBootstrapStage('conversion.engine.output-limit', false);
          exceeded = true;
          kill();
        } else chunks.push(chunk);
      });
      child.once('error', () => {
        if (diagnoseStartup) logBootstrapStage('conversion.engine.spawn', false);
        clearTimeout(timer);
        this.active.delete(kill);
        reject(new Error('Sandbox unavailable.'));
      });
      child.once('close', (code) => {
        if (diagnoseStartup) {
          const text = diagnostics.toString('utf8');
          // Recognize only fixed utility failure categories, without logging its text.
          if (/prlimit: failed to set\b/.test(text))
            logBootstrapStage('conversion.engine.resource-limits', false);
          if (/prlimit: failed to execute\b/.test(text))
            logBootstrapStage('conversion.engine.node-exec', false);
          const nodeStarted = text.split('\n').includes('FLUX_ENGINE_NODE_READY');
          logBootstrapStage('conversion.engine.node-start', nodeStarted);
          if (nodeStarted)
            logBootstrapStage(
              'conversion.engine.sharp-import',
              text.split('\n').includes('FLUX_ENGINE_SHARP_READY'),
            );
          logBootstrapStage('conversion.engine.child-exit', code === 0 && !exceeded && size > 0);
        }
        clearTimeout(timer);
        this.active.delete(kill);
        if (this.stopping) reject(new Error('Worker stopping.'));
        else if (code !== 0 || exceeded || !size)
          reject(new EngineFailure('Conversion engine failed.'));
        else resolveResult(Buffer.concat(chunks));
      });
    });
  }
}
