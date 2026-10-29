const playwright = require('playwright');

(async () => {
  const browser = await playwright.chromium.launch({
    headless: false,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3
  });
  
  const page = await context.newPage();
  
  // Navigate to the characters page
  await page.goto('http://localhost:3000/court/9c9f8b75-0094-4316-950d-2f6617feca99/characters');
  
  // Wait for page load
  await page.waitForTimeout(2000);
  
  // Click on 苏婉诗
  await page.click('text=苏婉诗');
  
  // Wait 2 seconds
  await page.waitForTimeout(2000);
  
  // Take screenshot 03-mobile.png
  await page.screenshot({ path: '/workspace/artifacts/p2-layout/03-mobile.png', fullPage: true });
  console.log('Screenshot 03-mobile.png saved');
  
  // Check for "收起立绘" button
  const collapseButton = await page.locator('text=收起立绘').count();
  console.log('Found 收起立绘 button:', collapseButton > 0);
  
  if (collapseButton > 0) {
    // Click "收起立绘"
    await page.click('text=收起立绘');
    await page.waitForTimeout(1000);
    
    // Take screenshot 04-collapsed.png
    await page.screenshot({ path: '/workspace/artifacts/p2-layout/04-collapsed.png', fullPage: true });
    console.log('Screenshot 04-collapsed.png saved');
    
    // Check for "展开立绘" button
    const expandButton = await page.locator('text=展开立绘').count();
    console.log('Found 展开立绘 button:', expandButton > 0);
    
    if (expandButton > 0) {
      // Click "展开立绘"
      await page.click('text=展开立绘');
      await page.waitForTimeout(1000);
      
      // Take screenshot 05-expanded.png
      await page.screenshot({ path: '/workspace/artifacts/p2-layout/05-expanded.png', fullPage: true });
      console.log('Screenshot 05-expanded.png saved');
    }
    
    // Check overflow
    const overflowResult = await page.evaluate(() => {
      return JSON.stringify({ 
        scrollW: document.documentElement.scrollWidth, 
        clientW: document.documentElement.clientWidth, 
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth 
      });
    });
    console.log('Overflow check:', overflowResult);
  }
  
  // Keep browser open for 5 seconds so we can see it
  await page.waitForTimeout(5000);
  
  await browser.close();
})();
