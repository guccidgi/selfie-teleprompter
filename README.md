# iPhone 自拍錄影能力測試
用 iPhone Safari 從 HTTPS 開啟 `spike.html`，允許相機和麥克風後試錄 10 秒，複製報告比對要求、預覽與成片畫質。
將 `PLAYWRIGHT_DIR` 指向已安裝的 playwright 套件資料夾，執行 `PLAYWRIGHT_DIR=... npm test`。
自動測試使用 Chromium 模擬鏡頭，實際畫質請以 iPhone 上的報告與回放為準。
