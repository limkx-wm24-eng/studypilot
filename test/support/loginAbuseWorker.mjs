// Private synthetic worker. Never print identifiers, keys or connection settings.
import { openDb } from '../../src/db.ts';
import { LoginLimits } from '../../src/loginLimits.ts';
import { AuthPolicies } from '../../src/authPolicies.ts';
import { passwords, passwordQueue } from '../../src/passwords.ts';
import { PasswordService } from '../../src/passwords.ts';
import { createApp } from '../../src/app.ts';
import { requireTestDatabaseUrl } from './postgresSafety.ts';
import { basename, dirname, resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = '';
process.env.AUTH_RATE_LIMIT_KEY = '17'.repeat(32);
let db;
try {
  const path = process.env.STUDYPILOT_ABUSE_TEST_PATH;
  if (path) {
    const target = resolve(path), within = relative(resolve(tmpdir()), target);
    assert.ok(within && !within.startsWith('..') && !within.includes(':'));
    assert.match(basename(dirname(target)), /^studypilot-abuse-test-[a-zA-Z0-9]+$/);
    assert.equal(basename(target), 'synthetic.sqlite');
    db = await openDb(target, { databaseUrl: '' });
  } else {
    const schema = process.env.STUDYPILOT_TEST_SCHEMA;
    assert.match(schema ?? '', /^studypilot_test_[a-f0-9]+$/);
    const url = new URL(requireTestDatabaseUrl(process.env.TEST_DATABASE_URL));
    url.searchParams.set('options', `-c search_path=${schema}`);
    db = await openDb(':memory:', { databaseUrl: url.toString() });
  }
  const limits = new LoginLimits(db); await limits.initialize();
  const policies = new AuthPolicies(db); const policyTickets = new Map();
  process.on('message', async message => {
    try {
      if (message.op === 'policy-request') {
        await policies.request([{policy:message.policy,values:message.values}],async()=>{});
        process.send({id:message.id,value:{admitted:true}});return;
      }
      if (message.op === 'policy-begin') {
        const ticket = message.mode === 'work' ? await policies.expensive('192.0.2.1') : message.mode === 'registration' ? await policies.registration('192.0.2.1') : await policies.legacy('synthetic@example.test','192.0.2.1');
        policyTickets.set(ticket.id,ticket);
        if(message.nativePhase==='during'){
          const native=passwords.verifyLogin('synthetic-incorrect-password',undefined);assert.equal(passwordQueue.status.active,1);
          process.send({id:message.id,value:{ticket:ticket.id,nativeActive:true}});await native;return;
        }
        if(message.nativePhase==='after')await passwords.verifyLogin('synthetic-incorrect-password',undefined);
        process.send({id:message.id,value:{ticket:ticket.id}});return;
      }
      if (message.op === 'policy-finish') {
        const ticket = policyTickets.get(message.ticket); if(!ticket)throw new Error();
        process.send({id:message.id,value:await ticket.finish(message.outcome)});return;
      }
      if (message.op === 'serve') {
        class SyntheticFailure extends PasswordService { async verifyLogin() { return false; } }
        const server = createApp(db, { loginLimits: limits, passwords: new SyntheticFailure(), mailer: { enabled: false, async send() {} } }).listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        process.send({ id: message.id, value: { port: server.address().port } });
        return;
      }
      if (message.op === 'identifier') {
        process.send({ id: message.id, value: limits.store.config.identifier('login-pair', ['synthetic@example.test', '192.0.2.1']) });
        return;
      }
      const ticket = await limits.begin(message.email ?? 'synthetic@example.test', message.ip ?? '192.0.2.1');
      if ('retryAfter' in ticket) { process.send({ id: message.id, value: { limited: true, retryAfter: ticket.retryAfter } }); return; }
      if (message.op === 'crash') {
        if (message.phase === 'during') {
          const work = passwords.verifyLogin('synthetic-incorrect-password', undefined);
          assert.equal(passwordQueue.status.active, 1);
          process.send({ id: message.id, value: { reserved: true, phase: 'during', activeHash: true } });
          await work;
        } else {
          if (message.phase === 'after') await passwords.verifyLogin('synthetic-incorrect-password', undefined);
          process.send({ id: message.id, value: { reserved: true, phase: message.phase } });
        }
        await new Promise(() => {});
      } else {
        await ticket.finish(message.outcome ?? 'incorrect');
        process.send({ id: message.id, value: { limited: false } });
      }
    } catch { process.send({ id: message.id, failed: true }); }
  });
  process.send({ ready: true });
} catch { process.send?.({ failed: true }); process.exitCode = 1; process.disconnect?.(); }
