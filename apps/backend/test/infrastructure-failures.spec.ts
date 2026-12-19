import { jest } from '@jest/globals';
import { faultProxy } from './fixtures/fault-proxy.js';
import { infrastructureServers } from './fixtures/infrastructure-servers.js';
import { validateInfrastructureEnvironment } from '../src/infrastructure/config/infrastructure-config.js';
import { StorageService } from '../src/infrastructure/storage/storage.service.js';
import { EmailService } from '../src/infrastructure/email/email.service.js';

it('bounds storage/SMTP outages and recovers without public objects or false mail delivery', async () => {
  const servers = await infrastructureServers();
  const storageProxy = await faultProxy(servers.storagePort);
  const smtpProxy = await faultProxy(servers.smtpPort);
  const config = validateInfrastructureEnvironment({
    NODE_ENV: 'test',
    INFRA_TIMEOUT_MS: 2_000,
    S3_ENDPOINT: `http://127.0.0.1:${storageProxy.port}`,
    SMTP_PORT: smtpProxy.port,
  });
  const storage = new StorageService(config);
  const email = new EmailService(config);
  const key = storage.createKey('inputs');
  const bytes = Buffer.from('owned synthetic outage fixture');
  const message = { to: 'owned@example.test', subject: 'Recovery', text: 'Synthetic.' };
  // Control backoff deadlines without replacing socket, SMTP or SDK timers.
  let now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  const realNow = () => new Date().getTime();
  try {
    await Promise.all([storage.start(), email.start()]);
    storageProxy.disconnect(true);
    smtpProxy.disconnect(true);
    const started = realNow();
    await expect(
      storage.put(key, bytes, 'application/octet-stream', bytes.length),
    ).rejects.toThrow();
    await expect(email.send(message)).rejects.toThrow('Email delivery failed.');
    expect(realNow() - started).toBeLessThan(10_000);
    expect(servers.objects.size).toBe(0);
    expect(servers.messages).toHaveLength(0);
    storageProxy.disconnect(false);
    smtpProxy.disconnect(false);
    const requestsBeforeRecovery = servers.requests.length;
    now += config.STORAGE_FAILURE_BACKOFF_MS - 1;
    await expect(storage.check()).rejects.toThrow('Storage temporarily unavailable.');
    await expect(storage.put(key, bytes, 'application/octet-stream', bytes.length)).rejects.toThrow(
      'Storage temporarily unavailable.',
    );
    expect(servers.requests).toHaveLength(requestsBeforeRecovery);
    now += 1;
    await Promise.all([storage.check(), email.check()]);
    await storage.put(key, bytes, 'application/octet-stream', bytes.length);
    expect((await storage.head(key)).sizeBytes).toBe(bytes.length);
    await email.send(message);
    expect(servers.messages).toHaveLength(1);
    expect(servers.requests.every((entry) => entry.signed && !entry.acl)).toBe(true);
    storageProxy.disconnect(true);
    await expect(storage.remove(key)).rejects.toThrow();
    expect(servers.objects.size).toBe(1);
    storageProxy.disconnect(false);
    const requestsBeforeDeleteRecovery = servers.requests.length;
    now += config.STORAGE_FAILURE_BACKOFF_MS - 1;
    await expect(storage.remove(key)).rejects.toThrow('Storage temporarily unavailable.');
    expect(servers.requests).toHaveLength(requestsBeforeDeleteRecovery);
    now += 1;
    await storage.remove(key);
    await storage.remove(key);
    expect(servers.objects.size).toBe(0);
  } finally {
    clock.mockRestore();
    storage.stop();
    email.stop();
    await Promise.all([storageProxy.close(), smtpProxy.close()]);
    await servers.close();
  }
}, 30_000);
