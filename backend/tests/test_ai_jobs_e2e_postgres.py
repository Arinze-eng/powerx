"""Optional end-to-end test; configure TEST_AI_JOBS_DATABASE_URL for a disposable database."""
import asyncio, copy, json, os, types, uuid
import httpx, pytest
from fastapi import FastAPI
from app.ai import board_queue, jobs, run_assistant_worker, run_worker, server_compile
from app.ai.worker_role import dedicated_worker
from app.api.routes.compile import CompileResponse
from app.auth.routes import require_auth_enabled, require_user

URL=os.environ.get('TEST_AI_JOBS_DATABASE_URL')

def ws():
 return {'name':'test','board_type':'arduino-uno','active_board_id':'uno','boards_json':json.dumps([{'id':'uno','boardKind':'arduino-uno','x':100,'y':200,'activeFileGroupId':'group-uno','languageMode':'arduino','serialBaudRate':0}]),'components_json':'[]','wires_json':'[]','file_groups':[{'groupId':'group-uno','files':[{'name':'sketch.ino','content':'before'}]}], 'files':[{'name':'sketch.ino','content':'before'}], 'code':'before','libraries_json':'[]'}
def tool(name, id, args):
 return {'id':id,'type':'function','function':{'name':name,'arguments':json.dumps(args)}}

@pytest.mark.parametrize("external_tools", [False, True], ids=["embedded", "dedicated"])
def test_real_postgres_worker_api(monkeypatch, external_tools):
 if not URL:
  pytest.skip('TEST_AI_JOBS_DATABASE_URL is not configured')
 asyncpg=pytest.importorskip('asyncpg')
 async def main():
  schema='test_tracewire_e2e_' + uuid.uuid4().hex
  admin=await asyncpg.connect(URL)
  await admin.execute(f'CREATE SCHEMA "{schema}"')
  pool=None
  worker=None
  board_worker=None
  board_stop=asyncio.Event()
  try:
   pool=await asyncpg.create_pool(URL,min_size=1,max_size=8, server_settings={'search_path':schema})
  except BaseException:
   await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
   await admin.close()
   raise
  try:
   await pool.execute('CREATE TABLE users(id uuid PRIMARY KEY, blocked boolean NOT NULL DEFAULT false, credits bigint NOT NULL DEFAULT 0, powerx_daily_day date, powerx_daily_used int NOT NULL DEFAULT 0)')
   await pool.execute('CREATE TABLE powerx_entitlements(user_id uuid, entitlement text, active boolean, expires_at timestamptz)')
   await pool.execute("CREATE TABLE credit_ledger(id bigserial PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, delta bigint NOT NULL, kind text NOT NULL, reference text NOT NULL UNIQUE, note text NOT NULL DEFAULT '', source text NOT NULL DEFAULT 'paid', created_at timestamptz NOT NULL DEFAULT now())")
   await pool.execute('CREATE TABLE app_settings(key text PRIMARY KEY,value text)')
   await pool.execute("INSERT INTO app_settings VALUES('powerx_free_daily_credits','0')")
   owner=str(uuid.uuid4()); other=str(uuid.uuid4())
   await pool.execute('INSERT INTO users(id,credits) VALUES($1::uuid,20),($2::uuid,20)',owner,other)
   await pool.execute("INSERT INTO powerx_entitlements VALUES($1::uuid,'server_task',true,now()+interval '1 day'),($2::uuid,'server_task',true,now()+interval '1 day')",owner,other)
   async def get_pool(): return pool
   monkeypatch.setattr(jobs,'_pool',get_pool)
   monkeypatch.setattr(jobs.execution_settings.db,'get_pool',get_pool)
   monkeypatch.setattr(jobs.execution_settings,'_schema_ready',False)
   monkeypatch.setattr(jobs.execution_settings,'_schema_lock',asyncio.Lock())
   await jobs.execution_settings.set_execution_location('server')
   monkeypatch.setattr(jobs,'_schema_ready',False)
   monkeypatch.setattr(jobs,'_schema_lock',asyncio.Lock())
   monkeypatch.setattr(jobs,'POLL_SECONDS',0.02)
   monkeypatch.setattr(jobs,'CANCEL_POLL_SECONDS',0.02)
   monkeypatch.delenv('POWERX_AI_BOARD_TOOLS', raising=False)
   monkeypatch.delenv('POWERX_AI_JOB_RUNNER', raising=False)
   if external_tools:
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    monkeypatch.setenv('POWERX_AI_JOB_RUNNER', 'external')
    monkeypatch.setattr(run_assistant_worker, '_validate_config', lambda: None)
    async def leave_test_pool_open(): pass
    monkeypatch.setattr(run_assistant_worker.db, 'close_pool', leave_test_pool_open)
    jobs.start_worker()
    assert jobs._worker is None
    monkeypatch.setattr(board_queue, '_schema_ready', False)
    monkeypatch.setattr(board_queue, '_schema_lock', asyncio.Lock())
    monkeypatch.setattr(board_queue, 'POLL_SECONDS', 0.02)
    await jobs.ensure_schema()
    await board_queue.ensure_schema(pool)
    async def consume():
     marker = dedicated_worker.set(True)
     try:
      async with pool.acquire() as conn:
       assert await conn.fetchval(run_worker._LOCK_SQL)
       await run_worker._consume(pool, board_stop, conn)
     finally:
      dedicated_worker.reset(marker)
    board_worker = asyncio.create_task(consume())
   monkeypatch.setattr(jobs._assistant_limiter,'check',lambda *a: None)
   route=types.SimpleNamespace(key='stub',model_id='stub',reasoning=None,key_id='stub')
   service=types.SimpleNamespace(store=types.SimpleNamespace(get_settings=lambda:{'execution_location':'server'}),check_routes=lambda **kw:[route],pool=types.SimpleNamespace(pick=lambda candidates:route,report_ok=lambda key:None,cooldown=lambda *a:None),http=None)
   monkeypatch.setattr(jobs,'get_service',lambda:service)
   started=asyncio.Event(); release=asyncio.Event(); calls=[]; mode={'value':'build'}
   compiling=asyncio.Event(); finish_compile=asyncio.Event(); builds=[]
   async def compile_on_server(request, user_id):
    assert dedicated_worker.get() is external_tools
    builds.append((request, user_id))
    compiling.set(); await finish_compile.wait()
    return CompileResponse(success=True, stdout='Sketch uses 444 bytes', stderr='')
   monkeypatch.setattr(server_compile, 'compile_for_user', compile_on_server)
   async def provider(key, model, messages, tools, **kwargs):
    calls.append((mode['value'],copy.deepcopy(messages)))
    if mode['value'] in ('build', 'crash_after_tool'):
     n=sum(1 for tag,_ in calls if tag==mode['value'])
     if n==1: msg={'tool_calls':[tool('read_component_skill','skill',{})]}
     elif n==2: msg={'tool_calls':[tool('write_file','file',{'path':'sketch.ino','content':'void setup() {}'})]}
     elif n==3 and mode['value']=='build': msg={'tool_calls':[tool('compile','compile',{})]}
     else:
      started.set(); await release.wait(); msg={'content':'Done'}
    else:
     started.set(); await release.wait(); msg={'content':'Done'}
    return {'choices':[{'message':msg}]}
   monkeypatch.setattr(jobs.ai_client,'chat_completion',provider)
   app=FastAPI(); app.include_router(jobs.router,prefix='/jobs')
   app.dependency_overrides[require_auth_enabled]=lambda:None
   current={'id':owner}; app.dependency_overrides[require_user]=lambda: current
   transport=httpx.ASGITransport(app=app)
   body={'mode':'act','messages':[{'role':'user','content':'write setup'}],'context':{},'workspace':ws(),'request_id':str(uuid.uuid4())}
   def launch_runner():
    target = run_assistant_worker._run(asyncio.Event()) if external_tools else jobs._worker_loop()
    return asyncio.create_task(target)
   worker=launch_runner()
   async with httpx.AsyncClient(transport=transport,base_url='http://test') as c:
    r=await c.post('/jobs',json=body); assert r.status_code==200,r.text
    job_id=r.json()['job_id']; assert r.json()['status']=='queued'
    recovered=await c.get('/jobs/by-request/'+body['request_id'])
    assert recovered.status_code==200 and recovered.json()['job_id']==job_id
    current['id']=other; assert (await c.get('/jobs/by-request/'+body['request_id'])).status_code==404
    current['id']=owner
    retry=await c.post('/jobs',json=body); assert retry.status_code==200 and retry.json()['job_id']==job_id
    changed=copy.deepcopy(body); changed['messages'][0]['content']='different'
    assert (await c.post('/jobs',json=changed)).status_code==409
   # The submit client has closed; the detached worker still writes and compiles.
   await asyncio.wait_for(compiling.wait(),10)
   async with httpx.AsyncClient(transport=transport,base_url='http://test') as c:
    running=(await c.get('/jobs/'+job_id)).json()
    assert running['status']=='running'
    assert running['workspace']['code']=='void setup() {}',running
    assert any(x.get('type')=='tool_result' and x.get('name')=='write_file' and x.get('ok') for x in running['events']),running['events']
    assert any(x.get('tool_call_id')=='file' for x in running['messages'])
    progress=(await c.get('/jobs/'+job_id+'?progress_only=true')).json()
    assert progress['workspace'] is None and progress['messages']==[]
    checkpoint=(await c.get('/jobs/'+job_id+'?checkpoint=true')).json()
    assert checkpoint['workspace_revision']==progress['workspace_revision']
    assert checkpoint['workspace']['code']=='void setup() {}'
    assert checkpoint['status']=='running'
    assert progress['events'][-1]=={'type':'tool_started','name':'compile'}
    await jobs.execution_settings.set_execution_location('browser')
    latest=(await c.get('/jobs/latest?progress_only=true')).json()['job']
    assert latest['job_id']==job_id and latest['status']=='running'
    await jobs.execution_settings.set_execution_location('server')
    current['id']=other; assert (await c.get('/jobs/'+job_id+'?progress_only=true')).status_code==404
    assert (await c.post('/jobs/'+job_id+'/cancel')).status_code==404
    current['id']=owner
    finish_compile.set(); await asyncio.wait_for(started.wait(), 10)
    release.set()
    async def status(jid, wanted):
     for _ in range(500):
      r=await c.get('/jobs/'+jid)
      if r.json()['status']==wanted: return r.json()
      await asyncio.sleep(.02)
     raise AssertionError(r.json())
    done=await status(job_id,'completed'); assert done['workspace']['code']=='void setup() {}'
    assert done['messages'][-1]['content']=='Done'
    done_poll=(await c.get('/jobs/'+job_id+'?progress_only=true')).json()
    assert {k:v for k,v in done_poll.items() if k != 'workspace_revision'}==done
    assert len(progress['workspace_revision'])==32
    assert done_poll['workspace_revision']==progress['workspace_revision']
    assert len(builds)==1 and builds[0][1]==owner
    assert builds[0][0].files[0].content=='void setup() {}'
    assert any(m.get('tool_call_id')=='compile' and '444 bytes' in m['content'] for m in done['messages'])
    assert await pool.fetchval('SELECT credits FROM users WHERE id=$1::uuid',owner)==16
    assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE kind='ai_use' AND user_id=$1::uuid",owner)==4
    again=await c.post('/jobs',json=body); assert again.json()=={'job_id':job_id,'status':'completed'}
    print('PASS: disconnected client, durable progress, real snapshot write and compile dispatch, 4 paid charges, completion, retry and owner isolation')
    # in-flight cancellation returns a refund after cancelling local stub call
    mode['value']='cancel'; started.clear(); release.clear()
    cancel_body=copy.deepcopy(body); cancel_body['request_id']=str(uuid.uuid4())
    r=await c.post('/jobs',json=cancel_body); cancel_id=r.json()['job_id']
    await asyncio.wait_for(started.wait(),10)
    assert (await c.post('/jobs/'+cancel_id+'/cancel')).status_code==200
    result=await status(cancel_id,'cancelled')
    assert await pool.fetchval('SELECT credits FROM users WHERE id=$1::uuid',owner)==16
    assert await pool.fetchval("SELECT count(*) FROM credit_ledger WHERE kind='refund' AND user_id=$1::uuid",owner)==1
    print('PASS: in-flight cancellation, provider task cancellation, refund')
    # Force a process/worker stop during model phase then expire lease and restart.
    mode['value']='crash_after_tool'; started.clear(); release.clear()
    crash_body=copy.deepcopy(body); crash_body['request_id']=str(uuid.uuid4())
    r=await c.post('/jobs',json=crash_body); crash_id=r.json()['job_id']
    await asyncio.wait_for(started.wait(),10)
    worker.cancel(); await asyncio.gather(worker,return_exceptions=True); worker=None
    row=await pool.fetchrow('SELECT status,phase,lease_token FROM powerx_ai_jobs WHERE id=$1',crash_id)
    assert row['status']=='running' and row['phase']=='model'
    old_token=row['lease_token']; prior=len(calls)
    await pool.execute("UPDATE powerx_ai_jobs SET lease_until=now()-interval '1 second' WHERE id=$1",crash_id)
    worker=launch_runner()
    failed=await status(crash_id,'failed')
    row=await pool.fetchrow('SELECT lease_token,phase FROM powerx_ai_jobs WHERE id=$1',crash_id)
    assert row['lease_token']!=old_token and len(calls)==prior and 'uncertain' in failed['error']
    assert failed['workspace']['code']=='void setup() {}'
    assert any(x.get('tool_call_id')=='file' for x in failed['messages'])
    assert await pool.fetchval('SELECT credits FROM users WHERE id=$1::uuid',owner)==13
    with pytest.raises(jobs.LostLease):
     await jobs._save(pool, {'id':crash_id,'lease_token':old_token}, phase='ready')
    print('PASS: worker restart after persisted tool, expired lease reclaim, stale worker fenced, ambiguous model failure without replay, partial snapshot preserved; charge retained')
  finally:
   if worker:
    worker.cancel(); await asyncio.gather(worker,return_exceptions=True)
   if board_worker:
    board_stop.set()
    finish_compile.set()
    await asyncio.wait_for(board_worker, 5)
   await pool.close()
   await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
   await admin.close()
 asyncio.run(main())
