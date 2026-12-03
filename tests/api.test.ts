import { test, before, after } from 'node:test';import assert from 'node:assert/strict';
import request from 'supertest';import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../server/app.ts';import { emptyLedger, type Ledger } from '../src/model.ts';
const origin = 'http://localhost:4317';
let mongo:MongoMemoryServer;let service:Awaited<ReturnType<typeof createApp>>;
before(async()=>{mongo=await MongoMemoryServer.create({instance:{dbName:'cointrack-test'},binary:{downloadDir:'/tmp/cointrack-mongodb-binaries'}});service=await createApp({uri:mongo.getUri(),dbName:'cointrack-test',origin})},{timeout:180000});
after(async()=>{await service?.close();await mongo?.stop()});
const auth={email:'first@example.test',password:'very-private-test-password',name:'First owner'};
async function registered(email:string){const agent=request.agent(service.app);const r=await agent.post('/api/auth/register').set('Origin',origin).send({...auth,email});assert.equal(r.status,201);return agent}
test('health checks database and unauthenticated ledger is inaccessible',async()=>{const health=await request(service.app).get('/api/health');assert.equal(health.status,200);assert.equal(health.body.configured,true);assert.ok(health.headers['ratelimit']);assert.equal((await request(service.app).get('/api/ledger')).status,401)});
test('registration creates an empty private ledger, hashed password and opaque session cookie',async()=>{const agent=request.agent(service.app);const result=await agent.post('/api/auth/register').set('Origin',origin).send(auth);assert.equal(result.status,201);assert.ok(result.headers['set-cookie'][0].includes('HttpOnly'));assert.ok(result.headers['set-cookie'][0].includes('SameSite=Lax'));assert.equal(result.body.user.email,auth.email);assert.equal(result.body.user.hash,undefined);const r=await agent.get('/api/ledger');assert.equal(r.status,200);assert.deepEqual(r.body.data.transactions,[]);assert.equal(r.body.revision,0);assert.equal(r.body.data.preferences.name,'First owner');assert.equal((await agent.post('/api/auth/register').set('Origin',origin).send(auth)).status,409)});
test('persisted data is scoped to the session user and survives new login',async()=>{const one=await registered('isolation-one@example.test');const two=await registered('isolation-two@example.test');const data=emptyLedger('One only');data.accounts=[{id:'private-a',name:'Private wallet',type:'Cash',detail:'',openingBalance:0,color:'#123456',primary:true,archived:false}];data.transactions=[{id:'private-t',type:'expense',merchant:'Private coffee',amount:42000,category:'food',accountId:'private-a',date:'2026-10-01',note:''}];assert.equal((await one.put('/api/ledger').set('Origin',origin).send({revision:0,data})).status,200);const other=await two.get('/api/ledger');assert.equal(other.body.data.accounts.length,0);assert.equal(other.body.data.transactions.length,0);const login=request.agent(service.app);assert.equal((await login.post('/api/auth/login').set('Origin',origin).send({...auth,email:'isolation-one@example.test'})).status,200);const loaded=await login.get('/api/ledger');assert.equal(loaded.body.data.transactions[0].merchant,'Private coffee');assert.equal(loaded.body.revision,1)});
test('stale revisions are rejected without overwriting current state',async()=>{const agent=await registered('revision@example.test');const data=emptyLedger('Revision owner');assert.equal((await agent.put('/api/ledger').set('Origin',origin).send({revision:0,data})).status,200);assert.equal((await agent.put('/api/ledger').set('Origin',origin).send({revision:0,data:{...data,preferences:{...data.preferences,name:'Stale overwrite'}}})).status,409);const r=await agent.get('/api/ledger');assert.equal(r.body.data.preferences.name,'Revision owner');assert.equal(r.body.revision,1)});
test('invalid money and references never persist',async()=>{const agent=await registered('validation@example.test');const data=emptyLedger();data.transactions=[{id:'bad',type:'expense',amount:1.2,merchant:'Invalid',category:'food',accountId:'missing',date:'2026-02-30',note:''}];assert.equal((await agent.put('/api/ledger').set('Origin',origin).send({revision:0,data})).status,400);assert.equal((await agent.get('/api/ledger')).body.revision,0)});
test('cookie-authenticated writes enforce origin, JSON and session revocation', async () => {
  const agent = await registered('csrf@example.test');
  assert.equal((await agent.put('/api/ledger').set('Origin','https://other.example.test')
    .send({revision:0,data:emptyLedger()})).status, 403);
  assert.equal((await agent.post('/api/auth/logout').send({})).status, 403);
  assert.equal((await agent.post('/api/auth/logout').set('Origin',origin)
    .set('Sec-Fetch-Site','same-site').send({})).status, 403);
  assert.equal((await agent.post('/api/auth/logout').set('Origin',origin)
    .type('text/plain').send('{}')).status, 415);
  assert.equal((await agent.get('/api/auth/me')).status, 200);
  assert.equal((await agent.post('/api/auth/logout').set('Origin',origin)
    .set('Sec-Fetch-Site','same-origin').send({})).status, 200);
  assert.equal((await agent.get('/api/ledger')).status, 401);
  assert.equal((await request(service.app).post('/api/auth/login').set('Origin',origin)
    .send({email:'csrf@example.test',password:'incorrect-long-password'})).status, 401);
});

test('validated query fields reject wrong scalar types and leave the ledger unchanged', async () => {
  const rejected = await request(service.app).post('/api/auth/login').set('Origin', origin)
    .send({email:42,password:auth.password});
  assert.equal(rejected.status, 400);

  const agent = await registered('query-types@example.test');
  const update = await agent.put('/api/ledger').set('Origin', origin)
    .send({revision:'0',data:emptyLedger()});
  assert.equal(update.status, 400);
  assert.equal((await agent.get('/api/ledger')).body.revision, 0);
});


test('only the nearest forwarded client is trusted behind an opted-in loopback proxy', async () => {
  const proxyService = await createApp({
    uri:mongo.getUri(),dbName:'cointrack-test',origin,trustLoopbackProxy:true,
  });
  try {
    const health = async (forwardedFor:string) => {
      const response = await request(proxyService.app).get('/api/health')
        .set('X-Forwarded-For', forwardedFor);
      assert.equal(response.status, 200);
      return Number(/; r=(\d+)/.exec(response.headers.ratelimit)?.[1]);
    };
    const firstClient = '192.0.2.10';
    assert.equal(await health('198.51.100.1, ' + firstClient), 299);
    assert.equal(await health('198.51.100.2, ' + firstClient), 298);
    assert.equal(await health('198.51.100.2, 192.0.2.11'), 299);
  } finally {
    await proxyService.close();
  }
});
