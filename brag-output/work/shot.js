const puppeteer=require('puppeteer-core');const path=require('path');
(async()=>{const b=await puppeteer.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:'new',args:['--allow-file-access-from-files']});
const p=await b.newPage();await p.setViewport({width:1920,height:1080});
p.on('pageerror',e=>console.log('ERR',e.message));p.on('console',m=>console.log('LOG',m.text()));
await p.goto('file:///'+path.resolve('video.html').split(path.sep).join('/'));await p.evaluate(()=>document.fonts.ready);
for(const t of process.argv.slice(2).map(Number)){await p.evaluate(t=>render(t),t);await p.screenshot({path:`shot_${t}.jpg`,type:'jpeg',quality:80})}
await b.close()})();
