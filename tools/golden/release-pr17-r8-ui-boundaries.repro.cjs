const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const fs=require('node:fs');const assert=require('node:assert/strict');
const BASE=process.env.BASE||'http://127.0.0.1:3488';
if(!['127.0.0.1','localhost','[::1]'].includes(new URL(BASE).hostname))throw new Error('诊断只允许本机隔离服务');
if(!process.env.REVIEW_WORLD_FILE)throw new Error('须给REVIEW_WORLD_FILE合成world文件');
(async()=>{
 const browser=await chromium.launch({executablePath:'/usr/bin/chromium',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
 const results=[];
 try{
  for(const mode of ['storage','cancel-committed','cancel-network','cancel-ready']){
   const context=await browser.newContext({viewport:{width:390,height:844}});
   if(mode==='storage')await context.addInitScript(()=>{
    const original=Storage.prototype.setItem;
    Storage.prototype.setItem=function(k,v){if(k.startsWith('xchao.import-recovery.'))throw new DOMException('合成配额不足','QuotaExceededError');return original.call(this,k,v)};
   });
   const page=await context.newPage();const label=`审阅恢复边界-${mode}-${Date.now()}`;
   let committed='',cancelled=0;
   await page.goto(BASE+'/saves');await page.getByRole('heading',{name:'导入存档',exact:true}).waitFor();
   await page.route('**/api/saves/import',async route=>{
    const raw=route.request().postData()||'';
    if(raw.startsWith('{')){
     const b=JSON.parse(raw);
     if(b.phase==='commit'&&mode==='cancel-ready')return route.abort('connectionreset');
     if(b.phase==='commit'&&!committed){const res=await route.fetch();const j=await res.json();assert(j.ok);committed=j.data.id;return route.abort('connectionreset')}
     if(b.phase==='cancel'){cancelled++;if(mode==='cancel-network')return route.abort('connectionreset')}
    }
    return route.continue();
   });
   await page.locator('input[type=file]').setInputFiles({name:label+'.json',mimeType:'application/json',buffer:fs.readFileSync(process.env.REVIEW_WORLD_FILE)});
   await page.waitForFunction(()=>{const f=document.querySelector('input[type=file]');const t=document.body.textContent;return f&&!f.disabled&&(t.includes('Failed to fetch')||t.includes('恢复信息'))},{},{timeout:60000});
   if(mode!=='storage'){
    await page.getByRole('button',{name:'放弃',exact:true}).click();
    await page.waitForFunction(()=>{const f=document.querySelector('input[type=file]');return f&&!f.disabled},{},{timeout:30000});
   }
   const list=await(await page.request.get(BASE+'/api/saves')).json();
   const count=list.data.filter(s=>s.name===label).length;
   const text=await page.locator('body').innerText();
   const record=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('xchao.import-recovery.')).map(k=>localStorage.getItem(k)));
   const evidence={mode,count,committed,cancelled,hasReceipt:text.includes('导入完成：'),claimsCancelled:text.includes('已放弃上次未完成'),recoveryRecords:record.length};
   const ok=mode==='cancel-ready'?count===0&&evidence.claimsCancelled&&record.length===0:mode==='storage'?count===0:mode==='cancel-committed'?evidence.hasReceipt&&!evidence.claimsCancelled:record.length===1&&!evidence.claimsCancelled;
   results.push({...evidence,ok});await context.close();
  }
  console.log(JSON.stringify(results,null,2));assert(results.every(r=>r.ok),'恢复记录写入失败或取消未确认时，不能静默继续/清除记录/误报取消');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
