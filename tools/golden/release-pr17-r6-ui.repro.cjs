const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BASE = process.env.BASE || 'http://127.0.0.1:3486';
if (!['127.0.0.1','localhost','[::1]'].includes(new URL(BASE).hostname)) throw new Error('诊断只允许本机隔离站点');
if (!process.env.REVIEW_WORLD_FILE) throw new Error('须给 REVIEW_WORLD_FILE：合成引擎初始化的 world.json');
const out = fs.mkdtempSync(path.join(os.tmpdir(),'xchao-r6-ui-'));
const label = `审阅重试丢响应-${Date.now()}`;
// 只对一个已完成的commit丢弃浏览器响应，服务端不模拟、不跳过；随后由真实页面重试。


(async () => {
  const browser = await chromium.launch({executablePath:'/usr/bin/chromium',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    const errors = []; page.on('pageerror',e=>errors.push(e.message));
    await page.goto(BASE + '/saves');
    await page.getByRole('heading',{name:'导入存档',exact:true}).waitFor();
    await page.locator('input[type=file]').waitFor();
    const batchIds = [];
    let lost = false, firstSavedId = '';
    await page.route('**/api/saves/import', async route => {
      const request = route.request();
      const raw = request.postData() ?? '';
      if (raw.startsWith('{')) {
        const body = JSON.parse(raw);
        if (body.phase === 'begin') {
          const res = await route.fetch();
          const result = await res.json(); batchIds.push(result.data.importId);
          return route.fulfill({response:res});
        }
        if (body.phase === 'commit' && !lost) {
          lost = true;
          const res = await route.fetch();
          const result = await res.json();
          assert.equal(result.ok,true); firstSavedId = result.data.id;
          return route.abort('connectionreset');
        }
      }
      return route.continue();
    });
    const file = {name:label + '.json',mimeType:'application/json',buffer:fs.readFileSync(process.env.REVIEW_WORLD_FILE)};
    await page.locator('input[type=file]').setInputFiles(file);
    await page.waitForFunction(() => {
      const input=document.querySelector('input[type=file]');
      return input && !input.disabled && document.body.textContent.includes('Failed to fetch');
    },{},{timeout:60000});
    const first = await (await page.request.get(BASE + '/api/saves')).json();
    assert(first.data.some(s=>s.id===firstSavedId));
    await page.screenshot({path:path.join(out,'lost.png'),fullPage:true});
    await page.locator('input[type=file]').setInputFiles(file);
    await page.getByText('导入完成：',{exact:false}).waitFor({timeout:60000});
    const final = await (await page.request.get(BASE + '/api/saves')).json();
    const matches = final.data.filter(s=>s.name===label);
    console.log(JSON.stringify({out,batchIds,firstSavedId,count:matches.length,saveIds:matches.map(s=>s.id),errors},null,2));
    await page.screenshot({path:path.join(out,'retry.png'),fullPage:true});
    assert.equal(matches.length,1,'服务端成功但丢响应后，界面重试必须恢复原批次，不能重复建档');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
