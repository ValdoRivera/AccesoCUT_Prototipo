const puppeteer=require('puppeteer-core');const path=require('path');const FPS=30,TOT=2100,W=4;
const url='file:///'+path.resolve('video.html').split(path.sep).join('/');
(async()=>{await Promise.all([...Array(W).keys()].map(async w=>{
 const b=await puppeteer.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:'new'});
 const p=await b.newPage();await p.setViewport({width:1920,height:1080});
 p.on('pageerror',e=>console.log('ERR',e.message));await p.goto(url);await p.evaluate(()=>document.fonts.ready);
 for(let f=w;f<TOT;f+=W){await p.evaluate(t=>render(t),f/FPS);await p.screenshot({path:`frames/f${String(f).padStart(5,'0')}.jpg`,type:'jpeg',quality:93});if(f%400===w)console.log(f)}
 await b.close()}));console.log('done')})();
