// Menguji perilaku tanpa mikrofon/perangkat. Tetap lakukan uji APK sungguhan.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const root=path.resolve(__dirname,'..'),files=new Map();
class File{constructor(...p){this.uri=p.join('/')}get exists(){return files.has(this.uri)}get size(){return files.get(this.uri)?.length??0}bytes(){return Promise.resolve(files.get(this.uri))}write(v){files.set(this.uri,new Uint8Array(v))}}
function compile(s){return ts.transpileModule(s,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText}
function load(file,imports,globals={}){const m={exports:{}};vm.runInNewContext(compile(fs.readFileSync(path.join(root,file),'utf8')),{module:m,exports:m.exports,...globals,require(n){if(n in imports)return imports[n];throw Error(n)}});return m.exports}
function evaluate(file,name,ctx){const s=fs.readFileSync(path.join(root,file),'utf8'),ast=ts.createSourceFile(file,s,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let exp;function visit(n){if(ts.isVariableDeclaration(n)&&n.name.getText(ast)===name)exp=n.initializer.getText(ast);ts.forEachChild(n,visit)}visit(ast);assert(exp);vm.runInNewContext(compile('this.result = '+exp),ctx);return ctx.result}
const seg=load('src/services/audioSegments.ts',{'expo-file-system':{File,Paths:{document:'document'}}});
const frame=v=>Uint8Array.from([255,241,80,64,1,31,252,v]),cat=(...p)=>new Uint8Array(Buffer.concat(p.map(x=>Buffer.from(x))));
const one=process.env.CURHAT_AUDIO_FIRST?new Uint8Array(fs.readFileSync(process.env.CURHAT_AUDIO_FIRST)):frame(1);
const two=process.env.CURHAT_AUDIO_SECOND?new Uint8Array(fs.readFileSync(process.env.CURHAT_AUDIO_SECOND)):frame(2);
(async()=>{let checks=0;
const joined=seg.joinAacSegments([one,two]);assert.deepEqual(Buffer.from(joined.bytes),Buffer.from(cat(one,two)));assert(joined.duration>seg.joinAacSegments([one]).duration);checks++;
assert.deepEqual(Buffer.from(seg.joinAacSegments([one,cat(two,two.slice(0,3))]).bytes),Buffer.from(joined.bytes));checks++;
const wrong=frame(3);wrong[2]=76;assert.throws(()=>seg.joinAacSegments([frame(1),wrong]),/Format/);checks++;
files.set('old.aac',one);files.set('tail.aac',two);
const recovered=await seg.combineSavedAudio([{uri:'old.aac',duration:0},{uri:'tail.aac',duration:0}]);assert.deepEqual(Buffer.from(files.get(recovered.uri)),Buffer.from(joined.bytes));assert(files.has('old.aac')&&files.has('tail.aac'));checks++;
await assert.rejects(seg.combineSavedAudio([{uri:'missing.aac',duration:0}]),/tidak ditemukan/);assert(files.has('old.aac'));checks++;
const states={},drafts=[],deleted=[];const ctx={draftReady:true,processingRef:{current:false},submittingRef:{current:false},stoppingRef:{current:false},hasActiveRecording:false,isPaused:false,phaseRef:{current:'finished'},recordingUri:'old.aac',recordedDuration:100000,previousSegmentsRef:{current:[]},recordingOffsetRef:{current:0},latestDurationRef:{current:0},ownerRef:{current:'user-a'},Platform:{OS:'android'},MAX_DURATION_MS:600000,MIN_DURATION_MS:180000,MAX_FILE_SIZE:15000000,AudioModule:{requestRecordingPermissionsAsync:async()=>({granted:true})},resetPlayback:async()=>{},setAudioModeAsync:async()=>{},clearPreview:async()=>{},audioRecorder:{uri:'tail.aac',prepareToRecordAsync:async()=>{},record:async()=>{},getStatus:()=>({canRecord:true,isRecording:true,durationMillis:1700}),stop:async()=>{}},writeDraft:(owner,value)=>drafts.push({owner,...value}),removeAudioFile:uri=>deleted.push(uri),combineSavedAudio:seg.combineSavedAudio,File,focusedRef:{current:true},runPlayer:async action=>{await action({replace(){}});return true},console};
for(const name of ['Loading','Error','HasActiveRecording','IsPaused','RecordingUri','RecordedDuration','FileSize','Waveform'])ctx['set'+name]=value=>{states[name]=value;ctx[name[0].toLowerCase()+name.slice(1)]=value};
const screen='src/app/curhat-audio.tsx';await evaluate(screen,'startRecording',ctx)(true);assert.equal(ctx.recordingOffsetRef.current,100000);assert.equal(drafts.at(-1).segments.length,2);assert.equal(drafts.at(-1).segments[0].uri,'old.aac');assert(!deleted.includes('old.aac'));checks++;
const restart=await seg.combineSavedAudio(drafts.at(-1).segments);assert.deepEqual(Buffer.from(files.get(restart.uri)),Buffer.from(joined.bytes));checks++;
ctx.pauseRecording=async()=>{};const finished=await evaluate(screen,'stopRecording',ctx)(true);assert(finished);assert.deepEqual(Buffer.from(files.get(finished.uri)),Buffer.from(joined.bytes));assert.equal(drafts.at(-1).uri,finished.uri);assert.equal(ctx.recordingOffsetRef.current,0);checks++;
const ready={Platform:{OS:'android'},hasFinishedRecording:true,recordingUri:'old.aac',finalDuration:137000,fileSize:2250000,MAX_DURATION_MS:600000,MAX_FILE_SIZE:15000000};assert.equal(evaluate(screen,'canContinueSaved',ready),true);ready.finalDuration=600000;assert.equal(evaluate(screen,'canContinueSaved',ready),false);checks++;
let response;const api=load('src/services/api.ts',{'@/constants/api':{API_URL:'https://example.invalid'},'expo-file-system':{File},'expo/fetch':{fetch:async()=>response},'./readCache':{cachedRead(){},clearReadCache(){},readOnce:(t,p,loader)=>loader()}},{fetch:async()=>response});
for(const code of ['AI_RATE_LIMIT','AI_BUSY','AI_TIMEOUT','AI_CONNECTION','AI_CONFIGURATION','SAVE_FAILED','AI_INVALID_RESPONSE','SERVER_ERROR']){response={ok:false,status:503,text:async()=>JSON.stringify({code,message:'safe'})};await assert.rejects(api.apiRequest('/api/curhat/text/'),e=>e.code===code)}
assert.match(api.formatCurhatFailure('safe',503,false,'AI_RATE_LIMIT'),/waktu singkat/);assert.match(api.formatCurhatFailure('safe',503,false,'AI_BUSY'),/sibuk/);checks++;
assert.match(api.formatCurhatFailure('fetch failed',undefined,true),/koneksi|Koneksi/);const unknown=api.formatCurhatFailure('safe',503,false);assert.match(unknown,/belum dapat dipastikan/);assert(!/kuota|sibuk/.test(unknown));checks++;
response={ok:false,status:502,text:async()=>'<html>private upstream</html>'};await assert.rejects(api.apiRequest('/api/curhat/text/'),e=>e.status===502&&!e.message.includes('<html>'));checks++;
const hs={},home={useCallback:callback=>callback,requestIdRef:{current:0},openingRef:{current:false},getAccessToken:async()=>'token',draftOwner:async()=>'user',readDraft:()=>null,getProfile:async()=>({data:{username:'Naila'}}),getCurhatHistory:async()=>({success:true,data:{results:[]}}),ApiError:api.ApiError,router:{replace(){throw Error('unexpected redirect')}}};
for(const n of ['Drafts','Username','HistoryLoading','HistoryError','LatestHistory','OpeningHistory','CheckingSession'])home['set'+n]=v=>hs[n]=v;
const loadHome=evaluate('src/app/home.tsx','loadLatestHistory',home);await loadHome();assert.equal(hs.Username,'Naila');home.getProfile=async()=>({data:{username:'Syifa'}});await loadHome();assert.equal(hs.Username,'Syifa');checks++;
home.getProfile=async()=>{throw Error('offline')};await loadHome();assert.equal(hs.Username,'');assert.equal(hs.HistoryError,'');checks++;
let resolveOld;home.getProfile=()=>new Promise(resolve=>resolveOld=resolve);const pending=loadHome();await new Promise(resolve=>setImmediate(resolve));home.getProfile=async()=>({data:{username:'Akun baru'}});await loadHome();resolveOld({data:{username:'Akun lama'}});await pending;assert.equal(hs.Username,'Akun baru');checks++;
// UI kembali dari latar belakang harus mengikuti status recorder yang sebenarnya.
const audioSource=fs.readFileSync(path.join(root,screen),'utf8');
const audioAst=ts.createSourceFile(screen,audioSource,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
let onAppState;function findListener(n){if(ts.isCallExpression(n)&&n.expression.getText(audioAst)==='AppState.addEventListener')onAppState=n.arguments[1].getText(audioAst);ts.forEachChild(n,findListener)}findListener(audioAst);assert(onAppState);
const life={checkLimit(){},audioRecorder:{getStatus:()=>({canRecord:true,isRecording:false})},Platform:{OS:'android'},processingRef:{current:false},submittingRef:{current:false},phaseRef:{current:'recording'},setIsPaused:v=>life.paused=v,stopRecording:async()=>life.stopped=true};
vm.runInNewContext(compile('this.handler = '+onAppState),life);life.handler('active');assert.equal(life.phaseRef.current,'paused');assert.equal(life.paused,true);checks++;
life.audioRecorder.getStatus=()=>({canRecord:false,isRecording:false});life.handler('active');assert.equal(life.stopped,true);checks++;
life.audioRecorder.getStatus=()=>{throw Error('released')};assert.doesNotThrow(()=>life.handler('active'));checks++;
if(process.env.CURHAT_AUDIO_OUTPUT)fs.writeFileSync(process.env.CURHAT_AUDIO_OUTPUT,Buffer.from(joined.bytes));
console.log(`${checks} behavioral checks passed: audio continuity/recovery, error codes, and account greeting.`)
})().catch(e=>{console.error(e);process.exitCode=1});
