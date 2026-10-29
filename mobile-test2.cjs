const playwright = require('playwright');

(async () => {
  const browser = await playwright.chromium.launch({
    headless: false,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=390,844']
  });
  
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2
  });
  
  const page = await context.newPage();
  
  console.log('Navigating to characters page...');
  await page.goto('http://localhost:3000/court/9c9f8b75-0094-4316-950d-2f6617feca99/characters', { waitUntil: 'networkidle' });
  
  await page.waitForTimeout(2000);
  
  // Try to find and click the character - look for visible element
  console.log('Looking for 苏婉诗...');
  
  // Check if there's a menu button or drawer to open
  const menuButton = await page.locator('[aria-label="打开菜单"], [aria-label="打开侧边栏"], button:has-text("菜单")').first();
  if (await menuButton.count() > 0) {
    console.log('Found menu button, clicking...');
    await menuButton.click();
    await page.waitForTimeout(500);
  }
  
  // Now try to find 苏婉诗 that is visible
  const suWanshi = await page.locator('text=苏婉诗').filter({ hasText: /^苏婉诗$/ });
  const count = await suWanshi.count();
  console.log(`Found ${count} elements with text 苏婉诗`);
  
  // Try clicking the first visible one
  for (let i = 0; i < count; i++) {
    const el = suWanshi.nth(i);
    if (await el.isVisible()) {
      console.log(`Clicking element ${i}...`);
      await el.click();
      break;
    }
  }
  
  await page.waitForTimeout(2000);
  
  console.log('Taking screenshot 03-mobile.png...');
  await page.screenshot({ path: '/workspace/artifacts/p2-layout/03-mobile.png', fullPage: false });
  console.log('Screenshot saved');
  
  // Check for "收起立绘" button
  const collapseBtn = page.locator('text=收起立绘');
  const hasCollapse = await collapseBtn.count() > 0;
  console.log('Found 收起立绘 button:', hasCollapse);
  
  if (hasCollapse) {
    console.log('Clicking 收起立绘...');
    await collapseBtn.click();
    await page.waitForTimeout(1000);
    
    console.log('Taking screenshot 04-collapsed.png...');
    await page.screenshot({ path: '/workspace/artifacts/p2-layout/04-collapsed.png', fullPage: false });
    
    const expandBtn = page.locator('text=展开立绘');
    const hasExpand = await expandBtn.count() > 0;
    console.log('Found 展开立绘 button:', hasExpand);
    
    if (hasExpand) {
      console.log('Clicking 展开立绘...');
      await expandBtn.click();
      await page.waitForTimeout(1000);
      
      console.log('Taking screenshot 05-expanded.png...');
      await page.screenshot({ path: '/workspace/artifacts/p2-layout/05-expanded.png', fullPage: false });
    }
    
    // Check overflow
    const overflowResult = await page.evaluate(() => {
      return JSON.stringify({ 
        scrollW: document.documentElement.scrollWidth, 
        clientW: document.documentElement.clientWidth, 
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth 
      });
    });
    console.log('Overflow check result:', overflowResult);
  }
  
  await page.waitForTimeout(3000);
  await browser.close();
  console.log('Done!');
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
