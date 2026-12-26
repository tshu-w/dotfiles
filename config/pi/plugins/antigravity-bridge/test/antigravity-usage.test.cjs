const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {stripTypeScriptTypes}=require('node:module');
const {protoVarint:varint,protoField:field,protoBlob:blob}=require('./antigravity-helpers.cjs');
const source=stripTypeScriptTypes(fs.readFileSync(path.join(__dirname,'../core/usage.ts'),'utf8'))
  .replace(/import\s+\{([^}]+)\}\s+from\s+"([^"]+)";/g,'const {$1}=require("$2");').replace(/^export /gm,'');
const ID='11111111-1111-4111-8111-111111111111';
const profile='/fixture/antigravity-cli',file=profile+'/conversations/'+ID+'.db';
const error=/^Antigravity turn not verified: /;
const unknown=fn=>assert.throws(fn,e=>error.test(e.message));
function gen(idx,input=2984,cacheRead=0,output=71,options={}){
  const usage=blob(field(2,input),field(3,output),...(options.omitRead?[]:[field(5,cacheRead)]),field(4,options.cacheWrite??0),...(options.extra??[]));
  const chat=blob(options.missingUsage?Buffer.alloc(0):field(4,usage),...(options.context===undefined?[]:[field(9,field(10,options.context))]));
  return {idx,data:blob(field(1,chat),...(options.packed?[field(2,blob(...(options.steps??[1,2]).map(varint))) ]:(options.steps??[1,2]).map(i=>field(2,i))))};
}
function contextMetadata({reason,estimated=100,maximum=256000,reportedTotal=estimated,groups=[estimated],clearBreakdown=false}={}){
  return blob(field(1,estimated),...(reason===undefined?[]:[field(2,reason)]),
    ...(clearBreakdown?[]:[field(3,blob(...groups.map(value=>field(1,field(4,value))),field(2,reportedTotal)))]),field(4,maximum));
}
function tools(options={}){
  const args=options.args??{fixtureVersion:1,toolSummary:'synthetic description'};
  const call=blob(field(1,options.id??'native-call'),field(2,options.name??'mcp_pi_fixture'),field(3,JSON.stringify(args)));
  const other=options.otherArgs?blob(field(1,options.id??'native-call'),field(2,options.name??'mcp_pi_fixture'),field(3,JSON.stringify(options.otherArgs))):call;
  return [
    {idx:1,step_type:15,metadata:Buffer.alloc(0),step_payload:blob(field(1,15),field(20,blob(field(7,call),...(options.duplicateCall?[field(7,call)]:[]))))},
    {idx:2,step_type:132,metadata:blob(field(4,other),...(options.modified?[field(29,other)]:[])),step_payload:blob(field(1,132),field(140,Buffer.alloc(0)))},
  ];
}
function fixture(options={}){
  const state={generations:[],steps:[],ino:7,sidecars:new Map(),opened:0,closed:0,sql:[],...options.state};
  const stat=p=>{
    const side=['-wal','-shm','-journal'].find(s=>p===file+s);
    if(side&&!state.sidecars.has(side)){const e=Error('absent');e.code='ENOENT';throw e;}
    if(![profile,profile+'/conversations',file].includes(p)&&!side)throw Error('unexpected path');
    const overrides=side?state.sidecars.get(side):p===file?options.databaseStat??{}:{};
    return {uid:501,nlink:1,dev:1,ino:p===file?state.ino:2,isFile:()=>p===file||!!side,isDirectory:()=>p!==file&&!side,...overrides};
  };
  class Database {
    constructor(p,flags){assert.equal(p,file);assert.equal(flags.readOnly,true);state.opened++;this.isTransaction=false;}
    exec(sql){state.sql.push(sql);assert.ok(['BEGIN','ROLLBACK','PRAGMA busy_timeout=0'].includes(sql));
      if(options.busy&&sql==='BEGIN')throw Object.assign(Error('database busy'),{errcode:5});
      if(sql==='ROLLBACK'&&state.rollbackFailure){state.rollbackFailure=false;throw Error('synthetic rollback failure');}
      if(sql==='BEGIN')this.isTransaction=true;if(sql==='ROLLBACK')this.isTransaction=false;
    }
    prepare(sql){state.sql.push(sql);return {
      all:(lower)=>{
        if(sql==='SELECT cascade_id FROM trajectory_meta'){options.onSnapshot?.(state);return [{cascade_id:options.wrongSession?'other':ID}];}
        if(sql==='SELECT idx FROM gen_metadata WHERE idx>? ORDER BY idx')return state.generations.filter(r=>r.idx>lower).map(r=>({idx:r.idx}));
        if(sql==='SELECT idx, data FROM gen_metadata WHERE idx>? ORDER BY idx')return state.generations.filter(r=>r.idx>lower);
        if(sql==='SELECT idx FROM steps WHERE idx>? ORDER BY idx')return state.steps.filter(r=>r.idx>lower).map(r=>({idx:r.idx}));
        throw Error('unexpected all');
      },
      get:(idx)=>{
        if(sql==='SELECT MAX(idx) AS idx FROM gen_metadata')return {idx:state.generations.length?Math.max(...state.generations.map(r=>r.idx)):null};
        if(sql==='SELECT MAX(idx) AS idx FROM steps')return {idx:state.steps.length?Math.max(...state.steps.map(r=>r.idx)):null};
        options.onData?.(state);
        if(sql==='SELECT data FROM gen_metadata WHERE idx=?')return state.generations.find(r=>r.idx===idx);
        if(sql==='SELECT status,step_type,metadata,step_payload FROM steps WHERE idx=?')return state.steps.find(r=>r.idx===idx);
        throw Error('unexpected get');
      },
    };}
    close(){state.closed++;if(state.closeFailure){state.closeFailure=false;throw Error('synthetic close failure');}}
  }
  const modules={'node:fs':{lstatSync:stat,realpathSync:p=>options.alias&&p===file?'/aliased':p},'node:path':path.posix,'node:os':{homedir:()=>'/home'},
    'node:child_process':{spawnSync:options.spawnSync},'node:sqlite':{DatabaseSync:Database}};
  const module={exports:{}};
  vm.runInNewContext(source+'\nmodule.exports={createNativeUsageReader};',{module,Buffer,Uint8Array,process:options.windows?{platform:'win32'}:{getuid:()=>501},require:name=>{assert.ok(name in modules);return modules[name];}});
  return {state,make:()=>module.exports.createNativeUsageReader(profile,ID,options.serverName)};
}
function started(options={}){const f=fixture(options),reader=f.make();reader.beginPrompt();return {...f,reader};}
function seed(f,options={}){f.state.generations=[gen(0,2984,0,71,{omitRead:true,...options})];f.state.steps=tools();}

test('real SQLite interface reads owned synthetic WAL data across prompt, tool and completion',async t=>{
  const {DatabaseSync}=require('node:sqlite');
  const {createNativeUsageReader}=await import('../core/usage.ts');
  const root=fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'pi-agy-usage-sqlite-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const ownedProfile=path.join(root,'antigravity-cli'),conversations=path.join(ownedProfile,'conversations');
  fs.mkdirSync(conversations,{recursive:true,mode:0o700});
  const ownedFile=path.join(conversations,ID+'.db'),db=new DatabaseSync(ownedFile);
  try{
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE trajectory_meta(cascade_id TEXT);
      CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);
      CREATE TABLE steps(idx INTEGER PRIMARY KEY,status INTEGER NOT NULL DEFAULT 0,step_type INTEGER,metadata BLOB,step_payload BLOB);`);
    db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(ID);
    const reader=createNativeUsageReader(ownedProfile,ID);
    reader.beginPrompt();
    unknown(()=>reader.readCompletion(3055));
    const first=gen(0,2984,0,71,{omitRead:true,packed:true});
    db.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(first.idx,first.data);
    const insert=db.prepare('INSERT INTO steps(idx,step_type,metadata,step_payload) VALUES (?,?,?,?)');
    for(const step of tools())insert.run(step.idx,step.step_type,step.metadata,step.step_payload);
    assert.ok(fs.existsSync(ownedFile+'-wal'));assert.ok(fs.existsSync(ownedFile+'-shm'));
    const tool=reader.readTool('fixture',{fixtureVersion:1},false);
    assert.equal(tool.generationIndex,0);assert.equal(tool.input,2984);assert.equal(tool.cacheRead,0);assert.equal(tool.totalTokens,3055);
    const last=gen(1,2214,935,10,{steps:[3]});
    db.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(last.idx,last.data);
    const completed=reader.readCompletion(3159);
    assert.equal(completed.input,2214);assert.equal(completed.output,10);assert.equal(completed.cacheRead,935);
    assert.equal(completed.totalTokens,3159);assert.deepEqual(completed.generations.map(row=>row.index),[0,1]);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.equal(reader.readCompletion(3159).totalTokens,3159);
    reader.beginPrompt();unknown(()=>reader.readCompletion(3159));
  }finally{db.close();}
});

test('complete native context witness accepts absent and explicit zero reason',()=>{
  const f=started();seed(f,{context:contextMetadata()});
  assert.equal(f.reader.readTool('fixture',{fixtureVersion:1},false).contextIntegrity.status,'intact');
  f.state.generations.push(gen(1,2214,935,10,{context:contextMetadata({reason:0,estimated:256000})}));
  assert.equal(f.reader.readCompletion(3159).contextIntegrity.status,'intact');
});
test('MAX_TOKEN_LIMIT is explicit truncation at both tool and completion checkpoints',()=>{
  const f=started();seed(f,{context:field(2,2)});
  const tool=f.reader.readTool('fixture',{fixtureVersion:1},false);
  assert.equal(tool.contextIntegrity.status,'truncated');assert.equal(tool.contextIntegrity.reason,'max_token_limit');assert.equal(tool.contextIntegrity.generationIndex,0);
  assert.equal(f.reader.readCompletion(3055).contextIntegrity.status,'truncated');
});
test('a complete native estimate above the Neon budget is over budget rather than truncated',()=>{
  const f=started();seed(f,{context:contextMetadata({estimated:512927,maximum:512000})});
  const integrity=f.reader.readTool('fixture',{fixtureVersion:1},false).contextIntegrity;
  assert.equal(integrity.status,'over_budget');assert.equal(integrity.generationIndex,0);assert.equal(integrity.reason,'estimated_over_max');
  assert.equal(f.reader.readCompletion(3055).contextIntegrity.status,'over_budget');
});
test('missing, placeholder, TTL and unknown-enum context are unknown rather than intact or overflow',()=>{
  for(const context of [undefined,Buffer.alloc(0),field(2,0),contextMetadata({reason:1}),contextMetadata({reason:99})]){
    const f=started();seed(f,{context});
    assert.equal(f.reader.readTool('fixture',{fixtureVersion:1},false).contextIntegrity.status,'unknown');
    assert.equal(f.reader.readCompletion(3055).contextIntegrity.status,'unknown');
  }
});
test('malformed context scalar or inconsistent completeness witness is unknown',()=>{
  for(const context of [
    blob(contextMetadata(),field(2,0),field(2,2)),
    blob(contextMetadata(),field(2,'wrong-wire')),
    Buffer.from([10,255]),
    contextMetadata({estimated:0}),contextMetadata({maximum:0}),contextMetadata({maximum:2147483648}),
    contextMetadata({estimated:512927,maximum:512000,groups:[512926]}),
    contextMetadata({estimated:512927,maximum:512000,clearBreakdown:true}),
    contextMetadata({reportedTotal:99}),contextMetadata({groups:[99]}),
    blob(field(1,100),field(4,256000)),
  ]){
    const f=started();seed(f,{context});
    assert.equal(f.reader.readTool('fixture',{fixtureVersion:1},false).contextIntegrity.status,'unknown');
    assert.equal(f.reader.readCompletion(3055).contextIntegrity.status,'unknown');
  }
});
test('latest intact context cannot erase earlier truncation or unknown within the prompt',()=>{
  for(const [context,status] of [[field(2,2),'truncated'],[undefined,'unknown']]){
    const f=started();seed(f,{context});
    f.state.generations.push(gen(1,2214,935,10,{context:contextMetadata()}));
    const result=f.reader.readCompletion(3159);
    assert.equal(result.contextIntegrity.status,status);
    if(status==='truncated')assert.equal(result.contextIntegrity.generationIndex,0);
  }
});
test('explicit truncation takes precedence over another fresh generation with unknown context',()=>{
  const f=started();seed(f);
  f.state.generations.push(gen(1,2214,935,10,{context:field(2,2)}));
  assert.equal(f.reader.readCompletion(3159).contextIntegrity.status,'truncated');
});
test('context integrity only aggregates generations after this prompt baseline',()=>{
  const f=fixture();f.state.generations=[gen(0,2984,0,71,{context:field(2,2)})];
  const reader=f.make();reader.beginPrompt();
  f.state.generations.push(gen(1,2214,935,10,{context:contextMetadata()}));
  assert.equal(reader.readCompletion(3159).contextIntegrity.status,'intact');
});

function contextCleanupFixture(){
  const f=fixture();
  f.state.generations=[gen(0,77273,0,70,{context:contextMetadata({estimated:88920,maximum:512000,clearBreakdown:true})})];
  f.reader=f.make();f.reader.beginPrompt();
  f.state.generations.push(gen(1,2207,75224,62,{context:contextMetadata({estimated:89068,maximum:512000})}));
  f.state.steps=tools();
  return f;
}
function clearEarlierBreakdown(f,{input=2207,cacheRead=75224,output=62,cacheWrite=0,...context}={}){
  f.state.generations[1]=gen(1,input,cacheRead,output,{cacheWrite,context:contextMetadata({estimated:89068,maximum:512000,clearBreakdown:true,...context})});
  f.state.generations.push(gen(2,2197,75382,26,{context:contextMetadata({estimated:89165,maximum:512000})}));
}
test('validated tool-generation witness survives later removal of only its breakdown',()=>{
  const f=contextCleanupFixture();
  const tool=f.reader.readTool('fixture',{fixtureVersion:1},false);
  assert.equal(tool.generationIndex,1);assert.equal(tool.totalTokens,77493);assert.equal(tool.contextIntegrity.status,'intact');
  clearEarlierBreakdown(f);
  const final=f.reader.readCompletion(77605);
  assert.equal(final.generationIndex,2);assert.equal(final.contextIntegrity.status,'intact');
});
test('sampling preserves the witness of an internal attempt that never handed off a tool',()=>{
  for(const changed of [false,true]){
    const f=started();
    f.state.generations=[gen(0,136961,0,585,{steps:[1,2],context:contextMetadata({estimated:159356,maximum:512000})})];
    f.reader.observeContext();
    f.state.generations[0]=gen(0,136961,0,changed?586:585,{steps:[1,2],context:contextMetadata({estimated:159356,maximum:512000,clearBreakdown:true})});
    f.state.generations.push(gen(1,2674,134912,276,{steps:[3,4],context:contextMetadata({estimated:159976,maximum:512000})}));
    f.state.steps=tools().map(step=>({...step,idx:step.idx+2}));
    const integrity=f.reader.readTool('fixture',{fixtureVersion:1},false).contextIntegrity;
    assert.equal(integrity.status,changed?'unknown':'intact');
    if(changed){assert.equal(integrity.generationIndex,0);assert.equal(integrity.reason,'missing_breakdown');}
  }
});
test('an unreadable new generation does not prevent sampling or invalidating the preceding witness',()=>{
  for(const valid of [true,false]){
    const f=started();
    const old=(context)=>gen(0,136961,0,585,{steps:[1],context:contextMetadata({estimated:512927,maximum:512000,...context})});
    f.state.generations=[old()];
    if(!valid){
      f.state.generations.push(gen(1,2674,134912,276,{steps:[3],context:contextMetadata()}));
      f.reader.observeContext();
    }
    f.state.generations=[old(valid?{}:{reportedTotal:512926}),gen(1,0,0,0,{missingUsage:true})];
    f.reader.observeContext();
    f.state.generations=[old({clearBreakdown:true}),gen(1,2674,134912,276,{steps:[3],context:contextMetadata()})];
    const result=f.reader.readCompletion(137862).contextIntegrity;
    assert.equal(result.status,valid?'over_budget':'unknown');
    assert.equal(result.generationIndex,0);
  }
});
test('a sampled generation that disappears cannot be hidden by a later intact generation',()=>{
  const f=started();
  const old=gen(0,2984,0,71,{steps:[1],context:field(2,2)});
  f.state.generations=[old];f.reader.observeContext();
  const latest=gen(1,2214,935,10,{steps:[3],context:contextMetadata()});
  f.state.generations=[latest];f.reader.observeContext();
  for(const rows of [[latest],[old,latest]]){
    f.state.generations=rows;
    const integrity=f.reader.readCompletion(3159).contextIntegrity;
    assert.equal(integrity.status,'unknown');assert.equal(integrity.generationIndex,0);assert.equal(integrity.reason,'missing_generation');
  }
});
test('earlier missing breakdown without a successfully validated witness stays unknown',()=>{
  const f=contextCleanupFixture();clearEarlierBreakdown(f);
  assert.equal(f.reader.readCompletion(77605).contextIntegrity.status,'unknown');
});
test('a previously witnessed generation disappearing entirely remains unknown',()=>{
  const f=contextCleanupFixture();f.reader.readTool('fixture',{fixtureVersion:1},false);
  clearEarlierBreakdown(f);f.state.generations.splice(1,1);
  assert.equal(f.reader.readCompletion(77605).contextIntegrity.status,'unknown');
});
test('cached witness never replaces missing breakdown of the latest generation',()=>{
  const f=contextCleanupFixture();f.reader.readTool('fixture',{fixtureVersion:1},false);
  clearEarlierBreakdown(f);f.state.generations.pop();
  assert.equal(f.reader.readCompletion(77493).contextIntegrity.status,'unknown');
});
test('explicit MAX_TOKEN_LIMIT overrides a previously complete generation witness',()=>{
  const f=contextCleanupFixture();f.reader.readTool('fixture',{fixtureVersion:1},false);
  clearEarlierBreakdown(f,{reason:2});
  const final=f.reader.readCompletion(77605);
  assert.equal(final.contextIntegrity.status,'truncated');assert.equal(final.contextIntegrity.generationIndex,1);
});
test('changed counters or context scalars cannot reuse the previous complete witness',()=>{
  for(const change of [{input:2208},{cacheRead:75225},{output:63},{cacheWrite:1},{estimated:89069},{maximum:512001}]){
    const f=contextCleanupFixture();f.reader.readTool('fixture',{fixtureVersion:1},false);clearEarlierBreakdown(f,change);
    if(change.cacheWrite)unknown(()=>f.reader.readCompletion(77605));
    else assert.equal(f.reader.readCompletion(77605).contextIntegrity.status,'unknown');
  }
});
test('TTL or malformed present breakdown cannot reuse the previous complete witness',()=>{
  for(const malformed of [false,true]){
    const f=contextCleanupFixture();f.reader.readTool('fixture',{fixtureVersion:1},false);
    clearEarlierBreakdown(f,{reason:malformed?0:1});
    if(malformed)f.state.generations[1]=gen(1,2207,75224,62,{context:blob(contextMetadata({estimated:89068,maximum:512000,clearBreakdown:true}),field(3,Buffer.from([10,255])))});
    assert.equal(f.reader.readCompletion(77605).contextIntegrity.status,'unknown');
  }
});
test('failed transaction cleanup cannot seed a complete generation witness',()=>{
  for(const failure of ['closeFailure','rollbackFailure']){
    const f=contextCleanupFixture();f.state[failure]=true;
    unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
    clearEarlierBreakdown(f);
    assert.equal(f.reader.readCompletion(77605).contextIntegrity.status,'unknown');
  }
});
test('beginPrompt clears generation witnesses from the previous prompt',()=>{
  const f=contextCleanupFixture();f.reader.readTool('fixture',{fixtureVersion:1},false);
  // Reuse indices in the synthetic fixture to make any stale cache observable.
  f.state.generations=f.state.generations.slice(0,1);f.state.steps=[];f.reader.beginPrompt();
  clearEarlierBreakdown(f);
  assert.equal(f.reader.readCompletion(77605).contextIntegrity.status,'unknown');
});

test('native first tool and final generation counters stay distinct from cumulative ACP usage',()=>{
  const f=started();seed(f);
  const tool=f.reader.readTool('fixture',{fixtureVersion:1},false);
  assert.equal(tool.generationIndex,0);assert.equal(tool.input,2984);assert.equal(tool.cacheRead,0);assert.equal(tool.output,71);assert.equal(tool.totalTokens,3055);
  f.state.generations.push(gen(1,2214,935,10,{steps:[3]}));
  const final=f.reader.readCompletion(3159);
  assert.equal(final.generationIndex,1);assert.equal(final.input,2214);assert.equal(final.cacheRead,935);assert.equal(final.totalTokens-final.cacheRead,2224);
  assert.equal(final.generations.length,2);assert.equal(final.generations.reduce((n,g)=>n+g.input,0),5198);assert.equal(final.generations.reduce((n,g)=>n+g.output,0),81);
  assert.equal(f.state.opened,3);assert.equal(f.state.closed,3);
});
test('packed generation step indices bind without decoding unrelated transcript text',()=>{
  const f=started();seed(f,{packed:true});assert.equal(f.reader.readTool('fixture',{fixtureVersion:1},false).generationIndex,0);
});
test('native output already includes thought tokens',()=>{
  const f=started();seed(f,{extra:[field(9,3),field(10,7)]});f.state.generations=[gen(0,10101,1010,10,{extra:[field(9,3),field(10,7)]})];
  assert.equal(f.reader.readTool('fixture',{fixtureVersion:1},false).totalTokens,11121);
});
test('typed nested parameters compare independent of object key order',()=>{
  const f=started();seed(f);f.state.steps=tools({args:{toolSummary:'native',nested:{b:[1,true,null],a:'x'}}});
  assert.equal(f.reader.readTool('fixture',{nested:{a:'x',b:[1,true,null]}},false).generationIndex,0);
  unknown(()=>f.reader.readTool('fixture',{nested:{a:'x',b:['1',true,null]}},false));
});
test('agy 1.5.27 call_mcp_tool records bind by server, tool name and arguments',()=>{
  const wrapped=(ServerName,ToolName)=>({name:'call_mcp_tool',args:{Arguments:{fixtureVersion:1},ServerName,ToolName}});
  for(const srv of ['pi','pi_12345678']){
    const f=started({serverName:srv});seed(f);f.state.steps=tools(wrapped(srv,'fixture'));
    assert.equal(f.reader.readTool('fixture',{fixtureVersion:1},false).generationIndex,0);
    for(const [server,tool] of [[srv==='pi'?'other':'pi','fixture'],[srv,'other']]){
      const g=started({serverName:srv});seed(g);g.state.steps=tools(wrapped(server,tool));
      assert.throws(()=>g.reader.readTool('fixture',{fixtureVersion:1},false),{message:'Antigravity turn not verified: tool call not found in native trajectory'});
    }
  }
});
test('declared toolSummary is retained and must match',()=>{
  const f=started();seed(f);
  assert.equal(f.reader.readTool('fixture',{fixtureVersion:1,toolSummary:'synthetic description'},true).generationIndex,0);
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},true));
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1,toolSummary:'other'},true));
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1,toolSummary:'synthetic description'},false));
});
for(const variant of ['duplicate_call','duplicate_generic','modified','wrong_native_id','different_raw_args','wrong_name','shared_generation'])test('ambiguous or modified tool binding refuses '+variant,()=>{
  const f=started();seed(f);
  if(variant==='duplicate_call')f.state.steps=tools({duplicateCall:true});
  if(variant==='duplicate_generic')f.state.steps.push({...f.state.steps[1],idx:3});
  if(variant==='modified')f.state.steps=tools({modified:true});
  if(variant==='wrong_native_id')f.state.steps[1]=tools({id:'different'})[1];
  if(variant==='different_raw_args')f.state.steps=tools({otherArgs:{fixtureVersion:1,toolSummary:'changed'}});
  if(variant==='wrong_name')f.state.steps=tools({name:'mcp_pi_other'});
  if(variant==='shared_generation')f.state.generations.push(gen(1));
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
});
test('a consumed native call cannot be reused by another callback',()=>{
  const f=started();seed(f);
  assert.equal(f.reader.readTool('fixture',{fixtureVersion:1},false).generationIndex,0);
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
  f.state.steps.push(...tools({id:'new-native-call'}).map(step=>({...step,idx:step.idx+2})));
  f.state.generations=[gen(0,2984,0,71,{steps:[1,2,3,4]})];
  assert.equal(f.reader.readTool('fixture',{fixtureVersion:1},false).generations.length,1);
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
});
test('an extra generic step cannot allocate an already consumed native call again',()=>{
  const f=started();seed(f);
  f.reader.readTool('fixture',{fixtureVersion:1},false);
  f.state.steps.push({...f.state.steps[1],idx:3});
  f.state.generations=[gen(0,2984,0,71,{steps:[1,2,3]})];
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
});
test('a consumed native ID remains unavailable even under a different step pair',()=>{
  const f=started();seed(f);
  f.reader.readTool('fixture',{fixtureVersion:1},false);
  f.state.steps=tools().map(step=>({...step,idx:step.idx+2}));
  f.state.generations=[gen(0,2984,0,71,{steps:[3,4]})];
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
});
test('distinct calls with different arguments in one generation are each consumed once',()=>{
  const f=started();seed(f);
  f.state.steps.push(...tools({id:'second-call',args:{fixtureVersion:2,toolSummary:'native'}}).map(step=>({...step,idx:step.idx+2})));
  f.state.generations=[gen(0,2984,0,71,{steps:[1,2,3,4]})];
  const first=f.reader.readTool('fixture',{fixtureVersion:1},false),second=f.reader.readTool('fixture',{fixtureVersion:2},false);
  assert.equal(first.generationIndex,second.generationIndex);assert.equal(second.generations.length,1);
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:2},false));
});
test('parallel same-argument native calls in one generation are deterministically consumed once each',()=>{
  const f=started();seed(f);
  f.state.steps.push(...tools({id:'second-call'}).map(step=>({...step,idx:step.idx+2})));
  f.state.generations=[gen(0,2984,0,71,{steps:[1,2,3,4]})];
  const first=f.reader.readTool('fixture',{fixtureVersion:1},false);
  const second=f.reader.readTool('fixture',{fixtureVersion:1},false);
  assert.equal(first.generationIndex,0);
  assert.equal(second.generationIndex,0);
  assert.equal(second.generations.length,1);
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
});
test('unconsumed same-argument native calls across different generations remain ambiguous',()=>{
  const f=started();seed(f);
  f.state.steps.push(...tools({id:'second-call'}).map(step=>({...step,idx:step.idx+2})));
  f.state.generations=[gen(0,2984,0,71,{steps:[1,2]}),gen(1,2214,935,10,{steps:[3,4]})];
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
});
test('a rejected earlier-generation call does not block matching the retried latest-generation call',()=>{
  const f=started();
  const rejected=tools({id:'rejected-call',args:{fixtureVersion:1}}).map(step=>step.step_type===132?{...step,status:4}:step);
  const retried=tools({id:'retried-call',args:{fixtureVersion:1,toolSummary:'added on retry'}}).map(step=>({...step,idx:step.idx+2,status:step.step_type===132?6:3}));
  f.state.steps=[...rejected,...retried];
  f.state.generations=[gen(0,2984,0,71,{steps:[1,2]}),gen(1,2214,935,10,{steps:[3,4]})];
  const usage=f.reader.readTool('fixture',{fixtureVersion:1},false);
  assert.equal(usage.generationIndex,1);
  assert.equal(usage.generations.length,2);
});
test('call consumption occurs only after successful transaction cleanup',()=>{
  const f=started();seed(f);f.state.closeFailure=true;
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
  assert.equal(f.reader.readTool('fixture',{fixtureVersion:1},false).generationIndex,0);
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
});
test('empty outer usage placeholder cannot publish zero tool occupancy',()=>{
  const f=started();seed(f);
  f.state.generations[0].data=blob(field(1,field(4,Buffer.alloc(0))),field(2,1),field(2,2));
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
});
test('completion requires unique arithmetic candidate and that candidate must be latest',()=>{
  const f=started();seed(f);f.state.generations.push(gen(1,2214,935,10));
  unknown(()=>f.reader.readCompletion(3055));unknown(()=>f.reader.readCompletion(999));
  f.state.generations[1]=gen(1,2110,935,10);unknown(()=>f.reader.readCompletion(3055));
});
test('a trailing zero-usage generation without steps completes on the preceding generation and keeps its own context',()=>{
  const f=started();seed(f,{context:contextMetadata()});f.reader.readTool('fixture',{fixtureVersion:1},false);
  f.state.generations.push(gen(1,0,0,0,{steps:[],context:contextMetadata()}));
  const done=f.reader.readCompletion(3055);
  assert.equal(done.trailingEmpty,true);assert.equal(done.generationIndex,0);assert.equal(done.contextIntegrity.status,'intact');
  assert.deepEqual(done.generations.map(g=>g.index),[0,1]);
  f.state.generations[1]=gen(1,0,0,0,{steps:[],context:contextMetadata({estimated:512927,maximum:512000})});
  assert.equal(f.reader.readCompletion(3055).contextIntegrity.status,'over_budget');
  f.state.generations[1]=gen(1,0,0,0,{steps:[],context:field(2,2)});
  assert.equal(f.reader.readCompletion(3055).contextIntegrity.status,'truncated');
  f.state.generations[1]=gen(1,0,0,0,{steps:[3],context:contextMetadata()});
  unknown(()=>f.reader.readCompletion(3055));
});
test('prompt baseline excludes old rows and cannot reuse a previous prompt measurement',()=>{
  const f=fixture();f.state.generations=[gen(0)];f.state.steps=tools();const r=f.make();r.beginPrompt();unknown(()=>r.readCompletion(3055));
  f.state.generations.push(gen(1,2214,935,10));assert.equal(r.readCompletion(3159).generations.length,1);
  r.beginPrompt();unknown(()=>r.readCompletion(3159));
});
test('read without successful beginPrompt and empty fresh records are unavailable',()=>{
  const f=fixture(),r=f.make();unknown(()=>r.readCompletion(0));r.beginPrompt();unknown(()=>r.readCompletion(0));
});
for(const variant of ['missing_outer','unsafe_integer','duplicate_scalar','cache_write','malformed'])test('unsafe or missing usage refuses '+variant,()=>{
  const f=started();seed(f);
  if(variant==='missing_outer')f.state.generations=[gen(0,1,0,1,{missingUsage:true})];
  if(variant==='unsafe_integer')f.state.generations=[gen(0,9007199254740992n)];
  if(variant==='duplicate_scalar')f.state.generations=[gen(0,1,0,1,{extra:[field(5,0)]})];
  if(variant==='cache_write')f.state.generations=[gen(0,1,0,1,{cacheWrite:1})];
  if(variant==='malformed')f.state.generations[0].data=Buffer.from([10,255]);
  unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
});
test('long single prompt retains all fresh generations and steps beyond probe limits',()=>{
  const f=started();
  f.state.generations=Array.from({length:33},(_,i)=>gen(i,100+i,0,1,{steps:i===32?[64,65]:[]}));
  f.state.steps=Array.from({length:64},(_,idx)=>({idx,step_type:14,metadata:Buffer.alloc(0),step_payload:Buffer.alloc(0)}));
  f.state.steps.push(...tools().map((step,i)=>({...step,idx:64+i})));
  const tool=f.reader.readTool('fixture',{fixtureVersion:1},false);
  assert.equal(tool.generationIndex,32);assert.equal(tool.generations.length,33);assert.equal(tool.totalTokens,133);
  assert.equal(f.reader.readCompletion(133).generations.length,33);
});
test('fresh latest generation without usage never falls back to an older tool row',()=>{
  const f=started();seed(f);f.state.generations.push(gen(1,1,0,1,{missingUsage:true}));unknown(()=>f.reader.readTool('fixture',{fixtureVersion:1},false));
});
test('Windows checks native ownership of both directories, database and live sidecars on each snapshot',()=>{
  const calls=[];
  const f=fixture({windows:true,databaseStat:{uid:0},spawnSync:(exe,paths)=>{
    assert.equal(exe,'/home/.local/bin/agy-check-owner.exe');
    calls.push([...paths]);return {status:0};
  }});
  const reader=f.make();
  const expected=[profile,profile+'/conversations',file];
  assert.deepEqual(calls,[expected]);
  f.state.sidecars.set('-wal',{});reader.beginPrompt();
  assert.deepEqual(calls.slice(1),Array(3).fill([...expected,file+'-wal']));
});
test('Windows fails closed on a foreign owner, missing helper or timeout',()=>{
  for(const result of [{status:1},{error:Error('ENOENT'),status:null},{status:null}]){
    const f=fixture({windows:true,spawnSync:()=>result});unknown(f.make);assert.equal(f.state.opened,0);
  }
});
for(const variant of ['foreign_uid','hardlink','symlink','alias'])test('database identity admission refuses '+variant,()=>{
  const f=fixture({databaseStat:variant==='foreign_uid'?{uid:0}:variant==='hardlink'?{nlink:2}:variant==='symlink'?{isFile:()=>false}:{},alias:variant==='alias'});
  unknown(f.make);assert.equal(f.state.opened,0);
});
test('database replacement before and inside transaction is rejected',()=>{
  const f=started();seed(f);f.state.ino++;unknown(()=>f.reader.readCompletion(3055));
  const g=fixture({onSnapshot(state){state.ino++;}});unknown(()=>g.make().beginPrompt());assert.equal(g.state.closed,1);
  const h=started({onData(state){state.ino++;}});seed(h);unknown(()=>h.reader.readCompletion(3055));
});
for(const suffix of ['-wal','-shm','-journal'])test('unsafe live sidecar rejected '+suffix,()=>{
  const f=fixture();f.state.sidecars.set(suffix,{nlink:2});unknown(f.make);
});
test('legal sidecar disappearance and replacement do not invalidate a pinned database',()=>{
  const f=fixture({onSnapshot(state){state.sidecars.clear();state.sidecars.set('-shm',{ino:99});}});f.state.sidecars.set('-wal',{ino:1});
  const r=f.make();r.beginPrompt();f.state.generations=[gen(0)];f.state.sidecars.set('-wal',{ino:200});assert.equal(r.readCompletion(3055).totalTokens,3055);
});
test('busy database is attempted once, closed and returned as fixed unknown',()=>{
  const f=fixture({busy:true});const r=f.make();unknown(()=>r.beginPrompt());assert.equal(f.state.opened,1);assert.equal(f.state.closed,1);
});
test('trajectory cascade must match the one owned session',()=>{
  const f=fixture({wrongSession:true});unknown(()=>f.make().beginPrompt());assert.equal(f.state.closed,1);
});
